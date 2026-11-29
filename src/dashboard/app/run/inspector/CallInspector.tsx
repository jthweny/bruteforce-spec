import { useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useClock } from "../../hooks/useClock.ts";
import { useInspector } from "../../hooks/useInspector.ts";
import { callDuration, callState, formatClock, isRetrying, shortCallLabel } from "../../lib/format.ts";
import type { CallView } from "../../lib/schema.ts";
import { Button } from "../../ui/Button.tsx";
import { Drawer } from "../../ui/Drawer.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { segment, segmentGroup } from "../../ui/styles.ts";
import { AttemptView } from "./AttemptView.tsx";

/** Always renders the Drawer: closed, it keeps showing its last call while it slides out. */
export const CallInspector: FC = () => {
  const { detail, running } = useRunData();
  const inspector = useInspector();
  const { selectedId, request } = inspector;
  if (selectedId === undefined) return <Drawer open={false} title={undefined} onClose={inspector.close} />;
  const call = detail.calls.find(item => item.id === selectedId);
  return <Drawer open title={call?.id ?? "Call"} onClose={inspector.close} focusOnOpen={inspector.handOpened} headerExtra={
    <>
      {inspector.liveTarget && <Button size="sm" intent="quiet" onClick={inspector.openLive}>Live: {shortCallLabel(inspector.liveTarget)} ›</Button>}
      <Button size="sm" intent="quiet" title="Previous call ([)" aria-label="Previous call" aria-keyshortcuts="[" disabled={!inspector.prevId} onClick={() => inspector.step(-1)}>‹</Button>
      <Button size="sm" intent="quiet" title="Next call (])" aria-label="Next call" aria-keyshortcuts="]" disabled={!inspector.nextId} onClick={() => inspector.step(1)}>›</Button>
    </>
  }>
    {call ? <CallAttempts key={JSON.stringify([call.id, request?.nonce])} call={call} running={running} /> : <Notice>No call {selectedId} in this run.</Notice>}
  </Drawer>;
};

type CallAttemptsProps = { call: CallView; running: boolean };
const CallAttempts: FC<CallAttemptsProps> = ({ call, running }) => {
  const [picked, setPicked] = useState<number>();
  const selected = picked ?? call.final ?? call.attempts.at(-1)?.n;
  const attempt = call.attempts.find(item => item.n === selected);
  const previous = call.attempts.find(item => item.n === (selected ?? 1) - 1);
  const state = callState(call, { runRunning: running });
  const retrying = running && isRetrying(call);
  return <div className="space-y-2">
    <p className="flex flex-wrap items-center gap-x-2 break-all text-sm text-ink-2">
      <StatusMark state={state} withWord />
      <span>{call.rawKind} · {call.model ?? "default model"} · {call.thinking} · {call.tools}</span>
      {running && call.status === "running" ? <LiveDuration call={call} /> : <span>{formatClock(callDuration(call, Date.parse(call.attempts.at(-1)?.startedAt ?? "") || 0))}</span>}
    </p>
    {call.error && <Notice role="alert" tone="bad" className="break-words">{call.error}</Notice>}
    {(call.attempts.length > 1 || retrying) && <div className={segmentGroup({ class: "max-w-full flex-wrap" })} role="group" aria-label="Attempts">
      {call.attempts.map(item => <button key={item.n} type="button" className={segment()} aria-pressed={selected === item.n} onClick={() => setPicked(item.n)}>
        Attempt {item.n} <StatusMark state={item.error ? "failed" : item.finishedAt ? "done" : running ? "running" : "interrupted"} />
      </button>)}
      {retrying && <span className={segment()}>Attempt {call.attempts.length + 1} waiting</span>}
    </div>}
    {retrying && <Notice role="status" compact>Waiting to retry</Notice>}
    {attempt ? <AttemptView key={attempt.n} call={call} attempt={attempt} previous={previous} /> : <Notice>This call has not started an attempt yet.</Notice>}
  </div>;
};

type LiveDurationProps = { call: CallView };
const LiveDuration: FC<LiveDurationProps> = ({ call }) => {
  const now = useClock();
  return <span>{formatClock(callDuration(call, now))}</span>;
};
