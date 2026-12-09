import { useCallback, useEffect, useRef, useState } from "react";
import type { PricingOverrideRequest } from "../../api.ts";
import { errorMessage, getJson, postJson } from "../lib/http.ts";
import { backendPricingSchema, type BackendPricingView } from "../lib/schema.ts";
import type { BackendName } from "../lib/setup.ts";
import { invalidateBackendModelsCache } from "./useBackendModels.ts";

export type BackendPricingState = {
  pricing: BackendPricingView | undefined;
  /** True only while initial startup pricing has zero cached models yet. */
  probing: boolean;
  /** True while a manual live re-check across all providers & models is in flight. */
  rechecking: boolean;
  error: string | undefined;
  refreshPricing: () => Promise<void>;
  saveOverride: (request: Omit<PricingOverrideRequest, "backend">) => Promise<boolean>;
};

type ScopedError = { backend: BackendName; message: string };
type ScopedProbing = { backend: BackendName | undefined; active: boolean };

export const useBackendPricing = (backend: BackendName | undefined): BackendPricingState => {
  const [pricingState, setPricingState] = useState<BackendPricingView | undefined>(undefined);
  const [probingState, setProbingState] = useState<ScopedProbing>({ backend, active: Boolean(backend) });
  const [recheckingBackend, setRecheckingBackend] = useState<BackendName | undefined>(undefined);
  const [errorState, setErrorState] = useState<ScopedError | undefined>(undefined);
  const backendRef = useRef<BackendName | undefined>(backend);
  const generationRef = useRef(0);
  const recheckIdRef = useRef(0);
  backendRef.current = backend;

  useEffect(() => {
    const generation = ++generationRef.current;
    recheckIdRef.current += 1;
    setRecheckingBackend(undefined);
    setErrorState(undefined);
    if (!backend) {
      setPricingState(undefined);
      setProbingState({ backend: undefined, active: false });
      return;
    }
    const requestBackend = backend;
    let cancelled = false;
    setPricingState(current => (current?.backend === requestBackend ? current : undefined));
    setProbingState({ backend: requestBackend, active: true });

    const isStale = (): boolean => (
      cancelled || backendRef.current !== requestBackend || generationRef.current !== generation
    );

    void (async () => {
      try {
        const peek = await getJson(
          `/api/pricing?backend=${encodeURIComponent(requestBackend)}&peek=1`,
          backendPricingSchema,
        );
        if (isStale()) return;
        if (peek.status === "ready") {
          setPricingState(peek);
          setProbingState({ backend: requestBackend, active: false });
          return;
        }
        setPricingState(peek);
        const ready = await getJson(
          `/api/pricing?backend=${encodeURIComponent(requestBackend)}`,
          backendPricingSchema,
        );
        if (isStale()) return;
        setPricingState(ready);
        invalidateBackendModelsCache(requestBackend);
      } catch (caught) {
        if (isStale()) return;
        const msg = errorMessage(caught);
        setErrorState(msg === "Not found." ? undefined : { backend: requestBackend, message: msg });
      } finally {
        if (!isStale()) {
          setProbingState({ backend: requestBackend, active: false });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [backend]);

  const refreshPricing = useCallback(async () => {
    if (!backend) return;
    const requestBackend = backend;
    const generation = ++generationRef.current;
    const recheckId = ++recheckIdRef.current;
    setRecheckingBackend(requestBackend);
    setErrorState(current => (current?.backend === requestBackend ? undefined : current));
    try {
      const refreshed = await getJson(
        `/api/pricing?backend=${encodeURIComponent(requestBackend)}&refresh=1`,
        backendPricingSchema,
      );
      invalidateBackendModelsCache(requestBackend);
      if (backendRef.current !== requestBackend || generationRef.current !== generation) return;
      setPricingState(refreshed);
    } catch (caught) {
      if (backendRef.current !== requestBackend || generationRef.current !== generation) return;
      setErrorState({ backend: requestBackend, message: errorMessage(caught) });
    } finally {
      if (backendRef.current === requestBackend && recheckIdRef.current === recheckId) {
        setRecheckingBackend(undefined);
      }
      if (backendRef.current === requestBackend && generationRef.current === generation) {
        setProbingState({ backend: requestBackend, active: false });
      }
    }
  }, [backend]);

  const saveOverride = useCallback(async (req: Omit<PricingOverrideRequest, "backend">): Promise<boolean> => {
    if (!backend) return false;
    const requestBackend = backend;
    const generation = ++generationRef.current;
    setErrorState(current => (current?.backend === requestBackend ? undefined : current));
    try {
      const updated = await postJson(
        "/api/pricing/override",
        { ...req, backend: requestBackend },
        backendPricingSchema,
      );
      invalidateBackendModelsCache(requestBackend);
      if (backendRef.current !== requestBackend || generationRef.current !== generation) return false;
      setPricingState(updated);
      return true;
    } catch (caught) {
      if (backendRef.current !== requestBackend || generationRef.current !== generation) return false;
      setErrorState({ backend: requestBackend, message: errorMessage(caught) });
      return false;
    }
  }, [backend]);

  const pricing = backend && pricingState?.backend === backend ? pricingState : undefined;
  const probing = Boolean(backend) && (probingState.backend !== backend || probingState.active);
  const rechecking = Boolean(backend) && recheckingBackend === backend;
  const error = backend && errorState?.backend === backend ? errorState.message : undefined;

  return { pricing, probing, rechecking, error, refreshPricing, saveOverride };
};
