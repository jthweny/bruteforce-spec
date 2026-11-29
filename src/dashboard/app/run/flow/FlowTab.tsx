import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { scrollBehavior, useFlowNav } from "../../hooks/useFlowNav.ts";
import { useInspector, useInspectorActions } from "../../hooks/useInspector.ts";
import { useRunModel, useWantTexts } from "../../hooks/useRunModel.ts";
import { callState, usualThinking } from "../../lib/format.ts";
import { flowDomId, type Block } from "../../lib/parse/types.ts";
import { runHref, type RunTab } from "../../lib/route.ts";
import { wantedPaths } from "../../lib/runModel.ts";
import { Button } from "../../ui/Button.tsx";
import { IdChip } from "../../ui/IdChip.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { ApproachBlockView } from "./ApproachBoard.tsx";
import { CallUnit, CallUnitEnvContext, modelKey } from "./CallUnit.tsx";
import { RoundBlockView, votesOf } from "./RoundFan.tsx";
import { RunTimeline } from "./RunTimeline.tsx";
import { StageBlock, type BlockViewProps } from "./StageBlock.tsx";
import { VoteDots } from "../../ui/VoteDots.tsx";
import { openFilesPath } from "../tabs/FilesTab.tsx";

export const FlowTab: FC = () => {
  const { blocks } = useRunModel();
  const { detail, running, live } = useRunData();
  const { registerFlow } = useFlowNav();
  const { follow, followPaused } = useInspector();
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const defaults = useRef(new Map<string, boolean>());
  const anchor = useRef<{ element: HTMLElement; top: number } | undefined>(undefined);
  const newest = blocks.findLast(block => block.state === "running") ?? blocks.at(-1);
  const lastRound = blocks.findLast(block => block.kind === "round")?.key;
  for (const block of blocks) {
    if (!defaults.current.has(block.key)) defaults.current.set(block.key, block.kind !== "round" || block.key === lastRound);
  }
  const openBlock = useCallback((key: string) => setOverrides(previous => new Map(previous).set(key, true)), []);
  useLayoutEffect(() => registerFlow({ openBlock }), [registerFlow, openBlock]);
  useLayoutEffect(() => {
    const snapshot = anchor.current;
    if (!snapshot) return;
    anchor.current = undefined;
    window.scrollBy(0, snapshot.element.getBoundingClientRect().top - snapshot.top);
  }, [overrides]);
  const newestKey = newest?.key;
  useEffect(() => {
    if (!running || !follow || followPaused || !newestKey) return;
    if (detail.summary.status === "running") {
      openBlock(newestKey);
      const frame = requestAnimationFrame(() => document.getElementById(flowDomId({ kind: "block", key: newestKey }))?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));
      return () => cancelAnimationFrame(frame);
    }
  }, [running, follow, followPaused, newestKey, openBlock, detail.summary.status]);
  const env = useMemo(() => {
    const finished = detail.calls.filter(call => call.status === "done");
    const sentThinking = new Set(finished.filter(call => call.attempts.some(attempt => attempt.thinkingFile)).map(modelKey));
    return { running, usualThinking: usualThinking(detail.calls), runModel: detail.summary.model, hidesThinking: new Set(finished.map(modelKey).filter(key => !sentThinking.has(key))) };
  }, [detail.calls, detail.summary.model, running]);

  if (!blocks.length) return <Notice>{detail.summary.status === "failed" ? "No call ran before the run failed" : running ? "Starting. The first call checks the model." : "No calls yet."}</Notice>;
  return <CallUnitEnvContext.Provider value={env}>
    <div className="space-y-3 [overflow-anchor:none]">
      <RunTimeline blocks={blocks} detail={detail} live={live} />
      {blocks.map(block => {
        const open = overrides.get(block.key) ?? defaults.current.get(block.key) ?? true;
        const onToggle = (): void => {
          const element = document.getElementById(flowDomId({ kind: "block", key: block.key }));
          if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
          setOverrides(previous => new Map(previous).set(block.key, !open));
        };
        return <FlowBlock key={block.key} block={block} open={open} onToggle={onToggle} />;
      })}
    </div>
  </CallUnitEnvContext.Provider>;
};

const FlowBlock: FC<BlockViewProps<Block>> = ({ block, open, onToggle }) => {
  if (block.kind === "approach") return <ApproachBlockView block={block} open={open} onToggle={onToggle} />;
  if (block.kind === "round") return <RoundBlockView block={block} open={open} onToggle={onToggle} />;
  if (block.kind === "rounds-ended") return <p className="px-3 text-sm text-ink-2">{block.reason}</p>;
  return <StageBlock block={block} open={open} onToggle={onToggle}><BlockBody block={block} /></StageBlock>;
};

type BlockBodyProps = { block: Exclude<Block, { kind: "approach" | "round" | "rounds-ended" }> };
const BlockBody: FC<BlockBodyProps> = ({ block }) => {
  const { runId, detail, running, files } = useRunData();
  const { open } = useInspectorActions();
  const paths = useMemo(() => wantedPaths(block, detail), [block, detail]);
  useWantTexts(paths);
  switch (block.kind) {
    case "setup": return <div className="flex flex-wrap items-center gap-x-2 text-sm">
      {block.probes.map((probe, index) => {
        const latest = probe.calls.at(-1);
        const state = probe.ok ? "done" : latest ? callState(latest, { runRunning: running }) : "queued";
        const refused = probe.ok && probe.refused.length ? ` (${probe.refused.join(", ")} refused)` : "";
        return <Button key={probe.model} intent="quiet" size="sm" disabled={!latest} onClick={() => latest && open(latest.id)} data-cell="" data-row={0} data-col={index}>
          <span>{probe.backend} · {probe.model.split("/").at(-1)} at {probe.level ?? "—"}{refused}</span><StatusMark state={state} />
        </Button>;
      })}
      {block.scanCall && <CallUnit callId={block.scanCall.id} call={block.scanCall} variant="pill" label="Context scan" cell={{ row: 0, col: block.probes.length }} />}
      {block.unmutateCall && <CallUnit callId={block.unmutateCall.id} call={block.unmutateCall} variant="pill" label="Un-mutate" cell={{ row: 0, col: block.probes.length + (block.scanCall ? 1 : 0) }} />}
      {block.unmutateFiles.map(file => file.edited === true ? <Button key={file.path} size="sm" intent="quiet" onClick={() => open("un-mutate", { section: "changes", file: file.path })}>{file.path} edited{file.added !== undefined ? ` +${file.added} −${file.removed}` : ""} · Changes</Button> : file.edited === false ? <span key={file.path}>{file.path} unchanged</span> : null)}
    </div>;
    case "intent": return <div className="flex flex-wrap items-center gap-x-2 text-sm">
      <CallUnit callId="intent" call={block.call} variant="pill" label="Intent" tail={2} cell={{ row: 0, col: 0 }} />
      <span>{block.summary}</span>{block.followUps.map((text, index) => <span key={index} className="max-w-72 truncate" title={text}>Follow-up {index + 1}: {text.split("\n")[0]}</span>)}
      <a className="inline-flex h-6 items-center px-1 text-accent" href={runHref(runId, "intent")}>Read intent</a>
    </div>;
    case "angles": return <div className="overflow-x-auto">
      <table className="w-full table-fixed text-sm"><thead className="bg-sunken text-left text-xs text-ink-2"><tr>
        <th className="w-32 px-2 py-1">Check</th>
        {Array.from({ length: Math.max(...block.rows.map(row => row.cells.length), 0) }, (_, index) => <th key={index} className="min-w-28 px-2 py-1">{block.rows.find(row => row.cells[index])?.cells[index]?.lens ?? `Critic ${index + 1}`}</th>)}
        <th className="w-36 px-2 py-1">Outcome</th>
      </tr></thead><tbody>{block.rows.map((row, index) => <tr key={row.check} className="border-t align-top">
        <th scope="row" className="px-2 py-1.5 text-left font-medium">Check {row.check} · v{row.version}{row.seed && ` · ${row.seed}`}</th>
        {row.cells.map((cell, col) => <td key={cell.callId} id={flowDomId({ kind: "critic", check: row.check, critic: cell.critic })} className="scroll-target border-l px-2 py-1.5">
          <CallUnit callId={cell.callId} call={cell.call} variant="head" label={cell.verdict ?? `Critic ${cell.critic}`} cell={{ row: index, col }} tail={2}>
            {cell.alternative && <p className="truncate" title={cell.alternative}>{cell.alternative}</p>}
            {cell.xId && <IdChip id={cell.xId} tabIndex={-1} />}
            {cell.reason && <p className="line-clamp-2 text-ink-2">{cell.reason}</p>}
          </CallUnit>
        </td>)}
        <td className="px-2 py-1.5">{row.outcome.kind === "holds" ? `holds ${row.outcome.holds}/${row.outcome.total}` : row.outcome.kind === "vote" ? <>
          <VoteDots votes={votesOf(row.outcome.vote, running, "queued")} total={row.outcome.vote.total} onOpen={open} />
          <p className="line-clamp-2">{row.outcome.decision}</p>
        </> : "—"}</td>
      </tr>)}</tbody></table>
    </div>;
    case "finish": return <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1">{block.pills.map((pill, index) => pill.label === "spec.md" ? <span key={pill.label} className="px-2 font-mono text-xs">→ spec.md</span> : pill.calls.map((call, at) => <CallUnit key={call.id} callId={call.id} call={call} label={`${pill.label}${pill.calls.length > 1 ? ` ${at + 1}` : ""}${pill.gaps !== undefined ? ` · ${pill.gaps} gaps` : ""}`} variant="pill" cell={{ row: index, col: at }} tail={2} />))}</div>
      <div className="flex gap-2 text-sm">{(["Spec", "Review", "Report"] as const).map(doc => {
        const path = `${block.specPath?.replace(/spec\.md$/, "") ?? ""}${doc.toLowerCase()}.md`;
        return files.has(path) && <Button key={doc} intent="quiet" size="sm" onClick={() => openFilesPath(path)}>{doc}</Button>;
      })}</div>
      {block.reopenedBy !== undefined && <p className="border-t pt-1 text-sm text-ink-2">Reopened by follow-up {block.reopenedBy}</p>}
    </div>;
    case "other": return <div>
      {block.summary && <Notice tone="bad">{block.summary}</Notice>}
      {block.calls.map((call, index) => <CallUnit key={call.id} callId={call.id} call={call} variant="row" cell={{ row: index, col: 0 }} tail={2} meta={<span className="truncate text-ink-2">{call.rawKind} · {call.model ?? "default model"} · {call.thinking} · {call.tools}</span>} />)}
      {block.unreadable.map(item => <p key={item.id} className="flex min-h-7 items-center gap-2 text-sm text-bad">Unreadable call · {item.id} · {item.message} <Button intent="quiet" size="sm" onClick={() => openFilesPath(`calls/${item.id}.json`)}>Raw</Button></p>)}
    </div>;
  }
};
