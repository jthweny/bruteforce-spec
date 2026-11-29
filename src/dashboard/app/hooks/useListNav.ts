import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type RefCallback } from "react";
import { isTextField } from "./useHotkeys.ts";

type ListNavOptions = {
  /** Item ids in reading order; a grid lists them row by row. */
  ids: readonly string[];
  /** Set for a 2-D grid: ←/→ then move within a row and ↑/↓ jump by this many items. */
  columns?: number;
  onOpen: (id: string) => void;
};

type ContainerProps = {
  ref: RefCallback<HTMLElement>;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
};

type ItemProps<T> = {
  "ref": RefCallback<T>;
  "tabIndex": 0 | -1;
  "data-nav-id": string;
  "onFocus": () => void;
};

type ListNav<T> = {
  containerProps: ContainerProps;
  itemProps: (id: string) => ItemProps<T>;
};

/**
 * Roving tabindex: the list or grid is one Tab stop, ↑/↓ or j/k move, ←/→ too in a grid, Home/End jump,
 * Enter opens. When an update unmounts the focused item, focus returns to the same id, or to its old position.
 */
export const useListNav = <T extends HTMLElement>({ ids, columns, onOpen }: ListNavOptions): ListNav<T> => {
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [lastIndex, setLastIndex] = useState(0);
  const container = useRef<HTMLElement | null>(null);
  const elements = useRef(new Map<string, T>());
  const refCallbacks = useRef(new Map<string, RefCallback<T>>());
  /** Set while focus is inside the list. */
  const focusInside = useRef(false);
  /** Set when the focused item unmounted in a commit, so focus must be put back. */
  const lostFocus = useRef(false);

  const activeIndex = activeId === undefined ? -1 : ids.indexOf(activeId);
  const current = activeIndex >= 0 ? activeId : ids[Math.min(lastIndex, ids.length - 1)];

  useLayoutEffect(() => {
    if (activeIndex >= 0) {
      setLastIndex(activeIndex);
    }
  }, [activeIndex]);

  const focusId = useCallback((id: string | undefined) => {
    if (id === undefined) {
      return;
    }
    setActiveId(id);
    elements.current.get(id)?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!lostFocus.current || current === undefined) {
      return;
    }
    const active = document.activeElement;
    if (active === null || active === document.body || container.current?.contains(active) !== true) {
      lostFocus.current = false;
      focusId(current);
    }
  }, [ids, current, focusId]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing || isTextField(event.target)) {
      return;
    }
    const index = current === undefined ? -1 : ids.indexOf(current);
    if (index === -1) {
      return;
    }
    if (event.key === "Enter" && current !== undefined) {
      event.preventDefault();
      onOpen(current);
      return;
    }
    const step = columns ?? 1;
    const targets: Record<string, number | undefined> = {
      ArrowDown: index + step,
      j: index + step,
      ArrowUp: index - step,
      k: index - step,
      ArrowRight: columns === undefined ? undefined : index + 1,
      ArrowLeft: columns === undefined ? undefined : index - 1,
      Home: 0,
      End: ids.length - 1,
    };
    const target = targets[event.key];
    if (target === undefined) {
      return;
    }
    event.preventDefault();
    focusId(ids[Math.max(0, Math.min(ids.length - 1, target))]);
  }, [columns, current, focusId, ids, onOpen]);

  const onBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node && event.currentTarget.contains(next))) {
      focusInside.current = false;
    }
  }, []);

  const containerRef = useCallback((element: HTMLElement | null) => {
    container.current = element;
  }, []);

  /* One stable ref callback per id, so re-renders do not detach and reattach every item. */
  const refFor = useCallback((id: string): RefCallback<T> => {
    const cached = refCallbacks.current.get(id);
    if (cached) {
      return cached;
    }
    const callback: RefCallback<T> = element => {
      if (element) {
        elements.current.set(id, element);
        return;
      }
      const previous = elements.current.get(id);
      if (previous !== undefined && focusInside.current && previous.contains(document.activeElement)) {
        lostFocus.current = true;
      }
      elements.current.delete(id);
      refCallbacks.current.delete(id);
    };
    refCallbacks.current.set(id, callback);
    return callback;
  }, []);

  const itemProps = useCallback((id: string): ItemProps<T> => ({
    "ref": refFor(id),
    "tabIndex": id === current ? 0 : -1,
    "data-nav-id": id,
    "onFocus": () => {
      focusInside.current = true;
      setActiveId(id);
    },
  }), [current, refFor]);

  const containerProps = useMemo(() => ({ ref: containerRef, onKeyDown, onBlur }), [containerRef, onKeyDown, onBlur]);

  return { containerProps, itemProps };
};
