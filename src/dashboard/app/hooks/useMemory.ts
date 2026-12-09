import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import type {
  MemoryEditRequest,
  MemoryPrefs,
  ResolveMemoryProposalRequest,
  StartHarnessScanRequest,
} from "../../api.ts";
import { errorMessage, getJson, postJson } from "../lib/http.ts";
import {
  harnessScanProgressSchema,
  memoryPrefsSchema,
  memoryStateSchema,
  type HarnessScanProgressView,
  type MemoryPrefsView,
  type MemoryStateView,
} from "../lib/schema.ts";

export type MemoryContextValue = {
  state: MemoryStateView | undefined;
  loading: boolean;
  error: string | undefined;
  busy: boolean;
  scanProgress: HarnessScanProgressView | undefined;
  refresh: () => Promise<void>;
  updatePrefs: (patch: Partial<MemoryPrefs>) => Promise<MemoryPrefsView | undefined>;
  editMemory: (request: MemoryEditRequest) => Promise<boolean>;
  resolveProposal: (proposalId: string, request: ResolveMemoryProposalRequest) => Promise<boolean>;
  startScan: (request: StartHarnessScanRequest) => Promise<boolean>;
};

const MemoryContext = createContext<MemoryContextValue | undefined>(undefined);

type MemoryProviderProps = {
  children: ReactNode;
};

export const MemoryProvider: FC<MemoryProviderProps> = ({ children }) => {
  const [state, setState] = useState<MemoryStateView | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [scanProgress, setScanProgress] = useState<HarnessScanProgressView | undefined>(undefined);
  const sseRef = useRef<EventSource | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      const fresh = await getJson("/api/memory", memoryStateSchema);
      setState(fresh);
      if (fresh.activeScan) {
        setScanProgress(fresh.activeScan);
      }
      setError(undefined);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const interval = setInterval(() => {
      void refresh();
    }, 8_000);
    return () => clearInterval(interval);
  }, [refresh]);

  const scanActive = scanProgress !== undefined
    && (scanProgress.phase === "discovering" || scanProgress.phase === "scanning" || scanProgress.phase === "merging");

  useEffect(() => {
    if (!scanActive) {
      sseRef.current?.close();
      sseRef.current = undefined;
      return;
    }
    if (sseRef.current) {
      return;
    }
    const source = new EventSource("/api/memory/scan/events");
    sseRef.current = source;
    source.addEventListener("progress", event => {
      try {
        const parsed = harnessScanProgressSchema.parse(JSON.parse((event as MessageEvent<string>).data));
        setScanProgress(parsed);
        if (parsed.phase === "done" || parsed.phase === "failed") {
          void refresh();
        }
      } catch {
        // Ignore malformed SSE event.
      }
    });
    source.onerror = () => {
      source.close();
      sseRef.current = undefined;
    };
    return () => {
      source.close();
      sseRef.current = undefined;
    };
  }, [refresh, scanActive]);

  const updatePrefs = useCallback(async (patch: Partial<MemoryPrefs>): Promise<MemoryPrefsView | undefined> => {
    try {
      const updated = await postJson("/api/memory/prefs", patch, memoryPrefsSchema);
      setState(prev => (prev ? { ...prev, prefs: updated } : prev));
      return updated;
    } catch (caught) {
      setError(errorMessage(caught));
      return undefined;
    }
  }, []);

  const editMemory = useCallback(async (request: MemoryEditRequest): Promise<boolean> => {
    setBusy(true);
    try {
      const updated = await postJson("/api/memory/edit", request, memoryStateSchema);
      setState(updated);
      setError(undefined);
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const resolveProposal = useCallback(async (proposalId: string, request: ResolveMemoryProposalRequest): Promise<boolean> => {
    setBusy(true);
    try {
      const updated = await postJson(`/api/memory/proposals/${encodeURIComponent(proposalId)}`, request, memoryStateSchema);
      setState(updated);
      if (updated.activeScan) {
        setScanProgress(updated.activeScan);
      } else {
        setScanProgress(prev => (prev?.proposal?.id === proposalId ? { ...prev, proposal: { ...prev.proposal, status: request.action === "approve" ? "approved" : "dismissed" } } : prev));
      }
      setError(undefined);
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const startScan = useCallback(async (request: StartHarnessScanRequest): Promise<boolean> => {
    setBusy(true);
    try {
      const initial = await postJson("/api/memory/scan", request, harnessScanProgressSchema);
      setScanProgress(initial);
      setError(undefined);
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const value = useMemo<MemoryContextValue>(() => ({
    state,
    loading,
    error,
    busy,
    scanProgress,
    refresh,
    updatePrefs,
    editMemory,
    resolveProposal,
    startScan,
  }), [busy, editMemory, error, loading, refresh, resolveProposal, scanProgress, startScan, state, updatePrefs]);

  return createElement(MemoryContext.Provider, { value }, children);
};

export const useMemory = (): MemoryContextValue => {
  const ctx = useContext(MemoryContext);
  if (!ctx) {
    throw new Error("useMemory must be used inside MemoryProvider.");
  }
  return ctx;
};
