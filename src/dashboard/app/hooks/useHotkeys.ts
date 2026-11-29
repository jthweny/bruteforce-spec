import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

/** WCAG 2.1.4: single character shortcuts can be turned off. On by default. */
const SINGLE_KEYS_KEY = "bruteforce-spec-single-keys";
const SINGLE_KEYS_EVENT = "bruteforce:single-keys";

const readSingleKeys = (): boolean => {
  try {
    return localStorage.getItem(SINGLE_KEYS_KEY) !== "off";
  } catch {
    return true;
  }
};

const subscribeSingleKeys = (onChange: () => void): (() => void) => {
  window.addEventListener("storage", onChange);
  window.addEventListener(SINGLE_KEYS_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(SINGLE_KEYS_EVENT, onChange);
  };
};

/** The "Single-key shortcuts" switch, saved in localStorage and shared by every tab of the dashboard. */
export const useSingleKeys = (): [boolean, (on: boolean) => void] => {
  const on = useSyncExternalStore(subscribeSingleKeys, readSingleKeys);
  const set = useCallback((next: boolean) => {
    try {
      localStorage.setItem(SINGLE_KEYS_KEY, next ? "on" : "off");
    } catch {
      /* Storage refused (private mode): the switch stays as it was. */
    }
    window.dispatchEvent(new Event(SINGLE_KEYS_EVENT));
  }, []);
  return [on, set];
};

const NON_TEXT_INPUTS: Record<string, true> = { checkbox: true, radio: true, button: true, submit: true, reset: true, range: true, color: true, file: true, image: true };

/** Inputs, text areas, selects and editable text, where keys type rather than command. */
export const isTextField = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target instanceof HTMLInputElement) {
    return NON_TEXT_INPUTS[target.type] !== true;
  }
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable;
};

/** "Mod+Enter" is ⌘+Enter on macOS and Ctrl+Enter elsewhere; every other entry is an `event.key`. */
export type HotkeyMap = Record<string, (event: KeyboardEvent) => void>;

type HotkeyOptions = {
  enabled?: boolean;
};

/**
 * One window keydown listener for a key map. It skips key repeat, IME composition, text fields
 * (except Mod+Enter) and keys held with ⌘, Ctrl or Alt (except Mod+Enter), so browser shortcuts keep working.
 * With single-key shortcuts off, character keys are skipped; Esc and Mod+Enter stay.
 */
export const useHotkeys = (map: HotkeyMap, options: HotkeyOptions = {}): void => {
  const enabled = options.enabled ?? true;
  const mapRef = useRef(map);
  useEffect(() => {
    mapRef.current = map;
  }, [map]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat || event.isComposing || event.keyCode === 229 || event.defaultPrevented) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === "Enter") {
        mapRef.current["Mod+Enter"]?.(event);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isTextField(event.target)) {
        return;
      }
      const handler = mapRef.current[event.key];
      if (handler === undefined || (event.key.length === 1 && !readSingleKeys())) {
        return;
      }
      handler(event);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled]);
};
