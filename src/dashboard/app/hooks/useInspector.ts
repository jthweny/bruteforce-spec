import { createContext, createElement, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FC, type ReactNode } from "react";
import { setCall } from "../lib/route.ts";
import type { Block } from "../lib/parse/types.ts";
import type { CallView } from "../lib/schema.ts";
import { MANUAL_INPUT_EVENT } from "../ui/Popover.tsx";
import { useRunData } from "./runData.ts";
import { isTextField, useHotkeys } from "./useHotkeys.ts";
import { useRoute } from "./useRoute.ts";
import { useRunModel } from "./useRunModel.ts";

/** The drawer's sections, in the order of its segment. */
export type InspectorSection = "answer" | "thinking" | "prompt" | "command" | "diff" | "changes";

/** How a call was asked for: a section to open on, an id whose first citing hunk Changes scrolls to, an un-mutate file. */
export type OpenOptions = { section?: InspectorSection; cite?: string; file?: string };

export type OpenRequest = OpenOptions & { id: string; nonce: number };

type InspectorActions = {
  /** Opens a call by hand: pushes a history entry when the drawer was closed, and pauses Follow. */
  open: (id: string, options?: OpenOptions) => void;
  /** Esc or ×: back when the entry was pushed for the drawer, else replace. */
  close: () => void;
  /** `[` `]`: the previous or next call in the same block, replacing the entry. */
  step: (dir: -1 | 1) => void;
  /** The Live pill: the newest running call, replacing the entry, without pausing Follow. */
  openLive: () => void;
  setFollow: (on: boolean) => void;
  /** `f` and the row-2 switch: resumes a paused Follow, else turns it on or off. */
  toggleFollow: () => void;
  /** For useIsOpenCall: which call the drawer shows, readable without re-rendering on every change. */
  selection: SelectionStore;
};

type InspectorState = {
  selectedId: string | undefined;
  follow: boolean;
  followPaused: boolean;
  /** The newest running call, offered when the drawer's call has finished while newer calls run. */
  liveTarget: string | undefined;
  /** The drawer was opened by a click or a key, so focus moves into it. */
  handOpened: boolean;
  /** The section, cite and file the drawer was last opened with. */
  request: OpenRequest | undefined;
  prevId: string | undefined;
  nextId: string | undefined;
};

export type Inspector = InspectorActions & InspectorState;

type SelectionStore = {
  get: () => string | undefined;
  subscribe: (listener: () => void) => () => void;
};

const createSelectionStore = (): SelectionStore & { set: (id: string | undefined) => void } => {
  let selected: string | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => selected,
    set: (id: string | undefined) => {
      if (id === selected) {
        return;
      }
      selected = id;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

const ActionsContext = createContext<InspectorActions | null>(null);
const StateContext = createContext<InspectorState | null>(null);

/** The calls of the block holding `id`, in block order; the run's calls when no block holds it. */
const siblingsOf = (blocks: readonly Block[], calls: readonly CallView[], id: string): readonly CallView[] => {
  return blocks.find(block => block.calls.some(call => call.id === id))?.calls ?? calls;
};

const neighbours = (blocks: readonly Block[], calls: readonly CallView[], id: string | undefined): { prevId: string | undefined; nextId: string | undefined } => {
  if (id === undefined) {
    return { prevId: undefined, nextId: undefined };
  }
  const siblings = siblingsOf(blocks, calls, id);
  const index = siblings.findIndex(call => call.id === id);
  if (index === -1) {
    return { prevId: undefined, nextId: undefined };
  }
  return { prevId: siblings[index - 1]?.id, nextId: siblings[index + 1]?.id };
};

const PAUSE_KEYS: Record<string, true> = { "PageUp": true, "PageDown": true, "Home": true, " ": true };

/** Wheel, touch and keys over the drawer or the sidebar scroll those, not the page Follow moves. */
const insideAside = (target: EventTarget | null): boolean => {
  return target instanceof Element && target.closest("aside") !== null;
};

/** A press on the page's own scrollbar: the root element is the target and the pointer is past its client width. */
const onPageScrollbar = (event: PointerEvent): boolean => {
  const root = document.documentElement;
  return event.target === root && (event.clientX >= root.clientWidth || event.clientY >= root.clientHeight);
};

/**
 * The call open in the drawer, kept in the route's `?call=` on any tab, plus Follow and its pause inputs.
 * Inside RunDataContext and RunModelProvider.
 */
export const InspectorProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const route = useRoute();
  const { blocks } = useRunModel();
  const data = useRunData();
  const calls = data.detail.calls;
  const status = data.detail.summary.status;
  const runRunning = data.running;
  const selectedId = route.page === "run" ? route.call : undefined;

  const selectedRef = useRef(selectedId);
  const [selection] = useState(createSelectionStore);
  useLayoutEffect(() => {
    selectedRef.current = selectedId;
    selection.set(selectedId);
  }, [selectedId, selection]);

  const [request, setRequest] = useState<OpenRequest | undefined>(undefined);
  const [handOpened, setHandOpened] = useState(false);
  const nonce = useRef(0);

  const [followSetting, setFollowSetting] = useState(true);
  const [paused, setPaused] = useState(false);
  const follow = followSetting && status !== "stopped" && status !== "failed";
  const followPaused = follow && paused;

  const { prevId, nextId } = useMemo(() => neighbours(blocks, calls, selectedId), [blocks, calls, selectedId]);
  const prevRef = useRef(prevId);
  const nextRef = useRef(nextId);
  useLayoutEffect(() => {
    prevRef.current = prevId;
    nextRef.current = nextId;
  }, [prevId, nextId]);

  const liveTarget = useMemo(() => {
    if (!runRunning || selectedId === undefined) {
      return undefined;
    }
    const selected = calls.find(call => call.id === selectedId);
    if (selected === undefined || selected.status === "running") {
      return undefined;
    }
    return calls.findLast(call => call.status === "running" && call.id !== selectedId)?.id;
  }, [calls, runRunning, selectedId]);
  const liveRef = useRef(liveTarget);
  useLayoutEffect(() => {
    liveRef.current = liveTarget;
  }, [liveTarget]);

  const open = useCallback((id: string, options?: OpenOptions) => {
    nonce.current += 1;
    setRequest({ ...options, id, nonce: nonce.current });
    setHandOpened(true);
    setPaused(true);
    const current = selectedRef.current;
    if (current !== id) {
      setCall(id, current === undefined ? "push" : "replace");
    }
  }, []);

  const close = useCallback(() => {
    if (selectedRef.current === undefined) {
      return;
    }
    setHandOpened(false);
    setCall(undefined, "replace");
  }, []);

  const step = useCallback((dir: -1 | 1) => {
    const target = dir === -1 ? prevRef.current : nextRef.current;
    if (selectedRef.current === undefined || target === undefined) {
      return;
    }
    setCall(target, "replace");
  }, []);

  const openLive = useCallback(() => {
    const target = liveRef.current;
    if (target !== undefined) {
      setCall(target, "replace");
    }
  }, []);

  const setFollow = useCallback((on: boolean) => {
    setFollowSetting(on);
    setPaused(false);
  }, []);

  const followRef = useRef({ follow, followPaused });
  useLayoutEffect(() => {
    followRef.current = { follow, followPaused };
  }, [follow, followPaused]);

  const toggleFollow = useCallback(() => {
    const current = followRef.current;
    if (current.follow && current.followPaused) {
      setPaused(false);
      return;
    }
    setFollowSetting(!current.follow);
    setPaused(false);
  }, []);

  /* Manual input pauses Follow. These inputs are heard directly, never `scroll`, which Follow's own scrolling fires. */
  useEffect(() => {
    if (!follow || paused) {
      return;
    }
    const pause = (): void => {
      setPaused(true);
    };
    const handleWheel = (event: Event): void => {
      if (!insideAside(event.target)) {
        pause();
      }
    };
    const handleKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTextField(event.target) || insideAside(event.target)) {
        return;
      }
      if (PAUSE_KEYS[event.key]) {
        pause();
      }
    };
    const handlePointer = (event: PointerEvent): void => {
      if (onPageScrollbar(event)) {
        pause();
      }
    };
    window.addEventListener("wheel", handleWheel, { passive: true });
    window.addEventListener("touchstart", handleWheel, { passive: true });
    window.addEventListener("keydown", handleKey);
    window.addEventListener("pointerdown", handlePointer);
    window.addEventListener(MANUAL_INPUT_EVENT, pause);
    return () => {
      window.removeEventListener("wheel", handleWheel);
      window.removeEventListener("touchstart", handleWheel);
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("pointerdown", handlePointer);
      window.removeEventListener(MANUAL_INPUT_EVENT, pause);
    };
  }, [follow, paused]);

  /* End resumes a paused Follow; FlowTab then jumps to the newest block. */
  useEffect(() => {
    if (!follow || !paused) {
      return;
    }
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key !== "End" || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTextField(event.target) || insideAside(event.target)) {
        return;
      }
      setPaused(false);
    };
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
    };
  }, [follow, paused]);

  const hotkeys = useMemo(() => ({
    "[": () => step(-1),
    "]": () => step(1),
    "f": toggleFollow,
    "Escape": () => {
      if (document.querySelector(":popover-open") === null) {
        close();
      }
    },
  }), [close, step, toggleFollow]);
  useHotkeys(hotkeys);

  const actions = useMemo<InspectorActions>(
    () => ({ open, close, step, openLive, setFollow, toggleFollow, selection }),
    [open, close, step, openLive, setFollow, toggleFollow, selection],
  );
  const state = useMemo<InspectorState>(
    () => ({ selectedId, follow, followPaused, liveTarget, handOpened: handOpened && selectedId !== undefined, request, prevId, nextId }),
    [selectedId, follow, followPaused, liveTarget, handOpened, request, prevId, nextId],
  );

  return createElement(ActionsContext, { value: actions }, createElement(StateContext, { value: state }, children));
};

/** The stable actions only: components that open calls but never show the selection use this and skip its updates. */
export const useInspectorActions = (): InspectorActions => {
  const actions = use(ActionsContext);
  if (actions === null) {
    throw new Error("useInspectorActions must be used inside InspectorProvider.");
  }
  return actions;
};

export const useInspector = (): Inspector => {
  const actions = useInspectorActions();
  const state = use(StateContext);
  if (state === null) {
    throw new Error("useInspector must be used inside InspectorProvider.");
  }
  return useMemo(() => ({ ...actions, ...state }), [actions, state]);
};

/** Whether `id` is the call in the drawer; re-renders only when that answer flips. */
export const useIsOpenCall = (id: string): boolean => {
  const { selection } = useInspectorActions();
  return useSyncExternalStore(selection.subscribe, () => selection.get() === id);
};
