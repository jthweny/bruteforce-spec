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

const DOCS = [
  { key: "spec", title: "Spec", file: "spec.md" },
  { key: "review", title: "Review", file: "review.md" },
  { key: "report", title: "Report", file: "report.md" },
] as const;

type DocKey = (typeof DOCS)[number]["key"];

const PASS_DIR = /^passes\/pass-(\d+)\//;

/** What the tab shows: a file (maybe from an earlier pass), the live compress draft, inline report text, or nothing. */
type Source =
  | { kind: "file"; path: string; pass: number; tag: string | undefined }
  | { kind: "live"; text: string }
  | { kind: "inline"; text: string }
  | { kind: "none" };

const passPath = (pass: number, file: string): string => `passes/pass-${pass}/${file}`;

/** The spec, its review and the report, read as documents; the spec falls back to the live draft, then an earlier pass. */
export const SpecTab: FC = () => {
  const { runId, detail, files, running } = useRunData();
  const [docKey, setDocKey] = useState<DocKey>("spec");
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

  const compress = useMemo(() => detail.calls.findLast(call => call.kind === "compress" && call.status === "running"), [detail.calls]);
  const compressAttempt = compress ? openAttempt(compress) : undefined;
  const draft = useLiveText(running && compressAttempt ? attemptPath(compressAttempt, "output") : undefined, 0);

  const doc = DOCS.find(item => item.key === docKey) ?? DOCS[0];
  const source = useMemo((): Source => {
    if (picked !== undefined && picked < currentPass) {
      const path = passPath(picked, doc.file);
      return files.has(path) ? { kind: "file", path, pass: picked, tag: `Pass ${picked}, earlier` } : { kind: "none" };
    }
    if (files.has(doc.file)) return { kind: "file", path: doc.file, pass: currentPass, tag: undefined };
    if (doc.key === "report" && detail.state.report !== undefined) return { kind: "inline", text: detail.state.report };
    if (doc.key !== "spec") return { kind: "none" };
    if (draft !== undefined) return { kind: "live", text: draft };
    const newest = passes.findLast(pass => files.has(passPath(pass, "spec.md")));
    if (newest !== undefined) {
      return { kind: "file", path: passPath(newest, "spec.md"), pass: newest, tag: `Pass ${newest}, earlier · rounds reopened, now round ${detail.state.round}` };
    }
    return { kind: "none" };
  }, [currentPass, detail.state.report, detail.state.round, doc, draft, files, passes, picked]);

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

  const available = (key: DocKey): boolean => {
    const file = DOCS.find(item => item.key === key)?.file ?? "";
    if (picked !== undefined && picked < currentPass) return files.has(passPath(picked, file));
    return files.has(file) || (key === "report" && detail.state.report !== undefined) || (key === "spec");
  };

  const toolbar = (
    <>
      <div role="group" aria-label="Document" className={segmentGroup()}>
        {DOCS.map(item => (
          <button key={item.key} type="button" aria-pressed={item.key === docKey} disabled={!available(item.key)} onClick={() => pickDoc(item.key)} className={segment({ class: "disabled:opacity-50" })}>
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
      <Button intent="quiet" size="sm" onClick={openChampionLatest}>
        History
      </Button>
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
        <NoDocument docKey={docKey} completed={detail.summary.status === "completed"} round={detail.state.round} flowHref={runHref(runId, "calls")} />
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

type NoDocumentProps = { docKey: DocKey; completed: boolean; round: number; flowHref: string };

const NoDocument: FC<NoDocumentProps> = ({ docKey, completed, round, flowHref }) => {
  if (docKey === "review") return <Notice>No review yet.</Notice>;
  if (docKey === "report") return <Notice>No report yet.</Notice>;
  if (completed) return <Notice>The run completed without spec.md.</Notice>;
  return (
    <Notice>
      No spec yet. It is written after the rounds; the run is in round {round}.{" "}
      <a href={flowHref} className="text-accent underline underline-offset-2 hover:text-accent-hover">
        Flow
      </a>
    </Notice>
  );
};
