import { useCallback, useRef, useState, type FC } from "react";
import { THINKING_LEVELS_ORDER, type Thinking } from "../../../contracts.ts";
import { cn } from "../lib/cn.ts";
import { useOutsideDismiss } from "../hooks/useOutsideDismiss.ts";
import { segment, segmentGroup } from "../ui/styles.ts";

const SHORT_LABELS: Readonly<Record<Thinking, string>> = {
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

type ThinkingToggleProps = {
  label?: string;
  /** Explicit level, or undefined/"" when following the stage/run default. */
  value: Thinking | "" | undefined;
  /** Label for the default pill, e.g. "auto" or "low (stage)". */
  defaultLabel: string;
  defaultHint: string;
  onChange: (value: Thinking | undefined) => void;
  disabled?: boolean;
};

/**
 * Compact expandable thinking control: stays collapsed as a single quiet pill (`Thinking: auto ▸`)
 * so stage rows remain uncluttered when using defaults, and expands inline on click to pick
 * `auto` / `low` / `med` / `high` / `xhigh` / `max`.
 */
export const ThinkingToggle: FC<ThinkingToggleProps> = ({
  label = "Thinking",
  value,
  defaultLabel,
  defaultHint,
  onChange,
  disabled = false,
}) => {
  const [expanded, setExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const collapse = useCallback(() => {
    setExpanded(false);
  }, []);
  useOutsideDismiss(rootRef, expanded, collapse);

  const activeText = value ? SHORT_LABELS[value] : defaultLabel;
  const hasOverride = Boolean(value);

  const selectDefault = useCallback(() => {
    onChange(undefined);
    setExpanded(false);
  }, [onChange]);

  const selectLevel = useCallback((level: Thinking) => {
    onChange(level);
    setExpanded(false);
  }, [onChange]);

  if (!expanded || disabled) {
    return (
      <div className="inline-flex items-center text-xs">
        <button
          type="button"
          disabled={disabled}
          aria-expanded={false}
          title={defaultHint}
          onClick={() => setExpanded(true)}
          className={cn(
            "inline-flex h-6 items-center gap-1.5 rounded-control border px-2 text-xs transition-colors duration-(--dur-press)",
            disabled
              ? "cursor-not-allowed border-line bg-sunken/60 text-ink-3"
              : hasOverride
                ? "border-accent-line bg-accent-soft font-medium text-ink"
                : "border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink",
          )}
        >
          <span className="text-ink-3">{label}:</span>
          <span className="font-mono text-ink">{activeText}</span>
          <svg aria-hidden="true" viewBox="0 0 10 10" className="size-2.5 shrink-0 text-ink-3">
            <path d="M3.5 2 6.5 5 3.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          </svg>
        </button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="inline-flex flex-wrap items-center gap-1.5 text-xs text-ink-2">
      <button
        type="button"
        aria-expanded={true}
        onClick={() => setExpanded(false)}
        className="inline-flex items-center gap-1 font-medium text-ink hover:text-accent"
      >
        <span>{label}</span>
        <span aria-hidden="true" className="text-ink-3">▾</span>
      </button>
      <div role="group" aria-label={label} className={segmentGroup()}>
        <button
          type="button"
          aria-pressed={!value}
          onClick={selectDefault}
          title={defaultHint}
          className={segment()}
        >
          {defaultLabel}
        </button>
        {THINKING_LEVELS_ORDER.map(level => (
          <ThinkingPill key={level} level={level} active={value === level} onSelect={selectLevel} />
        ))}
      </div>
    </div>
  );
};

type ThinkingPillProps = {
  level: Thinking;
  active: boolean;
  onSelect: (level: Thinking) => void;
};

const ThinkingPill: FC<ThinkingPillProps> = ({ level, active, onSelect }) => {
  const handleClick = useCallback(() => {
    onSelect(level);
  }, [level, onSelect]);
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={handleClick}
      title={`Run at ${level} thinking effort`}
      className={segment()}
    >
      {SHORT_LABELS[level]}
    </button>
  );
};
