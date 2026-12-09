import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelExclusionRequest, StrategyPickRequest } from "../../api.ts";
import { errorMessage, getJson, postJson } from "../lib/http.ts";
import { modelPrefsSchema, type ModelPrefsView } from "../lib/schema.ts";
import type { BackendName } from "../lib/setup.ts";

export type ExclusionKind = "provider" | "model";

export type ModelPrefsState = {
  prefs: ModelPrefsView | undefined;
  error: string | undefined;
  /** Turns a provider or model off (hidden from pickers, skipped by auto-select) or back on. */
  setExcluded: (kind: ExclusionKind, key: string, excluded: boolean) => Promise<void>;
  resetExclusions: () => Promise<void>;
  saveStrategyPick: (request: Omit<StrategyPickRequest, "backend">) => Promise<void>;
};

const withExclusion = (prefs: ModelPrefsView, kind: ExclusionKind, key: string, excluded: boolean): ModelPrefsView => {
  const listName = kind === "provider" ? "providers" : "models";
  const without = prefs.exclusions[listName].filter(item => item !== key);
  return {
    ...prefs,
    exclusions: { ...prefs.exclusions, [listName]: excluded ? [...without, key].sort() : without },
  };
};

/** The server's strategy-pick update, applied locally first so the "Supersedes" tick appears without waiting. */
const withStrategyPick = (prefs: ModelPrefsView, request: Omit<StrategyPickRequest, "backend">): ModelPrefsView => {
  const current = prefs.strategyPicks[request.profile] ?? { stages: {}, slots: {} };
  const modelId = request.modelId?.trim() ?? "";
  const stages = { ...current.stages };
  const slots = { ...current.slots };
  if (request.slotIndex === undefined) {
    if (modelId) stages[request.target] = modelId;
    else delete stages[request.target];
  } else if (request.target !== "default") {
    const list = [...(slots[request.target] ?? [])];
    while (list.length <= request.slotIndex) list.push("");
    list[request.slotIndex] = modelId;
    while (list.length && !list[list.length - 1]) list.pop();
    if (list.length) slots[request.target] = list;
    else delete slots[request.target];
  }
  return { ...prefs, strategyPicks: { ...prefs.strategyPicks, [request.profile]: { stages, slots } } };
};

type ScopedPrefs = { backend: BackendName; data: ModelPrefsView };
type ScopedError = { backend: BackendName; message: string };

/** Turned-off providers/models and the picks saved for each auto-select strategy, stored under ~/.bruteforce-spec/memory. */
export const useModelPrefs = (backend: BackendName | undefined): ModelPrefsState => {
  const [scopedPrefs, setScopedPrefs] = useState<ScopedPrefs | undefined>(undefined);
  const [scopedError, setScopedError] = useState<ScopedError | undefined>(undefined);
  const target = backend ?? "omp";
  const targetRef = useRef<BackendName>(target);
  const generationRef = useRef(0);
  targetRef.current = target;

  useEffect(() => {
    let cancelled = false;
    const requestTarget = target;
    const generation = ++generationRef.current;
    setScopedPrefs(current => (current?.backend === requestTarget ? current : undefined));
    setScopedError(current => (current?.backend === requestTarget ? current : undefined));
    void getJson(`/api/model-prefs?backend=${encodeURIComponent(requestTarget)}`, modelPrefsSchema)
      .then(result => {
        if (!cancelled && targetRef.current === requestTarget && generationRef.current === generation) {
          setScopedPrefs({ backend: requestTarget, data: result });
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled && targetRef.current === requestTarget && generationRef.current === generation) {
          setScopedError({ backend: requestTarget, message: errorMessage(caught) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  const prefs = scopedPrefs?.backend === target ? scopedPrefs.data : undefined;
  const error = scopedError?.backend === target ? scopedError.message : undefined;

  const send = useCallback(async (path: string, body: ModelExclusionRequest | StrategyPickRequest, previous: ModelPrefsView | undefined) => {
    const requestTarget = body.backend;
    const generation = ++generationRef.current;
    setScopedError(current => (current?.backend === requestTarget ? undefined : current));
    try {
      const result = await postJson(path, body, modelPrefsSchema);
      if (targetRef.current !== requestTarget || generationRef.current !== generation) return;
      setScopedPrefs({ backend: requestTarget, data: result });
    } catch (caught) {
      if (targetRef.current !== requestTarget || generationRef.current !== generation) return;
      setScopedPrefs(previous ? { backend: requestTarget, data: previous } : undefined);
      setScopedError({ backend: requestTarget, message: errorMessage(caught) });
    }
  }, []);

  const setExcluded = useCallback(async (kind: ExclusionKind, key: string, excluded: boolean) => {
    const previous = prefs;
    if (previous) {
      setScopedPrefs({ backend: target, data: withExclusion(previous, kind, key, excluded) });
    }
    await send("/api/model-prefs/exclusion", { backend: target, kind, key, excluded }, previous);
  }, [prefs, send, target]);

  const resetExclusions = useCallback(async () => {
    const previous = prefs;
    if (previous) {
      setScopedPrefs({ backend: target, data: { ...previous, exclusions: { providers: [], models: [] } } });
    }
    await send("/api/model-prefs/exclusion", { backend: target, kind: "reset" }, previous);
  }, [prefs, send, target]);

  const saveStrategyPick = useCallback(async (request: Omit<StrategyPickRequest, "backend">) => {
    const previous = prefs;
    if (previous) {
      setScopedPrefs({ backend: target, data: withStrategyPick(previous, request) });
    }
    await send("/api/model-prefs/strategy-pick", { ...request, backend: target }, previous);
  }, [prefs, send, target]);

  return { prefs, error, setExcluded, resetExclusions, saveStrategyPick };
};
