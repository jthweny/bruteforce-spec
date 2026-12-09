import { useId, useState, type FC } from "react";
import { STAGE_CONTROL_KEYS, type StageControlKey } from "../../../../contracts.ts";
import { formatDate } from "../../lib/format.ts";
import { defaultStageModel } from "../../../../settings.ts";
import { useRunData } from "../../hooks/runData.ts";
import { useBackendModels } from "../../hooks/useBackendModels.ts";
import type { ResumeForm } from "../../hooks/useResumeForm.ts";
import { Button } from "../../ui/Button.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { help, input, label } from "../../ui/styles.ts";

const LABELS: Record<StageControlKey, string> = {
  scan: "Context scan", scout: "Deep scout", memory: "Memory", intent: "Intent", seeds: "Blind seeds", judges: "Judges",
  loopback: "Loopback", research: "Web research", angles: "Angle checks", rounds: "Challenge calls", merge: "Round merges",
  write: "Writing the spec", review: "Fresh review", propose: "Proposal review", build: "Build and conflict repair",
};
const NUMBERS: readonly { flag: string; label: string; when: StageControlKey }[] = [
  { flag: "loopback-top", label: "Loopback top, percent", when: "loopback" },
  { flag: "web-research-calls", label: "Research calls", when: "research" },
  { flag: "web-research-min", label: "Minimum web requests per call", when: "research" },
  { flag: "max-angle-checks", label: "Most angle checks", when: "angles" },
  { flag: "build-agents", label: "Build agents at once", when: "build" },
];

export const ResumeOptions: FC<{ form: ResumeForm }> = ({ form }) => {
  const { detail } = useRunData();
  const plan = detail.resume ?? { values: {}, locked: {}, upcoming: [] };
  const { settingValue: raw, onSettingsChange: set } = form;
  const defaults = {
    model: raw("model") || undefined, finishModel: raw("finish-model") || undefined,
    judgeModel: raw("judge-model") || undefined, reviewModel: raw("review-model") || undefined,
    seedModels: raw("seed-models").split(",").map(model => model.trim()).filter(Boolean),
  };
  const orderedStages = [
    ...STAGE_CONTROL_KEYS.filter(stage => plan.upcoming.includes(stage)),
    ...STAGE_CONTROL_KEYS.filter(stage => !plan.upcoming.includes(stage)),
  ];
  return <div className="space-y-3">
    <Disclosure title="Change remaining stages" aside={`${plan.upcoming.length} editable`} defaultOpen>
      <p className={help()}>Completed stages keep their saved results. Remaining stages appear first and use these models, thinking levels and build commands.</p>
      <div className="mt-3 grid gap-3">{orderedStages.map(stage => {
        const upcoming = plan.upcoming.includes(stage);
        const fallback = defaultStageModel(upcoming ? defaults : detail.state.settings, stage) ?? `Backend default (${detail.summary.backend})`;
        return <StageRow key={stage} stage={stage} upcoming={upcoming} fallback={fallback} locked={plan.locked[`stage-models:${stage}`]} form={form} />;
      })}</div>
    </Disclosure>
    <div className="grid gap-3 md:grid-cols-2">
      {NUMBERS.filter(field => plan.upcoming.includes(field.when)).map(field => <NumberOption key={field.flag} flag={field.flag} label={field.label} raw={raw} set={set} />)}
      <TextOption name="model" label="Default model for remaining stages" raw={raw} set={set} enabled={plan.upcoming.length > 0} />
      <TextOption name="finish-model" label="Default finishing model (write, review, propose, build)" raw={raw} set={set} enabled={plan.upcoming.some(stage => ["write", "propose", "build"].includes(stage))} />
      <TextOption name="seed-models" label="Default seed models (comma-separated)" raw={raw} set={set} enabled={plan.upcoming.some(stage => ["scout", "seeds", "rounds", "loopback"].includes(stage))} />
      <NumberOption flag="parallel" label="Calls at once" raw={raw} set={set} />
    </div>
    {plan.upcoming.includes("build") ? <>
      <TextOption name="verify-cmd" label="Verify command before fast-forward" raw={raw} set={set} enabled />
      <TextOption name="e2e-cmd" label="Optional E2E command" raw={raw} set={set} enabled />
      <p className={help()}>The original repository fast-forwards only when verify and optional E2E pass in the integration worktree.</p>
    </> : null}
    <Button size="sm" onClick={() => {
      for (const name of ["stage-models", "stage-thinking", "stage-parallel"] as const) form.onSettingsChange(name, "");
      if (plan.upcoming.some(stage => ["scout", "seeds", "rounds", "loopback"].includes(stage))) form.clearSettings(["seed-models"]);
      if (plan.upcoming.includes("build")) form.clearSettings(["verify-cmd", "e2e-cmd"]);
    }}>Reset remaining stages to defaults</Button>
    <p className={help()}>Reset clears custom models, thinking, concurrency and verification commands for remaining stages. Numeric budgets and your follow-up stay in this draft.</p>
  </div>;
};

type StageRowProps = { stage: StageControlKey; upcoming: boolean; fallback: string; locked: string | undefined; form: ResumeForm };
const StageRow: FC<StageRowProps> = ({ stage, upcoming, fallback, locked, form }) => {
  const id = `stage-${useId()}`;
  const { detail } = useRunData();
  const catalog = useBackendModels(["omp", "claude", "codex", "openai"].includes(detail.summary.backend) ? detail.summary.backend as "omp" | "claude" | "codex" | "openai" : "omp").catalog?.models ?? [];
  const [provider, setProvider] = useState("");
  const [providerModel, setProviderModel] = useState("");
  const model = form.stageValue("stage-models", stage);
  const models = [...new Set([...catalog.map(item => item.id), ...model.split("|").map(item => item.trim()).filter(Boolean)])];
  return <div className="border-t border-line pt-2 first:border-t-0 first:pt-0">
    <div className="flex items-baseline justify-between gap-2">
      <label htmlFor={id} className={label()}>{LABELS[stage]}</label>
      <span className="text-xs text-ink-2">{upcoming ? "Remaining" : "Locked"}</span>
    </div>
    <p className={help({ class: "mt-0.5" })}>{upcoming ? `On continue: ${model || fallback}` : locked ?? "Saved results are not forked."}</p>
    <div className="mt-1 grid gap-2 md:grid-cols-[minmax(0,1fr)_8rem_8rem_7rem]">
      <input id={id} list={`${id}-models`} value={model} onChange={event => form.onStageChange("stage-models", stage, event.currentTarget.value)} disabled={!upcoming} placeholder={fallback} aria-label={`${LABELS[stage]} models, separated by bars`} className={input({ mono: true })} />
      <datalist id={`${id}-models`}>{models.map(item => <option key={item} value={item} />)}</datalist>
      <select value={model} onChange={event => form.onStageChange("stage-models", stage, event.currentTarget.value)} disabled={!upcoming} aria-label={`Pick ${LABELS[stage]} model from catalog`} className={input()}>
        <option value="">Use default</option>
        {model.includes("|") ? <option value={model}>Multiple model slots</option> : null}
        {models.map(item => <option key={item} value={item}>{item}</option>)}
      </select>
      <select value={form.stageValue("stage-thinking", stage)} onChange={event => form.onStageChange("stage-thinking", stage, event.currentTarget.value)} disabled={!upcoming} aria-label={`${LABELS[stage]} thinking`} className={input()}>
        <option value="">Default thinking</option>
        {["max", "xhigh", "high", "medium", "low"].map(level => <option key={level} value={level}>{level}</option>)}
      </select>
      <input value={form.stageValue("stage-parallel", stage)} onChange={event => form.onStageChange("stage-parallel", stage, event.currentTarget.value)} disabled={!upcoming} inputMode="numeric" aria-label={`${LABELS[stage]} at once`} placeholder="At once" className={input({ mono: true })} />
    </div>
    {upcoming ? <div className="mt-2 flex flex-wrap items-end gap-2">
      <label className="text-xs text-ink-2">Provider route
        <select value={provider} onChange={event => setProvider(event.currentTarget.value)} aria-label={`${LABELS[stage]} provider route`} className="ml-1 rounded-control border border-line-strong bg-surface px-1 text-sm">
          <option value="">Choose provider</option>
          {[...new Set(models.map(item => item.split("/", 1)[0]).filter((item): item is string => Boolean(item)))].map(item => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      {provider ? <input value={providerModel} onChange={event => setProviderModel(event.currentTarget.value)} aria-label={`${LABELS[stage]} provider model subscription`} placeholder="model ID" className={input({ mono: true, class: "max-w-72" })} /> : null}
      {provider ? <Button size="sm" disabled={!providerModel.trim()} onClick={() => form.onStageChange("stage-models", stage, `${provider}/${providerModel.trim()}`)}>Use saved subscription</Button> : null}
    </div> : null}
    {upcoming && model ? <p className="mt-1 text-xs text-ink-2">For multiple slots, separate model IDs with |. Calls use each slot in turn.</p> : null}
  </div>;
};
const NumberOption: FC<{ flag: string; label: string; raw(name: string): string; set(name: string, value: string): void }> = ({ flag, label: text, raw, set }) => {
  const id = `resume-${useId()}-${flag}`;
  return <div><label htmlFor={id} className={label()}>{text}</label><input id={id} value={raw(flag)} onChange={event => set(flag, event.currentTarget.value)} inputMode="numeric" className={input({ mono: true })} /></div>;
};
const TextOption: FC<{ name: string; label: string; raw(name: string): string; set(name: string, value: string): void; enabled: boolean }> = ({ name, label: text, raw, set, enabled }) => {
  const id = `resume-${useId()}-${name}`;
  return <div><label htmlFor={id} className={label()}>{text}</label><input id={id} value={raw(name)} onChange={event => set(name, event.currentTarget.value)} disabled={!enabled} className={input({ mono: true })} /></div>;
};

export const QuotaNotice: FC = () => {
  const { detail } = useRunData();
  const pause = detail.summary.pause;
  const attempt = detail.calls.find(item => item.id === pause?.callId)?.attempts.at(-1);
  if (pause) {
    return <Notice tone="wait" role="alert" className="mt-3 space-y-2">
      <p className="font-medium">Provider quota exhausted. The run is paused safely.</p>
      <p>{pause.message}</p>
      <p className="text-sm">Provider: {pause.provider}{attempt?.backend ? ` on ${attempt.backend}` : ""}{attempt?.model ? `, model ${attempt.model}` : ""}. Call: {pause.callId}.{pause.resetsAt ? ` Reset window: ${formatDate(pause.resetsAt)}.` : " No reset time was supplied."}</p>
      <p className="text-sm">Add credits or choose another provider/model in Change remaining stages, then Continue. Continuing bypasses the old cooldown and retries only unfinished work.</p>
    </Notice>;
  }
  const failedBuildIds = detail.calls.filter(item => item.status === "failed" && item.id.startsWith("build-")).map(item => item.id);
  const unfinishedBuild = detail.summary.status !== "running"
    && Boolean(detail.state.settings.build)
    && !detail.state.written?.effects.includes("build-applied")
    && !detail.state.buildSummary?.rolledBack
    && failedBuildIds.length > 0;
  if (!unfinishedBuild) return null;
  return <Notice tone="wait" className="mt-3 space-y-1">
    <p className="font-medium">Worktree build did not finish ({failedBuildIds.join(", ")} failed).</p>
    <p className="text-sm">Click Steer → Build and conflict repair (or Default finishing model) to switch off an expired or failing model, then click {detail.summary.status === "completed" ? "Retry build" : "Continue"} to retry only the unfinished slices.</p>
  </Notice>;
};
