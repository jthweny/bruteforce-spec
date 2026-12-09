import { useCallback, useMemo, useRef, useState, type ChangeEvent, type FC } from "react";
import type { Thinking } from "../../../contracts.ts";
import { useOutsideDismiss } from "../hooks/useOutsideDismiss.ts";
import { cn } from "../lib/cn.ts";
import { describeModel } from "../lib/modelFilter.ts";
import { fieldDomId, hasMimicGuide, otherFields, stageStatus, webSearchEnabled, type BackendName } from "../lib/setup.ts";
import { input, panel, segment, segmentGroup } from "../ui/styles.ts";
import { AutoBudgetDropdown } from "./AutoBudgetDropdown.tsx";
import { FlagField } from "./FlagField.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import type { StageProps } from "./StageRow.tsx";
import { StrategyPickToggle } from "./StrategyPickToggle.tsx";
import { ThinkingToggle } from "./ThinkingToggle.tsx";

/**
 * First section on the page: choosing the harness comes first because it decides how calls execute
 * in isolation and populates the searchable model catalog in every picker below.
 */
export const HarnessSection: FC<StageProps> = ({ setup }) => {
  const { meta, draft, catalog, modelsLoading, fields, errors, set, setBackend, setDefaultModel } = setup;
  const extra = useMemo(() => otherFields(fields), [fields]);
  const backendInfo = meta.backends.find(item => item.name === draft.backend);
  const defaultModelId = catalog?.defaultModel ?? backendInfo?.defaultModel;
  const inheritedDisplay = describeModel(defaultModelId, catalog?.models ?? [], "harness default");

  const onThinking = useCallback((level: Thinking | undefined) => {
    set("thinking", level ?? "");
  }, [set]);

  const onMinutes = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("minutes", event.currentTarget.value);
  }, [set]);

  const onBell = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("bell", event.currentTarget.checked);
  }, [set]);

  return (
    <section aria-labelledby="setup-harness-heading" className={panel({ layer: "surface", class: "space-y-2 p-3" })}>
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <h2 id="setup-harness-heading" className="text-sm font-medium text-ink">Harness and defaults</h2>
          <HarnessPicker meta={meta} active={draft.backend} error={errors.backend} onSelect={setBackend} />
        </div>
        <p className="text-xs text-ink-3">
          {catalog?.runnerNote ?? "Pick the CLI or endpoint that runs isolated model calls; every model dropdown below updates to match."}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line pt-2">
        <ModelPicker
          label="Default model"
          value={draft.model}
          onChange={setDefaultModel}
          models={catalog?.models ?? []}
          loading={modelsLoading}
          inheritedLabel={defaultModelId ? `Harness default (${inheritedDisplay.primary})` : "Harness default"}
        />

        <StrategyPickToggle setup={setup} target="default" value={draft.model} subject="the Default model" />

        <ThinkingToggle
          label="Default thinking"
          value={draft.thinking}
          defaultLabel="auto (max)"
          defaultHint="Probes the highest thinking level each model supports (max → xhigh → high); Scout and Web research default to low unless raised below."
          onChange={onThinking}
        />

        <FlagField setup={setup} name="parallel" width="xs" />

        <label
          htmlFor={fieldDomId("minutes")}
          title={errors.minutes ?? "Soft active-time cap: no new round starts once finishing would pass it, and spec.md is always written (--time-limit)"}
          className="flex items-center gap-1.5 text-sm text-ink-2"
        >
          <span>Time limit</span>
          <input
            id={fieldDomId("minutes")}
            value={draft.minutes}
            onChange={onMinutes}
            placeholder="none"
            inputMode="numeric"
            aria-invalid={errors.minutes !== undefined}
            className={input({ mono: true, invalid: errors.minutes !== undefined, class: "h-6 w-14 px-1.5" })}
          />
          <span>min</span>
        </label>

        <FlagField setup={setup} name="max-calls" width="sm" />
        <FlagField setup={setup} name="call-timeout" width="sm" />
        <FlagField setup={setup} name="max-prompt-chars" width="sm" />

        <WebSearchSwitch setup={setup} />

        <label title="Rings the terminal bell when the run pauses for your answers or finishes (off: --no-bell)" className="flex items-center gap-1.5 text-sm text-ink-2">
          <input type="checkbox" checked={draft.bell} onChange={onBell} className="size-3.5 shrink-0 accent-accent" />
          Terminal bell
        </label>

        {extra.map(field => (
          <FlagField key={field.name} setup={setup} name={field.name} width="md" />
        ))}
      </div>

      <AutoBudgetDropdown setup={setup} />
    </section>
  );
};

/**
 * Whether the run's agents may search the web and fetch pages. A signed-in walkthrough or a preset that locks
 * Web research off switches it off for the run, and a goal that answers its questions on the web (Research only)
 * keeps it on; the box names who decided.
 */
const WebSearchSwitch: FC<StageProps> = ({ setup }) => {
  const { draft, set } = setup;
  const walkthrough = hasMimicGuide(draft);
  const research = stageStatus("research", draft);
  const held = research.state === "on" ? research.heldBy : undefined;
  const locked = research.state === "locked" ? research : undefined;
  const onSearch = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("webSearch", event.currentTarget.checked);
  }, [set]);
  const title = walkthrough
    ? "Remove the walkthrough to allow agent web search and page fetches."
    : locked?.reason ?? held?.reason ?? "Turn off web search and fetch tools for planning agents (--no-search).";

  return (
    <label title={title} className={cn("flex items-center gap-1.5 text-sm text-ink-2", (held || locked) && "cursor-not-allowed")}>
      <input
        type="checkbox"
        checked={webSearchEnabled(draft)}
        disabled={walkthrough || held !== undefined || locked !== undefined}
        onChange={onSearch}
        className="size-3.5 shrink-0 accent-accent"
      />
      {walkthrough ? "Web search off for this walkthrough" : "Allow web search"}
      {held ? <span className="text-xs text-ink-3">kept on by {held.by}</span> : !walkthrough && locked ? <span className="text-xs text-ink-3">off for {locked.by}</span> : null}
    </label>
  );
};

type HarnessPickerProps = {
  meta: StageProps["setup"]["meta"];
  active: BackendName | undefined;
  error: string | undefined;
  onSelect: (backend: BackendName) => void;
};

/**
 * Compact harness choice: one pill naming the active harness ("▸ omp"); clicking it expands every
 * harness to its right along the same row, and picking one (or Escape / clicking away) folds it back.
 */
const HarnessPicker: FC<HarnessPickerProps> = ({ meta, active, error, onSelect }) => {
  const [expanded, setExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const collapse = useCallback(() => {
    setExpanded(false);
  }, []);
  const toggle = useCallback(() => {
    setExpanded(current => !current);
  }, []);
  const choose = useCallback((name: BackendName) => {
    onSelect(name);
    setExpanded(false);
  }, [onSelect]);
  useOutsideDismiss(rootRef, expanded, collapse);

  return (
    <div ref={rootRef} className="inline-flex flex-wrap items-center gap-1.5">
      <button
        id={fieldDomId("backend")}
        type="button"
        aria-expanded={expanded}
        aria-controls="setup-harness-options"
        onClick={toggle}
        title={error ?? (expanded ? "Fold the harness choices" : `Running on ${active ?? "no harness"}; click to see every harness`)}
        className={cn(
          "inline-flex h-6 items-center gap-1 rounded-control border px-2 text-xs transition-colors duration-(--dur-press)",
          error
            ? "border-bad text-bad"
            : expanded
              ? "border-accent-line bg-accent-soft text-ink"
              : "border-line-strong bg-surface text-ink hover:bg-sunken",
        )}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 10 10"
          className={cn("size-2.5 shrink-0 text-ink-3 transition-transform duration-(--dur-press)", expanded && "rotate-90")}
        >
          <path d="M3.5 2 6.5 5 3.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </svg>
        <span className="font-mono font-medium">{active ?? "pick a harness"}</span>
      </button>
      {expanded ? (
        <div id="setup-harness-options" role="group" aria-label="Harness" className={segmentGroup({ class: "animate-reveal-x" })}>
          {meta.backends.map(backend => (
            <HarnessPill
              key={backend.name}
              name={backend.name}
              available={backend.available}
              defaultModel={backend.defaultModel}
              pressed={active === backend.name}
              onSelect={choose}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
};

type HarnessPillProps = {
  name: BackendName;
  available: boolean;
  defaultModel: string | undefined;
  pressed: boolean;
  onSelect: (name: BackendName) => void;
};

const HarnessPill: FC<HarnessPillProps> = ({ name, available, defaultModel, pressed, onSelect }) => {
  const handleClick = useCallback(() => {
    onSelect(name);
  }, [name, onSelect]);
  const title = available
    ? `${name}${defaultModel ? ` (default model: ${defaultModel})` : ""}`
    : `${name} is not installed or configured on PATH`;
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={handleClick}
      title={title}
      className={segment({ class: cn(!available && "text-ink-3") })}
    >
      {name}
    </button>
  );
};
