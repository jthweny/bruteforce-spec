import { useEffect, useId, useLayoutEffect, useRef, type FC, type ReactNode } from "react";
import { usePresence } from "../hooks/usePresence.ts";
import { cn } from "../lib/cn.ts";
import { Button } from "./Button.tsx";

type DrawerProps = {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  /** Names the drawer by another element instead of its title. */
  labelledBy?: string;
  /** Controls between the title and Close: step buttons, Copy link. */
  headerExtra?: ReactNode;
  /** Opened by hand (a click, Enter): focus moves in, and goes back to the trigger on close. */
  focusOnOpen?: boolean;
  children?: ReactNode;
};

type DrawerContent = Pick<DrawerProps, "title" | "headerExtra" | "children">;

/** Matches --dur-panel-exit, the slide out. */
const EXIT_MS = 220;

/**
 * The right-edge overlay under the 64 px RunBar. It has its own scroll, so the flow underneath never reflows;
 * under 1024 px it takes the full width. It slides in with `@starting-style` and out on a timer from usePresence,
 * showing the content it last had while open, so it never leaves empty. Leaving, it is inert and lets clicks through.
 * Closed by a key (Esc), it goes at once. Stepping calls swaps the content in place: it rides with the container.
 */
export const Drawer: FC<DrawerProps> = ({ open, title, onClose, labelledBy, headerExtra, focusOnOpen = false, children }) => {
  const ref = useRef<HTMLElement>(null);
  const titleId = useId();
  const { mounted, phase } = usePresence(open, EXIT_MS);
  const lastOpen = useRef<DrawerContent>({ title, headerExtra, children });

  useLayoutEffect(() => {
    if (open) {
      lastOpen.current = { title, headerExtra, children };
    }
  });

  useEffect(() => {
    if (!open || !focusOnOpen) {
      return;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus();
    return () => {
      const active = document.activeElement;
      const focusLeft = active === null || active === document.body || ref.current?.contains(active) === true;
      if (trigger?.isConnected && focusLeft) {
        trigger.focus();
      }
    };
  }, [open, focusOnOpen]);

  if (!mounted) {
    return null;
  }
  const exiting = phase === "exiting";
  const shown = open ? { title, headerExtra, children } : lastOpen.current;
  return (
    <aside
      ref={ref}
      tabIndex={-1}
      inert={exiting}
      aria-labelledby={labelledBy ?? titleId}
      className={cn(
        "fixed top-16 right-0 bottom-0 z-30 flex w-[clamp(520px,50vw,760px)] flex-col overflow-y-auto rounded-l-overlay border-l border-line bg-raised shadow-pop outline-none transition-[translate] max-lg:w-full max-lg:rounded-none",
        exiting
          ? "pointer-events-none translate-x-full duration-(--dur-panel-exit) ease-out"
          : "translate-x-0 duration-(--dur-panel) ease-drawer starting:translate-x-full",
      )}
    >
      <header className="sticky top-0 z-10 flex min-h-10 items-center gap-2 border-b border-line-solid bg-raised px-3">
        <h2 id={titleId} className="min-w-0 flex-1 truncate font-title text-md tracking-title text-ink">
          {shown.title}
        </h2>
        {shown.headerExtra}
        <Button intent="quiet" size="sm" onClick={onClose} aria-keyshortcuts="Escape" title="Close (Esc)">
          Close
        </Button>
      </header>
      <div className="flex-1 p-3">{shown.children}</div>
    </aside>
  );
};
