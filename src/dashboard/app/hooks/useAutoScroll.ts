import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

const PIN_SLACK_PX = 32;

type AutoScroll<T> = {
  ref: RefObject<T | null>;
  onScroll: () => void;
  /** False once the reader has scrolled up to read; the box then stops following the end. */
  pinned: boolean;
  /** Back to the end, following it again. */
  jumpToEnd: () => void;
};

/** Keeps a scroll box at its end while text grows, unless the reader has scrolled up to read. */
export const useAutoScroll = <T extends HTMLElement>(content: string): AutoScroll<T> => {
  const ref = useRef<T>(null);
  const pinnedRef = useRef(true);
  const [pinned, setPinned] = useState(true);

  const onScroll = useCallback(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    pinnedRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < PIN_SLACK_PX;
    setPinned(pinnedRef.current);
  }, []);

  const jumpToEnd = useCallback(() => {
    const element = ref.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
    pinnedRef.current = true;
    setPinned(true);
  }, []);

  useLayoutEffect(() => {
    const element = ref.current;
    if (element && pinnedRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [content]);

  return { ref, onScroll, pinned, jumpToEnd };
};
