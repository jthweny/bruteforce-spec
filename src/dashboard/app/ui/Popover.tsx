import { useCallback, useEffect, useRef, useState, type CSSProperties, type FC, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { panel } from "./styles.ts";

/** Fired when a popover opens, so Follow can pause while the reader works in it. */
export const MANUAL_INPUT_EVENT = "bruteforce:manual-input";

export const showPopover = (id: string): void => {
  const element = document.getElementById(id);
  if (element && !element.matches(":popover-open")) {
    element.showPopover();
  }
};

export const hidePopover = (id: string): void => {
  const element = document.getElementById(id);
  if (element?.matches(":popover-open")) {
    element.hidePopover();
  }
};

/** Anchor names are dashed idents; element ids (from useId among others) may hold characters they cannot. */
const anchorName = (id: string): string => {
  return `--popover-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
};

/** Spread on the trigger button: it opens the popover natively and anchors it. */
export type PopoverTriggerProps = {
  popoverTarget: string;
  "aria-expanded": boolean;
  "aria-controls": string;
  style: CSSProperties;
};

/** The panel sits under its trigger and scales from the trigger's corner; styles.css reads `--popover-origin`. */
type PlacementStyle = CSSProperties & { "--popover-origin": string };

const PLACEMENT: Record<"start" | "end", PlacementStyle> = {
  start: { positionArea: "block-end span-inline-end", positionTryFallbacks: "flip-block, flip-inline", "--popover-origin": "top left" },
  end: { positionArea: "block-end span-inline-start", positionTryFallbacks: "flip-block, flip-inline", "--popover-origin": "top right" },
};

type PopoverProps = {
  id: string;
  trigger: (props: PopoverTriggerProps) => ReactNode;
  /** `auto` dismisses on outside click and Esc; `manual` (forms) closes only on Cancel, Esc or submit. */
  mode?: "auto" | "manual";
  label: string;
  /** `end` for right-aligned triggers (RunBar controls, the keys button): the panel lines up with the trigger's right edge. */
  align?: "start" | "end";
  onToggle?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
};

/**
 * A native popover opened by `popovertarget` and placed under its trigger with CSS anchor positioning,
 * flipping when it would overflow. Browsers without anchor positioning centre it.
 */
export const Popover: FC<PopoverProps> = ({ id, trigger, mode = "auto", label, align = "start", onToggle, className, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const onToggleRef = useRef(onToggle);
  useEffect(() => {
    onToggleRef.current = onToggle;
  }, [onToggle]);

  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    const handleToggle = (event: Event): void => {
      const next = (event as ToggleEvent).newState === "open";
      setOpen(next);
      if (next) {
        window.dispatchEvent(new Event(MANUAL_INPUT_EVENT));
      }
      onToggleRef.current?.(next);
    };
    element.addEventListener("toggle", handleToggle);
    return () => {
      element.removeEventListener("toggle", handleToggle);
    };
  }, []);

  /* Manual popovers get no light dismiss, so Esc is handled here; preventDefault keeps it from closing the drawer too. */
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (mode !== "manual" || event.key !== "Escape" || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    hidePopover(id);
  }, [id, mode]);

  const anchor = anchorName(id);
  const triggerProps: PopoverTriggerProps = {
    "popoverTarget": id,
    "aria-expanded": open,
    "aria-controls": id,
    "style": { anchorName: anchor },
  };

  return (
    <>
      {trigger(triggerProps)}
      <div
        ref={ref}
        id={id}
        popover={mode}
        role="dialog"
        aria-label={label}
        onKeyDown={handleKeyDown}
        style={{ ...PLACEMENT[align], positionAnchor: anchor }}
        className={cn(panel(), "mt-1 max-h-[calc(100dvh-1rem)] max-w-90 overflow-y-auto overscroll-contain p-3 text-sm text-ink", className)}
      >
        {children}
      </div>
    </>
  );
};
