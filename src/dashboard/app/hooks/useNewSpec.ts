import { useCallback, useMemo, useRef, useState } from "react";
import type { IdeaInput, ScanContextRequest, ScannedFile, StartRunRequest } from "../../api.ts";
import { MAX_ROUND_WIDTH, roundWidth } from "../../../round-width.ts";
import { errorMessage, postJson } from "../lib/http.ts";
import { runHref } from "../lib/route.ts";
import { shellQuote } from "../lib/shell.ts";
import { scanContextResponseSchema, startRunResponseSchema, type BackendView, type MetaView, type SettingFieldView } from "../lib/schema.ts";
import { useAction } from "./useAction.ts";
import { checkFilePath } from "./usePathSuggestions.ts";
import { useStoredDraft } from "./useStoredDraft.ts";

export const STEPS = ["idea", "context", "time", "backend", "questions", "settings", "review"] as const;
export type Step = (typeof STEPS)[number];

export const STEP_TITLES: Record<Step, string> = {
  idea: "Idea",
  context: "Context files",
  time: "Time and width",
  backend: "Backend and model",
  questions: "Questions",
  settings: "More settings",
  review: "Review",
};

export type IdeaSource = "text" | "path" | "upload";
export type ContextMode = "auto" | "prompt" | "manual";
export type BackendName = BackendView["name"];

/** Settings the earlier steps ask about one by one; "More settings" lists the rest. */
const STEPPED_SETTINGS: Readonly<Record<string, true>> = { "backend": true, "model": true, "time-limit": true, "seeds-per-round": true, "context": true, "auto-scan": true, "scan-prompt": true, "no-ask": true, "no-hedge": true, "out": true };

export type Draft = {
  ideaSource: IdeaSource;
  ideaText: string;
  ideaPath: string;
  /** A picked local file. After a reload only the name is left (`text` undefined): it must be picked again. */
  upload: { name: string; text: string | undefined } | undefined;
  contextMode: ContextMode;
  contextPaths: readonly string[];
  /** Run an automatic repository scan on start (--auto-scan). */
  autoScan: boolean;
  /** Optional instructions for what the context scanner should look for (--scan-prompt). */
  scanPrompt: string;
  /** Un-mutate idea.md first; sent as --no-hedge. */
  unmutate: boolean;
  noTimeLimit: boolean;
  minutes: string;
  /** True sends no --seeds-per-round, so the server derives it from the time limit. */
  autoWidth: boolean;
  width: string;
  backend: BackendName | undefined;
  model: string;
  ask: boolean;
  /** Raw input per remaining setting, keyed by flag name; empty or false keeps the default. */
  settings: Readonly<Record<string, string | boolean>>;
};

export type ScanState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "done"; summary: string; files: readonly ScannedFile[] }
  | { status: "error"; message: string };

export type StartState = { status: "idle" } | { status: "pending" } | { status: "error"; message: string };
const initialBackend = (meta: MetaView): BackendName | undefined => {
  return meta.detectedBackend ?? meta.backends.find(backend => backend.available)?.name;
};

const WHOLE = /^[1-9]\d*$/;

/** Requests per challenge round the server would pick for this draft's time limit. */
export const autoWidthFor = (draft: Draft): number => {
  return roundWidth(!draft.noTimeLimit && WHOLE.test(draft.minutes.trim()) ? Number(draft.minutes.trim()) : undefined);
};

const widthError = (draft: Draft): string | undefined => {
  if (draft.autoWidth) {
    return undefined;
  }
  const value = draft.width.trim();
  return WHOLE.test(value) && Number(value) <= MAX_ROUND_WIDTH ? undefined : `Use a whole number from 1 to ${MAX_ROUND_WIDTH} parallel requests, or choose automatic.`;
};

const DURATION = /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/;

const listItems = (value: string): string[] => {
  return value.split(",").map(item => item.trim()).filter(Boolean);
};

/** Why a "More settings" value cannot be sent, or undefined when it is fine (empty keeps the default). */
export const settingError = (field: SettingFieldView, raw: string | boolean | undefined): string | undefined => {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const value = raw.trim();
  switch (field.value) {
    case "number":
      return WHOLE.test(value) ? undefined : "Use a whole number above 0.";
    case "duration":
      return DURATION.test(value) ? undefined : "Use a time like 45m, 90s or 2h.";
    case "choice":
      return field.choices?.includes(value) ? undefined : `Use one of ${field.choices?.join(", ") ?? "the listed values"}.`;
    case "choices": {
      const unknown = listItems(value).filter(item => !field.choices?.includes(item));
      return unknown.length ? `Not a choice: ${unknown.join(", ")}. Use ${field.choices?.join(", ") ?? "the listed values"}.` : undefined;
    }
    case "model":
    case "models":
    case "path":
    case "paths":
    case "text":
    case undefined:
      return undefined;
    default:
      return undefined;
  }
};

const settingValue = (field: SettingFieldView, raw: string | boolean): string | number | boolean | string[] | undefined => {
  if (typeof raw === "boolean") {
    return raw ? true : undefined;
  }
  const value = raw.trim();
  if (!value) {
    return undefined;
  }
  switch (field.value) {
    case "number":
      return Number(value);
    case "models":
    case "paths":
    case "choices":
      return listItems(value);
    default:
      return value;
  }
};

const ideaInput = (draft: Draft): IdeaInput => {
  switch (draft.ideaSource) {
    case "path":
      return { kind: "path", path: draft.ideaPath.trim() };
    case "upload":
      return { kind: "text", text: draft.upload?.text ?? "" };
    case "text":
      return { kind: "text", text: draft.ideaText };
    default:
      return { kind: "text", text: draft.ideaText };
  }
};

export const buildRequest = (draft: Draft, fields: readonly SettingFieldView[]): StartRunRequest => {
  const settings: StartRunRequest["settings"] = {};
  if (draft.backend) {
    settings.backend = draft.backend;
  }
  if (draft.model.trim()) {
    settings.model = draft.model.trim();
  }
  if (draft.contextPaths.length) {
    settings.context = [...draft.contextPaths];
  }
  if (draft.autoScan) {
    settings["auto-scan"] = true;
    if (draft.scanPrompt.trim()) {
      settings["scan-prompt"] = draft.scanPrompt.trim();
    }
  }
  if (!draft.ask) {
    settings["no-ask"] = true;
  }
  if (draft.unmutate) {
    settings["no-hedge"] = true;
  }
  if (!draft.autoWidth && !widthError(draft)) {
    settings["seeds-per-round"] = Number(draft.width.trim());
  }
  for (const field of fields) {
    const raw = draft.settings[field.name];
    const value = raw === undefined ? undefined : settingValue(field, raw);
    if (value !== undefined) {
      settings[field.name] = value;
    }
  }
  const request: StartRunRequest = { idea: ideaInput(draft), settings };
  if (!draft.noTimeLimit && WHOLE.test(draft.minutes.trim())) {
    request.timeLimitMinutes = Number(draft.minutes.trim());
  }
  return request;
};

/** The `bruteforce-spec new ...` line that starts the same run from a terminal in the dashboard's folder. */
export const equivalentCommand = (request: StartRunRequest): string => {
  const idea = request.idea.kind === "path" ? request.idea.path : request.idea.text;
  const parts = ["bruteforce-spec", "new", shellQuote(idea)];
  for (const [name, value] of Object.entries(request.settings)) {
    if (value === true) {
      parts.push(`--${name}`);
    } else if (value !== false) {
      parts.push(`--${name}`, shellQuote(Array.isArray(value) ? value.join(",") : String(value)));
    }
  }
  if (request.timeLimitMinutes !== undefined) {
    parts.push("--time-limit", `${request.timeLimitMinutes}m`);
  }
  return parts.join(" ");
};

export type NewSpec = {
  meta: MetaView;
  step: Step;
  stepIndex: number;
  furthest: number;
  draft: Draft;
  error: string | undefined;
  settingErrors: Readonly<Record<string, string>>;
  checking: boolean;
  fields: readonly SettingFieldView[];
  request: StartRunRequest;
  command: string;
  scan: ScanState;
  start: StartState;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  setSetting: (name: string, value: string | boolean) => void;
  addContext: (path: string) => Promise<boolean>;
  removeContext: (path: string) => void;
  toggleContext: (path: string) => void;
  setContextSelection: (paths: readonly string[], selected: boolean) => void;
  runScan: (mode: "auto" | "prompt") => Promise<void>;
  /** Checks the open step and opens the next; on Review it starts the run. */
  next: () => void;
  /** Checks each remaining step in turn with its current values, stopping at the first that fails, else opens Review. */
  skipToReview: () => void;
  goTo: (step: Step) => void;
};

/** What sessionStorage keeps until the run starts: a picked file's text is left out, only its name stays. */
type StoredDraft = Omit<Draft, "upload"> & { uploadName?: string };
type StoredForm = { draft: StoredDraft; stepIndex: number; furthest: number };

const STORAGE_KEY = "bruteforce-spec-new-spec";
const REVIEW_INDEX = STEPS.indexOf("review");

const initialForm = (meta: MetaView): StoredForm => ({
  draft: {
    ideaSource: "text",
    ideaText: "",
    ideaPath: "",
    contextMode: "auto",
    contextPaths: [],
    autoScan: false,
    scanPrompt: "",
    unmutate: true,
    noTimeLimit: true,
    minutes: "",
    autoWidth: true,
    width: "",
    backend: initialBackend(meta),
    model: "",
    ask: true,
    settings: {},
  },
  stepIndex: 0,
  furthest: 0,
});

/** The step-row start form: each step is checked before the next one opens; inputs survive reloads until the run starts. */
export const useNewSpec = (meta: MetaView): NewSpec => {
  const initial = useMemo(() => initialForm(meta), [meta]);
  const [form, setForm, clearForm] = useStoredDraft<StoredForm>(STORAGE_KEY, initial, "session");
  const [uploadText, setUploadText] = useState<string | undefined>(undefined);
  const [scan, setScan] = useState<ScanState>({ status: "idle" });
  const [error, setError] = useState<string | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  /** Set while a step check runs, so repeated Enter or ⌘↵ presses start no second check. */
  const busy = useRef(false);

  const draft = useMemo<Draft>(() => {
    const { uploadName, ...rest } = { ...initial.draft, ...form.draft };
    return { ...rest, upload: uploadName === undefined ? undefined : { name: uploadName, text: uploadText } };
  }, [initial.draft, form.draft, uploadText]);
  const stepIndex = Math.min(Math.max(0, form.stepIndex), REVIEW_INDEX);
  const furthest = Math.max(stepIndex, Math.min(form.furthest, REVIEW_INDEX));
  const step = STEPS[stepIndex] ?? "review";

  const fields = useMemo(() => meta.settings.filter(field => !STEPPED_SETTINGS[field.name]), [meta.settings]);
  const settingErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const field of fields) {
      const problem = settingError(field, draft.settings[field.name]);
      if (problem) {
        errors[field.name] = problem;
      }
    }
    return errors;
  }, [fields, draft.settings]);
  const request = useMemo(() => buildRequest(draft, fields), [draft, fields]);
  const command = useMemo(() => equivalentCommand(request), [request]);

  const setDraftValue = useCallback((patch: Partial<StoredDraft>) => {
    setForm(current => ({ ...current, draft: { ...current.draft, ...patch } }));
  }, [setForm]);

  const update = useCallback(<K extends keyof Draft>(key: K, value: Draft[K]) => {
    if (key === "upload") {
      const upload = value as Draft["upload"];
      setUploadText(upload?.text);
      setDraftValue({ uploadName: upload?.name });
    } else {
      setDraftValue({ [key]: value });
    }
    setError(undefined);
  }, [setDraftValue]);

  const setSetting = useCallback((name: string, value: string | boolean) => {
    setForm(current => ({ ...current, draft: { ...current.draft, settings: { ...current.draft.settings, [name]: value } } }));
  }, [setForm]);

  const addContext = useCallback(async (path: string): Promise<boolean> => {
    const trimmed = path.trim();
    setChecking(true);
    try {
      const problem = await checkFilePath(trimmed, meta.cwd);
      if (problem) {
        setError(problem);
        return false;
      }
      setForm(current => (current.draft.contextPaths.includes(trimmed) ? current : { ...current, draft: { ...current.draft, contextPaths: [...current.draft.contextPaths, trimmed] } }));
      setError(undefined);
      return true;
    } catch (failure) {
      setError(errorMessage(failure));
      return false;
    } finally {
      setChecking(false);
    }
  }, [meta.cwd, setForm]);

  const removeContext = useCallback((path: string) => {
    setForm(current => ({ ...current, draft: { ...current.draft, contextPaths: current.draft.contextPaths.filter(item => item !== path) } }));
  }, [setForm]);

  const toggleContext = useCallback((path: string) => {
    setForm(current => {
      const list = current.draft.contextPaths;
      const nextPaths = list.includes(path) ? list.filter(item => item !== path) : [...list, path];
      return { ...current, draft: { ...current.draft, contextPaths: nextPaths } };
    });
  }, [setForm]);

  const setContextSelection = useCallback((paths: readonly string[], selected: boolean) => {
    setForm(current => {
      const list = current.draft.contextPaths;
      const nextPaths = selected
        ? [...list, ...paths.filter(item => !list.includes(item))]
        : list.filter(item => !paths.includes(item));
      return { ...current, draft: { ...current.draft, contextPaths: nextPaths } };
    });
  }, [setForm]);

  const runScan = useCallback(async (mode: "auto" | "prompt"): Promise<void> => {
    if (draft.ideaSource === "upload" && draft.upload?.text === undefined) {
      setScan({ status: "error", message: "Pick the idea file again before scanning." });
      return;
    }
    if (mode === "prompt" && !draft.scanPrompt.trim()) {
      setScan({ status: "error", message: "Describe what information or files you want the scanner to look for." });
      return;
    }
    setScan({ status: "pending" });
    try {
      const payload: ScanContextRequest = {
        idea: ideaInput(draft),
        ...(mode === "prompt" ? { prompt: draft.scanPrompt.trim() } : {}),
        ...(draft.backend ? { backend: draft.backend } : {}),
        ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
        ...(draft.contextPaths.length ? { existing: [...draft.contextPaths] } : {}),
      };
      const result = await postJson("/api/scan-context", payload, scanContextResponseSchema);
      setScan({ status: "done", summary: result.summary, files: result.files });
      if (result.files.length) {
        const foundPaths = result.files.map(file => file.path);
        setForm(current => ({
          ...current,
          draft: {
            ...current.draft,
            contextPaths: [...current.draft.contextPaths, ...foundPaths.filter(item => !current.draft.contextPaths.includes(item))],
          },
        }));
      }
    } catch (failure) {
      setScan({ status: "error", message: errorMessage(failure) });
    }
  }, [draft, setForm]);

  const validate = useCallback(async (target: Step): Promise<string | undefined> => {
    switch (target) {
      case "idea":
        if (draft.ideaSource === "text") {
          return draft.ideaText.trim() ? undefined : "Write the idea, or switch to a file.";
        }
        if (draft.ideaSource === "upload") {
          return draft.upload?.text?.trim() ? undefined : "Pick a text file that holds the idea.";
        }
        return checkFilePath(draft.ideaPath, meta.cwd);
      case "context":
        return undefined;
      case "time":
        if (!draft.noTimeLimit && !WHOLE.test(draft.minutes.trim())) {
          return "Use a whole number of minutes above 0, or choose no limit.";
        }
        return widthError(draft);
      case "backend": {
        const backend = meta.backends.find(item => item.name === draft.backend);
        if (!backend) {
          return "Pick a backend.";
        }
        return backend.available ? undefined : `${backend.name} is not available on this machine.`;
      }
      case "questions":
        return undefined;
      case "settings":
        return Object.keys(settingErrors).length ? "Fix the settings marked below, or clear them to keep the defaults." : undefined;
      case "review":
        return undefined;
      default:
        return undefined;
    }
  }, [draft, meta, settingErrors]);

  const openStep = useCallback((index: number) => {
    setForm(current => ({ ...current, stepIndex: index, furthest: Math.max(current.furthest, index) }));
  }, [setForm]);

  const performStart = useCallback(async (): Promise<string> => {
    if (draft.ideaSource === "upload" && draft.upload?.text === undefined) {
      throw new Error("Pick the idea file again.");
    }
    const started = await postJson("/api/runs", request, startRunResponseSchema);
    clearForm();
    location.hash = runHref(started.run);
    return `Started ${started.run}.`;
  }, [clearForm, draft.ideaSource, draft.upload?.text, request]);
  const startAction = useAction(performStart, { until: "route" });
  const startPending = startAction.pending;
  const runStart = startAction.run;

  /** Checks steps from the open one up to (not including) `last`, then opens `last`, or the first step that fails. */
  const advanceTo = useCallback(async (last: number): Promise<void> => {
    if (busy.current || startPending) {
      return;
    }
    busy.current = true;
    setChecking(true);
    try {
      for (let index = stepIndex; index < last; index += 1) {
        const problem = await validate(STEPS[index] ?? "review");
        if (problem !== undefined) {
          setError(problem);
          openStep(index);
          return;
        }
      }
      setError(undefined);
      openStep(last);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      busy.current = false;
      setChecking(false);
    }
  }, [openStep, startPending, stepIndex, validate]);

  const next = useCallback(() => {
    if (step === "review") {
      runStart();
      return;
    }
    void advanceTo(stepIndex + 1);
  }, [advanceTo, runStart, step, stepIndex]);

  const skipToReview = useCallback(() => {
    if (step !== "review") {
      void advanceTo(REVIEW_INDEX);
    }
  }, [advanceTo, step]);

  const goTo = useCallback((target: Step) => {
    const index = STEPS.indexOf(target);
    if (index <= furthest && !busy.current) {
      setError(undefined);
      setForm(current => ({ ...current, stepIndex: index }));
    }
  }, [furthest, setForm]);

  const start: StartState = startAction.state.status === "pending"
    ? { status: "pending" }
    : startAction.state.status === "error"
      ? { status: "error", message: startAction.state.message }
      : { status: "idle" };

  return {
    meta, step, stepIndex, furthest, draft, error, settingErrors, checking, fields, request, command, scan, start,
    update, setSetting, addContext, removeContext, toggleContext, setContextSelection, runScan, next, skipToReview, goTo,
  };
};
