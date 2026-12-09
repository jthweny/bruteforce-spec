import { useCallback, useEffect, useState } from "react";
import { getJson } from "../lib/http.ts";
import { backendModelsSchema, type BackendModelsView, type BackendView } from "../lib/schema.ts";

type BackendName = BackendView["name"];

const CACHE = new Map<BackendName, BackendModelsView>();
const LISTENERS = new Set<(backend: BackendName) => void>();

export const invalidateBackendModelsCache = (backend?: BackendName): void => {
  if (backend) {
    CACHE.delete(backend);
    for (const fn of LISTENERS) fn(backend);
    return;
  }
  const keys = [...CACHE.keys()];
  CACHE.clear();
  for (const key of keys) {
    for (const fn of LISTENERS) fn(key);
  }
};

export type BackendModelsState = {
  catalog: BackendModelsView | undefined;
  loading: boolean;
  reloadModels: () => void;
};

/** Loads and caches the selectable model catalog for the active harness from 127.0.0.1. */
export const useBackendModels = (backend: BackendName | undefined): BackendModelsState => {
  const target = backend ?? "omp";
  const [catalog, setCatalog] = useState<BackendModelsView | undefined>(() => CACHE.get(target));
  const [loading, setLoading] = useState<boolean>(() => !CACHE.has(target));
  const [nonce, setNonce] = useState(0);

  const reloadModels = useCallback(() => {
    CACHE.delete(target);
    setNonce(n => n + 1);
  }, [target]);

  useEffect(() => {
    const onInvalidate = (changed: BackendName) => {
      if (changed === target) {
        setNonce(n => n + 1);
      }
    };
    LISTENERS.add(onInvalidate);
    return () => {
      LISTENERS.delete(onInvalidate);
    };
  }, [target]);

  useEffect(() => {
    const cached = CACHE.get(target);
    if (cached) {
      setCatalog(cached);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getJson(`/api/models?backend=${encodeURIComponent(target)}`, backendModelsSchema)
      .then(result => {
        CACHE.set(target, result);
        if (!cancelled) {
          setCatalog(result);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [nonce, target]);

  return { catalog: catalog?.backend === target ? catalog : CACHE.get(target), loading, reloadModels };
};
