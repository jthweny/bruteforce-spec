import { useCallback, useEffect, useRef, useState } from "react";
import type { SiteSignInRequest, SiteSignInState } from "../../api.ts";
import { ApiRequestError, getJson, postJson } from "../lib/http.ts";
import { siteSignInStateSchema } from "../lib/schema.ts";

const SIGN_IN_PATH = "/api/site-mapping/sign-in";

const EMPTY_SIGN_IN_STATE = { ready: false, signIns: [] } satisfies SiteSignInState;

const CHANGE_ERROR = "The sign-in browser could not be opened. Check the Browserbase keys and try again.";

/**
 * `start`, `save`, `cancel` and `forget` each resolve true when the server accepted the change,
 * and false when it failed (see `error`) or another change was still running.
 */
export type SiteSignInFlow = {
  state: SiteSignInState;
  /** True once the first load has settled, whether or not it succeeded. */
  isLoaded: boolean;
  isBusy: boolean;
  error: string | undefined;
  start: (url: string) => Promise<boolean>;
  save: () => Promise<boolean>;
  cancel: () => Promise<boolean>;
  forget: (origin: string) => Promise<boolean>;
};

/**
 * The sign-ins saved for capture and the one sign-in browser that may be open, as the server holds them.
 * The state is loaded on mount and again whenever `reloadKey` changes, such as after the keys were saved.
 */
export const useSiteSignIn = (initialState?: SiteSignInState, reloadKey?: unknown): SiteSignInFlow => {
  const [state, setState] = useState<SiteSignInState>(() => initialState ?? EMPTY_SIGN_IN_STATE);
  const [isLoaded, setIsLoaded] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const isBusyRef = useRef(false);
  const hasChangedRef = useRef(false);

  useEffect(() => {
    let active = true;
    hasChangedRef.current = false;
    const load = async (): Promise<void> => {
      try {
        const loaded = await getJson(SIGN_IN_PATH, siteSignInStateSchema);
        // A change answered while this load was in flight already holds the newer state.
        if (active && !hasChangedRef.current) {
          setState(loaded);
        }
      } catch {
        // The initial state stays in place; a change reports its own failure.
      } finally {
        if (active) {
          setIsLoaded(true);
        }
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  const change = useCallback(async (request: SiteSignInRequest): Promise<boolean> => {
    if (isBusyRef.current) {
      return false;
    }

    isBusyRef.current = true;
    setIsBusy(true);
    setError(undefined);
    try {
      const next = await postJson(SIGN_IN_PATH, request, siteSignInStateSchema);
      hasChangedRef.current = true;
      setState(next);
      return true;
    } catch (caught) {
      setError(caught instanceof ApiRequestError ? caught.message : CHANGE_ERROR);
      return false;
    } finally {
      isBusyRef.current = false;
      setIsBusy(false);
    }
  }, []);

  const start = useCallback((url: string): Promise<boolean> => {
    return change({ action: "start", url });
  }, [change]);

  const save = useCallback((): Promise<boolean> => {
    return change({ action: "save" });
  }, [change]);

  const cancel = useCallback((): Promise<boolean> => {
    return change({ action: "cancel" });
  }, [change]);

  const forget = useCallback((origin: string): Promise<boolean> => {
    return change({ action: "forget", origin });
  }, [change]);

  return { state, isLoaded, isBusy, error, start, save, cancel, forget };
};
