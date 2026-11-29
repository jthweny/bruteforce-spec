import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { errorMessage } from "../lib/http.ts";
import { ROUTE_CHANGE } from "../lib/route.ts";

export type ActionState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "done"; message: string }
  | { status: "error"; message: string };

type ActionOptions = {
  /** The run's status. After a success, `run` is ignored until it changes. */
  status?: string;
  /** What must change before the action can run again; "route" for Start, which leaves the page. Defaults to "status" when a status is passed. */
  until?: "status" | "route";
};

type Action<Args extends unknown[]> = {
  state: ActionState;
  run: (...args: Args) => void;
  reset: () => void;
  /** In flight, or held after a success until the status or route changes: controls show it disabled. */
  pending: boolean;
};

const IDLE: ActionState = { status: "idle" };
const ROUTE_EVENTS = ["hashchange", "popstate", ROUTE_CHANGE] as const;

const subscribeRoute = (onChange: () => void): (() => void) => {
  for (const name of ROUTE_EVENTS) {
    window.addEventListener(name, onChange);
  }
  return () => {
    for (const name of ROUTE_EVENTS) {
      window.removeEventListener(name, onChange);
    }
  };
};

const subscribeNothing = (): (() => void) => {
  return () => {};
};

const currentHash = (): string => {
  return location.hash;
};

const noKey = (): undefined => {
  return undefined;
};

/**
 * A POST the page runs on request, with its outcome kept next to the control that ran it.
 * It is the shared re-entry guard: `run` is ignored while a request is in flight, and after a success
 * until the run's status (or, for Start, the route) moves on from what it was when the request began.
 */
export const useAction = <Args extends unknown[]>(perform: (...args: Args) => Promise<string>, options: ActionOptions = {}): Action<Args> => {
  const until = options.until ?? (options.status === undefined ? undefined : "status");
  const hash = useSyncExternalStore(until === "route" ? subscribeRoute : subscribeNothing, until === "route" ? currentHash : noKey);
  const key = until === "route" ? hash : until === "status" ? options.status : undefined;

  const [state, setState] = useState<ActionState>(IDLE);
  const [held, setHeld] = useState<{ key: unknown } | null>(null);
  const inFlight = useRef(false);
  const heldRef = useRef(held);
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
    if (held !== null && !Object.is(held.key, key)) {
      heldRef.current = null;
      setHeld(null);
    } else {
      heldRef.current = held;
    }
  }, [key, held]);

  const run = useCallback((...args: Args) => {
    const startKey = keyRef.current;
    if (inFlight.current || (heldRef.current !== null && Object.is(heldRef.current.key, startKey))) {
      return;
    }
    inFlight.current = true;
    setState({ status: "pending" });
    perform(...args).then(
      message => {
        inFlight.current = false;
        if (until !== undefined && Object.is(keyRef.current, startKey)) {
          heldRef.current = { key: startKey };
          setHeld(heldRef.current);
        }
        setState({ status: "done", message });
      },
      (error: unknown) => {
        inFlight.current = false;
        setState({ status: "error", message: errorMessage(error) });
      },
    );
  }, [perform, until]);

  const reset = useCallback(() => {
    setState(IDLE);
  }, []);

  const isHeld = held !== null && Object.is(held.key, key);
  return { state, run, reset, pending: state.status === "pending" || isHeld };
};
