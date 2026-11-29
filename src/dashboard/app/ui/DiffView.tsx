import { memo, useEffect, useEffectEvent, useMemo, useState, type FC, type ReactNode } from "react";
import { cn, tv } from "../lib/cn.ts";
import { diffLines, type DiffOp } from "../lib/myers.ts";
import { markWords, pairLines, type WordSpan } from "../lib/wordDiff.ts";
import { button } from "./styles.ts";

/** Lines of unchanged context kept on each side of a change. */
const CONTEXT = 3;

/** One run of changed lines: where it starts on each side, and its lines signed "-" or "+". */
export type DiffHunk = { index: number; oldStart: number; newStart: number; lines: string[] };

type DiffViewProps = {
  before: string;
  after: string;
  beforeLabel: string;
  afterLabel: string;
  /** Renders a run of line text, e.g. with ids as quiet refs. Default: the text itself. */
  renderText?: (text: string) => ReactNode;
  /** Labels each changed hunk in a leading column (merge Changes: which request made it). */
  gutter?: (hunk: DiffHunk) => ReactNode;
  /** Called with the hunks whenever the diff changes. */
  onHunks?: (hunks: readonly DiffHunk[]) => void;
  /** Raw links shown beside "Compare anyway" when the texts are too large. */
  rawLinks?: ReactNode;
};

type SameOp = Extract<DiffOp, { kind: "same" }>;
type ChangeLine = { op: Exclude<DiffOp, SameOp>; spans: WordSpan[] | undefined };
type Section = { kind: "same"; ops: SameOp[] } | { kind: "change"; hunk: DiffHunk; lines: ChangeLine[] };
type Laid = { sections: Section[]; hunks: DiffHunk[]; added: number; removed: number };
type Block =
  | { kind: "same"; key: string; ops: SameOp[] }
  | { kind: "fold"; key: string; run: number; count: number }
  | { kind: "change"; key: string; hunk: DiffHunk; lines: ChangeLine[] };

/** Groups ops into unchanged runs and hunks, word-marking paired −/+ lines inside each hunk. */
const toSections = (ops: DiffOp[]): Laid => {
  const sections: Section[] = [];
  let added = 0;
  let removed = 0;
  const hunks: DiffHunk[] = [];
  let index = 0;
  while (index < ops.length) {
    const op = ops[index]!;
    if (op.kind === "same") {
      const last = sections[sections.length - 1];
      if (last?.kind === "same") last.ops.push(op);
      else sections.push({ kind: "same", ops: [op] });
      index++;
      continue;
    }
    const dels: Extract<DiffOp, { kind: "del" }>[] = [];
    const adds: Extract<DiffOp, { kind: "add" }>[] = [];
    for (let next = ops[index]; next && next.kind !== "same"; next = ops[++index]) {
      if (next.kind === "del") dels.push(next);
      else adds.push(next);
    }
    removed += dels.length;
    added += adds.length;
    const marks = new Map<DiffOp, WordSpan[]>();
    for (const [delIndex, addIndex] of pairLines(dels.map(del => del.text), adds.map(add => add.text))) {
      const del = dels[delIndex]!;
      const add = adds[addIndex]!;
      const spans = markWords(del.text, add.text);
      marks.set(del, spans.before);
      marks.set(add, spans.after);
    }
    const prior = ops[index - dels.length - adds.length - 1];
    const hunk: DiffHunk = {
      index: hunks.length,
      oldStart: dels[0]?.oldNo ?? (prior?.kind === "same" ? prior.oldNo + 1 : 1),
      newStart: adds[0]?.newNo ?? (prior?.kind === "same" ? prior.newNo + 1 : 1),
      lines: [...dels.map(del => `-${del.text}`), ...adds.map(add => `+${add.text}`)],
    };
    hunks.push(hunk);
    sections.push({ kind: "change", hunk, lines: [...dels, ...adds].map(line => ({ op: line, spans: marks.get(line) })) });
  }
  return { sections, hunks, added, removed };
};

/** Lays sections out as rows, folding the middle of long unchanged runs unless that run was opened. */
const toBlocks = (sections: readonly Section[], opened: ReadonlySet<number>): Block[] => {
  const blocks: Block[] = [];
  sections.forEach((section, run) => {
    if (section.kind === "change") {
      blocks.push({ kind: "change", key: `h${section.hunk.index}`, hunk: section.hunk, lines: section.lines });
      return;
    }
    const keepHead = run > 0 ? CONTEXT : 0;
    const keepTail = run < sections.length - 1 ? CONTEXT : 0;
    const hidden = section.ops.length - keepHead - keepTail;
    if (opened.has(run) || hidden <= 1) {
      blocks.push({ kind: "same", key: `s${run}`, ops: section.ops });
      return;
    }
    if (keepHead > 0) blocks.push({ kind: "same", key: `s${run}a`, ops: section.ops.slice(0, keepHead) });
    blocks.push({ kind: "fold", key: `f${run}`, run, count: hidden });
    if (keepTail > 0) blocks.push({ kind: "same", key: `s${run}b`, ops: section.ops.slice(section.ops.length - keepTail) });
  });
  return blocks;
};

const row = tv({
  base: "grid gap-x-2 px-2",
  variants: {
    kind: { same: "text-ink", add: "bg-add-bg text-add-ink", del: "bg-del-bg text-del-ink" },
    gutter: { true: "grid-cols-diff-gutter", false: "grid-cols-diff" },
  },
});

const mark = tv({
  base: "rounded-xs",
  variants: { kind: { add: "bg-add-mark", del: "bg-del-mark" } },
});

const SIGN = { same: "", add: "+", del: "−" } as const;
const SPOKEN = { same: "", add: "added: ", del: "removed: " } as const;

/** A unified line diff: line numbers, +/− signs, word marks inside paired lines, folded unchanged runs. */
export const DiffView: FC<DiffViewProps> = memo(({ before, after, beforeLabel, afterLabel, renderText, gutter, onHunks, rawLinks }) => {
  const [forced, setForced] = useState<{ before: string; after: string } | undefined>(undefined);
  const unbudgeted = forced?.before === before && forced.after === after;
  const diff = useMemo(() => diffLines(before, after, { budget: !unbudgeted }), [before, after, unbudgeted]);
  const laid = useMemo(() => (diff.tooLarge ? undefined : toSections(diff.ops)), [diff]);
  const [opened, setOpened] = useState<{ for: unknown; runs: ReadonlySet<number> }>({ for: laid, runs: new Set() });
  const openRuns = opened.for === laid ? opened.runs : EMPTY;
  const blocks = useMemo(() => (laid ? toBlocks(laid.sections, openRuns) : []), [laid, openRuns]);

  const reportHunks = useEffectEvent((hunks: readonly DiffHunk[]) => onHunks?.(hunks));
  useEffect(() => {
    reportHunks(laid?.hunks ?? []);
  }, [laid]);

  const open = (run: number) => setOpened({ for: laid, runs: new Set([...openRuns, run]) });
  const text = (value: string) => (renderText ? renderText(value) : value);
  const withGutter = gutter !== undefined;

  return (
    <figure className="space-y-2">
      <figcaption className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        <span className="font-mono text-ink-2">
          {beforeLabel} → {afterLabel}
        </span>
        {laid ? (
          <span className="font-mono tabular-nums">
            <span className="text-add-ink">+{laid.added}</span> <span className="text-del-ink">−{laid.removed}</span>
            <span className="sr-only"> lines added and removed</span>
          </span>
        ) : null}
      </figcaption>
      {diff.tooLarge ? (
        <div className="flex flex-wrap items-center gap-3 border-y border-line py-3 text-base text-ink-2">
          <span>Too large to compare here ({diff.lines.toLocaleString()} lines)</span>
          <button type="button" className={button({ size: "sm" })} onClick={() => setForced({ before, after })}>
            Compare anyway
          </button>
          {rawLinks}
        </div>
      ) : laid && laid.hunks.length === 0 ? (
        <p className="border-y border-line py-3 text-base text-ink-2">The two texts are the same.</p>
      ) : (
        <div className="overflow-x-auto rounded-panel border border-line bg-sunken py-1 font-mono text-sm">
          {blocks.map(block => {
            if (block.kind === "fold") {
              return (
                <button
                  key={block.key}
                  type="button"
                  onClick={() => open(block.run)}
                  className="block w-full border-y border-line px-2 py-0.5 text-left text-ink-2 hover:bg-surface hover:text-ink"
                >
                  ··· {block.count} unchanged lines
                </button>
              );
            }
            if (block.kind === "same") {
              return block.ops.map(op => (
                <div key={`${block.key}-${op.oldNo}`} className={row({ kind: "same", gutter: withGutter })}>
                  {withGutter ? <span /> : null}
                  <LineNumbers oldNo={op.oldNo} newNo={op.newNo} />
                  <span aria-hidden="true" />
                  <span className="break-words whitespace-pre-wrap">{text(op.text)}</span>
                </div>
              ));
            }
            return (
              <div key={block.key} data-hunk-index={block.hunk.index} className="scroll-target">
                {block.lines.map(({ op, spans }, position) => (
                  <div key={`${op.kind}-${op.kind === "del" ? op.oldNo : op.newNo}`} className={row({ kind: op.kind, gutter: withGutter })}>
                    {withGutter ? <span className="truncate font-sans text-ink-2">{position === 0 ? gutter(block.hunk) : null}</span> : null}
                    <LineNumbers oldNo={op.kind === "del" ? op.oldNo : undefined} newNo={op.kind === "add" ? op.newNo : undefined} />
                    <span aria-hidden="true" className="select-none">{SIGN[op.kind]}</span>
                    <span className="break-words whitespace-pre-wrap">
                      <span className="sr-only">{SPOKEN[op.kind]}</span>
                      {spans
                        ? spans.map((span, at) =>
                            span.changed ? (
                              <mark key={at} className={cn(mark({ kind: op.kind }), "text-current")}>{text(span.text)}</mark>
                            ) : (
                              <span key={at}>{text(span.text)}</span>
                            ),
                          )
                        : text(op.text)}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </figure>
  );
});
DiffView.displayName = "DiffView";

const EMPTY: ReadonlySet<number> = new Set();

const LineNumbers: FC<{ oldNo: number | undefined; newNo: number | undefined }> = ({ oldNo, newNo }) => (
  <>
    <span className="text-right text-ink-2 tabular-nums select-none">{oldNo}</span>
    <span className="text-right text-ink-2 tabular-nums select-none">{newNo}</span>
  </>
);
