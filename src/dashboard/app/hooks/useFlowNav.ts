import { createContext, createElement, use, useCallback, useLayoutEffect, useMemo, useRef, type FC, type ReactNode } from "react";
import { parseHash, runHref } from "../lib/route.ts";
import { flowDomId, type Block, type FlowTarget } from "../lib/parse/types.ts";
import { useInspectorActions } from "./useInspector.ts";
import { useRunModel } from "./useRunModel.ts";

/** What the mounted Flow tab lends the navigator: opening a block by key. */
export type FlowHandlers = { openBlock: (key: string) => void };

export type FlowNav = {
  /** Flow tab if needed, opens the target's block, scrolls, focuses it and marks it with the static outline. */
  showInFlow: (target: FlowTarget) => void;
  /** The StageRail's jump: Flow tab if needed, opens the block and scrolls to it, with no outline. */
  scrollToBlock: (key: string) => void;
  /** FlowTab registers on mount; a jump asked for from another tab runs then. */
  registerFlow: (handlers: FlowHandlers) => () => void;
};

type Pending = { target: FlowTarget; blockKey: string | undefined; mark: boolean };

const FlowNavContext = createContext<FlowNav | null>(null);

/** Frames to wait for a target that renders only once its block opens or its files arrive. */
const MAX_FRAMES = 60;

const MARK_CLASSES = ["outline-2", "outline-offset-1", "outline-accent", "outline-solid"];

let marked: HTMLElement | undefined;

const clearMark = (): void => {
  if (marked === undefined) {
    return;
  }
  marked.removeAttribute("data-flow-mark");
  marked.classList.remove(...MARK_CLASSES);
  marked = undefined;
  window.removeEventListener("pointerdown", clearMark, true);
  window.removeEventListener("keydown", clearOnEscape, true);
};

const clearOnEscape = (event: KeyboardEvent): void => {
  if (event.key === "Escape") {
    clearMark();
  }
};

/** The static 2 px accent outline of Show in flow and the Changes legend, kept until the next click or Esc. */
export const markElement = (element: HTMLElement): void => {
  clearMark();
  marked = element;
  element.setAttribute("data-flow-mark", "");
  element.classList.add(...MARK_CLASSES);
  /* Added after this frame, so the click that asked for the mark does not clear it. */
  requestAnimationFrame(() => {
    if (marked !== element) {
      return;
    }
    window.addEventListener("pointerdown", clearMark, true);
    window.addEventListener("keydown", clearOnEscape, true);
  });
};

export const scrollBehavior = (): ScrollBehavior => {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
};

const blockKeyOf = (target: FlowTarget, blocks: readonly Block[]): string | undefined => {
  switch (target.kind) {
    case "block":
      return target.key;
    case "round":
      return blocks.find(block => block.kind === "round" && block.round.round === target.round)?.key;
    case "seed":
    case "caption":
      return blocks.find(block => block.kind === "approach")?.key;
    case "critic":
      return blocks.find(block => block.kind === "angles")?.key;
    default:
      return undefined;
  }
};

const FOCUSABLE = "[data-cell], button, a[href], [tabindex]";

/** The element to focus for a target: itself when it takes focus, else its first cell or control, else itself made focusable. */
const focusTarget = (element: HTMLElement): HTMLElement => {
  if (element.matches(FOCUSABLE)) {
    return element;
  }
  const inner = element.querySelector<HTMLElement>(FOCUSABLE);
  if (inner) {
    return inner;
  }
  element.tabIndex = -1;
  return element;
};

/** The drawer's left edge: `clamp(520px, 50vw, 760px)` wide, full width under 1024 px. */
const drawerLeft = (): number => {
  const width = window.innerWidth;
  return width < 1024 ? 0 : width - Math.min(760, Math.max(520, width / 2));
};

/** Inside InspectorProvider and RunModelProvider. */
export const FlowNavProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const { blocks } = useRunModel();
  const inspector = useInspectorActions();
  const blocksRef = useRef(blocks);
  useLayoutEffect(() => {
    blocksRef.current = blocks;
  }, [blocks]);
  const handlers = useRef<FlowHandlers | undefined>(undefined);
  const pending = useRef<Pending | undefined>(undefined);
  const frame = useRef(0);

  const reveal = useCallback((job: Pending, attempt: number) => {
    const element = document.getElementById(flowDomId(job.target));
    if (element === null) {
      if (attempt < MAX_FRAMES) {
        frame.current = requestAnimationFrame(() => reveal(job, attempt + 1));
      }
      return;
    }
    element.scrollIntoView({ block: "start", inline: "nearest", behavior: scrollBehavior() });
    const focus = job.target.kind === "block" ? (element.querySelector<HTMLElement>("button") ?? focusTarget(element)) : focusTarget(element);
    focus.focus({ preventScroll: true });
    if (job.mark) {
      markElement(element);
    }
    if (inspector.selection.get() !== undefined && element.getBoundingClientRect().right > drawerLeft()) {
      inspector.close();
    }
  }, [inspector]);

  const run = useCallback((job: Pending) => {
    const current = handlers.current;
    if (current === undefined) {
      return;
    }
    if (job.blockKey !== undefined) {
      current.openBlock(job.blockKey);
    }
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => reveal(job, 0));
  }, [reveal]);

  const go = useCallback((target: FlowTarget, mark: boolean) => {
    const job: Pending = { target, blockKey: blockKeyOf(target, blocksRef.current), mark };
    if (handlers.current !== undefined) {
      run(job);
      return;
    }
    pending.current = job;
    const route = parseHash(location.hash);
    if (route.page === "run") {
      location.hash = runHref(route.id, "calls", { call: route.call });
    }
  }, [run]);

  const showInFlow = useCallback((target: FlowTarget) => go(target, true), [go]);
  const scrollToBlock = useCallback((key: string) => go({ kind: "block", key }, false), [go]);

  const registerFlow = useCallback((next: FlowHandlers) => {
    handlers.current = next;
    const job = pending.current;
    pending.current = undefined;
    if (job !== undefined) {
      run(job);
    }
    return () => {
      if (handlers.current === next) {
        handlers.current = undefined;
      }
    };
  }, [run]);

  const value = useMemo<FlowNav>(() => ({ showInFlow, scrollToBlock, registerFlow }), [showInFlow, scrollToBlock, registerFlow]);
  return createElement(FlowNavContext, { value }, children);
};

export const useFlowNav = (): FlowNav => {
  const nav = use(FlowNavContext);
  if (nav === null) {
    throw new Error("useFlowNav must be used inside FlowNavProvider.");
  }
  return nav;
};
