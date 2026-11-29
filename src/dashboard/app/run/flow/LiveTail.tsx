import { memo, useRef, type FC } from "react";
import { liveFiles } from "../../../api.ts";
import { useLiveTail, useLiveText } from "../../hooks/liveStore.ts";
import { openAttempt } from "../../lib/format.ts";
import type { CallView } from "../../lib/schema.ts";
import { cn } from "../../lib/cn.ts";

/** Average characters per word, spaces included, for the size line of narrow cells. */
const CHARS_PER_WORD = 6;

/** "640 words", "2.1k words", estimated from the live text length. */
const wordCount = (length: number): string => {
  const words = Math.round(length / CHARS_PER_WORD);
  return words < 1000 ? `${words} words` : `${(words / 1000).toFixed(1)}k words`;
};

/** A shown tail line with a key that survives the stream moving on; `fresh` lines appeared after the tail mounted. */
type TailLine = { id: number; text: string; fresh: boolean };
type TailMemory = { source: string; nextId: number; lines: readonly TailLine[] };

/** Characters from a line's end that must reappear for a front-cut, still-growing line to count as the same line. */
const ANCHOR_CHARS = 24;

/**
 * Whether `next` is `previous` after the stream moved on: unchanged, cut at the front by the tail's character cap,
 * or, for the newest line, grown at the end (a token landed mid-line).
 */
const continues = (previous: string, next: string, newest: boolean): boolean => {
  if (previous === next || previous.endsWith(next)) {
    return true;
  }
  return newest && (next.startsWith(previous) || (previous.length >= ANCHOR_CHARS && next.includes(previous.slice(-ANCHOR_CHARS))));
};

/** How many of the previous lines, from its end, line up with the start of the shown ones. */
const carriedCount = (previous: readonly TailLine[], shown: readonly string[]): number => {
  for (let size = Math.min(previous.length, shown.length); size > 0; size -= 1) {
    const offset = previous.length - size;
    if (shown.slice(0, size).every((text, index) => continues(previous[offset + index]?.text ?? "", text, index === size - 1))) {
      return size;
    }
  }
  return 0;
};

/**
 * Stable keys for the shown lines, diffed against the last render: a line that scrolls up or grows keeps its key,
 * so only a line that newly appears mounts (and fades). Lines shown when the tail mounts are not fresh.
 * Re-running a render with the same lines matches every line, so a repeated render changes nothing.
 */
const useLineKeys = (source: string, shown: readonly string[]): readonly TailLine[] => {
  const memory = useRef<TailMemory | undefined>(undefined);
  const before = memory.current;
  const previous = before !== undefined && before.source === source ? before.lines : [];
  const carried = carriedCount(previous, shown);
  const offset = previous.length - carried;
  let nextId = before?.nextId ?? 0;
  const lines = shown.map((text, index): TailLine => {
    const kept = index < carried ? previous[offset + index] : undefined;
    if (kept !== undefined) {
      return { ...kept, text };
    }
    nextId += 1;
    return { id: nextId, text, fresh: before !== undefined };
  });
  memory.current = { source, nextId, lines };
  return lines;
};

type LiveTailProps = {
  call: CallView;
  /** Tail lines shown; narrow cells show one size line and one tail line instead. */
  lines: 2 | 3;
  /** Cells under 160 px lead with "thinking · 2.1k words". */
  narrow?: boolean;
  className?: string;
};

/**
 * The last lines of a running call's stream, labelled "thinking" or "writing"; re-renders at most every 250 ms.
 * New lines fade in place (opacity only), so the text being read never moves. `aria-hidden`: the unit's
 * accessible name carries the state.
 */
export const LiveTail: FC<LiveTailProps> = memo(({ call, lines, narrow = false, className }) => {
  const attempt = openAttempt(call);
  const paths = attempt === undefined ? undefined : liveFiles(attempt.promptFile);
  const outputTail = useLiveTail(paths?.output);
  const thinkingTail = useLiveTail(paths?.thinking);
  const writing = outputTail !== undefined && outputTail.trim() !== "";
  const tail = writing ? outputTail : thinkingTail;
  /* Narrow cells need the whole text's length; wide ones never subscribe to it. */
  const fullText = useLiveText(narrow ? (writing ? paths?.output : paths?.thinking) : undefined, 250);
  const label = writing ? "writing" : "thinking";
  const tailLines = (tail ?? "").split("\n").filter(line => line.trim() !== "");
  const shown = useLineKeys(`${attempt?.promptFile ?? ""}:${label}`, tailLines.slice(narrow ? -1 : -lines));
  if (shown.length === 0) {
    return null;
  }
  if (narrow) {
    return (
      <div aria-hidden="true" className={cn("min-w-0 text-sm", className)}>
        <p className="truncate text-ink-2 tabular-nums">
          {label} · {wordCount(fullText?.length ?? tail?.length ?? 0)}
        </p>
        {shown.map(line => (
          <p key={line.id} className={cn("truncate font-mono text-ink-2", line.fresh && "animate-tail-fade")}>
            {line.text}
          </p>
        ))}
      </div>
    );
  }
  return (
    <div aria-hidden="true" className={cn("min-w-0 font-mono text-sm text-ink-2", className)}>
      {shown.map((line, index) => (
        <p key={line.id} className={cn("truncate", line.fresh && "animate-tail-fade")}>
          {index === 0 ? <span className="mr-1.5 font-sans text-xs text-accent">{label}</span> : null}
          {line.text}
        </p>
      ))}
    </div>
  );
});
LiveTail.displayName = "LiveTail";
