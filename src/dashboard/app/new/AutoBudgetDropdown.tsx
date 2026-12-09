import { useCallback, useMemo, useState, type ChangeEvent, type FC, type UIEvent } from "react";
import type { AutoSelectProfile, StageControlKey, StrategyPickTarget } from "../../../contracts.ts";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import { planAutoModelSelection, stageLabel, type AutoBudgetPlan } from "../lib/budgetPlanner.ts";
import { cn } from "../lib/cn.ts";
import { isModelExcluded, PROFILE_SHORT_LABELS } from "../lib/modelPrefs.ts";
import type { BackendPricingView, PricedModelItemView } from "../lib/schema.ts";
import { Button } from "../ui/Button.tsx";
import { Notice } from "../ui/Notice.tsx";
import { input, panel, segment, segmentGroup, tag } from "../ui/styles.ts";
import type { StageProps } from "./StageRow.tsx";

const PROFILES: readonly { value: AutoSelectProfile; label: string; hint: string }[] = [
  {
    value: "cheap",
    label: "Cheap / Economy",
    hint: "Every stage uses the cheapest priced model within 30 rank points of the best one available.",
  },
  {
    value: "smart",
    label: "Smart tiering",
    hint: "Judging, critics, merging, writing, review and build get the top-ranked model; seeds and rounds the cheapest within 12 rank points of it; scouts and scans the cheapest within 30.",
  },
  {
    value: "max-quality",
    label: "No budget cap (best models)",
    hint: "Every stage gets the top-ranked model, bought from a provider charging its usual price rather than a deep-discount relay.",
  },
];

const RANKING_NOTE = "Rank (0–100): newest version within each model family first (GPT-6.2 outranks GPT-5.5), then the model's usual price across providers and its reasoning depth. Batch-only listings and turned-off providers or models are never picked.";

type ProviderGroup = {
  provider: string;
  models: PricedModelItemView[];
  pricedCount: number;
  unpricedCount: number;
  offCount: number;
  providerOff: boolean;
};

type BrowserFilter = "all" | "unpriced" | "off";

const MODEL_BATCH_SIZE = 120;

const fmtRate = (n: number | undefined): string => {
  if (n === undefined) return "—";
  if (n === 0) return "$0";
  return n < 0.01 ? `$${n.toFixed(4)}` : n < 1 ? `$${n.toFixed(2).replace(/\.?0+$/, "")}` : `$${n.toFixed(2).replace(/\.00$/, "")}`;
};

/** Effective USD cap passed to the planner: "No budget cap (best models)" ignores any hidden cap string. */
export const effectiveBudgetFor = (profile: AutoSelectProfile, parsedBudget: number | undefined): number | undefined => {
  return profile === "max-quality" ? undefined : parsedBudget;
};

/**
 * "bruteforce-loop selects models for you": ranks every priced model, applies a strategy to all stage
 * pickers, remembers picks you change afterwards, and holds the provider/model browser where you turn
 * providers or models off and set manual prices.
 */
export const AutoBudgetDropdown: FC<StageProps> = ({ setup }) => {
  const { draft, pricingState, modelPrefs, manualStageLocks, applyAutoModels, resetManualStageLocks } = setup;
  const { pricing: rawPricing, probing, rechecking, error, refreshPricing } = pricingState;
  const activeBackend = draft.backend ?? "omp";
  const pricing = rawPricing?.backend === activeBackend ? rawPricing : undefined;
  const exclusions = modelPrefs.prefs?.exclusions;

  const [open, setOpen] = useState(false);
  const [profile, setProfile] = useState<AutoSelectProfile>("smart");
  const [budgetStr, setBudgetStr] = useState("");
  const [appliedNote, setAppliedNote] = useState<string | undefined>(undefined);
  const [showBrowser, setShowBrowser] = useState(false);

  const parsedBudget = useMemo(() => {
    const trimmed = budgetStr.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? num : undefined;
  }, [budgetStr]);
  const effectiveBudget = effectiveBudgetFor(profile, parsedBudget);

  const buildPlan = useCallback((overwriteManual: boolean): AutoBudgetPlan | undefined => {
    if (!pricing || pricing.models.length === 0) return undefined;
    const remembered = modelPrefs.prefs?.strategyPicks[profile];
    return planAutoModelSelection({
      models: pricing.models,
      profile,
      ...(effectiveBudget !== undefined ? { maxBudgetUsd: effectiveBudget } : {}),
      draft,
      manualStageLocks,
      overwriteManual,
      ...(exclusions ? { exclusions } : {}),
      ...(remembered ? { remembered } : {}),
    });
  }, [draft, effectiveBudget, exclusions, manualStageLocks, modelPrefs.prefs?.strategyPicks, pricing, profile]);
  const plan = useMemo(() => buildPlan(false), [buildPlan]);

  const handleApply = useCallback((overwriteManual = false) => {
    const computed = buildPlan(overwriteManual);
    if (!computed) return;
    applyAutoModels(computed, overwriteManual);
    const kept = computed.preservedManualCount > 0
      ? ` Kept your ${computed.preservedManualCount} hand-picked stage ${computed.preservedManualCount === 1 ? "model" : "models"}.`
      : "";
    const remembered = computed.rememberedCount > 0
      ? ` Used ${computed.rememberedCount} ${computed.rememberedCount === 1 ? "pick" : "picks"} you saved for this strategy.`
      : "";
    setAppliedNote(`Applied ${PROFILE_SHORT_LABELS[computed.profile]} (estimated ~$${computed.totalEstimatedUsd.toFixed(2)}).${kept}${remembered} Change any model below to make it this strategy's pick next time.`);
  }, [applyAutoModels, buildPlan]);

  const toggleOpen = useCallback(() => {
    setOpen(current => !current);
  }, []);

  const visibleModels = useMemo(
    () => (pricing?.models ?? []).filter(model => !isModelExcluded(model, exclusions)),
    [exclusions, pricing?.models],
  );
  const visibleProviderCount = useMemo(() => new Set(visibleModels.map(m => m.provider)).size, [visibleModels]);
  const offCount = (exclusions?.providers.length ?? 0) + (exclusions?.models.length ?? 0);
  const manualLockCount = Object.keys(manualStageLocks).length;
  const initialBlocking = probing && (!pricing || pricing.models.length === 0);
  const activeProfileHint = PROFILES.find(item => item.value === profile)?.hint ?? "";
  const diff = pricing?.recheckDiff;
  const totalDiffCount = diff
    ? diff.addedModels.length + diff.removedModels.length + diff.priceChanges.length + diff.newlyPricedModels.length
    : 0;

  return (
    <div className="w-full space-y-2 border-t border-line pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={initialBlocking}
            aria-expanded={open && !initialBlocking}
            aria-controls="auto-budget-dropdown"
            onClick={toggleOpen}
            className={cn(
              "inline-flex h-7 items-center gap-2 rounded-control border px-2.5 text-xs font-medium transition-colors duration-(--dur-press)",
              initialBlocking
                ? "cursor-not-allowed border-line bg-sunken text-ink-3 opacity-70"
                : open
                  ? "border-accent-line bg-accent-soft text-ink"
                  : "border-line-strong bg-surface text-ink hover:bg-sunken",
            )}
          >
            {initialBlocking ? (
              <>
                <span className="size-2 rounded-full bg-accent/60" aria-hidden="true" />
                <span>Loading provider catalog…</span>
              </>
            ) : (
              <>
                <span>bruteforce-loop selects models for you</span>
                <span className={tag({ tone: (pricing?.pricedModelCount ?? 0) > 0 ? "live" : "plain" })}>
                  {pricing?.pricedModelCount ?? 0} / {pricing?.models.length ?? 0} priced
                </span>
                {totalDiffCount > 0 ? (
                  <span className={tag({ tone: "live" })}>
                    {totalDiffCount} {totalDiffCount === 1 ? "diff" : "diffs"}
                  </span>
                ) : null}
                <svg
                  aria-hidden="true"
                  viewBox="0 0 12 12"
                  className={cn("size-3 text-ink-3 transition-transform duration-(--dur-press)", open && "rotate-180")}
                >
                  <path d="M2.5 4.5 6 8l3.5-3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" fill="none" />
                </svg>
              </>
            )}
          </button>

          <Button
            size="sm"
            intent="secondary"
            disabled={rechecking || initialBlocking}
            onClick={() => void refreshPricing()}
            title="Re-scan every configured provider and model in parallel (halving per-provider concurrency on 429) and compute model/cost diffs against the previous check"
          >
            {rechecking ? "Re-checking all providers…" : "Re-check models & diff"}
          </Button>

          <span className="text-xs text-ink-3">
            {initialBlocking
              ? "Reading harness catalog & probing providers in parallel…"
              : `${visibleModels.length} models across ${visibleProviderCount} providers in every model picker${offCount > 0 ? ` · ${offCount} turned off` : ""}${manualLockCount > 0 ? ` · ${manualLockCount} hand-picked ${manualLockCount === 1 ? "stage" : "stages"} protected` : ""}`}
          </span>
        </div>

        {manualLockCount > 0 && !initialBlocking ? (
          <button
            type="button"
            onClick={resetManualStageLocks}
            className="text-xs text-ink-3 underline decoration-line-strong underline-offset-2 hover:text-ink"
          >
            Unlock manual picks ({manualLockCount})
          </button>
        ) : null}
      </div>

      {error ? <Notice tone="bad">{error}</Notice> : null}
      {modelPrefs.error ? <Notice tone="bad">{modelPrefs.error}</Notice> : null}

      {open && !initialBlocking ? (
        <div
          id="auto-budget-dropdown"
          className={panel({ layer: "raised", class: "space-y-3 bg-sunken/30 p-3" })}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-ink-2">Strategy</span>
              <div role="group" aria-label="Auto model selection strategy" className={segmentGroup()}>
                {PROFILES.map(item => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={profile === item.value}
                    onClick={() => setProfile(item.value)}
                    className={segment()}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {profile !== "max-quality" ? (
                <label className="inline-flex items-center gap-1.5 text-xs text-ink-2">
                  <span>Max run budget ($)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={budgetStr}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => setBudgetStr(e.currentTarget.value)}
                    placeholder="no cap"
                    aria-label="Maximum run budget in USD"
                    className={input({ class: "h-6 w-20 px-2 font-mono text-xs tabular-nums" })}
                  />
                </label>
              ) : null}

              <Button
                size="sm"
                intent="secondary"
                disabled={!plan}
                onClick={() => handleApply(false)}
                className="border-accent-line bg-accent-soft font-medium text-ink hover:bg-accent hover:text-on-accent"
              >
                Apply to stages
              </Button>

              {manualLockCount > 0 && plan ? (
                <Button size="sm" intent="quiet" onClick={() => handleApply(true)}>
                  Overwrite manual picks too
                </Button>
              ) : null}
            </div>
          </div>

          <div className="space-y-1 text-xs">
            <p className="text-ink-2">{activeProfileHint}</p>
            <p className="text-ink-3">
              {RANKING_NOTE}
              {plan ? (
                <>
                  {" "}Top now:{" "}
                  <span className="font-medium text-ink">{plan.topModel.label}</span>
                  {" "}via <span className="font-mono">{plan.topModel.provider}</span>
                  {" "}(rank <span className="font-mono tabular-nums">{plan.topModel.capabilityScore}</span>,
                  {" "}{fmtRate(plan.topModel.inputPerMillion)} / {fmtRate(plan.topModel.outputPerMillion)} per 1M).
                </>
              ) : null}
            </p>
          </div>

          {diff ? <CatalogCheck diff={diff} totalDiffCount={totalDiffCount} /> : null}

          {plan ? (
            <PlanSummary plan={plan} parsedBudget={effectiveBudget} />
          ) : (
            <p className="text-xs text-wait">
              No priced models are switched on for this harness — turn a provider back on or set a manual price below.
            </p>
          )}

          <RememberedPicks setup={setup} profile={profile} />

          {appliedNote ? (
            <p role="status" className="text-xs font-medium text-accent">{appliedNote}</p>
          ) : null}

          <div className="border-t border-line pt-2">
            <button
              type="button"
              aria-expanded={showBrowser}
              aria-controls="provider-model-browser"
              onClick={() => setShowBrowser(v => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
            >
              <span>
                Providers &amp; models: turn off or set manual prices ({new Set((pricing?.models ?? []).map(m => m.provider)).size} providers
                {(pricing?.unpricedProviders.length ?? 0) > 0 ? `, ${pricing?.unpricedProviders.length} with unpriced models` : ""}
                {offCount > 0 ? `, ${offCount} turned off` : ""})
              </span>
              <span aria-hidden="true">{showBrowser ? "▴" : "▾"}</span>
            </button>

            {showBrowser && pricing ? <ProviderModelBrowser setup={setup} pricing={pricing} /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
};

type CatalogCheckProps = {
  diff: NonNullable<BackendPricingView["recheckDiff"]>;
  totalDiffCount: number;
};

const CatalogCheck: FC<CatalogCheckProps> = ({ diff, totalDiffCount }) => {
  const [showDetails, setShowDetails] = useState(false);
  const hasDetails = totalDiffCount > 0 || diff.rateLimitedProviders.length > 0;

  return (
    <div className="rounded-control border border-line bg-surface px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-ink-2">
          <span className="font-medium text-ink">Provider &amp; model cost check:</span>
          <span className="font-mono tabular-nums">
            {diff.totalModels} models across {diff.totalProviders} providers
          </span>
          <span>·</span>
          <span className="font-mono tabular-nums text-ink">{diff.pricedModels} priced</span>
          <span>·</span>
          {diff.unpricedModels > 0 ? (
            <span className="font-mono tabular-nums text-wait">{diff.unpricedModels} unpriced relay models</span>
          ) : (
            <span className="text-ink">every model has a calculated cost</span>
          )}
          <span>·</span>
          <span className="font-mono text-[11px] text-ink-3">{diff.durationMs}ms</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {hasDetails ? (
            <button
              type="button"
              aria-expanded={showDetails}
              onClick={() => setShowDetails(v => !v)}
              className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
            >
              {diff.addedModels.length > 0 ? <span className={tag({ tone: "live" })}>+{diff.addedModels.length} added</span> : null}
              {diff.removedModels.length > 0 ? <span className={tag({ tone: "bad" })}>-{diff.removedModels.length} removed</span> : null}
              {diff.priceChanges.length > 0 ? <span className={tag({ tone: "wait" })}>{diff.priceChanges.length} cost changed</span> : null}
              {diff.newlyPricedModels.length > 0 ? <span className={tag({ tone: "live" })}>+{diff.newlyPricedModels.length} newly priced</span> : null}
              {diff.rateLimitedProviders.length > 0 ? (
                <span className={tag({ tone: "wait" })}>{diff.rateLimitedProviders.length} rate-limit halved</span>
              ) : null}
              <span aria-hidden="true">{showDetails ? "▴" : "▾"}</span>
            </button>
          ) : (
            <span className={tag({ tone: "live" })}>
              {diff.previousCheckedAt ? "0 diffs since last check" : "Baseline snapshot saved"}
            </span>
          )}
        </div>
      </div>

      {showDetails && hasDetails ? (
        <div className="mt-2 max-h-40 space-y-1 overflow-y-auto border-t border-line pt-2 font-mono text-[11px]">
          {diff.rateLimitedProviders.map(rl => (
            <div key={`rl:${rl.provider}`} className="text-wait">
              [rate-limit] {rl.provider}: halved parallel model scan {rl.halvings}× ({rl.initialConcurrency} → {rl.settledConcurrency} concurrent)
            </div>
          ))}
          {diff.addedModels.map(m => (
            <div key={`add:${m.id}`} className="text-add-ink">
              + added {m.id} ({fmtRate(m.inputPerMillion)} / {fmtRate(m.outputPerMillion)})
            </div>
          ))}
          {diff.newlyPricedModels.map(m => (
            <div key={`newprice:${m.id}`} className="text-accent">
              $ newly priced {m.id}: {fmtRate(m.inputPerMillion)} / {fmtRate(m.outputPerMillion)}
            </div>
          ))}
          {diff.priceChanges.map(m => (
            <div key={`chg:${m.id}`} className="text-wait">
              ~ cost changed {m.id}: {fmtRate(m.prevInputPerMillion)}/{fmtRate(m.prevOutputPerMillion)} → {fmtRate(m.inputPerMillion)}/{fmtRate(m.outputPerMillion)}
            </div>
          ))}
          {diff.removedModels.map(m => (
            <div key={`rem:${m.id}`} className="text-del-ink">
              - removed {m.id}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

type PlanSummaryProps = {
  plan: AutoBudgetPlan;
  parsedBudget: number | undefined;
};

const PlanSummary: FC<PlanSummaryProps> = ({ plan, parsedBudget }) => {
  return (
    <div className="space-y-2 rounded-control border border-line bg-surface p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-ink">
          Estimated active-stage run cost:{" "}
          <span className="font-mono text-accent">${plan.totalEstimatedUsd.toFixed(2)}</span>
        </span>
        <span className="text-ink-3">
          Only priced models are picked; unpriced relays stay skipped until you give them a manual price.
        </span>
      </div>

      <div className="grid grid-cols-1 gap-1.5 pt-1 sm:grid-cols-3">
        {(["frontier", "balanced", "economy"] as const).map(tier => {
          const sample = plan.allocations.find(item => item.tier === tier && !item.preservedManual && !item.remembered)
            ?? plan.allocations.find(item => item.tier === tier);
          const stagesInTier = plan.allocations.filter(item => item.tier === tier && item.estimatedCalls > 0);
          return (
            <div key={tier} className="min-w-0 rounded-control border border-line bg-sunken/40 px-2.5 py-1.5 text-xs">
              <div className="flex items-center justify-between gap-1">
                <span className="font-medium capitalize text-ink">{tier} stages</span>
                <span className="font-mono text-ink-3">
                  ${stagesInTier.reduce((s, x) => s + x.estimatedUsd, 0).toFixed(2)}
                </span>
              </div>
              <div className="truncate text-ink" title={sample?.modelId}>
                {sample ? sample.modelLabel : "none active"}
              </div>
              <div className="truncate font-mono text-[11px] text-accent">{sample?.modelId ?? ""}</div>
              <div className="truncate text-[11px] text-ink-3">
                {stagesInTier.map(s => s.stageLabel).join(", ") || "Off in current setup"}
              </div>
            </div>
          );
        })}
      </div>

      {!plan.withinBudget && parsedBudget !== undefined ? (
        <p className="text-xs text-wait">
          Minimum estimated cost with your cheapest models is ${plan.totalEstimatedUsd.toFixed(2)} (above the ${parsedBudget.toFixed(2)} cap) — turn off optional stages or lower round counts to reduce it further.
        </p>
      ) : null}
    </div>
  );
};

type RememberedPicksProps = {
  setup: NewSpec;
  profile: AutoSelectProfile;
};

type RememberedEntry = { key: string; target: StrategyPickTarget; slotIndex?: number; label: string; modelId: string };

/** Picks saved for the selected strategy, each removable, with a note explaining how to add one. */
const RememberedPicks: FC<RememberedPicksProps> = ({ setup, profile }) => {
  const { prefs, saveStrategyPick } = setup.modelPrefs;
  const picks = prefs?.strategyPicks[profile];
  const strategy = PROFILE_SHORT_LABELS[profile];

  const entries = useMemo<RememberedEntry[]>(() => {
    if (!picks) return [];
    const list: RememberedEntry[] = [];
    for (const [target, modelId] of Object.entries(picks.stages) as [StrategyPickTarget, string][]) {
      list.push({ key: target, target, label: target === "default" ? "Default model" : stageLabel(target), modelId });
    }
    for (const [stage, slots] of Object.entries(picks.slots) as [StageControlKey, string[]][]) {
      slots.forEach((modelId, slotIndex) => {
        if (modelId) list.push({ key: `${stage}:${slotIndex}`, target: stage, slotIndex, label: `${stageLabel(stage)} · agent ${slotIndex + 1}`, modelId });
      });
    }
    return list;
  }, [picks]);

  const forget = useCallback((entry: RememberedEntry) => {
    void saveStrategyPick({ profile, target: entry.target, ...(entry.slotIndex === undefined ? {} : { slotIndex: entry.slotIndex }) });
  }, [profile, saveStrategyPick]);

  if (!entries.length) {
    return (
      <p className="text-xs text-ink-3">
        After you apply {strategy}, changing any stage or agent model marks it “Supersedes {strategy}” and saves it as this strategy's pick for next time.
      </p>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-ink-3">Your saved picks for {strategy}:</span>
      {entries.map(entry => (
        <span
          key={entry.key}
          title={`Saved when you changed this model after applying ${strategy}; applying ${strategy} again uses it.`}
          className="inline-flex max-w-full items-center gap-1 rounded-chip border border-accent-line bg-accent-soft px-1.5 py-0.5"
        >
          <span className="text-ink">{entry.label}</span>
          <span className="text-ink-3">→</span>
          <span className="truncate font-mono text-[11px] text-ink">{entry.modelId}</span>
          <button
            type="button"
            aria-label={`Forget the saved ${strategy} pick for ${entry.label}`}
            onClick={() => forget(entry)}
            className="text-ink-3 hover:text-ink"
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
};

type ProviderModelBrowserProps = {
  setup: NewSpec;
  pricing: BackendPricingView;
};

/** Every provider and model in the harness catalog: switch providers or single models off, or set manual prices. */
const ProviderModelBrowser: FC<ProviderModelBrowserProps> = ({ setup, pricing }) => {
  const { saveOverride } = setup.pricingState;
  const { prefs, setExcluded, resetExclusions } = setup.modelPrefs;
  const exclusions = prefs?.exclusions;

  const [providerQuery, setProviderQuery] = useState("");
  const [filter, setFilter] = useState<BrowserFilter>("all");
  const [selectedProvider, setSelectedProvider] = useState("");
  const [modelRenderLimit, setModelRenderLimit] = useState(MODEL_BATCH_SIZE);
  const [targetKey, setTargetKey] = useState("");
  const [inputRateStr, setInputRateStr] = useState("");
  const [outputRateStr, setOutputRateStr] = useState("");

  const allGroups = useMemo<ProviderGroup[]>(() => {
    const map = new Map<string, PricedModelItemView[]>();
    for (const model of pricing.models) {
      map.set(model.provider, [...(map.get(model.provider) ?? []), model]);
    }
    const q = providerQuery.trim().toLowerCase();
    const groups: ProviderGroup[] = [];
    for (const [provider, list] of map) {
      const models = !q || provider.toLowerCase().includes(q)
        ? list
        : list.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
      if (!models.length) continue;
      const pricedCount = models.filter(m => m.hasPricing).length;
      groups.push({
        provider,
        models: [...models].sort((a, b) => b.capabilityScore - a.capabilityScore || a.label.localeCompare(b.label)),
        pricedCount,
        unpricedCount: models.length - pricedCount,
        offCount: models.filter(m => exclusions?.models.includes(m.id)).length,
        providerOff: exclusions?.providers.includes(provider) ?? false,
      });
    }
    return groups.sort((a, b) => a.provider.localeCompare(b.provider));
  }, [exclusions, pricing.models, providerQuery]);

  const providerGroups = useMemo(() => {
    if (filter === "unpriced") return allGroups.filter(g => g.unpricedCount > 0);
    if (filter === "off") return allGroups.filter(g => g.providerOff || g.offCount > 0);
    return allGroups;
  }, [allGroups, filter]);

  const activeGroup = providerGroups.find(g => g.provider === selectedProvider) ?? providerGroups[0];
  const visibleActiveModels = activeGroup ? activeGroup.models.slice(0, modelRenderLimit) : [];
  const effectiveTargetKey = targetKey || (activeGroup ? `${activeGroup.provider}:*` : "");
  const overrideEntries = Object.entries(pricing.overrides);
  const offProviders = exclusions?.providers.length ?? 0;
  const offModels = exclusions?.models.length ?? 0;

  const selectTargetForEdit = useCallback((key: string, existingIn?: number, existingOut?: number) => {
    setTargetKey(key);
    const saved = pricing.overrides[key];
    const inp = saved?.inputPerMillion ?? existingIn;
    const outp = saved?.outputPerMillion ?? existingOut;
    setInputRateStr(inp !== undefined ? String(inp) : "");
    setOutputRateStr(outp !== undefined ? String(outp) : "");
  }, [pricing.overrides]);

  const handleSelectProvider = useCallback((group: ProviderGroup) => {
    setSelectedProvider(group.provider);
    setModelRenderLimit(MODEL_BATCH_SIZE);
    const firstUnpriced = group.models.find(m => !m.hasPricing);
    selectTargetForEdit(firstUnpriced ? firstUnpriced.id : `${group.provider}:*`);
  }, [selectTargetForEdit]);

  const handleModelColumnScroll = useCallback((event: UIEvent<HTMLUListElement>) => {
    if (!activeGroup) return;
    const el = event.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200 && modelRenderLimit < activeGroup.models.length) {
      setModelRenderLimit(curr => Math.min(activeGroup.models.length, curr + MODEL_BATCH_SIZE));
    }
  }, [activeGroup, modelRenderLimit]);

  const handleSaveOverride = useCallback(async () => {
    if (!effectiveTargetKey) return;
    const inp = Number(inputRateStr.trim());
    const outp = Number(outputRateStr.trim());
    if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(outp) || outp < 0) return;
    const ok = await saveOverride({ targetKey: effectiveTargetKey, inputPerMillion: inp, outputPerMillion: outp });
    if (ok) {
      setInputRateStr("");
      setOutputRateStr("");
    }
  }, [effectiveTargetKey, inputRateStr, outputRateStr, saveOverride]);

  return (
    <div id="provider-model-browser" className="mt-2 space-y-2.5 rounded-control border border-line bg-surface p-2.5">
      <p className="text-xs text-ink-3">
        Untick a provider or model to turn it off: it disappears from every model picker on this page and auto-select never picks it. Click a row to set a manual price for it.
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <input
          type="search"
          value={providerQuery}
          onChange={(e: ChangeEvent<HTMLInputElement>) => {
            setProviderQuery(e.currentTarget.value);
            setModelRenderLimit(MODEL_BATCH_SIZE);
          }}
          placeholder="Filter providers or model names…"
          aria-label="Filter providers or models"
          className={input({ class: "h-7 min-w-52 flex-1 px-2 text-xs" })}
        />
        <div role="group" aria-label="Provider filter" className={segmentGroup()}>
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")} className={segment()}>
            All providers ({allGroups.length})
          </button>
          <button type="button" aria-pressed={filter === "unpriced"} onClick={() => setFilter("unpriced")} className={segment()}>
            Missing pricing ({allGroups.filter(g => g.unpricedCount > 0).length})
          </button>
          <button type="button" aria-pressed={filter === "off"} onClick={() => setFilter("off")} className={segment()}>
            Turned off ({offProviders + offModels})
          </button>
        </div>
      </div>

      {offProviders + offModels > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-sunken/40 px-2.5 py-1.5 text-xs">
          <span className="text-ink-2">
            Turned off: <span className="font-mono tabular-nums text-ink">{offProviders}</span> {offProviders === 1 ? "provider" : "providers"},
            {" "}<span className="font-mono tabular-nums text-ink">{offModels}</span> {offModels === 1 ? "model" : "models"} — hidden from model pickers and skipped by auto-select.
          </span>
          <button type="button" onClick={() => void resetExclusions()} className="font-medium text-accent hover:underline">
            Turn everything back on
          </button>
        </div>
      ) : null}

      {providerGroups.length > 0 ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
          <ul
            aria-label="Providers"
            className="max-h-64 divide-y divide-line overflow-y-auto rounded-control border border-line bg-sunken/30 sm:col-span-5"
          >
            {providerGroups.map(group => {
              const isSelected = activeGroup?.provider === group.provider;
              return (
                <li key={group.provider} className={cn("flex items-center gap-2 pl-2.5", isSelected && "bg-accent-soft")}>
                  <input
                    type="checkbox"
                    checked={!group.providerOff}
                    onChange={event => void setExcluded("provider", group.provider, !event.currentTarget.checked)}
                    aria-label={`Use models from ${group.provider}`}
                    title={group.providerOff ? `Turn ${group.provider} back on` : `Turn off every ${group.provider} model`}
                    className="size-3.5 shrink-0 accent-accent"
                  />
                  <button
                    type="button"
                    aria-current={isSelected}
                    onClick={() => handleSelectProvider(group)}
                    className={cn(
                      "flex min-w-0 flex-1 items-center justify-between gap-2 py-1.5 pr-2.5 text-left text-xs transition-colors duration-(--dur-press)",
                      isSelected ? "font-medium text-ink" : "text-ink-2 hover:text-ink",
                      group.providerOff && "text-ink-3 line-through decoration-line-strong",
                    )}
                  >
                    <span className="truncate font-mono">{group.provider}</span>
                    <span className="flex shrink-0 items-center gap-1 no-underline">
                      {group.providerOff ? <span className={tag({ tone: "plain" })}>Off</span> : null}
                      {!group.providerOff && group.offCount > 0 ? <span className={tag({ tone: "plain" })}>{group.offCount} off</span> : null}
                      {group.unpricedCount > 0 ? <span className={tag({ tone: "wait" })}>{group.unpricedCount} unpriced</span> : null}
                      {group.pricedCount > 0 ? <span className={tag({ tone: "plain" })}>{group.pricedCount} priced</span> : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          <ul
            aria-label="Models in the selected provider"
            onScroll={handleModelColumnScroll}
            className="max-h-64 divide-y divide-line overflow-y-auto rounded-control border border-line bg-sunken/30 sm:col-span-7"
          >
            {activeGroup ? (
              <>
                <li className={cn("flex items-center", effectiveTargetKey === `${activeGroup.provider}:*` && "bg-accent-soft")}>
                  <button
                    type="button"
                    aria-current={effectiveTargetKey === `${activeGroup.provider}:*`}
                    onClick={() => selectTargetForEdit(`${activeGroup.provider}:*`)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs text-ink-2 transition-colors duration-(--dur-press) hover:text-ink"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-ink">
                        All models in <span className="font-mono">{activeGroup.provider}</span>
                      </div>
                      <div className="truncate font-mono text-[11px] text-ink-3">
                        {activeGroup.provider}:* (manual price for every unpriced model in this provider)
                      </div>
                    </div>
                    <span className={tag({ tone: "plain" })}>Provider default</span>
                  </button>
                </li>

                {visibleActiveModels.map(model => {
                  const selected = effectiveTargetKey === model.id;
                  const modelOff = exclusions?.models.includes(model.id) ?? false;
                  return (
                    <li key={model.id} className={cn("flex items-center gap-2 pl-2.5", selected && "bg-accent-soft")}>
                      <input
                        type="checkbox"
                        checked={!modelOff && !activeGroup.providerOff}
                        disabled={activeGroup.providerOff}
                        onChange={event => void setExcluded("model", model.id, !event.currentTarget.checked)}
                        aria-label={`Use ${model.label}`}
                        title={activeGroup.providerOff ? `${activeGroup.provider} is turned off` : modelOff ? "Turn this model back on" : "Turn this model off"}
                        className="size-3.5 shrink-0 accent-accent disabled:opacity-50"
                      />
                      <button
                        type="button"
                        aria-current={selected}
                        onClick={() => selectTargetForEdit(model.id, model.inputPerMillion, model.outputPerMillion)}
                        className={cn(
                          "flex min-w-0 flex-1 items-center justify-between gap-2 py-1.5 pr-2.5 text-left text-xs transition-colors duration-(--dur-press)",
                          selected ? "font-medium text-ink" : "text-ink-2 hover:text-ink",
                          (modelOff || activeGroup.providerOff) && "text-ink-3",
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className={cn("truncate text-ink", (modelOff || activeGroup.providerOff) && "text-ink-3 line-through decoration-line-strong")}>
                            {model.label}
                          </div>
                          <div className="truncate font-mono text-[11px] text-ink-3">{model.id}</div>
                        </div>
                        <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-3" title="Capability rank (0–100)">
                          {model.capabilityScore}
                        </span>
                        {model.hasPricing && model.inputPerMillion !== undefined && model.outputPerMillion !== undefined ? (
                          <span className={tag({ tone: model.pricingSource === "manual" ? "live" : "plain" })}>
                            {fmtRate(model.inputPerMillion)} / {fmtRate(model.outputPerMillion)}
                          </span>
                        ) : (
                          <span className={tag({ tone: "wait" })}>Unpriced</span>
                        )}
                      </button>
                    </li>
                  );
                })}

                {modelRenderLimit < activeGroup.models.length ? (
                  <li className="px-2.5 py-1.5 text-center font-mono text-[11px] text-ink-3">
                    Showing {visibleActiveModels.length} of {activeGroup.models.length} models — scroll to load more
                  </li>
                ) : null}
              </>
            ) : null}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-ink-3">No providers match this filter.</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-sunken/40 px-2.5 py-2">
        <div className="min-w-0 text-xs">
          <span className="text-ink-3">Manual price for: </span>
          <span className="font-mono font-medium text-accent">{effectiveTargetKey || "none"}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1 text-xs text-ink-2">
            <span>Input $/1M</span>
            <input
              type="text"
              inputMode="decimal"
              value={inputRateStr}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setInputRateStr(e.currentTarget.value)}
              placeholder="1.00"
              aria-label="Manual input price per million tokens"
              className={input({ class: "h-6 w-16 px-1.5 font-mono text-xs tabular-nums" })}
            />
          </label>
          <label className="inline-flex items-center gap-1 text-xs text-ink-2">
            <span>Output $/1M</span>
            <input
              type="text"
              inputMode="decimal"
              value={outputRateStr}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setOutputRateStr(e.currentTarget.value)}
              placeholder="4.00"
              aria-label="Manual output price per million tokens"
              className={input({ class: "h-6 w-16 px-1.5 font-mono text-xs tabular-nums" })}
            />
          </label>
          <Button size="sm" intent="secondary" onClick={() => void handleSaveOverride()}>
            Save manual price
          </Button>
        </div>
      </div>

      {overrideEntries.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-1.5 text-xs">
          <span className="text-ink-3">Saved prices:</span>
          {overrideEntries.map(([key, rate]) => (
            <span key={key} className="inline-flex items-center gap-1 rounded-chip border border-line bg-sunken px-2 py-0.5 font-mono text-[11px]">
              <span>{key}: ${rate.inputPerMillion}/${rate.outputPerMillion}</span>
              <button
                type="button"
                aria-label={`Remove manual pricing for ${key}`}
                onClick={() => void saveOverride({ targetKey: key, clear: true })}
                className="text-ink-3 hover:text-ink"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
};
