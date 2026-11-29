import { useCallback, useMemo, type ChangeEvent } from "react";
import type { ResumeRequest } from "../../api.ts";
import { useStoredDraft } from "./useStoredDraft.ts";

export const RESUME_FIELDS = [
  { key: "timeLimitMinutes", label: "Time limit, in minutes of active time" },
  { key: "callTimeoutMinutes", label: "Call timeout, in minutes" },
  { key: "maxCalls", label: "Most calls in the whole run" },
  { key: "maxRounds", label: "Most challenge rounds" },
  { key: "parallel", label: "Calls at the same time" },
] as const satisfies readonly { key: keyof ResumeRequest; label: string }[];

export type ResumeKey = (typeof RESUME_FIELDS)[number]["key"];

/** Rounds a finished run gets when the reader leaves the field empty; the CLI's DEFAULT_MORE_ROUNDS. */
export const DEFAULT_MORE_ROUNDS = 3;

const WHOLE = /^[1-9]\d*$/;

type ResumeDraft = {
  values: Record<ResumeKey, string>;
  followUp: string;
  moreRounds: string;
};

const EMPTY: ResumeDraft = {
  values: { timeLimitMinutes: "", callTimeoutMinutes: "", maxCalls: "", maxRounds: "", parallel: "" },
  followUp: "",
  moreRounds: "",
};

const isResumeKey = (value: string): value is ResumeKey => {
  return RESUME_FIELDS.some(field => field.key === value);
};

export type ResumeForm = {
  values: Record<ResumeKey, string>;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  /** Limit fields that hold something other than a whole number. */
  invalid: ResumeKey[];
  followUp: string;
  onFollowUp: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  hasFollowUp: boolean;
  moreRounds: string;
  onMoreRounds: (event: ChangeEvent<HTMLInputElement>) => void;
  moreRoundsInvalid: boolean;
  /** Anything typed: a follow-up, more rounds or a limit. */
  touched: boolean;
  /** The body for POST /api/runs/:id/resume. */
  request: ResumeRequest;
  /** Drops the stored draft after a successful submit. */
  clear: () => void;
};

/**
 * What Continue, Steer and Keep going send: an optional follow-up in the reader's words, extra rounds, and limits.
 * Empty fields keep the run's current values; the run grows its call and time budget to fit a follow-up by itself.
 * The fields are a draft kept per run in localStorage, so a closed tab or a stray click loses nothing.
 */
export const useResumeForm = (runId: string): ResumeForm => {
  const [draft, setDraft, clear] = useStoredDraft<ResumeDraft>(`bruteforce-spec:steer:${runId}`, EMPTY);
  const { values, followUp, moreRounds } = draft;

  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.currentTarget;
    if (isResumeKey(name)) {
      setDraft(current => ({ ...current, values: { ...current.values, [name]: value } }));
    }
  }, [setDraft]);
  const onFollowUp = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    const { value } = event.currentTarget;
    setDraft(current => ({ ...current, followUp: value }));
  }, [setDraft]);
  const onMoreRounds = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const { value } = event.currentTarget;
    setDraft(current => ({ ...current, moreRounds: value }));
  }, [setDraft]);

  const invalid = useMemo(() => RESUME_FIELDS.filter(field => values[field.key].trim() !== "" && !WHOLE.test(values[field.key].trim())).map(field => field.key), [values]);
  const moreRoundsInvalid = moreRounds.trim() !== "" && !WHOLE.test(moreRounds.trim());
  const hasFollowUp = followUp.trim() !== "";
  const touched = hasFollowUp || moreRounds.trim() !== "" || RESUME_FIELDS.some(field => values[field.key].trim() !== "");

  const request = useMemo(() => {
    const body: ResumeRequest = {};
    for (const field of RESUME_FIELDS) {
      const value = values[field.key].trim();
      if (WHOLE.test(value)) {
        body[field.key] = Number(value);
      }
    }
    if (followUp.trim()) {
      body.followUp = followUp;
    }
    if (WHOLE.test(moreRounds.trim())) {
      body.moreRounds = Number(moreRounds.trim());
    }
    return body;
  }, [values, followUp, moreRounds]);

  return { values, onChange, invalid, followUp, onFollowUp, hasFollowUp, moreRounds, onMoreRounds, moreRoundsInvalid, touched, request, clear };
};
