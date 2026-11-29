import { useCallback, useEffect, useState } from "react";

export type CopyState = "idle" | "copied" | "failed";

const RESET_MS = 2000;

export const useCopy = (text: string): { state: CopyState; copy: () => void } => {
  const [state, setState] = useState<CopyState>("idle");

  useEffect(() => {
    if (state === "idle") {
      return;
    }
    const timer = setTimeout(() => {
      setState("idle");
    }, RESET_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [state]);

  const copy = useCallback(() => {
    navigator.clipboard.writeText(text).then(
      () => {
        setState("copied");
      },
      () => {
        setState("failed");
      },
    );
  }, [text]);

  return { state, copy };
};
