import { useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { attemptPath, useAttemptText, type AttemptPart } from "../../hooks/useAttemptText.ts";
import { useInspector, type InspectorSection } from "../../hooks/useInspector.ts";
import { useRunFile } from "../../hooks/useRunFile.ts";
import { attemptDuration, formatDate, formatDuration } from "../../lib/format.ts";
import type { AttemptView as Attempt, CallView } from "../../lib/schema.ts";
import { shellQuote } from "../../lib/shell.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { DiffView } from "../../ui/DiffView.tsx";
import { DocumentView } from "../../ui/DocumentView.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { RawText } from "../../ui/RawText.tsx";
import { Tabs } from "../../ui/tabs/Tabs.tsx";
import { ChangesView } from "./ChangesView.tsx";

const SECTIONS = { answer: "Answer", thinking: "Thinking", prompt: "Prompt", command: "Command", diff: "Diff", changes: "Changes" } satisfies Record<InspectorSection, string>;
type AttemptViewProps = { call: CallView; attempt: Attempt; previous: Attempt | undefined };
export const AttemptView: FC<AttemptViewProps> = ({ call, attempt, previous }) => {
  const { running } = useRunData();
  const { request } = useInspector();
  const active = running && call.status === "running" && !attempt.finishedAt;
  const [picked, setPicked] = useState<string | undefined>(request?.id === call.id ? request.section : undefined);
  const canChange = call.kind === "merge" || call.kind === "un-mutate";
  const canDiff = previous !== undefined;
  const answer = useAttemptText(attempt, "output", picked === undefined || picked === "answer");
  const hasAnswer = (answer.status === "live" || answer.status === "final" || answer.status === "loading") && Boolean(answer.text);
  const defaultSection = call.kind === "merge" ? "changes" : hasAnswer || !active ? "answer" : "thinking";
  const section = picked ?? defaultSection;
  const sections: InspectorSection[] = ["answer", "thinking", "prompt", "command"];
  if (canDiff) sections.push("diff");
  if (canChange) sections.push("changes");
  const facts = [
    `Retry pass ${attempt.round} of 3`, attempt.formatRetry && "format retry", attempt.backend && `${attempt.backend} model ${attempt.model ?? "default"}`, `started ${formatDate(attempt.startedAt)}`,
    attempt.exitCode !== undefined && `exit code ${attempt.exitCode}`, attempt.timedOut && "timed out", attempt.thinking,
    attempt.webRequests !== undefined && `${attempt.webRequests} web ${attempt.webRequests === 1 ? "request" : "requests"}`,
    attempt.thinkingTokens !== undefined && `about ${attempt.thinkingTokens.toLocaleString("en-US")} thinking tokens`,
    attempt.outputLimit && "hit the output limit; the retry thinks one level lower",
  ].filter(Boolean).join(" · ");
  return <div className="space-y-2">
    <p className="text-xs text-ink-2">{facts}</p>
    {attempt.error && <Notice tone="bad" role="alert" className="whitespace-pre-wrap break-words font-mono text-sm">{attempt.error}</Notice>}
    <Tabs value={sections.includes(section as InspectorSection) ? section : defaultSection} defaultValue={defaultSection} onValueChange={setPicked}>
      <Tabs.List label="Attempt sections">{sections.map(item => <Tabs.Tab key={item} value={item}>{item === "diff" ? `Diff with attempt ${previous?.n}` : SECTIONS[item]}</Tabs.Tab>)}</Tabs.List>
      <Tabs.Panel value="answer"><AttemptText attempt={attempt} part="output" /></Tabs.Panel>
      <Tabs.Panel value="thinking"><AttemptText attempt={attempt} part="thinking" /></Tabs.Panel>
      <Tabs.Panel value="prompt"><Prompt attempt={attempt} /></Tabs.Panel>
      <Tabs.Panel value="command"><Command attempt={attempt} /></Tabs.Panel>
      {previous && <Tabs.Panel value="diff"><AttemptDiff before={previous} after={attempt} /></Tabs.Panel>}
      {canChange && <Tabs.Panel value="changes"><ChangesView call={call} cite={request?.cite} file={request?.file} /></Tabs.Panel>}
    </Tabs>
  </div>;
};

type AttemptTextProps = { attempt: Attempt; part: AttemptPart };
const AttemptText: FC<AttemptTextProps> = ({ attempt, part }) => {
  const data = useAttemptText(attempt, part);
  const thinking = part === "thinking";
  if (data.status === "live") return <RawText text={data.text} livePath={attemptPath(attempt, part)} />;
  if (data.status === "final") return thinking ? <RawText text={data.text} /> : <DocumentView text={data.text} markdown label="Answer" />;
  if (data.status === "error") return <Notice tone="bad" role="alert">{data.message}</Notice>;
  if (data.status === "loading") return <Notice role="status">Loading {part === "output" ? "answer" : part}.</Notice>;
  return <Notice>{thinking ? "No thinking saved. Some backends do not send it." : "No answer text yet."}</Notice>;
};

type PromptProps = { attempt: Attempt };
const Prompt: FC<PromptProps> = ({ attempt }) => {
  const { files, runId } = useRunData();
  const file = useRunFile(runId, files.get(attempt.promptFile));
  if (file.status === "ready") return <DocumentView text={file.text} label="Prompt" markdown initial="raw" />;
  if (file.status === "error") return <Notice tone="bad" role="alert">{file.message}</Notice>;
  return <Notice role="status">{file.status === "missing" ? "The prompt file is not in the run folder." : "Loading the prompt."}</Notice>;
};

const Command: FC<PromptProps> = ({ attempt }) => {
  if (!attempt.command?.length) return <Notice>No command line was saved for this attempt.</Notice>;
  const text = attempt.command.map(shellQuote).join(" ");
  return <div className="space-y-1"><CopyButton text={text} /><RawText text={text} />{attempt.cwd && <p className="break-all font-mono text-xs text-ink-2">in {attempt.cwd}</p>}</div>;
};

type AttemptDiffProps = { before: Attempt; after: Attempt };
const AttemptDiff: FC<AttemptDiffProps> = ({ before, after }) => {
  const old = useAttemptText(before, "output");
  const next = useAttemptText(after, "output");
  if (old.status === "error" || next.status === "error") return <Notice tone="bad">{old.status === "error" ? old.message : next.status === "error" ? next.message : ""}</Notice>;
  if (old.status === "loading" || next.status === "loading") return <Notice role="status">Loading answers.</Notice>;
  if (old.status === "none" || next.status === "none") return <Notice>One attempt has no answer to compare.</Notice>;
  return <DiffView before={old.text} after={next.text} beforeLabel={`Attempt ${before.n}`} afterLabel={`Attempt ${after.n}`} />;
};
