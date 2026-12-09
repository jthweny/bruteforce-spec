import { useCallback, useEffect, useState } from "react";

const storageOf = (kind: "local" | "session"): Storage | undefined => {
  try {
    return kind === "local" ? localStorage : sessionStorage;
  } catch {
    return undefined;
  }
};

const readDraft = <T,>(key: string | undefined, initial: T, kind: "local" | "session"): T => {
  if (key === undefined) {
    return initial;
  }
  try {
    const raw = storageOf(kind)?.getItem(key);
    return raw === null || raw === undefined ? initial : (JSON.parse(raw) as T);
  } catch {
    return initial;
  }
};

type DraftStorageOptions<T> = {
  storage?: "local" | "session";
  forStorage?: (value: T) => T;
};

/**
 * A draft kept as JSON in localStorage (or sessionStorage) under `key`: answers, Steer fields, a queued follow-up.
 * With no key it is plain state. A new key loads that key's draft. `clear` removes it and goes back to `initial`.
 */
export const useStoredDraft = <T,>(
  key: string | undefined,
  initial: T,
  { storage = "local", forStorage }: DraftStorageOptions<T> = {},
): [T, (next: T | ((previous: T) => T)) => void, () => void] => {
  const [state, setState] = useState(() => ({ key, value: readDraft(key, initial, storage) }));
  const value = state.key === key ? state.value : readDraft(key, initial, storage);

  /* A new key (another run) loads its own draft instead of carrying the last one over. */
  useEffect(() => {
    if (state.key !== key) {
      setState({ key, value: readDraft(key, initial, storage) });
    }
  }, [initial, key, state.key, storage]);

  const set = useCallback((next: T | ((previous: T) => T)) => {
    setState(previous => {
      const base = previous.key === key ? previous.value : readDraft(key, initial, storage);
      const resolved = typeof next === "function" ? (next as (previous: T) => T)(base) : next;
      if (key !== undefined) {
        try {
          storageOf(storage)?.setItem(key, JSON.stringify(forStorage ? forStorage(resolved) : resolved));
        } catch {
          /* Quota or private mode: the draft lives in memory only. */
        }
      }
      return { key, value: resolved };
    });
  }, [forStorage, initial, key, storage]);

  const clear = useCallback(() => {
    if (key !== undefined) {
      try {
        storageOf(storage)?.removeItem(key);
      } catch {
        /* Nothing stored to remove. */
      }
    }
    setState({ key, value: initial });
  }, [initial, key, storage]);

  return [value, set, clear];
};
