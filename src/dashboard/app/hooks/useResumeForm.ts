import { useCallback, useMemo, type ChangeEvent } from "react";
import type { ResumeRequest } from "../../api.ts";
import type { StageControlKey } from "../../../contracts.ts";
import type { RunDetailView } from "../lib/schema.ts";
import { useStoredDraft } from "./useStoredDraft.ts";

export const RESUME_FIELDS = [
  { key: "timeLimitMinutes", label: "Time limit, in minutes of active time" },
  { key: "callTimeoutMinutes", label: "Call timeout, in minutes" },
  { key: "maxCalls", label: "Most calls in the whole run" },
  { key: "maxRounds", label: "Most challenge rounds" },
  { key: "parallel", label: "Calls at the same time" },
] as const satisfies readonly { key: keyof ResumeRequest; label: string }[];
export type ResumeKey = (typeof RESUME_FIELDS)[number]["key"];
export const DEFAULT_MORE_ROUNDS = 3;
const WHOLE = /^[1-9]\d*$/;
type ResumeDraft = {
  values: Record<ResumeKey, string>;
  followUp: string;
  moreRounds: string;
  settings?: Record<string, string>;
  cleared?: string[];
};
const EMPTY: ResumeDraft = {
  values: { timeLimitMinutes: "", callTimeoutMinutes: "", maxCalls: "", maxRounds: "", parallel: "" },
  followUp: "",
  moreRounds: "",
};
const isResumeKey = (value: string): value is ResumeKey => {
  return RESUME_FIELDS.some(field => field.key === value);
};

const STAGE_FIELDS = ["stage-models", "stage-thinking", "stage-parallel"] as const;
type StageField = (typeof STAGE_FIELDS)[number];
type ResumeView = RunDetailView["resume"];

/** Limits are always editable on resume, even when no stages remain. Mirrors `LIMITS` in `src/resume-plan.ts`. */
const LIMIT_SETTINGS: Readonly<Record<string, true>> = {
  "max-rounds": true,
  "max-calls": true,
  "time-limit": true,
  "call-timeout": true,
  parallel: true,
  "max-prompt-chars": true,
};

const STAGE_FIELD_SET: Readonly<Record<string, true>> = {
  "stage-models": true,
  "stage-thinking": true,
  "stage-parallel": true,
};

/** Non-limit settings keyed by the stage(s) that own them. Mirrors `validateSettingsChange` in `src/resume-plan.ts`. */
const SETTING_OWNERS: Readonly<Record<string, readonly StageControlKey[]>> = {
  "seed-models": ["scout", "seeds", "loopback", "rounds"],
  "finish-model": ["write", "propose", "build"],
  "judge-model": ["judges", "propose"],
  "review-model": ["review"],
  build: ["build"],
  "verify-cmd": ["build"],
  "e2e-cmd": ["build"],
  "build-agents": ["build"],
  "auto-approve": ["propose"],
  "max-approve": ["propose"],
  "loopback-top": ["loopback"],
  "web-research-min": ["research"],
  "web-research-calls": ["research"],
  "max-angle-checks": ["angles"],
  "no-review": ["review"],
  "no-search": ["research"],
};

const isSettingAllowed = (name: string, upcoming: readonly string[]): boolean => {
  if (LIMIT_SETTINGS[name]) return true;
  if (name === "model" || name === "thinking") return upcoming.length > 0;
  const owners = SETTING_OWNERS[name];
  return owners !== undefined && owners.some(stage => upcoming.includes(stage));
};

const parseStages = (text = ""): Record<string, string> => Object.fromEntries(text.split(",").flatMap(entry => {
  const split = entry.indexOf("=");
  return split < 1 ? [] : [[entry.slice(0, split).trim(), entry.slice(split + 1).trim()]];
}));
const serializeStages = (values: Record<string, string>): string =>
  Object.entries(values).map(([stage, value]) => `${stage}=${value}`).join(",");

export const scopeSettings = (draft: Pick<ResumeDraft, "settings" | "cleared">, plan: ResumeView) => {
  const settings: Record<string, string> = { ...draft.settings };
  for (const name of draft.cleared ?? []) settings[name] = "";
  const stages = new Map<StageField, Record<string, string>>();
  const upcoming = plan?.upcoming ?? [];
  for (const name of STAGE_FIELDS) {
    const values = parseStages(plan?.values[name]);
    stages.set(name, values);
    const raw = settings[name];
    if (raw === undefined) continue;
    const draftValues = parseStages(raw);
    const changes: Record<string, string> = {};
    for (const stage of upcoming) {
      const value = raw === "" ? "" : draftValues[stage];
      if (value === undefined || value === (values[stage] ?? "")) continue;
      values[stage] = changes[stage] = value;
    }
    // Only an explicit reset can send an empty flag. A draft containing only locked stages is a no-op.
    if (raw === "" && upcoming.length) continue;
    if (Object.keys(changes).length) settings[name] = serializeStages(changes);
    else delete settings[name];
  }
  for (const name of Object.keys(settings)) {
    if (STAGE_FIELD_SET[name]) continue;
    if (!isSettingAllowed(name, upcoming) || settings[name] === (plan?.values[name] ?? "")) {
      delete settings[name];
    }
  }
  return { settings, stages };
};

export type ResumeForm = {
  values: Record<ResumeKey, string>;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  invalid: ResumeKey[];
  followUp: string;
  onFollowUp: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  hasFollowUp: boolean;
  moreRounds: string;
  onMoreRounds: (event: ChangeEvent<HTMLInputElement>) => void;
  moreRoundsInvalid: boolean;
  touched: boolean;
  request: ResumeRequest;
  clear: () => void;
  settingValue: (name: string) => string;
  stageValue: (name: StageField, stage: StageControlKey) => string;
  onStageChange: (name: StageField, stage: StageControlKey, value: string) => void;
  onSettingsChange: (name: string, value: string) => void;
  clearSettings: (names: string[]) => void;
};

/** One stored request covers numeric limits, follow-up, model changes and explicit clears. */
export const useResumeForm = (runId: string, plan: ResumeView): ResumeForm => {
  const [draft, setDraft, clear] = useStoredDraft<ResumeDraft>(`bruteforce-spec:steer:${runId}`, EMPTY);
  const { values, followUp, moreRounds, settings: edits, cleared } = draft;
  const { settings, stages } = useMemo(() => scopeSettings({ settings: edits, cleared }, plan), [edits, cleared, plan]);
  const settingValue = (name: string): string => settings[name] ?? plan?.values[name] ?? "";
  const stageValue = (name: StageField, stage: StageControlKey): string => stages.get(name)?.[stage] ?? "";
  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.currentTarget;
    if (isResumeKey(name)) setDraft(current => ({ ...current, values: { ...current.values, [name]: value } }));
  }, [setDraft]);
  const onFollowUp = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    const { value } = event.currentTarget;
    setDraft(current => ({ ...current, followUp: value }));
  }, [setDraft]);
  const onMoreRounds = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const { value } = event.currentTarget;
    setDraft(current => ({ ...current, moreRounds: value }));
  }, [setDraft]);
  const onSettingsChange = useCallback((name: string, value: string) => {
    setDraft(current => ({
      ...current,
      settings: { ...current.settings, [name]: value },
      cleared: (current.cleared ?? []).filter(item => item !== name),
    }));
  }, [setDraft]);
  const onStageChange = (name: StageField, stage: StageControlKey, value: string): void => {
    if (!plan?.upcoming.includes(stage)) return;
    const changes = settings[name] === ""
      ? Object.fromEntries(plan.upcoming.map(key => [key, ""]))
      : parseStages(settings[name]);
    changes[stage] = value.trim();
    onSettingsChange(name, serializeStages(changes));
  };
  const clearSettings = useCallback((names: string[]) => {
    setDraft(current => {
      const next = { ...current.settings };
      for (const name of names) delete next[name];
      return { ...current, settings: next, cleared: [...new Set([...(current.cleared ?? []), ...names])] };
    });
  }, [setDraft]);
  const invalid = useMemo(() => RESUME_FIELDS.filter(field => values[field.key].trim() !== "" && !WHOLE.test(values[field.key].trim())).map(field => field.key), [values]);
  const moreRoundsInvalid = moreRounds.trim() !== "" && !WHOLE.test(moreRounds.trim());
  const hasFollowUp = followUp.trim() !== "";
  const touched = hasFollowUp || moreRounds.trim() !== "" || RESUME_FIELDS.some(field => values[field.key].trim() !== "") || Object.keys(settings).length > 0;
  const request = useMemo(() => {
    const body: ResumeRequest = {};
    for (const field of RESUME_FIELDS) {
      const value = values[field.key].trim();
      if (WHOLE.test(value)) body[field.key] = Number(value);
    }
    if (followUp.trim()) body.followUp = followUp;
    if (WHOLE.test(moreRounds.trim())) body.moreRounds = Number(moreRounds.trim());
    if (Object.keys(settings).length) body.settings = settings;
    return body;
  }, [values, followUp, moreRounds, settings]);
  return { values, onChange, invalid, followUp, onFollowUp, hasFollowUp, moreRounds, onMoreRounds, moreRoundsInvalid, touched, request, clear, settingValue, stageValue, onStageChange, onSettingsChange, clearSettings };
};
