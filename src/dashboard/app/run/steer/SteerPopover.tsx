import { useCallback, useEffect, useId, type ChangeEvent, type FC, type FormEvent, type KeyboardEvent } from "react";
import type { ResumeRequest } from "../../../api.ts";
import type { RunAction } from "../../hooks/useRunActions.ts";
import { DEFAULT_MORE_ROUNDS, RESUME_FIELDS, type ResumeForm, type ResumeKey } from "../../hooks/useResumeForm.ts";
import { ActionMessage } from "../../ui/ActionMessage.tsx";
import { Button } from "../../ui/Button.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { hidePopover, Popover } from "../../ui/Popover.tsx";
import { button, help, input, label } from "../../ui/styles.ts";

import { ResumeOptions } from "./ResumeOptions.tsx";
/** Stopped or failed runs continue; completed runs keep going with more rounds (3 by default). */
export type SteerVariant = "continue" | "keep-going";

type SteerPopoverProps = {
  variant: SteerVariant;
  form: ResumeForm;
  resume: RunAction<[request: ResumeRequest]>;
};

/** What a submit sends: Keep going always asks for rounds, 3 when the field is empty. */
export const steerRequest = (variant: SteerVariant, form: ResumeForm): ResumeRequest => {
  return variant === "keep-going" ? { ...form.request, moreRounds: form.request.moreRounds ?? DEFAULT_MORE_ROUNDS } : form.request;
};

const submitLabel = (variant: SteerVariant, form: ResumeForm, pending: boolean): string => {
  if (variant === "continue") {
    return pending ? "Starting the run again" : form.hasFollowUp ? "Continue with the follow-up" : "Continue the run";
  }
  const rounds = form.request.moreRounds ?? DEFAULT_MORE_ROUNDS;
  return pending ? "Starting the rounds" : form.hasFollowUp ? `Send the follow-up and run ${rounds} more rounds` : `Run ${rounds} more rounds`;
};

/**
 * Steer (stopped or failed) and Keep going (completed): a manual popover form that closes only on Cancel, Esc
 * or a successful submit. The fields are the RunBar's stored draft; pending and errors show inside.
 */
export const SteerPopover: FC<SteerPopoverProps> = ({ variant, form, resume }) => {
  const id = useId();
  const blocked = form.invalid.length > 0 || form.moreRoundsInvalid;
  const pending = resume.state.status === "pending";
  const { clear } = form;

  useEffect(() => {
    if (resume.state.status === "done") {
      hidePopover(id);
      clear();
    }
  }, [clear, id, resume.state.status]);

  const submit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!blocked) {
      resume.run(steerRequest(variant, form));
    }
  }, [blocked, form, resume, variant]);
  const submitOnModEnter = useCallback((event: KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.repeat && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.requestSubmit();
    }
  }, []);
  const cancel = useCallback(() => {
    hidePopover(id);
  }, [id]);

  const triggerLabel = variant === "continue" ? "Steer" : "Keep going";
  return (
    <Popover
      id={id}
      mode="manual"
      label={triggerLabel}
      align="end"
      className="w-90"
      trigger={props => (
        <button type="button" {...props} className={button({ intent: "secondary" })}>
          {triggerLabel}
        </button>
      )}
    >
      <form onSubmit={submit} onKeyDown={submitOnModEnter} className="space-y-3">
        <ResumeOptions form={form} />
        <SteerFields form={form} disabled={pending} roundsPlaceholder={variant === "keep-going" ? String(DEFAULT_MORE_ROUNDS) : "none"} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" intent="primary" disabled={pending || blocked} title="⌘↵" aria-keyshortcuts="Meta+Enter Control+Enter">
            {submitLabel(variant, form, pending)}
          </Button>
          <Button intent="quiet" onClick={cancel}>
            Cancel
          </Button>
        </div>
        <ActionMessage state={resume.state} />
      </form>
    </Popover>
  );
};

type SteerFieldsProps = {
  form: ResumeForm;
  disabled: boolean;
  /** What an empty "More rounds" field means for this run. */
  roundsPlaceholder: string;
};

/** Follow-up, more rounds and the limits: Steer, Keep going and "Stop, then continue with…" share them. */
export const SteerFields: FC<SteerFieldsProps> = ({ form, disabled, roundsPlaceholder }) => {
  const id = useId();
  const roundsError = `${id}-rounds-error`;
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <label htmlFor={`${id}-follow-up`} className={label()}>
          Follow-up
        </label>
        <textarea
          id={`${id}-follow-up`}
          value={form.followUp}
          onChange={form.onFollowUp}
          disabled={disabled}
          placeholder="What to change, add or look at harder"
          className={input({ kind: "area" })}
        />
      </div>
      <div className="max-w-48 space-y-1">
        <label htmlFor={`${id}-more-rounds`} className={label()}>
          More rounds
        </label>
        <input
          id={`${id}-more-rounds`}
          inputMode="numeric"
          value={form.moreRounds}
          onChange={form.onMoreRounds}
          disabled={disabled}
          placeholder={roundsPlaceholder}
          aria-invalid={form.moreRoundsInvalid}
          aria-describedby={form.moreRoundsInvalid ? roundsError : undefined}
          className={input({ mono: true, invalid: form.moreRoundsInvalid })}
        />
        {form.moreRoundsInvalid ? (
          <p id={roundsError} className="text-sm text-bad">
            Use a whole number above 0.
          </p>
        ) : null}
      </div>
      <Disclosure title="Change limits before continuing" aside="optional">
        <div className="grid gap-3">
          {RESUME_FIELDS.map(field => (
            <ResumeField
              key={field.key}
              idPrefix={id}
              name={field.key}
              label={field.label}
              value={form.values[field.key]}
              invalid={form.invalid.includes(field.key)}
              disabled={disabled}
              onChange={form.onChange}
            />
          ))}
        </div>
        <p className={help({ class: "mt-2" })}>Whole numbers. Empty fields keep the run's current limits; a follow-up grows the call and time budget to fit its rounds.</p>
      </Disclosure>
    </div>
  );
};

type ResumeFieldProps = {
  idPrefix: string;
  name: ResumeKey;
  label: string;
  value: string;
  invalid: boolean;
  disabled: boolean;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
};

const ResumeField: FC<ResumeFieldProps> = ({ idPrefix, name, label: text, value, invalid, disabled, onChange }) => {
  const id = `${idPrefix}-${name}`;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={label()}>
        {text}
      </label>
      <input
        id={id}
        name={name}
        inputMode="numeric"
        value={value}
        onChange={onChange}
        disabled={disabled}
        aria-invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        className={input({ mono: true, invalid })}
      />
      {invalid ? (
        <p id={`${id}-error`} className="text-sm text-bad">
          Use a whole number above 0.
        </p>
      ) : null}
    </div>
  );
};
