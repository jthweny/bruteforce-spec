import { useSyncExternalStore } from "react";

/** One shared one-second tick for every live timer on the page; it only runs while something listens. */
const listeners = new Set<() => void>();
let now = Date.now();
let jumped = false;
let timer: ReturnType<typeof setInterval> | undefined;

/** A background tab throttles timers; a tick this late means the page just woke up. */
const WAKE_GAP_MS = 2000;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  if (timer === undefined) {
    now = Date.now();
    jumped = false;
    timer = setInterval(() => {
      const next = Date.now();
      jumped = next - now > WAKE_GAP_MS;
      now = next;
      for (const notify of listeners) {
        notify();
      }
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
};

const snapshot = (): number => {
  return now;
};

export const useClock = (): number => {
  return useSyncExternalStore(subscribe, snapshot);
};

const subscribeNone = (): (() => void) => () => undefined;

/** The shared clock while `active`; otherwise no subscription (returns the last tick without re-rendering). */
export const useClockWhile = (active: boolean): number => useSyncExternalStore(active ? subscribe : subscribeNone, snapshot);

/** True on the tick that follows a background-tab wake: live bars should snap to length instead of sweeping. */
export const clockJumped = (): boolean => {
  return jumped;
};
