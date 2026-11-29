import type { FC } from "react";
import { useLiveText } from "../hooks/liveStore.ts";
import { useAutoScroll } from "../hooks/useAutoScroll.ts";
import { cn } from "../lib/cn.ts";
import { Button } from "./Button.tsx";

/** A sunken code block: machine text reads as recessed into whatever layer holds it. */
const BOX = "max-h-144 overflow-auto rounded-panel border border-line bg-sunken p-3 font-mono text-sm break-words whitespace-pre-wrap text-ink";

type RawTextProps = {
  text: string;
  /**
   * Streaming: the live store path for this text. It then reads the store once per animation frame,
   * stays pinned to the bottom unless the reader scrolls up, and shows the live caret.
   */
  livePath?: string;
  className?: string;
};

/** Machine text as written: prompts, raw answers, logs. */
export const RawText: FC<RawTextProps> = ({ text, livePath, className }) => {
  if (livePath !== undefined) {
    return <LiveRawText text={text} livePath={livePath} className={className} />;
  }
  return (
    <pre tabIndex={0} className={cn(BOX, className)}>
      {text}
    </pre>
  );
};

type LiveRawTextProps = {
  text: string;
  livePath: string;
  className?: string;
};

/** Kept apart from RawText so only live text touches the run's live store. */
const LiveRawText: FC<LiveRawTextProps> = ({ text, livePath, className }) => {
  const live = useLiveText(livePath, 0) ?? text;
  const { ref, onScroll, pinned, jumpToEnd } = useAutoScroll<HTMLPreElement>(live);
  return (
    <div className="relative">
      <pre ref={ref} onScroll={onScroll} tabIndex={0} aria-live="off" className={cn(BOX, className)}>
        {live}
        <span aria-hidden="true" className="ml-px inline-block h-3.5 w-[1.5px] bg-accent align-text-bottom" />
      </pre>
      {pinned ? null : (
        <Button size="sm" onClick={jumpToEnd} className="absolute right-3 bottom-2">
          Jump to live
        </Button>
      )}
    </div>
  );
};
