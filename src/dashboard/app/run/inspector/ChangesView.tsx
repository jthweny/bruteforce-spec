import { useCallback, useId, useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { markElement, scrollBehavior } from "../../hooks/useFlowNav.ts";
import { useRunFile } from "../../hooks/useRunFile.ts";
import { useRunModel } from "../../hooks/useRunModel.ts";
import { MERGE_ID } from "../../lib/parse/patterns.ts";
import { hunkRequests } from "../../lib/parse/rounds.ts";
import type { RoundModel } from "../../lib/parse/types.ts";
import type { CallView } from "../../lib/schema.ts";
import { Button } from "../../ui/Button.tsx";
import { DiffView, type DiffHunk } from "../../ui/DiffView.tsx";
import { useIdRefs } from "../../ui/IdChip.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { chip, input } from "../../ui/styles.ts";
import { openFilesPath } from "../tabs/FilesTab.tsx";

type ChangesViewProps = { call: CallView; cite?: string; file?: string };
export const ChangesView: FC<ChangesViewProps> = ({ call, cite, file }) => {
  const { blocks } = useRunModel();
  const roundNumber = Number(MERGE_ID.exec(call.id)?.[1]);
  const block = blocks.find(item => item.kind === "round" && item.round.round === roundNumber);
  const round = block?.kind === "round" ? block.round : undefined;
  const changed = blocks.find(block => block.kind === "setup")?.unmutateFiles ?? [];
  const [picked, setPicked] = useState(file ?? changed.find(item => item.edited)?.path ?? changed[0]?.path);
  const edit = changed.find(item => item.path === picked);
  const before = round?.merge?.beforePath ?? edit?.originalPath;
  const after = round?.merge?.afterPath ?? edit?.path;
  if (!before || !after) return <Notice>{round?.merge?.error ?? "No saved before-and-after files for this call."}</Notice>;
  return <div className="space-y-2">
    {call.kind === "un-mutate" && changed.length > 1 && <label className="flex items-center gap-2 text-sm">Changed file
      <select className={input({ mono: true })} value={picked} onChange={event => setPicked(event.currentTarget.value)}>
        {changed.map(item => <option key={item.path} value={item.path}>{item.path}</option>)}
      </select>
    </label>}
    <ChangesDiff key={after} before={before} after={after} round={round} cite={cite} />
  </div>;
};

type ChangesDiffProps = { before: string; after: string; round: RoundModel | undefined; cite: string | undefined };
const ChangesDiff: FC<ChangesDiffProps> = ({ before, after, round, cite }) => {
  const { files, runId } = useRunData();
  const { ledger } = useRunModel();
  const old = useRunFile(runId, files.get(before));
  const next = useRunFile(runId, files.get(after));
  const idRefs = useIdRefs();
  const paneId = useId();
  const [hunks, setHunks] = useState<readonly DiffHunk[]>([]);
  const jump = useCallback((note: string, list: readonly DiffHunk[]) => {
    const matched = list.find(hunk => hunk.lines.some(line => (line.startsWith("+") || line.startsWith("-")) && line.includes(note)));
    const target = matched && document.getElementById(paneId)?.querySelector<HTMLElement>(`[data-hunk-index="${matched.index}"]`);
    if (!target) return;
    target.scrollIntoView({ behavior: scrollBehavior(), block: "nearest" });
    markElement(target);
  }, [paneId]);
  const onHunks = useCallback((list: readonly DiffHunk[]) => {
    setHunks(list);
    if (cite) jump(cite, list);
  }, [cite, jump]);
  if (old.status === "error" || next.status === "error") return <Notice tone="bad">{old.status === "error" ? old.message : next.status === "error" ? next.message : ""}</Notice>;
  if (old.status === "missing" || next.status === "missing") return <Notice>One of the changes files is missing.</Notice>;
  if (old.status !== "ready" || next.status !== "ready") return <Notice role="status">Loading changes.</Notice>;
  return <div id={paneId} className="space-y-2">
    {round?.merge?.tookByRequest && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-2" aria-label="Notes taken by request">
      <span className="py-1 font-medium">Took</span>
      {round.requests.map(request => {
        const ids = round.merge?.tookByRequest?.get(request.index);
        if (!ids?.length) return null;
        return <div key={request.index} className="flex flex-wrap items-center gap-x-1">{request.label}{ids.map(note => <button key={note} type="button" className="inline-flex min-h-6 items-center" onClick={() => jump(note, hunks)}><span className={chip({ interactive: true })}>{note}</span></button>)}</div>;
      })}
    </div>}
    <DiffView before={old.text} after={next.text} beforeLabel={before} afterLabel={after} onHunks={onHunks}
      gutter={round ? hunk => hunkRequests(hunk.lines, round, ledger).join(", ") || "—" : undefined}
      renderText={text => idRefs(text, text) ?? text}
      rawLinks={<><Button size="sm" intent="quiet" onClick={() => openFilesPath(before)}>Raw before</Button><Button size="sm" intent="quiet" onClick={() => openFilesPath(after)}>Raw after</Button></>}
    />
  </div>;
};
