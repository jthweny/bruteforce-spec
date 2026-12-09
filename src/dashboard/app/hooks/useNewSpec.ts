import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StageControlKey, StrategyPickTarget, Thinking } from "../../../contracts.ts";
import type { ScanContextRequest, ScannedFile, StartRunRequest } from "../../api.ts";
import { errorMessage, getJson, postJson } from "../lib/http.ts";
import { NEW_HREF, ROUTE_CHANGE, runHref } from "../lib/route.ts";
import { pathSuggestionsSchema, scanContextResponseSchema, startRunResponseSchema, type BackendModelsView, type MetaView } from "../lib/schema.ts";
import {
  applyTemplate as withTemplate,
  buildRequest,
  clearTemplate as withoutTemplate,
  draftErrors,
  equivalentCommand,
  fieldDomId,
  fieldLabel,
  goalChangeNotice,
  ideaInput,
  ideaProblem,
  initialDraft,
  selectApproval as withApproval,
  selectGoal,
  setStageSwitch,
  templateChangeNotice,
  toggleContextPath,
  withoutInvalidReferences,
  type ApprovalMode,
  type AutoSize,
  type BackendName,
  type Draft,
  type FieldIndex,
  type Fix,
  type StageId,
} from "../lib/setup.ts";
import type { AutoBudgetPlan } from "../lib/budgetPlanner.ts";
import { appliedPickValue, isModelExcluded, type AppliedStrategy } from "../lib/modelPrefs.ts";
import { findTemplate, type RunGoal } from "../lib/templates.ts";
import { useAction } from "./useAction.ts";
import { useBackendModels } from "./useBackendModels.ts";
import { useBackendPricing, type BackendPricingState } from "./useBackendPricing.ts";
import { useModelPrefs, type ModelPrefsState } from "./useModelPrefs.ts";
import { useStoredDraft } from "./useStoredDraft.ts";

export type ScanState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "done"; summary: string; files: readonly ScannedFile[] }
  | { status: "error"; message: string };

export type StartState = { status: "idle" } | { status: "pending" } | { status: "error"; message: string };

export type UploadedFile = { name: string; text: string };

export type NewSpec = {
  meta: MetaView;
  draft: Draft;
  catalog: BackendModelsView | undefined;
  modelsLoading: boolean;
  pricingState: BackendPricingState;
  /** Turned-off providers/models and the picks saved per auto-select strategy. */
  modelPrefs: ModelPrefsState;
  manualStageLocks: Readonly<Partial<Record<StageControlKey, true>>>;
  uploadText: string | undefined;
  fields: FieldIndex;
  errors: Readonly<Record<string, string>>;
  error: string | undefined;
  contextError: string | undefined;
  request: StartRunRequest;
  command: string;
  scan: ScanState;
  start: StartState;
  checking: boolean;
  set: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  setBackend: (backend: BackendName) => void;
  /** Sets the run-wide Default model; after a strategy was applied, a different pick supersedes it. */
  setDefaultModel: (model: string) => void;
  setFlag: (name: string, value: string) => void;
  setStage: (stage: StageId, on: boolean) => void;
  setStageThinking: (control: StageControlKey, level: Thinking | undefined) => void;
  setStageParallel: (control: StageControlKey, value: string) => void;
  setStageSharedModel: (control: StageControlKey, model: string) => void;
  setStagePerAgent: (control: StageControlKey, perAgent: boolean) => void;
  setStageAgentModel: (control: StageControlKey, slotIndex: number, model: string) => void;
  applyAutoModels: (plan: AutoBudgetPlan, overwriteManual?: boolean) => void;
  /** Ticks or unticks "Supersedes <strategy>" beside a picker: keep saves its current model as the strategy's pick. */
  keepStrategyPick: (target: StrategyPickTarget, slotIndex: number | undefined, keep: boolean) => void;
  resetManualStageLocks: () => void;
  apply: (fix: Fix) => void;
  /** Picks a goal card, or unpicks it when it is already picked; ticked templates of the other goal are switched off. */
  toggleGoal: (goal: RunGoal) => void;
  /** Names the template the last goal change switched off and why, until the next goal or template change. */
  goalNotice: string | undefined;
  /** Selects a template by id, or clears the active template while keeping the picked goal when undefined. */
  selectTemplate: (id: string | undefined) => void;
  toggleTemplate: (id: string) => void;
  selectApproval: (mode: ApprovalMode) => void;
  toggleAutoSize: (size: AutoSize) => void;
  setUpload: (file: UploadedFile | undefined) => void;
  addContext: (path: string) => Promise<boolean>;
  removeContext: (path: string) => void;
  /** Ticks or unticks a finished run's research report under Use research: it rides along as a context file. */
  toggleResearch: (reportPath: string) => void;
  runScan: () => Promise<void>;
  launch: () => Promise<void>;
};
const STORAGE_KEY = "bruteforce-spec-setup-v9";
const DRAFT_STORAGE = { storage: "session", forStorage: withoutInvalidReferences } as const;

const pathProblem = async (rawPath: string, cwd: string): Promise<string | undefined> => {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return `Enter a file path relative to ${cwd}.`;
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  try {
    const result = await getJson(`/api/paths?prefix=${encodeURIComponent(normalized)}`, pathSuggestionsSchema);
    const exact = result.entries.find(item => item.path === normalized);
    if (!exact) {
      return `No such file in ${cwd}: ${trimmed}`;
    }
    return exact.dir ? `${trimmed} is a folder; pick a file inside it.` : undefined;
  } catch (caught) {
    return errorMessage(caught);
  }
};

const focusField = (id: string): void => {
  document.getElementById(id)?.focus();
};

/** Applies an auto-selected model plan to a draft while preserving manually locked stages (including per-agent picks). */
export const applyAutoModelsToDraft = (
  current: Draft,
  plan: AutoBudgetPlan,
  overwriteManual = false,
): Draft => {
  const nextShared: Partial<Record<StageControlKey, string>> = { ...current.stageSharedModel };
  const nextPerAgent: Partial<Record<StageControlKey, boolean>> = { ...current.stagePerAgent };
  const nextAgentModels: Partial<Record<StageControlKey, readonly string[]>> = { ...current.stageAgentModels };
  const applied: AppliedStrategy = { profile: plan.profile, stages: { default: plan.defaultModelId }, slots: {} };
  for (const item of plan.allocations) {
    if (item.preservedManual && !overwriteManual) continue;
    nextShared[item.stage] = item.modelId;
    applied.stages[item.stage] = item.modelId;
    nextPerAgent[item.stage] = Boolean(item.slotModelIds);
    if (item.slotModelIds) {
      nextAgentModels[item.stage] = item.slotModelIds;
      applied.slots[item.stage] = item.slotModelIds;
    } else {
      delete nextAgentModels[item.stage];
    }
  }
  return {
    ...current,
    model: plan.defaultModelId,
    stageSharedModel: nextShared,
    stagePerAgent: nextPerAgent,
    stageAgentModels: nextAgentModels,
    appliedStrategy: applied,
  };
};

/** State and actions for the unified New spec setup page. */
export const useNewSpec = (meta: MetaView, requestedTemplate?: string): NewSpec => {
  const initial = useMemo(() => initialDraft(meta, requestedTemplate), [meta, requestedTemplate]);
  const [stored, setStored, clearStored] = useStoredDraft<Draft>(STORAGE_KEY, initial, DRAFT_STORAGE);
  /** One-off template prompt edit lives in component memory only — never persisted to templates or sessionStorage. */
  const [templatePromptOverride, setTemplatePromptOverride] = useState<string | undefined>(undefined);
  const draft = useMemo<Draft>(() => {
    const merged = { ...initial, ...stored };
    const canonicalPrompt = findTemplate(merged.templateId)?.changes.prompt ?? "";
    return {
      ...merged,
      templatePrompt: merged.templateId ? (templatePromptOverride ?? canonicalPrompt) : "",
    };
  }, [initial, stored, templatePromptOverride]);
  const { catalog: baseCatalog, loading: modelsLoading } = useBackendModels(draft.backend);
  const pricingState = useBackendPricing(draft.backend);
  const modelPrefs = useModelPrefs(draft.backend);
  const mergedCatalog = useMemo<BackendModelsView | undefined>(() => {
    const pricedList = pricingState.pricing?.backend === (draft.backend ?? "omp")
      ? pricingState.pricing.models
      : undefined;
    if (!baseCatalog && !pricedList) return undefined;
    if (!pricedList || pricedList.length === 0) return baseCatalog;

    const pricedById = new Map(pricedList.map(m => [m.id, m] as const));
    const mergedModels = (baseCatalog?.models ?? []).map(item => {
      const p = pricedById.get(item.id);
      if (!p) return item;
      pricedById.delete(item.id);
      return {
        ...item,
        ...(item.provider ? {} : { provider: p.provider }),
        ...(item.detail ? {} : p.detail ? { detail: p.detail } : {}),
        hasPricing: p.hasPricing,
        ...(p.inputPerMillion !== undefined ? { inputPerMillion: p.inputPerMillion } : {}),
        ...(p.outputPerMillion !== undefined ? { outputPerMillion: p.outputPerMillion } : {}),
      };
    });

    for (const extra of pricedById.values()) {
      const shortId = extra.id.includes("/") ? extra.id.slice(extra.id.indexOf("/") + 1) : undefined;
      mergedModels.push({
        id: extra.id,
        label: extra.label,
        provider: extra.provider,
        ...(shortId && shortId !== extra.label ? { aliases: [shortId] } : {}),
        ...(extra.detail ? { detail: extra.detail } : {}),
        ...(extra.thinking ? { thinking: [...extra.thinking] } : {}),
        hasPricing: extra.hasPricing,
        ...(extra.inputPerMillion !== undefined ? { inputPerMillion: extra.inputPerMillion } : {}),
        ...(extra.outputPerMillion !== undefined ? { outputPerMillion: extra.outputPerMillion } : {}),
      });
    }

    return {
      backend: baseCatalog?.backend ?? (draft.backend ?? "omp"),
      ...(baseCatalog?.defaultModel ? { defaultModel: baseCatalog.defaultModel } : {}),
      runnerNote: baseCatalog?.runnerNote ?? "",
      models: mergedModels,
    };
  }, [baseCatalog, draft.backend, pricingState.pricing]);
  const exclusions = modelPrefs.prefs?.exclusions;
  /** Turned-off providers and models are hidden from every model picker on the page. */
  const catalog = useMemo<BackendModelsView | undefined>(() => {
    if (!mergedCatalog || !exclusions || (!exclusions.providers.length && !exclusions.models.length)) {
      return mergedCatalog;
    }
    return { ...mergedCatalog, models: mergedCatalog.models.filter(item => !isModelExcluded(item, exclusions)) };
  }, [exclusions, mergedCatalog]);
  const [manualStageLocks, setManualStageLocks] = useState<Readonly<Partial<Record<StageControlKey, true>>>>({});
  const [uploadText, setUploadText] = useState<string | undefined>(undefined);
  const [scan, setScan] = useState<ScanState>({ status: "idle" });
  const [error, setError] = useState<string | undefined>(undefined);
  const [contextError, setContextError] = useState<string | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [goalNotice, setGoalNotice] = useState<string | undefined>(undefined);
  const busy = useRef(false);
  const appliedUrlTemplate = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!requestedTemplate) {
      appliedUrlTemplate.current = undefined;
      return;
    }
    if (appliedUrlTemplate.current === requestedTemplate) {
      return;
    }
    appliedUrlTemplate.current = requestedTemplate;
    setTemplatePromptOverride(undefined);
    setStored(current => withTemplate({ ...initial, ...current }, requestedTemplate));
    if (location.hash !== NEW_HREF) {
      history.replaceState(history.state, "", NEW_HREF);
      window.dispatchEvent(new Event(ROUTE_CHANGE));
    }
  }, [initial, requestedTemplate, setStored]);

  const backendDefaultModel = useMemo(() => {
    return catalog?.defaultModel ?? meta.backends.find(item => item.name === draft.backend)?.defaultModel;
  }, [catalog?.defaultModel, draft.backend, meta.backends]);

  const fields = useMemo<FieldIndex>(() => new Map(meta.settings.map(field => [field.name, field] as const)), [meta.settings]);
  const errors = useMemo(() => draftErrors(draft, fields, backendDefaultModel), [backendDefaultModel, draft, fields]);
  const request = useMemo(() => buildRequest(draft, uploadText, fields, backendDefaultModel), [backendDefaultModel, draft, fields, uploadText]);
  const command = useMemo(() => equivalentCommand(request), [request]);

  const change = useCallback((next: (current: Draft) => Draft) => {
    setError(undefined);
    setStored(current => next({ ...initial, ...current }));
  }, [initial, setStored]);

  const set = useCallback(<K extends keyof Draft>(key: K, value: Draft[K]) => {
    if (key === "templatePrompt") {
      setError(undefined);
      const nextText = String(value);
      const canonical = findTemplate(draft.templateId)?.changes.prompt;
      setTemplatePromptOverride(nextText === canonical ? undefined : nextText);
      return;
    }
    change(current => ({ ...current, [key]: value }));
  }, [change, draft.templateId]);

  const setBackend = useCallback((backend: BackendName) => {
    setManualStageLocks({});
    change(current => (
      current.backend === backend
        ? current
        : { ...current, backend, model: "", stageSharedModel: {}, stageAgentModels: {}, appliedStrategy: undefined }
    ));
  }, [change]);

  const setFlag = useCallback((name: string, value: string) => {
    change(current => ({ ...current, flags: { ...current.flags, [name]: value } }));
  }, [change]);

  const setStage = useCallback((stage: StageId, on: boolean) => {
    change(current => setStageSwitch(stage, current, on));
  }, [change]);

  const setStageThinking = useCallback((control: StageControlKey, level: Thinking | undefined) => {
    change(current => {
      const next = { ...current.stageThinking };
      if (level === undefined) {
        delete next[control];
      } else {
        next[control] = level;
      }
      return { ...current, stageThinking: next };
    });
  }, [change]);

  const setStageParallel = useCallback((control: StageControlKey, value: string) => {
    change(current => ({ ...current, stageParallel: { ...current.stageParallel, [control]: value } }));
  }, [change]);

  const { prefs: modelPrefsData, saveStrategyPick } = modelPrefs;

  /** A model picked after applying a strategy becomes that strategy's saved pick; clearing the picker forgets it. */
  const rememberSupersede = useCallback((target: StrategyPickTarget, slotIndex: number | undefined, model: string) => {
    const applied = draft.appliedStrategy;
    const appliedValue = appliedPickValue(applied, target, slotIndex);
    if (!applied || appliedValue === undefined || model === appliedValue) {
      return;
    }
    const slot = slotIndex === undefined ? {} : { slotIndex };
    if (model.trim()) {
      void saveStrategyPick({ profile: applied.profile, target, ...slot, modelId: model });
      return;
    }
    const remembered = modelPrefsData?.strategyPicks[applied.profile];
    const saved = slotIndex === undefined ? remembered?.stages[target] : remembered?.slots[target as StageControlKey]?.[slotIndex];
    if (saved) {
      void saveStrategyPick({ profile: applied.profile, target, ...slot });
    }
  }, [draft.appliedStrategy, modelPrefsData?.strategyPicks, saveStrategyPick]);

  const keepStrategyPick = useCallback((target: StrategyPickTarget, slotIndex: number | undefined, keep: boolean) => {
    const applied = draft.appliedStrategy;
    if (!applied) {
      return;
    }
    const current = target === "default"
      ? draft.model
      : slotIndex === undefined
        ? draft.stageSharedModel[target] ?? ""
        : draft.stageAgentModels[target]?.[slotIndex] ?? "";
    void saveStrategyPick({
      profile: applied.profile,
      target,
      ...(slotIndex === undefined ? {} : { slotIndex }),
      ...(keep && current.trim() ? { modelId: current } : {}),
    });
  }, [draft.appliedStrategy, draft.model, draft.stageAgentModels, draft.stageSharedModel, saveStrategyPick]);

  const setDefaultModel = useCallback((model: string) => {
    change(current => ({ ...current, model }));
    rememberSupersede("default", undefined, model);
  }, [change, rememberSupersede]);

  const setStageSharedModel = useCallback((control: StageControlKey, model: string) => {
    setManualStageLocks(prev => {
      const hasPerAgentPick = Boolean(draft.stagePerAgent[control] && draft.stageAgentModels[control]?.some(id => id.trim()));
      if (model.trim() || hasPerAgentPick) {
        return prev[control] ? prev : { ...prev, [control]: true };
      }
      if (!prev[control]) return prev;
      const next = { ...prev };
      delete next[control];
      return next;
    });
    change(current => ({ ...current, stageSharedModel: { ...current.stageSharedModel, [control]: model } }));
    rememberSupersede(control, undefined, model);
  }, [change, draft.stageAgentModels, draft.stagePerAgent, rememberSupersede]);

  const setStagePerAgent = useCallback((control: StageControlKey, perAgent: boolean) => {
    setManualStageLocks(prev => {
      const hasShared = Boolean(draft.stageSharedModel[control]?.trim());
      const hasSlots = Boolean(perAgent && draft.stageAgentModels[control]?.some(id => id.trim()));
      if (hasShared || hasSlots) {
        return prev[control] ? prev : { ...prev, [control]: true };
      }
      if (!prev[control]) return prev;
      const next = { ...prev };
      delete next[control];
      return next;
    });
    change(current => ({ ...current, stagePerAgent: { ...current.stagePerAgent, [control]: perAgent } }));
  }, [change, draft.stageAgentModels, draft.stageSharedModel]);

  const setStageAgentModel = useCallback((control: StageControlKey, slotIndex: number, model: string) => {
    setManualStageLocks(prev => {
      const existing = [...(draft.stageAgentModels[control] ?? [])];
      while (existing.length <= slotIndex) {
        existing.push("");
      }
      existing[slotIndex] = model;
      const hasShared = Boolean(draft.stageSharedModel[control]?.trim());
      const hasSlots = existing.some(id => id.trim().length > 0);
      if (hasShared || hasSlots) {
        return prev[control] ? prev : { ...prev, [control]: true };
      }
      if (!prev[control]) return prev;
      const next = { ...prev };
      delete next[control];
      return next;
    });
    change(current => {
      const existing = [...(current.stageAgentModels[control] ?? [])];
      while (existing.length <= slotIndex) {
        existing.push("");
      }
      existing[slotIndex] = model;
      return { ...current, stageAgentModels: { ...current.stageAgentModels, [control]: existing } };
    });
    rememberSupersede(control, slotIndex, model);
  }, [change, draft.stageAgentModels, draft.stageSharedModel, rememberSupersede]);

  const applyAutoModels = useCallback((plan: AutoBudgetPlan, overwriteManual = false) => {
    if (overwriteManual) {
      setManualStageLocks({});
    }
    change(current => applyAutoModelsToDraft(current, plan, overwriteManual));
  }, [change]);

  const resetManualStageLocks = useCallback(() => {
    setManualStageLocks({});
  }, []);

  const apply = useCallback((fix: Fix) => {
    change(fix.apply);
  }, [change]);

  const toggleGoal = useCallback((goal: RunGoal) => {
    const next = draft.goal === goal ? undefined : goal;
    setGoalNotice(goalChangeNotice(draft, next));
    if (findTemplate(draft.templateId)?.goal !== next) {
      setTemplatePromptOverride(undefined);
    }
    change(current => selectGoal(current, next));
  }, [change, draft]);

  const selectTemplate = useCallback((id: string | undefined) => {
    if (!id && !draft.templateId) {
      return;
    }
    setGoalNotice(templateChangeNotice(draft, id));
    setTemplatePromptOverride(undefined);
    change(current => (id ? withTemplate(current, id) : withoutTemplate(current)));
  }, [change, draft]);

  const toggleTemplate = useCallback((id: string) => {
    selectTemplate(draft.templateId === id ? undefined : id);
  }, [draft.templateId, selectTemplate]);

  const selectApproval = useCallback((approval: ApprovalMode) => {
    change(current => withApproval({ ...current, ...(templatePromptOverride !== undefined ? { templatePrompt: templatePromptOverride } : {}) }, approval));
  }, [change, templatePromptOverride]);

  const toggleAutoSize = useCallback((size: AutoSize) => {
    change(current => {
      const sizes = current.autoSizes.includes(size) ? current.autoSizes.filter(item => item !== size) : [...current.autoSizes, size];
      return sizes.length ? { ...current, autoSizes: sizes } : current;
    });
  }, [change]);

  const setUpload = useCallback((file: UploadedFile | undefined) => {
    setUploadText(file?.text);
    change(current => ({ ...current, uploadName: file?.name }));
  }, [change]);

  const addContext = useCallback(async (raw: string): Promise<boolean> => {
    const path = raw.trim();
    if (!path) {
      return false;
    }
    setChecking(true);
    const problem = await pathProblem(path, meta.cwd);
    setChecking(false);
    setContextError(problem);
    if (problem) {
      return false;
    }
    change(current => (current.contextPaths.includes(path) ? current : { ...current, contextPaths: [...current.contextPaths, path] }));
    return true;
  }, [change, meta.cwd]);

  const removeContext = useCallback((path: string) => {
    change(current => ({ ...current, contextPaths: current.contextPaths.filter(item => item !== path) }));
  }, [change]);

  const toggleResearch = useCallback((reportPath: string) => {
    change(current => toggleContextPath(current, reportPath));
  }, [change]);

  const runScan = useCallback(async () => {
    if (busy.current) {
      return;
    }
    if (ideaProblem(draft, uploadText)) {
      setScan({ status: "error", message: "Write the prompt in the Prompt box above first: the scanner looks for files that matter to it." });
      return;
    }
    busy.current = true;
    setScan({ status: "pending" });
    try {
      const scanRequest: ScanContextRequest = {
        idea: ideaInput(draft, uploadText),
        ...(draft.scanPrompt.trim() ? { prompt: draft.scanPrompt.trim() } : {}),
        ...(draft.backend ? { backend: draft.backend } : {}),
        ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
        ...(draft.contextPaths.length ? { existing: [...draft.contextPaths] } : {}),
      };
      const response = await postJson("/api/scan-context", scanRequest, scanContextResponseSchema);
      setScan({ status: "done", summary: response.summary, files: response.files });
      const found = response.files.map(file => file.path);
      if (found.length) {
        change(current => ({ ...current, contextPaths: [...new Set([...current.contextPaths, ...found])] }));
      }
    } catch (caught) {
      setScan({ status: "error", message: errorMessage(caught) });
    } finally {
      busy.current = false;
    }
  }, [change, draft, uploadText]);

  const startAction = useAction(async (toStart: StartRunRequest) => {
    const response = await postJson("/api/runs", toStart, startRunResponseSchema);
    clearStored();
    location.hash = runHref(response.run);
    return response.run;
  }, { until: "route" });

  const launch = useCallback(async () => {
    if (busy.current || startAction.pending) {
      return;
    }
    busy.current = true;
    setChecking(true);
    try {
      const problem = ideaProblem(draft, uploadText) ?? (draft.ideaSource === "path" ? await pathProblem(draft.ideaPath, meta.cwd) : undefined);
      if (problem) {
        setError(problem);
        focusField(fieldDomId("idea"));
        return;
      }
      const invalid = Object.keys(errors)[0];
      if (invalid !== undefined) {
        setError(`${fieldLabel(invalid, draft)}: ${errors[invalid] ?? ""}`);
        focusField(fieldDomId(invalid));
        return;
      }
      setError(undefined);
      startAction.run(request);
    } finally {
      setChecking(false);
      busy.current = false;
    }
  }, [draft, errors, meta.cwd, request, startAction, uploadText]);

  const start: StartState = startAction.pending
    ? { status: "pending" }
    : startAction.state.status === "error"
      ? { status: "error", message: startAction.state.message }
      : { status: "idle" };

  return {
    meta,
    draft,
    catalog,
    modelsLoading,
    pricingState,
    modelPrefs,
    manualStageLocks,
    uploadText,
    fields,
    errors,
    error,
    contextError,
    request,
    command,
    scan,
    start,
    checking,
    set,
    setBackend,
    setDefaultModel,
    setFlag,
    setStage,
    setStageThinking,
    setStageParallel,
    setStageSharedModel,
    setStagePerAgent,
    setStageAgentModel,
    applyAutoModels,
    keepStrategyPick,
    resetManualStageLocks,
    apply,
    toggleGoal,
    goalNotice,
    selectTemplate,
    toggleTemplate,
    selectApproval,
    toggleAutoSize,
    setUpload,
    addContext,
    removeContext,
    toggleResearch,
    runScan,
    launch,
  };
};
