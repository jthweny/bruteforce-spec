import { useMemo, useSyncExternalStore } from "react";
import { parseHash, ROUTE_CHANGE, type Route } from "../lib/route.ts";

const EVENTS = ["hashchange", "popstate", ROUTE_CHANGE] as const;

const subscribe = (onChange: () => void): (() => void) => {
  for (const name of EVENTS) {
    window.addEventListener(name, onChange);
  }
  return () => {
    for (const name of EVENTS) {
      window.removeEventListener(name, onChange);
    }
  };
};

const currentHash = (): string => {
  return location.hash;
};

export const useRoute = (): Route => {
  const hash = useSyncExternalStore(subscribe, currentHash);
  return useMemo(() => parseHash(hash), [hash]);
};
