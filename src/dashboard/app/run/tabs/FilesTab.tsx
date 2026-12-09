import { useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useRunFile } from "../../hooks/useRunFile.ts";
import { formatBytes, formatDate } from "../../lib/format.ts";
import { Button } from "../../ui/Button.tsx";
import { DiffView } from "../../ui/DiffView.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { Skeleton } from "../../ui/Skeleton.tsx";
import { input } from "../../ui/styles.ts";
import { FileList } from "./FileList.tsx";
import { ReadingPanel } from "./ReadingPanel.tsx";
import { RunDocument } from "./RunDocument.tsx";
import { createTabRequest } from "./tabRequest.ts";

const PREFERRED = ["spec.md", "research-report.md", "champion.md", "intent.md", "idea.md", "idea.original.md"];
const fileRequest = createTabRequest<string>("files");
export const openFilesPath = fileRequest.request;

type FileDiffProps = { before: string; after: string; onRead: (path: string) => void };

const FileDiff: FC<FileDiffProps> = ({ before, after, onRead }) => {
  const { runId, files } = useRunData();
  const old = useRunFile(runId, files.get(before));
  const current = useRunFile(runId, files.get(after));
  const failure = [old, current].find(file => file.status === "error");
  if (failure?.status === "error") return <Notice tone="bad" role="alert">{failure.message}</Notice>;
  if (old.status === "missing" || current.status === "missing") return <Notice>A comparison file is no longer in this run.</Notice>;
  if (old.status !== "ready" || current.status !== "ready") return <Skeleton lines={4} height={18} />;
  return <DiffView before={old.text} after={current.text} beforeLabel={before} afterLabel={after} rawLinks={
    <>
      <Button intent="quiet" size="sm" onClick={() => onRead(before)}>Raw before</Button>
      <Button intent="quiet" size="sm" onClick={() => onRead(after)}>Raw after</Button>
    </>
  } />;
};

export const FilesTab: FC = () => {
  const { detail, files } = useRunData();
  const [selection, setSelection] = useState<{ path: string; raw: boolean }>();
  const [against, setAgainst] = useState("");
  const path = selection?.path ?? PREFERRED.find(name => files.has(name)) ?? detail.files[0]?.path;
  const selected = path === undefined ? undefined : files.get(path);
  const select = (next: string, raw = false): void => {
    setSelection({ path: next, raw });
    setAgainst("");
  };
  fileRequest.useRequest(next => select(next, true));

  if (!path) return <Notice>No files in this run yet.</Notice>;
  return (
    <div className="grid min-w-0 gap-3 md:grid-cols-[16rem_minmax(0,1fr)]">
      <FileList files={detail.files} selected={path} onSelect={select} />
      <ReadingPanel
        label="File viewer"
        toolbar={
          <>
            <h2 className="font-mono text-sm font-medium break-all text-ink">{path}</h2>
            {selected && <span className="font-mono text-xs text-ink-2 tabular-nums">{formatBytes(selected.size)} · {formatDate(new Date(selected.mtimeMs).toISOString())}</span>}
            <label className="ml-auto inline-flex items-center gap-2 text-sm text-ink-2">
              <span className="shrink-0">Compare with</span>
              <select className={input({ mono: true, class: "h-6 w-auto max-w-48" })} value={against} onChange={event => setAgainst(event.currentTarget.value)}>
                <option value="">None</option>
                {detail.files.filter(file => file.path !== path).map(file => <option key={file.path} value={file.path}>{file.path}</option>)}
              </select>
            </label>
          </>
        }
      >
        {against ? <FileDiff before={against} after={path} onRead={next => select(next, true)} /> : (
          <RunDocument key={JSON.stringify([path, selection?.raw])} path={path} missing={`${path} is no longer in the run folder.`} initial={selection?.raw ? "raw" : undefined} />
        )}
      </ReadingPanel>
    </div>
  );
};
