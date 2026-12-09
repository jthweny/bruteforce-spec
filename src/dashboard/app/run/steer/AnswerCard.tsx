import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FC, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useClock } from "../../hooks/useClock.ts";
import { isTextField } from "../../hooks/useHotkeys.ts";
import { useInspector } from "../../hooks/useInspector.ts";
import { usePresence } from "../../hooks/usePresence.ts";
import { useRunActions } from "../../hooks/useRunActions.ts";
import { useRunModel } from "../../hooks/useRunModel.ts";
import { useStoredDraft } from "../../hooks/useStoredDraft.ts";
import { cn } from "../../lib/cn.ts";
import { formatAgo } from "../../lib/format.ts";
import { composeAnswers } from "../../lib/parse/answers.ts";
import { parseIntent, type BrainstormRound } from "../../lib/parse/intentDoc.ts";
import type { SetupBlock, UnmutateFile } from "../../lib/parse/types.ts";
import { ActionMessage } from "../../ui/ActionMessage.tsx";
import { Button } from "../../ui/Button.tsx";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { Markdown } from "../../ui/Markdown.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { barLine, help, input, panel, tag } from "../../ui/styles.ts";
import { MemoryContradictionCard } from "./MemoryContradictionCard.tsx";
import { ProposalDeck } from "./ProposalDeck.tsx";

type AnswerDraft = {
  /** One answer per question, by index. */
  answers: string[];
  extra: string;
};

const EMPTY_DRAFT: AnswerDraft = { answers: [], extra: "" };

/** A short stable hash of the questions, so drafts for another set of questions never load into these boxes. */
const hashQuestions = (texts: readonly string[]): string => {
  let hash = 5381;
  for (const char of texts.join("\n")) {
    hash = ((hash * 33) ^ (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash.toString(36);
};

/** Opened elsewhere than a text field, the drawer or a popover: the pause may take focus. */
const focusIsFree = (active: Element | null): boolean => {
  return !isTextField(active) && !active?.closest("[popover], [role=dialog], aside");
};

/** Matches --dur-panel-exit, the card's fade out. */
const EXIT_MS = 220;

/**
 * The answer pause above every tab: one box per intent question, "Anything else", the rest of intent.md beside them,
 * drafts in localStorage, and one composed string sent through the re-entry guard. A brainstorm run gets the
 * brainstorm card instead (latest round, option chips, Start planning or Chat more about this at the end).
 * When the run stops waiting because it was answered elsewhere while a draft exists, the card becomes one line.
 * The card rises and fades in when the run starts waiting, and fades out showing what it last showed.
 */
export const AnswerCard: FC = () => {
  const { runId, detail } = useRunData();
  const status = detail.summary.status;
  const waiting = status === "awaiting-answers";
  const intent = useMemo(() => (detail.intent === undefined ? undefined : parseIntent(detail.intent)), [detail.intent]);
  const stage = detail.summary.stage;
  const pass = detail.state.pass ?? 1;
  /* Key the answer guard by stage, brainstorm round, and pass so a later pause is never blocked by an earlier answer. */
  const roundsAsked = intent?.rounds.length ?? 0;
  const { answer } = useRunActions(runId, status, `${stage}:${roundsAsked}:${pass}`);
  const resetAnswer = answer.reset;
  /* Clear stale "done"/error state whenever the pause ends or a new stage, pass, or brainstorm round begins. */
  useEffect(() => {
    if (!waiting) {
      resetAnswer();
    }
  }, [resetAnswer, waiting]);
  useEffect(() => {
    resetAnswer();
  }, [resetAnswer, stage, pass, roundsAsked]);
  const questions = useMemo(() => (intent?.hasQuestions ? intent.questions : []), [intent]);
  const questionsNone = intent?.questionsNone ?? false;
  const draftKey = `bruteforce-spec:answers:${runId}:${hashQuestions(questions.map(question => question.text))}`;
  const [draft, setDraft, clearDraft] = useStoredDraft<AnswerDraft>(draftKey, EMPTY_DRAFT);

  const answers = useMemo(() => questions.map((_, index) => draft.answers[index] ?? ""), [draft.answers, questions]);
  const filled = answers.filter(text => text.trim() !== "").length + (draft.extra.trim() === "" ? 0 : 1);
  const composed = useMemo(() => composeAnswers(questions, answers, draft.extra), [answers, draft.extra, questions]);

  useEffect(() => {
    if (answer.state.status === "done") {
      clearDraft();
    }
  }, [answer.state.status, clearDraft]);

  const sending = answer.state.status === "pending" || answer.state.status === "done";
  const { settings } = detail.state;
  const brainstorm = settings.brainstorm === true && settings.noAsk !== true && settings.propose !== true && detail.summary.stage === "intent";
  const card = waiting ? (
    detail.summary.stage === "memory" && detail.memoryCheck ? (
      <MemoryContradictionCard memoryCheck={detail.memoryCheck} answer={answer} />
    ) : stage === "propose" && detail.proposals ? (
      <ProposalDeck runId={runId} proposals={detail.proposals} answer={answer} />
    ) : brainstorm ? (
      <BrainstormCard
        intent={intent}
        questions={questions}
        answers={answers}
        extra={draft.extra}
        composed={composed}
        setDraft={setDraft}
        answer={answer}
      />
    ) : (
      <WaitingCard
        intentText={detail.intent}
        intent={intent}
        questions={questions}
        questionsNone={questionsNone}
        answers={answers}
        extra={draft.extra}
        filled={filled}
        composed={composed}
        setDraft={setDraft}
        clearDraft={clearDraft}
        answer={answer}
      />
    )
  ) : null;
  const { mounted, phase } = usePresence(waiting, EXIT_MS);
  const lastCard = useRef<ReactElement | null>(card);
  useLayoutEffect(() => {
    if (card) {
      lastCard.current = card;
    }
  });

  if (!mounted) {
    return filled > 0 && !sending ? <AnsweredElsewhere draft={composed} onDiscard={clearDraft} /> : null;
  }
  const exiting = phase === "exiting";
  return (
    <div
      inert={exiting}
      className={cn(
        "transition-[opacity,scale,translate] ease-out",
        exiting ? "pointer-events-none scale-98 opacity-0 duration-(--dur-panel-exit)" : "duration-(--dur-panel) starting:translate-y-1.5 starting:scale-98 starting:opacity-0",
      )}
    >
      {card ?? lastCard.current}
    </div>
  );
};

type AnsweredElsewhereProps = {
  draft: string;
  onDiscard: () => void;
};

const AnsweredElsewhere: FC<AnsweredElsewhereProps> = ({ draft, onDiscard }) => {
  return (
    <p role="status" className={barLine({ tone: "wait", class: "my-3 rounded-panel" })}>
      Answered elsewhere; your draft was not sent ·
      <CopyButton text={draft} label="Copy draft" />·
      <Button intent="quiet" size="sm" onClick={onDiscard}>
        Discard
      </Button>
    </p>
  );
};

type Intent = ReturnType<typeof parseIntent>;

type WaitingCardProps = {
  intentText: string | undefined;
  intent: Intent | undefined;
  questions: Intent["questions"];
  questionsNone: boolean;
  answers: string[];
  extra: string;
  filled: number;
  composed: string;
  setDraft: (next: (previous: AnswerDraft) => AnswerDraft) => void;
  clearDraft: () => void;
  answer: ReturnType<typeof useRunActions>["answer"];
};

const WaitingCard: FC<WaitingCardProps> = ({ intentText, intent, questions, questionsNone, answers, extra, filled, composed, setDraft, answer }) => {
  const formId = useId();
  const titleId = useId();
  const { files } = useRunData();
  const now = useClock();
  const firstBoxRef = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState(false);
  const [confirmSkip, setConfirmSkip] = useState(false);
  const busy = answer.pending;
  const canSend = filled > 0 && !busy;

  /* Focus lands in the first box when the waiting run opens, never out of a text field, the drawer or a popover. */
  useEffect(() => {
    if (focusIsFree(document.activeElement)) {
      firstBoxRef.current?.focus();
    }
  }, []);

  const send = useCallback(() => {
    if (canSend) {
      answer.run(composed);
    }
  }, [answer, canSend, composed]);
  const submit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    send();
  }, [send]);
  const sendOnModEnter = useCallback((event: KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!event.repeat) {
        send();
      }
    }
  }, [send]);
  const skip = useCallback(() => {
    if (filled > 0) {
      setConfirmSkip(true);
      return;
    }
    answer.run("");
  }, [answer, filled]);
  const discardAndSkip = useCallback(() => {
    setConfirmSkip(false);
    answer.run("");
  }, [answer]);
  const keepDrafts = useCallback(() => {
    setConfirmSkip(false);
  }, []);
  const togglePreview = useCallback(() => {
    setPreview(current => !current);
  }, []);
  const { onAnswer, onExtra } = useDraftBoxes(setDraft);

  const intentFile = files.get("intent.md");
  const waited = intentFile ? formatAgo(now - intentFile.mtimeMs) : undefined;
  const sentAsTyped = answers.every(text => text.trim() === "") && extra.trim() !== "";
  const rest = intent?.hasQuestions || questionsNone
    ? (intent?.sections ?? []).filter(section => !/^questions$/i.test(section.heading.trim())).map(section => `${"#".repeat(section.level)} ${section.heading}\n\n${section.body}`).join("\n\n")
    : intentText;

  return (
    <section aria-labelledby={titleId} className={panel({ class: "my-6 border-t-2 border-t-wait p-3" })}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={titleId} className="flex items-center gap-2 font-heading text-md tracking-heading text-ink">
          <StatusMark state="awaiting-answers" />
          Waiting for your answers
        </h2>
        <p className="text-sm text-ink-2">
          {questionsNone ? null : `${questions.length} ${questions.length === 1 ? "question" : "questions"} · `}
          {waited === undefined ? null : waited === "just now" ? "just now" : `waiting ${waited}`}
        </p>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {confirmSkip ? (
            <span role="group" aria-label="Confirm skip" className="flex items-center gap-2 text-base text-ink">
              Discard {filled} {filled === 1 ? "answer" : "answers"}?
              <Button onClick={discardAndSkip} disabled={busy}>
                Discard
              </Button>
              <Button intent="quiet" onClick={keepDrafts}>
                Cancel
              </Button>
            </span>
          ) : (
            <Button intent={questionsNone ? "primary" : "secondary"} onClick={skip} disabled={busy}>
              Continue without answers
            </Button>
          )}
          {questionsNone ? null : (
            <Button type="submit" form={formId} intent="primary" disabled={!canSend} title="⌘↵" aria-keyshortcuts="Meta+Enter Control+Enter">
              {answer.state.status === "pending" ? "Sending" : "Send answers ⌘↵"}
            </Button>
          )}
        </div>
      </div>
      <UnmutateLine />
      <ActionMessage state={answer.state} className="mt-2" />
      <div className="mt-3 grid gap-6 lg:grid-cols-[55fr_45fr]">
        {questionsNone ? (
          <p className={help()}>The intent step has no questions for you.</p>
        ) : (
          <form id={formId} onSubmit={submit} onKeyDown={sendOnModEnter} className="min-w-0 space-y-4">
            {intentText === undefined ? <Notice>intent.md is not in the run folder yet.</Notice> : null}
            {questions.length > 0 ? (
              <ol className="space-y-4">
                {questions.map((question, index) => (
                  <QuestionBox
                    key={index}
                    index={index}
                    text={question.text}
                    explanation={question.explanation}
                    value={answers[index] ?? ""}
                    disabled={busy}
                    onChange={onAnswer}
                    boxRef={index === 0 ? firstBoxRef : undefined}
                  />
                ))}
              </ol>
            ) : null}
            <ExtraBox
              label={questions.length > 0 ? "Anything else" : "Your answers"}
              hint={questions.length > 0 ? "Text here alone is sent exactly as typed" : undefined}
              value={extra}
              disabled={busy}
              onChange={onExtra}
              boxRef={questions.length === 0 ? firstBoxRef : undefined}
            />
            <div className="space-y-2">
              <Button intent="quiet" size="sm" aria-pressed={preview} onClick={togglePreview}>
                Preview
              </Button>
              {preview ? (
                sentAsTyped || questions.length === 0 ? (
                  <p className={help()}>Sent as typed</p>
                ) : (
                  <pre className="rounded-control bg-sunken p-2 font-mono text-sm whitespace-pre-wrap text-ink">{composed}</pre>
                )
              ) : null}
            </div>
          </form>
        )}
        <aside aria-label="intent.md" className="max-h-[70vh] min-w-0 overflow-y-auto">
          {rest ? <Markdown text={rest} density="compact" /> : <Notice>intent.md is not in the run folder yet.</Notice>}
        </aside>
      </div>
    </section>
  );
};

/** Typing into a question box or the Anything else box updates the stored draft. */
const useDraftBoxes = (setDraft: (next: (previous: AnswerDraft) => AnswerDraft) => void) => {
  const onAnswer = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    const index = Number(event.currentTarget.dataset.index);
    const { value } = event.currentTarget;
    setDraft(previous => {
      const next = [...previous.answers];
      while (next.length < index) {
        next.push("");
      }
      next[index] = value;
      return { ...previous, answers: next };
    });
  }, [setDraft]);
  const onExtra = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    const { value } = event.currentTarget;
    setDraft(previous => ({ ...previous, extra: value }));
  }, [setDraft]);
  return { onAnswer, onExtra };
};

type BrainstormCardProps = {
  intent: Intent | undefined;
  questions: Intent["questions"];
  answers: string[];
  extra: string;
  composed: string;
  setDraft: (next: (previous: AnswerDraft) => AnswerDraft) => void;
  answer: ReturnType<typeof useRunActions>["answer"];
};

/**
 * The brainstorm pause: the model's latest playback and approaches, its questions with option chips, Anything else,
 * and at the very end Start planning or Chat more about this. The first reading and earlier rounds sit beside it.
 */
const BrainstormCard: FC<BrainstormCardProps> = ({ intent, questions, answers, extra, composed, setDraft, answer }) => {
  const formId = useId();
  const titleId = useId();
  const { files } = useRunData();
  const now = useClock();
  const firstBoxRef = useRef<HTMLTextAreaElement>(null);
  const [chatting, setChatting] = useState(false);
  const busy = answer.pending;
  const rounds = intent?.rounds ?? [];
  const latest = rounds.at(-1);
  const { onAnswer, onExtra } = useDraftBoxes(setDraft);

  /* Focus lands in the first box when the waiting run opens, never out of a text field, the drawer or a popover. */
  useEffect(() => {
    if (focusIsFree(document.activeElement)) {
      firstBoxRef.current?.focus();
    }
  }, []);

  const send = useCallback((chatMore: boolean) => {
    if (busy) {
      return;
    }
    setChatting(chatMore);
    answer.run(composed, chatMore);
  }, [answer, busy, composed]);
  const startPlanning = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    send(false);
  }, [send]);
  const planOnModEnter = useCallback((event: KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!event.repeat) {
        send(false);
      }
    }
  }, [send]);
  const chatMore = useCallback(() => {
    send(true);
  }, [send]);
  const pickOption = useCallback((index: number, option: string) => {
    const options = questions[index]?.options ?? [];
    setDraft(previous => {
      const next = [...previous.answers];
      while (next.length <= index) {
        next.push("");
      }
      const current = next[index] ?? "";
      next[index] = !current.trim() || options.includes(current.trim()) ? option : `${current}\n${option}`;
      return { ...previous, answers: next };
    });
  }, [questions, setDraft]);

  const intentFile = files.get("intent.md");
  const waited = intentFile ? formatAgo(now - intentFile.mtimeMs) : undefined;
  const understanding = intent ? understandingOf(intent) : "";

  return (
    <section aria-labelledby={titleId} className={panel({ class: "my-6 border-t-2 border-t-wait p-3" })}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={titleId} className="flex items-center gap-2 font-heading text-md tracking-heading text-ink">
          <StatusMark state="awaiting-answers" />
          Brainstorm · round {latest?.n ?? 1}
        </h2>
        <p className="text-sm text-ink-2">
          {`${questions.length} ${questions.length === 1 ? "question" : "questions"} · `}
          {waited === undefined ? null : waited === "just now" ? "just now" : `waiting ${waited}`}
        </p>
      </div>
      <UnmutateLine />
      <ActionMessage state={answer.state} className="mt-2" />
      <div className="mt-3 grid gap-6 lg:grid-cols-[55fr_45fr]">
        <form id={formId} onSubmit={startPlanning} onKeyDown={planOnModEnter} className="min-w-0 space-y-4">
          {latest?.discussion ? (
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-ink">What I understand now</h3>
              <div className="rounded-control border border-line bg-sunken/40 p-2.5">
                <Markdown text={latest.discussion} density="compact" />
              </div>
            </div>
          ) : null}
          {questions.length > 0 ? (
            <ol className="space-y-4">
              {questions.map((question, index) => (
                <QuestionBox
                  key={index}
                  index={index}
                  text={question.text}
                  explanation={question.explanation}
                  options={question.options}
                  pick={question.pick}
                  onPick={pickOption}
                  value={answers[index] ?? ""}
                  disabled={busy}
                  onChange={onAnswer}
                  boxRef={index === 0 ? firstBoxRef : undefined}
                />
              ))}
            </ol>
          ) : (
            <p className={help()}>Nothing left I need to ask. Start planning, or chat more if you want to talk anything through.</p>
          )}
          <ExtraBox
            label="Anything else to talk through"
            hint="Corrections, new ideas, or what to explore next"
            value={extra}
            disabled={busy}
            onChange={onExtra}
            boxRef={questions.length === 0 ? firstBoxRef : undefined}
          />
          <div className="space-y-1.5 border-t border-line pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" intent="primary" disabled={busy} title="⌘↵" aria-keyshortcuts="Meta+Enter Control+Enter">
                {busy && !chatting ? "Starting" : "Start planning ⌘↵"}
              </Button>
              <Button intent="secondary" onClick={chatMore} disabled={busy}>
                {busy && chatting ? "Asking for the next batch" : "Chat more about this"}
              </Button>
            </div>
            <p className={help()}>Unanswered questions keep the model's assumption. You can start planning after any batch.</p>
          </div>
        </form>
        <aside aria-label="intent.md" className="max-h-[70vh] min-w-0 space-y-4 overflow-y-auto">
          {understanding ? <Markdown text={understanding} density="compact" /> : <Notice>intent.md is not in the run folder yet.</Notice>}
          {rounds.length > 1 ? (
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-ink">Earlier rounds</h3>
              {rounds.slice(0, -1).map(round => (
                <details key={round.n} className="rounded-control border border-line px-2.5 py-1.5">
                  <summary className="cursor-pointer text-sm text-ink-2">
                    Round {round.n} · {round.questions.length} {round.questions.length === 1 ? "question" : "questions"}
                  </summary>
                  <div className="mt-1.5">
                    <Markdown text={roundMarkdown(round)} density="compact" />
                  </div>
                </details>
              ))}
            </div>
          ) : null}
        </aside>
      </div>
    </section>
  );
};

/** What the intent step first understood: the sections before its Questions. */
const understandingOf = (intent: Intent): string => {
  const end = intent.sections.findIndex(section => section.heading.toLowerCase() === "questions");
  return (end === -1 ? intent.sections : intent.sections.slice(0, end))
    .map(section => `${"#".repeat(section.level)} ${section.heading}\n\n${section.body}`)
    .join("\n\n");
};

/** An earlier round as markdown: what the model said, its questions, and your reply. */
const roundMarkdown = (round: BrainstormRound): string => {
  const questions = round.questions.map((question, index) => `${index + 1}. ${question.text}`).join("\n");
  return [round.discussion, questions ? `### Questions\n\n${questions}` : "", round.reply ? `### Your reply\n\n${round.reply}` : ""]
    .filter(Boolean)
    .join("\n\n");
};

type QuestionBoxProps = {
  index: number;
  text: string;
  explanation: string;
  /** Concrete choices; clicking one fills the answer box. */
  options?: readonly string[];
  /** The model's recommendation and reason; its option chip is marked "My pick". */
  pick?: string | undefined;
  onPick?: (index: number, option: string) => void;
  value: string;
  disabled: boolean;
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  boxRef: React.Ref<HTMLTextAreaElement> | undefined;
};

const QuestionBox: FC<QuestionBoxProps> = ({ index, text, explanation, options = [], pick, onPick, value, disabled, onChange, boxRef }) => {
  const id = useId();
  return (
    <li className="space-y-1">
      <label htmlFor={id} className="flex gap-1.5 text-md font-medium text-ink">
        <span className="tabular-nums">{index + 1}.</span>
        <span>{text}</span>
      </label>
      {explanation ? (
        <p id={`${id}-explanation`} className="text-sm whitespace-pre-line text-ink-2">
          {explanation}
        </p>
      ) : null}
      {options.length > 0 && onPick ? (
        <div role="group" aria-label={`Options for question ${index + 1}`} className="flex flex-wrap items-center gap-1.5">
          {options.map(option => (
            <OptionChip
              key={option}
              index={index}
              option={option}
              chosen={value.trim() === option}
              recommended={pick !== undefined && pick.toLowerCase().startsWith(option.toLowerCase())}
              disabled={disabled}
              onPick={onPick}
            />
          ))}
        </div>
      ) : null}
      {pick ? <p className={help({ class: "text-xs" })}>My pick: {pick}</p> : null}
      <textarea
        ref={boxRef}
        id={id}
        data-index={index}
        value={value}
        onChange={onChange}
        disabled={disabled}
        aria-describedby={explanation ? `${id}-explanation` : undefined}
        className={input({ kind: "area" })}
      />
    </li>
  );
};

type OptionChipProps = {
  index: number;
  option: string;
  chosen: boolean;
  recommended: boolean;
  disabled: boolean;
  onPick: (index: number, option: string) => void;
};

const OptionChip: FC<OptionChipProps> = ({ index, option, chosen, recommended, disabled, onPick }) => {
  const pick = useCallback(() => {
    onPick(index, option);
  }, [index, onPick, option]);
  return (
    <button
      type="button"
      aria-pressed={chosen}
      disabled={disabled}
      onClick={pick}
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded-chip border px-2 text-xs transition-[background-color,border-color,color] duration-(--dur-press)",
        chosen ? "border-accent-line bg-accent-soft text-ink" : "border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink",
      )}
    >
      {option}
      {recommended ? <span className={tag({ tone: "live" })}>My pick</span> : null}
    </button>
  );
};

type ExtraBoxProps = {
  label: string;
  hint: string | undefined;
  value: string;
  disabled: boolean;
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  boxRef: React.Ref<HTMLTextAreaElement> | undefined;
};

const ExtraBox: FC<ExtraBoxProps> = ({ label: text, hint, value, disabled, onChange, boxRef }) => {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-md font-medium text-ink">
        {text}
      </label>
      {hint ? (
        <p id={`${id}-hint`} className={help()}>
          {hint}
        </p>
      ) : null}
      <textarea
        ref={boxRef}
        id={id}
        value={value}
        onChange={onChange}
        disabled={disabled}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className={input({ kind: "area" })}
      />
    </div>
  );
};

const editedFiles = (setup: SetupBlock | undefined): readonly UnmutateFile[] => {
  return (setup?.unmutateFiles ?? []).filter(file => file.edited === true || (file.added ?? 0) + (file.removed ?? 0) > 0);
};

const counts = (file: UnmutateFile): string => {
  return file.added === undefined || file.removed === undefined ? "" : ` (+${file.added} −${file.removed})`;
};

/** "un-mutate edited idea.md (+3 −1) · Changes": the pause is the last moment to restore what the edit removed. */
const UnmutateLine: FC = () => {
  const { blocks } = useRunModel();
  const { open } = useInspector();
  const setup = blocks.find((block): block is SetupBlock => block.kind === "setup");
  const edited = editedFiles(setup);
  const callId = setup?.unmutateCall?.id ?? "un-mutate";
  const openChanges = useCallback(() => {
    open(callId);
  }, [callId, open]);

  if (edited.length === 0) {
    return null;
  }
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-1 text-sm text-ink-2">
      un-mutate edited {edited.map(file => `${file.path}${counts(file)}`).join(", ")} ·
      <Button intent="quiet" size="sm" onClick={openChanges}>
        Changes
      </Button>
    </p>
  );
};
