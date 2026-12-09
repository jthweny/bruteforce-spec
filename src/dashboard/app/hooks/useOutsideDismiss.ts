import { useEffect, type RefObject } from "react";

/** While `active`, calls `onDismiss` on a mouse press outside `ref` or on Escape (for inline expanding controls). */
export const useOutsideDismiss = (ref: RefObject<HTMLElement | null>, active: boolean, onDismiss: () => void): void => {
  useEffect(() => {
    if (!active) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        onDismiss();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onDismiss();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active, onDismiss, ref]);
};
