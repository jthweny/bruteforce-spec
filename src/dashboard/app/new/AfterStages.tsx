import { useCallback, useState, type ChangeEvent, type FC } from "react";
import { useMemory } from "../hooks/useMemory.ts";
import { cn } from "../lib/cn.ts";
import { fieldDomId, goalStep, passesBlock, type ApprovalMode, type AutoSize } from "../lib/setup.ts";
import { findTemplate } from "../lib/templates.ts";
import { input, tag } from "../ui/styles.ts";
import { FlagField } from "./FlagField.tsx";
import { StageControls } from "./StageControls.tsx";
import { StageRow, type StageProps } from "./StageRow.tsx";

type ApprovalOption = {
  mode: ApprovalMode;
  title: string;
  detail: string;
  why: string;
};

const APPROVALS: readonly ApprovalOption[] = [
  {
    mode: "manual",
    title: "Manual approval",
    detail: "Pauses with a chime after spec.md. Approve, reject or defer each item with a one-line reason logged to .bruteforce-spec/taste.jsonl.",
    why: "Greyed out because Auto-approve is on, so the run never pauses for you. Click to pause for your picks instead.",
  },
  {
    mode: "auto",
    title: "Auto-approve",
    detail: "The taste judge scores items against your past taste ledger decisions within these size and count caps without pausing.",
    why: "Greyed out because Manual approval is on, so the run waits for your picks. Click to let the taste judge pick within the caps.",
  },
];

const SIZES: readonly { size: AutoSize; label: string }[] = [
  { size: "small", label: "Small" },
  { size: "medium", label: "Medium" },
  { size: "large", label: "Large" },
];

export const ReviewStage: FC<StageProps> = ({ setup }) => {
  const { draft, set } = setup;
  const memory = useMemory();
  const onToggleLearn = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const checked = event.currentTarget.checked;
    set("learnProposals", checked);
    void memory.updatePrefs({ learnFromProposals: checked });
  }, [memory, set]);

  const step = goalStep("review", draft);
  return (
    <StageRow
      setup={setup}
      id="review"
      title={step?.title ?? "Item review"}
      hint={step?.hint ?? "Extracts up to 15 self-contained work items (5 small, 5 medium, 5 large) from spec.md so you or the taste judge pick what gets built"}
    >
      {findTemplate(draft.templateId)?.manualReviewReason
        ? <p className="text-sm font-medium text-ink">Manual approval</p>
        : <ApprovalBoxes setup={setup} />}
      <div className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-line/70 pt-1.5">
        <StageControls setup={setup} control="propose" modelLabel="Item & taste model" thinkingLabel="Thinking" />
        {draft.approval === "manual" ? (
          <label
            title="During the 15-item pause, asks whether the suggested ideas were good and why you approved or skipped them so future agents improve"
            className="flex items-center gap-1.5 text-xs text-ink-2"
          >
            <input
              type="checkbox"
              checked={draft.learnProposals}
              onChange={onToggleLearn}
              className="size-3.5 shrink-0 accent-accent"
            />
            Learn from my item approvals &amp; feedback for future agents
          </label>
        ) : null}
      </div>
    </StageRow>
  );
};

const ApprovalBoxes: FC<StageProps> = ({ setup }) => {
  const { draft, selectApproval } = setup;
  const [hovered, setHovered] = useState<ApprovalMode | undefined>(undefined);
  const why = APPROVALS.find(item => item.mode === hovered && item.mode !== draft.approval)?.why;
  return (
    <div className="w-full space-y-1">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {APPROVALS.map(item => (
          <ApprovalBox key={item.mode} setup={setup} item={item} active={draft.approval === item.mode} onHover={setHovered} onSelect={selectApproval} />
        ))}
      </div>
      <p role="status" className={cn("rounded-control px-2 py-1 text-xs transition-colors duration-(--dur-press)", why ? "bg-sunken text-ink" : "text-ink-3")}>
        {why ?? "Point at the greyed-out box to see why it is off; click it to switch."}
      </p>
    </div>
  );
};

type ApprovalBoxProps = StageProps & {
  item: ApprovalOption;
  active: boolean;
  onHover: (mode: ApprovalMode | undefined) => void;
  onSelect: (mode: ApprovalMode) => void;
};

const ApprovalBox: FC<ApprovalBoxProps> = ({ setup, item, active, onHover, onSelect }) => {
  const select = useCallback(() => {
    onSelect(item.mode);
  }, [item.mode, onSelect]);
  const enter = useCallback(() => {
    onHover(item.mode);
  }, [item.mode, onHover]);
  const leave = useCallback(() => {
    onHover(undefined);
  }, [onHover]);
  return (
    <div className={cn("relative rounded-control border p-2", active ? "border-accent-line bg-accent-soft" : "border-line bg-sunken/60")}>
      <div inert={!active} className={cn("space-y-1", !active && "opacity-50")}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-ink">{item.title}</span>
          <span className={tag({ tone: active ? "live" : "plain" })}>{active ? "On" : "Off"}</span>
        </div>
        <p className="text-xs text-ink-2">{item.detail}</p>
        {item.mode === "auto" ? <AutoCaps setup={setup} /> : null}
      </div>
      {active ? null : (
        <button
          type="button"
          onClick={select}
          onMouseEnter={enter}
          onMouseLeave={leave}
          onFocus={enter}
          onBlur={leave}
          aria-label={`Use ${item.title}`}
          title={item.why}
          className="absolute inset-0 rounded-control transition-colors duration-(--dur-press) hover:bg-sunken/40"
        />
      )}
    </div>
  );
};

const AutoCaps: FC<StageProps> = ({ setup }) => {
  const { draft, toggleAutoSize } = setup;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-1.5">
      {SIZES.map(item => (
        <SizeCheck key={item.size} size={item.size} label={item.label} checked={draft.autoSizes.includes(item.size)} onToggle={toggleAutoSize} />
      ))}
      <FlagField setup={setup} name="max-approve" width="xs" />
    </div>
  );
};

type SizeCheckProps = {
  size: AutoSize;
  label: string;
  checked: boolean;
  onToggle: (size: AutoSize) => void;
};

const SizeCheck: FC<SizeCheckProps> = ({ size, label, checked, onToggle }) => {
  const toggle = useCallback(() => {
    onToggle(size);
  }, [onToggle, size]);
  return (
    <label title="Size tiers the taste judge may approve; at least one stays checked" className="flex items-center gap-1.5 text-sm text-ink-2">
      <input type="checkbox" checked={checked} onChange={toggle} className="size-3.5 shrink-0 accent-accent" />
      {label}
    </label>
  );
};

export const ImplementStage: FC<StageProps> = ({ setup }) => {
  const { draft } = setup;
  const step = goalStep("implement", draft);
  return (
    <StageRow
      setup={setup}
      id="implement"
      title={step?.title ?? "Implement"}
      hint={step?.hint ?? "Plans file-disjoint slices from spec.md, runs coding agents in parallel git worktrees, and merges them cleanly"}
    >
      <FlagField setup={setup} name="build-agents" width="xs" />
      <StageControls
        setup={setup}
        control="build"
        modelLabel="Builder model"
        thinkingLabel="Builder thinking"
        parallel
        showAtOnce={false}
      />
      <span className="w-full text-xs text-ink-3">
        {draft.reviewItems ? "Implements only the approved spec items." : "Implements the whole spec.md."} Requires a git repository with at least one commit.
      </span>
    </StageRow>
  );
};

export const VerifyStage: FC<StageProps> = ({ setup }) => {
  const step = goalStep("verify", setup.draft);
  return (
    <StageRow
      setup={setup}
      id="verify"
      title={step?.title ?? "Verify"}
      hint={step?.hint ?? "Runs your check commands inside the integration worktree; runs one repair agent on failure and rolls back cleanly if checks still fail"}
    >
      <FlagField setup={setup} name="verify-cmd" width="xl" />
      <FlagField setup={setup} name="e2e-cmd" width="lg" />
    </StageRow>
  );
};

export const RepeatStage: FC<StageProps> = ({ setup }) => {
  const { draft, errors, set, apply } = setup;
  const block = passesBlock(draft);
  const onPasses = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("passes", event.currentTarget.value);
  }, [set]);
  const onClone = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("clone", event.currentTarget.checked);
  }, [set]);
  const fixPasses = useCallback(() => {
    if (block?.fix) {
      apply(block.fix);
    }
  }, [apply, block]);
  return (
    <StageRow
      setup={setup}
      id="repeat"
      title="Repeat"
      hint="Runs back-to-back passes for unattended evolution; each pass reads the updated repo and taste ledger before planning"
    >
      <label
        htmlFor={fieldDomId("passes")}
        title={errors.passes ?? block?.reason ?? "Number of full pipeline passes to run back-to-back"}
        className="flex items-center gap-1.5 text-sm text-ink-2"
      >
        <span>Passes</span>
        <input
          id={fieldDomId("passes")}
          value={block ? "1" : draft.passes}
          disabled={block !== undefined}
          onChange={onPasses}
          inputMode="numeric"
          aria-invalid={errors.passes !== undefined}
          className={input({ mono: true, invalid: errors.passes !== undefined, class: "h-6 w-12 px-1.5" })}
        />
      </label>
      {block ? (
        <span className="text-xs text-ink-2">
          {block.reason}
          {block.fix ? (
            <button type="button" onClick={fixPasses} className="ml-1 font-medium text-accent hover:underline">
              {block.fix.label}
            </button>
          ) : null}
        </span>
      ) : null}
      <label
        title="Copies the repo with git clone --local into a sandbox folder first so your working tree is untouched"
        className="flex items-center gap-1.5 text-sm text-ink-2"
      >
        <input type="checkbox" checked={draft.clone} onChange={onClone} className="size-3.5 shrink-0 accent-accent" />
        Work in a git clone sandbox
      </label>
    </StageRow>
  );
};
