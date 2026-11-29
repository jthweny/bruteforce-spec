import { useEffect, useEffectEvent } from "react";
import { parseHash, runHref, type RunTab } from "../../lib/route.ts";

type TabRequest<T> = {
  /** Switches the open run to the tab and hands it the request; a tab that is already open gets it at once. */
  request: (value: T) => void;
  /** Called by the tab: takes a request made before it mounted, then any made while it stays open. */
  useRequest: (onRequest: (value: T) => void) => void;
};

/** A one-shot request from anywhere on the run page to one tab: open this entry, this file, this row. */
export const createTabRequest = <T>(tab: RunTab): TabRequest<T> => {
  let pending: T | undefined;
  const listeners = new Set<() => void>();

  const take = (): T | undefined => {
    const value = pending;
    pending = undefined;
    return value;
  };

  const request = (value: T): void => {
    pending = value;
    const route = parseHash(location.hash);
    if (route.page === "run" && route.tab !== tab) {
      location.hash = runHref(route.id, tab, { call: route.call });
    }
    for (const listener of listeners) {
      listener();
    }
  };

  const useRequest = (onRequest: (value: T) => void): void => {
    const handle = useEffectEvent(onRequest);
    useEffect(() => {
      const consume = (): void => {
        const value = take();
        if (value !== undefined) {
          handle(value);
        }
      };
      consume();
      listeners.add(consume);
      return () => {
        listeners.delete(consume);
      };
    }, []);
  };

  return { request, useRequest };
};
