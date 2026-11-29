import type { FC } from "react";
import { useCopy } from "../hooks/useCopy.ts";
import { Button } from "./Button.tsx";

type CopyButtonProps = {
  text: string;
  label?: string;
  className?: string;
};

/** A 24 px quiet Copy for spec text, paths and commands; it says Copied or Copy failed for two seconds. */
export const CopyButton: FC<CopyButtonProps> = ({ text, label = "Copy", className }) => {
  const { state, copy } = useCopy(text);
  return (
    <Button intent="quiet" size="sm" onClick={copy} aria-live="polite" className={className}>
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
    </Button>
  );
};
