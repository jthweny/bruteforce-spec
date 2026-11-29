import type { FC, ReactNode } from "react";
import { autoWidthFor, type NewSpec } from "../../hooks/useNewSpec.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { RawText } from "../../ui/RawText.tsx";
import { help } from "../../ui/styles.ts";

type StepProps = {
  spec: NewSpec;
};

const PREVIEW_CHARS = 400;

export const ReviewStep: FC<StepProps> = ({ spec }) => {
  const { draft, request, command, meta, fields } = spec;
  const idea = request.idea.kind === "path" ? request.idea.path : request.idea.text;
  const backend = meta.backends.find(item => item.name === draft.backend);
  const changed = fields.filter(field => request.settings[field.name] !== undefined);

  return (
    <div className="space-y-3">
      <dl>
        <Row term="Idea">
          {request.idea.kind === "path" ? (
            <span className="font-mono text-sm">{idea}</span>
          ) : (
            <span className="whitespace-pre-wrap">{idea.length > PREVIEW_CHARS ? `${idea.slice(0, PREVIEW_CHARS)}...` : idea}</span>
          )}
        </Row>
        <Row term="Context files">{draft.contextPaths.length ? <span className="font-mono text-sm">{draft.contextPaths.join(", ")}</span> : "None"}</Row>
        {draft.autoScan ? (
          <Row term="Auto-scan">{draft.scanPrompt.trim() ? `On (${draft.scanPrompt.trim()})` : "On when the run starts"}</Row>
        ) : null}
        <Row term="Un-mutate">{draft.unmutate ? "On" : "Off"}</Row>
        <Row term="Time">{request.timeLimitMinutes === undefined ? "No limit" : `${request.timeLimitMinutes} minutes of active time, soft cap`}</Row>
        <Row term="Requests per round">
          {draft.autoWidth ? `${autoWidthFor(draft)}, automatic` : `${request.settings["seeds-per-round"]}, set by you`}, then one merge call
        </Row>
        <Row term="Backend and model">
          <span className="font-mono text-sm">
            {draft.backend ?? "none"}, {draft.model.trim() || backend?.defaultModel || "the backend's default model"}
          </span>
        </Row>
        <Row term="Questions">{draft.ask ? "Pause after the intent step for my answers" : "No pause"}</Row>
        <Row term="Other settings">{changed.length ? <span className="font-mono text-sm">{changed.map(field => `--${field.name}`).join(", ")}</span> : "All defaults"}</Row>
      </dl>
      <div className="space-y-1">
        <div className="flex h-7 items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-ink">Command</h3>
          <CopyButton text={command} />
        </div>
        <RawText text={command} className="max-h-40" />
        <p className={help()}>Run it in {meta.cwd}; the dashboard also passes --out {meta.out}.</p>
      </div>
    </div>
  );
};

type RowProps = {
  term: string;
  children: ReactNode;
};

const Row: FC<RowProps> = ({ term, children }) => {
  return (
    <div className="grid grid-cols-[10rem_1fr] gap-2 border-b border-line py-1.5 text-base">
      <dt className="text-ink-2">{term}</dt>
      <dd className="min-w-0 break-words text-ink">{children}</dd>
    </div>
  );
};
