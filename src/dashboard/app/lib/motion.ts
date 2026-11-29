import { useEffect, useRef, useState } from "react";

/** How long after a key press transitions stay off: long enough for React to render the change it caused. */
const INSTANT_MS = 150;

export const prefersReducedMotion = (): boolean => {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
};

/** True while a key press is being handled: whatever it opens, closes or moves appears at once. */
export const isInstant = (): boolean => {
  return document.documentElement.hasAttribute("data-instant");
};

/**
 * Keyboard-initiated actions never animate. Every key press marks <html> with data-instant for a moment,
 * which styles.css turns into zero-length transitions. Installed once, from main.tsx.
 */
export const installKeyboardInstant = (): void => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  window.addEventListener(
    "keydown",
    () => {
      document.documentElement.setAttribute("data-instant", "");
      clearTimeout(timer);
      timer = setTimeout(() => {
        document.documentElement.removeAttribute("data-instant");
      }, INSTANT_MS);
    },
    { capture: true },
  );
};

/**
 * True for `ms` after `value` changes in a way `fires(previous, next)` accepts; never on mount.
 * The highlight ends on a timer rather than animationend, so it cannot stick when animations are off,
 * and it never starts under reduced motion or during a key press.
 */
export const useFlash = <T,>(value: T, ms: number, fires: (previous: T, next: T) => boolean): boolean => {
  const previous = useRef(value);
  const firesRef = useRef(fires);
  const [on, setOn] = useState(false);

  useEffect(() => {
    firesRef.current = fires;
  }, [fires]);

  useEffect(() => {
    const before = previous.current;
    previous.current = value;
    if (Object.is(before, value) || !firesRef.current(before, value) || prefersReducedMotion() || isInstant()) {
      return;
    }
    setOn(true);
    const timer = setTimeout(() => {
      setOn(false);
    }, ms);
    return () => {
      clearTimeout(timer);
      setOn(false);
    };
  }, [value, ms]);

  return on;
};
