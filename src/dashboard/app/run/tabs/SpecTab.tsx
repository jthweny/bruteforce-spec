import { useCallback, useMemo, useState, type ChangeEvent, type FC, type ReactNode } from "react";
import { useLiveText } from "../../hooks/liveStore.ts";
import { useRunData } from "../../hooks/runData.ts";
import { attemptPath } from "../../hooks/useAttemptText.ts";
import { useRunTexts, type FileText } from "../../hooks/useRunTexts.ts";
import { openAttempt } from "../../lib/format.ts";
import { runHref } from "../../lib/route.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { useIdRefs } from "../../ui/IdChip.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { Skeleton } from "../../ui/Skeleton.tsx";
import { Button } from "../../ui/Button.tsx";
import { input, segment, segmentGroup, tag } from "../../ui/styles.ts";
import { openChampionLatest } from "./ChampionTab.tsx";
import { DocReader } from "./DocReader.tsx";
import { ReadingPanel } from "./ReadingPanel.tsx";

type DocKey = "spec" | "review" | "report" | "research";

type Doc = {
  key: DocKey;
  title: string;
  file: string;
  /** The call that writes the document; while it runs, its streamed answer is shown as the draft. */
  writtenBy?: "compress" | "research-report";
};

/** The documents of a run, the one it exists to write first. */
type DocSet = readonly [main: Doc, ...others: Doc[]];

const SPEC_DOCS: DocSet = [
  { key: "spec", title: "Spec", file: "spec.md", writtenBy: "compress" },
  { key: "review", title: "Review", file: "review.md" },
  { key: "report", title: "Report", file: "report.md" },
];

/** A research-only run writes no spec and has no review: its document is research-report.md, beside the run report. */
const RESEARCH_DOCS: DocSet = [
  { key: "research", title: "Research report", file: "research-report.md", writtenBy: "research-report" },
  { key: "report", title: "Run report", file: "report.md" },
];

const PASS_DIR = /^passes\/pass-(\d+)\//;

/** What the tab shows: a file (maybe from an earlier pass), the live draft of the main document, inline report text, or nothing. */
type Source =
  | { kind: "file"; path: string; pass: number; tag: string | undefined }
  | { kind: "live"; text: string }
  | { kind: "inline"; text: string }
  | { kind: "none" };

const passPath = (pass: number, file: string): string => `passes/pass-${pass}/${file}`;

/**
 * The run's documents, read as documents: the spec, its review and the run report, or on a research-only run the
 * research report and the run report. The main one falls back to its live draft, then to an earlier pass.
 */
export const SpecTab: FC = () => {
  const { runId, detail, files, running, research } = useRunData();
  const docs = research ? RESEARCH_DOCS : SPEC_DOCS;
  const [main] = docs;
  const [docKey, setDocKey] = useState<DocKey>(main.key);
  const [picked, setPicked] = useState<number | undefined>(undefined);
  const [diffing, setDiffing] = useState(false);
  const refs = useIdRefs();

  const passes = useMemo(() => {
    const found = new Set<number>();
    for (const path of files.keys()) {
      const match = PASS_DIR.exec(path);
      if (match) found.add(Number(match[1]));
    }
    return [...found].sort((a, b) => a - b);
  }, [files]);
  const currentPass = detail.state.pass ?? (passes.length > 0 ? Math.max(...passes) + 1 : 1);

  const writer = useMemo(() => detail.calls.findLast(call => call.kind === main.writtenBy && call.status === "running"), [detail.calls, main.writtenBy]);
  const writerAttempt = writer ? openAttempt(writer) : undefined;
  const draft = useLiveText(running && writerAttempt ? attemptPath(writerAttempt, "output") : undefined, 0);

  const doc = docs.find(item => item.key === docKey) ?? main;
  const source = useMemo((): Source => {
    if (picked !== undefined && picked < currentPass) {
      const path = passPath(picked, doc.file);
      return files.has(path) ? { kind: "file", path, pass: picked, tag: `Pass ${picked}, earlier` } : { kind: "none" };
    }
    if (files.has(doc.file)) return { kind: "file", path: doc.file, pass: currentPass, tag: undefined };
    if (doc.key === "report" && detail.state.report !== undefined) return { kind: "inline", text: detail.state.report };
    if (doc !== main) return { kind: "none" };
    if (draft !== undefined) return { kind: "live", text: draft };
    const newest = passes.findLast(pass => files.has(passPath(pass, main.file)));
    if (newest !== undefined) {
      const reopened = main.key === "research" ? "being researched again" : `rounds reopened, now round ${detail.state.round}`;
      return { kind: "file", path: passPath(newest, main.file), pass: newest, tag: `Pass ${newest}, earlier · ${reopened}` };
    }
    return { kind: "none" };
  }, [currentPass, detail.state.report, detail.state.round, doc, draft, files, main, passes, picked]);

  const previousPath = source.kind === "file" && source.pass > 1 ? passPath(source.pass - 1, doc.file) : undefined;
  const canDiff = previousPath !== undefined && files.has(previousPath);
  const showDiff = diffing && canDiff;
  const wanted = useMemo(() => [...(source.kind === "file" ? [source.path] : []), ...(showDiff && previousPath ? [previousPath] : [])], [previousPath, showDiff, source]);
  const texts = useRunTexts(wanted);

  const pickDoc = useCallback((key: DocKey) => {
    setDocKey(key);
  }, []);
  const pickPass = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.currentTarget.value;
    setPicked(value === "current" ? undefined : Number(value));
  }, []);
  const toggleDiff = useCallback(() => {
    setDiffing(on => !on);
  }, []);
  const renderText = useCallback((text: string) => refs(text, "diff") ?? text, [refs]);

  const available = (item: Doc): boolean => {
    if (picked !== undefined && picked < currentPass) return files.has(passPath(picked, item.file));
    return files.has(item.file) || (item.key === "report" && detail.state.report !== undefined) || item === main;
  };

  const toolbar = (
    <>
      <div role="group" aria-label="Document" className={segmentGroup()}>
        {docs.map(item => (
          <button key={item.key} type="button" aria-pressed={item === doc} disabled={!available(item)} onClick={() => pickDoc(item.key)} className={segment({ class: "disabled:opacity-50" })}>
            {item.title}
          </button>
        ))}
      </div>
      {passes.length > 0 ? (
        <select aria-label="Pass" value={picked ?? "current"} onChange={pickPass} className={input({ class: "h-6 w-auto text-sm" })}>
          {passes.map(pass => (
            <option key={pass} value={pass}>
              Pass {pass}
            </option>
          ))}
          <option value="current">Pass {currentPass} (current)</option>
        </select>
      ) : null}
      {research ? null : (
        <Button intent="quiet" size="sm" onClick={openChampionLatest}>
          History
        </Button>
      )}
      {source.kind === "file" && source.pass > 1 ? (
        <Button intent="quiet" size="sm" aria-pressed={showDiff} disabled={!canDiff} onClick={toggleDiff} title={canDiff ? undefined : `Pass ${source.pass - 1} has no ${doc.file}`}>
          Diff with pass {source.pass - 1}
        </Button>
      ) : null}
      {source.kind === "live" ? <span className={tag({ tone: "live" })}>draft, streaming</span> : null}
      {source.kind === "file" && source.tag ? <span className={tag()}>{source.tag}</span> : null}
    </>
  );

  if (source.kind === "none") {
    return (
      <ReadingPanel toolbar={toolbar}>
        <NoDocument doc={doc} main={main} completed={detail.summary.status === "completed"} round={detail.state.round} flowHref={runHref(runId, "calls")} />
      </ReadingPanel>
    );
  }
  if (source.kind === "live" || source.kind === "inline") {
    return <DocReader text={source.text} toolbar={toolbar} live={source.kind === "live"} />;
  }

  const absolute = `${detail.summary.dir}/${source.path}`;
  const current = texts.get(source.path);
  if (showDiff && previousPath) {
    const before = texts.get(previousPath);
    return (
      <ReadingPanel toolbar={toolbar}>
        {ready(before) && ready(current) ? (
          <DiffView before={before.text} after={current.text} beforeLabel={previousPath} afterLabel={source.path} renderText={renderText} />
        ) : (
          (fileProblem(before, previousPath) ?? fileProblem(current, source.path))
        )}
      </ReadingPanel>
    );
  }
  if (current?.status === "ready" || (current?.status === "loading" && current.text !== undefined)) {
    return <DocReader text={current.text ?? ""} toolbar={toolbar} path={absolute} />;
  }
  return (
    <ReadingPanel toolbar={toolbar}>{fileProblem(current, source.path)}</ReadingPanel>
  );
};

const ready = (text: FileText | undefined): text is Extract<FileText, { status: "ready" }> => text?.status === "ready";

/** Loading, missing and error lines for a fetched file; undefined once it is ready. */
const fileProblem = (text: FileText | undefined, path: string): ReactNode => {
  switch (text?.status) {
    case "ready":
      return undefined;
    case "missing":
      return <Notice>{path} is not in the run folder.</Notice>;
    case "error":
      return (
        <Notice tone="bad" role="alert">
          {text.message}
        </Notice>
      );
    default:
      return <Skeleton lines={8} height={18} className="max-w-[72ch]" />;
  }
};

type NoDocumentProps = {
  doc: Doc;
  /** The document the run exists to write: spec.md, or research-report.md on a research-only run. */
  main: Doc;
  completed: boolean;
  round: number;
  flowHref: string;
};

const NoDocument: FC<NoDocumentProps> = ({ doc, main, completed, round, flowHref }) => {
  if (doc.key === "review") return <Notice>No review yet.</Notice>;
  if (doc.key === "report") return <Notice>No report yet.</Notice>;
  if (completed) return <Notice>The run completed without {main.file}.</Notice>;
  return (
    <Notice>
      {main.key === "research"
        ? "No research report yet. It is written last, after the web research layers and the judges' ratings."
        : `No spec yet. It is written after the rounds; the run is in round ${round}.`}{" "}
      <a href={flowHref} className="text-accent underline underline-offset-2 hover:text-accent-hover">
        Flow
      </a>
    </Notice>
  );
};
