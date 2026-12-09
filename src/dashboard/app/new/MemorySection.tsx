import { useCallback, useMemo, useState, type ChangeEvent, type FC } from "react";
import type { Thinking } from "../../../contracts.ts";
import type { Agent } from "../../../install.ts";
import type { MemoryReviewMode, MemorySelectionMode } from "../../../memory.ts";
import { useMemory } from "../hooks/useMemory.ts";
import { cn } from "../lib/cn.ts";
import { Button } from "../ui/Button.tsx";
import { MemoryDiffView } from "../ui/MemoryDiffView.tsx";
import { Notice } from "../ui/Notice.tsx";
import { StatusMark } from "../ui/StatusMark.tsx";
import { TimelineBar } from "../ui/TimelineBar.tsx";
import { input, panel, segment, segmentGroup, tag } from "../ui/styles.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { StageControls } from "./StageControls.tsx";
import type { StageProps } from "./StageRow.tsx";
import { ThinkingToggle } from "./ThinkingToggle.tsx";

const SELECTION_MODES: readonly { value: MemorySelectionMode; label: string; hint: string }[] = [
  {
    value: "categories",
    label: "Categories",
    hint: "Pool: gathers only the categories ticked below.",
  },
  {
    value: "search",
    label: "Relevant to topic",
    hint: "Pool: gathers stored preferences matching your prompt's domain (for example UI vs. CLI).",
  },
  {
    value: "all",
    label: "All categories",
    hint: "Pool: gathers every category across your memory bank.",
  },
];

type OpenDrawer = "none" | "scan" | "browse" | "pending";

/**
 * Very first panel on New spec (`#/new`):
 * - Lets users immediately run a cross-harness memory scan (`omp`, `claude`, `codex`, `opencode`,
 *   `cursor`, `gemini`, `openclaw`) with `[Rescan new]` watermarks vs `[Rescan]`, parallel chunk
 *   controls, model/thinking pickers, and a live animated progress visualizer.
 * - Configures categorized / searched / strict-all memory injection, contradiction checking (your
 *   prompt always supersedes memory), sticky Manual vs Auto review mode, and post-run "Never again".
 * - Opens a full categorized memory reader & inline editor.
 */
export const MemorySection: FC<StageProps> = ({ setup }) => {
  const { draft, catalog, modelsLoading, set } = setup;
  const memory = useMemory();
  const [drawer, setDrawer] = useState<OpenDrawer>("none");
  const [scanBtnHovered, setScanBtnHovered] = useState(false);

  const categories = memory.state?.store.categories ?? [];
  const entries = memory.state?.store.entries ?? [];
  const pending = memory.state?.pending ?? [];
  const categoryLabels = useMemo(
    () => new Map(categories.map(cat => [cat.id, cat.label])),
    [categories],
  );

  const toggleMemoryEnabled = useCallback(() => {
    set("memory", !draft.memory);
  }, [draft.memory, set]);

  const setStickyReviewMode = useCallback((mode: MemoryReviewMode) => {
    set("memoryReview", mode);
    void memory.updatePrefs({ reviewMode: mode });
  }, [memory, set]);

  const setStickyContradictPause = useCallback((pauseMode: "only-on-conflict" | "always") => {
    set("contradictPause", pauseMode);
    void memory.updatePrefs({ contradictPause: pauseMode });
  }, [memory, set]);

  const onToggleNeverAgain = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const checked = event.currentTarget.checked;
    set("neverAgain", checked);
    void memory.updatePrefs({ askNeverAgain: checked });
  }, [memory, set]);

  const onToggleCheckOn = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("memoryCheckOn", event.currentTarget.checked);
  }, [set]);

  const toggleCategory = useCallback((categoryId: string) => {
    const current = draft.memoryCategories;
    const next = current.includes(categoryId)
      ? current.filter(id => id !== categoryId)
      : [...current, categoryId];
    set("memoryCategories", next);
  }, [draft.memoryCategories, set]);

  const toggleDrawer = useCallback((target: Exclude<OpenDrawer, "none">) => {
    setDrawer(current => (current === target ? "none" : target));
  }, []);

  const handleResolveProposal = useCallback((proposalId: string, action: "approve" | "dismiss", selectedOpIndices?: number[]) => {
    void memory.resolveProposal(proposalId, {
      action,
      ...(selectedOpIndices ? { selectedOpIndices } : {}),
    });
  }, [memory]);

  const activeModeHint = SELECTION_MODES.find(item => item.value === draft.memoryMode)?.hint ?? "";

  return (
    <section aria-labelledby="setup-memory-heading" className={panel({ layer: "surface", class: "overflow-hidden" })}>
      <div className="flex flex-wrap items-center justify-between gap-2 bg-sunken/40 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <button
            type="button"
            role="checkbox"
            aria-checked={draft.memory}
            onClick={toggleMemoryEnabled}
            className="group inline-flex items-center gap-2 rounded-control text-left"
          >
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-4 shrink-0 items-center justify-center rounded-chip border transition-[background-color,border-color,color] duration-(--dur-press)",
                draft.memory
                  ? "border-accent bg-accent text-on-accent"
                  : "border-line-strong bg-surface text-transparent group-hover:border-accent",
              )}
            >
              <svg viewBox="0 0 12 12" className="size-3">
                <path d="M2.5 6.2 5 8.7 9.5 3.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" fill="none" />
              </svg>
            </span>
            <span id="setup-memory-heading" className="text-sm font-medium text-ink">
              Memory
            </span>
          </button>

          <span className={tag({ tone: draft.memory ? "live" : "plain" })}>
            {draft.memory ? `${entries.length} rules` : "Off"}
          </span>

          <div
            role="group"
            aria-label="Memory review mode (sticky default)"
            title="Manual stages diffs & conflicts for your approval; Auto applies them directly and becomes your new sticky default"
            className={segmentGroup()}
          >
            <button
              type="button"
              aria-pressed={draft.memoryReview === "manual"}
              onClick={() => setStickyReviewMode("manual")}
              className={segment()}
            >
              Manual review
            </button>
            <button
              type="button"
              aria-pressed={draft.memoryReview === "auto"}
              onClick={() => setStickyReviewMode("auto")}
              className={segment()}
            >
              Auto
            </button>
          </div>

          <label
            title="After a run completes, asks what worked well or went wrong so future runs repeat wins and avoid mistakes"
            className={cn("flex items-center gap-1.5 text-xs", draft.memory ? "text-ink-2" : "opacity-50 text-ink-3")}
          >
            <input
              type="checkbox"
              checked={draft.neverAgain}
              disabled={!draft.memory}
              onChange={onToggleNeverAgain}
              className="size-3.5 shrink-0 accent-accent"
            />
            Post-run feedback (what to repeat or avoid)
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {pending.length > 0 ? (
            <button
              type="button"
              aria-expanded={drawer === "pending"}
              onClick={() => toggleDrawer("pending")}
              className="inline-flex h-6 items-center gap-1 rounded-control border border-wait bg-wait-soft px-2 text-xs font-medium text-wait transition-colors duration-(--dur-press) hover:border-wait"
            >
              <span>Pending diffs ({pending.length})</span>
            </button>
          ) : null}

          <button
            type="button"
            aria-expanded={drawer === "scan"}
            aria-controls="memory-scan-drawer"
            onMouseEnter={() => setScanBtnHovered(true)}
            onMouseLeave={() => setScanBtnHovered(false)}
            onFocus={() => setScanBtnHovered(true)}
            onBlur={() => setScanBtnHovered(false)}
            onClick={() => toggleDrawer("scan")}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-control border px-2 text-xs font-medium transition-colors duration-(--dur-press)",
              drawer === "scan"
                ? "border-accent-line bg-accent-soft text-ink"
                : "border-line-strong bg-surface text-ink-2 hover:bg-sunken hover:text-ink",
            )}
          >
            <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3 shrink-0 text-accent">
              <path d="M2.5 3h9a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H6L3.2 12.5V10.5H2.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" fill="none" />
            </svg>
            <span>Collate memory scan</span>
            <svg
              aria-hidden="true"
              viewBox="0 0 10 10"
              className={cn("size-2.5 shrink-0 text-ink-3 transition-transform duration-(--dur-small)", drawer === "scan" && "rotate-180")}
            >
              <path d="M2 3.5 5 6.5 8 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </svg>
          </button>

          <button
            type="button"
            aria-expanded={drawer === "browse"}
            onClick={() => toggleDrawer("browse")}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-control border px-2 text-xs font-medium transition-colors duration-(--dur-press)",
              drawer === "browse"
                ? "border-accent-line bg-accent-soft text-ink"
                : "border-line-strong bg-surface text-ink-2 hover:bg-sunken hover:text-ink",
            )}
          >
            <span>Read &amp; edit ({entries.length})</span>
          </button>
        </div>
      </div>

      {scanBtnHovered || drawer === "scan" ? (
        <div
          role="status"
          className="border-t border-accent-line bg-accent-soft px-3 py-1.5 text-xs text-ink"
        >
          <strong className="font-medium text-accent">Dropdown only (does not start scanning immediately):</strong> opens options to pick which coding harnesses (<span className="font-mono">omp</span>, Claude, Codex, OpenCode, Cursor, Gemini, OpenClaw) to read, choose <span className="font-medium">Rescan new</span> vs. full history, set parallel agents, model, and thinking, and collate full-story follow-up conclusions into memory.
        </div>
      ) : null}

      {drawer === "scan" ? (
        <HarnessScannerDrawer
          backend={draft.backend}
          defaultModel={draft.model}
          catalog={catalog}
          modelsLoading={modelsLoading}
          reviewMode={draft.memoryReview}
          categoryLabels={categoryLabels}
          onResolveProposal={handleResolveProposal}
        />
      ) : null}
      {memory.error ? (
        <div className="border-t border-line px-3 py-2">
          <Notice tone="bad">{memory.error}</Notice>
        </div>
      ) : null}

      {draft.memory ? (
        <div className="space-y-2 border-t border-line px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-ink-2">Inject</span>
              <div role="group" aria-label="How memories are selected for this run" className={segmentGroup()}>
                {SELECTION_MODES.map(mode => (
                  <button
                    key={mode.value}
                    type="button"
                    aria-pressed={draft.memoryMode === mode.value}
                    onClick={() => set("memoryMode", mode.value)}
                    className={segment()}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
              <span className="text-xs text-ink-3">{activeModeHint}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label
                title="Compares selected preferences against your prompt; your prompt always supersedes memory"
                className="flex items-center gap-1.5 text-xs text-ink-2"
              >
                <input
                  type="checkbox"
                  checked={draft.memoryCheckOn}
                  onChange={onToggleCheckOn}
                  className="size-3.5 shrink-0 accent-accent"
                />
                Scan prompt for contradictions
              </label>

              {draft.memoryCheckOn ? (
                draft.memoryReview === "manual" ? (
                  <div role="group" aria-label="When manual contradiction scan pauses" className={segmentGroup()}>
                    <button
                      type="button"
                      aria-pressed={draft.contradictPause === "only-on-conflict"}
                      onClick={() => setStickyContradictPause("only-on-conflict")}
                      className={segment()}
                    >
                      Pause on conflict
                    </button>
                    <button
                      type="button"
                      aria-pressed={draft.contradictPause === "always"}
                      onClick={() => setStickyContradictPause("always")}
                      className={segment()}
                    >
                      Always inspect
                    </button>
                  </div>
                ) : (
                  <span className={tag()}>Auto-suppresses prompt conflicts</span>
                )
              ) : null}
            </div>
          </div>

          {draft.memoryMode === "categories" && categories.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {categories.map(cat => {
                const count = entries.filter(item => item.category === cat.id).length;
                const active = draft.memoryCategories.includes(cat.id);
                const isThisRepo = cat.id === memory.state?.currentProjectCategoryId;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    role="checkbox"
                    aria-checked={active}
                    title={cat.description}
                    onClick={() => toggleCategory(cat.id)}
                    className={cn(
                      "inline-flex h-6 items-center gap-1.5 rounded-control border px-2 text-xs transition-colors duration-(--dur-press)",
                      active
                        ? "border-accent-line bg-accent-soft font-medium text-ink"
                        : "border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink",
                    )}
                  >
                    <span>{isThisRepo ? `This project (${cat.label.replace(/^Project · /, "")})` : cat.label}</span>
                    <span className="font-mono text-ink-3">{count}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="space-y-1 border-t border-line/70 pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <StageControls setup={setup} control="memory" modelLabel="Prompt-scan model" thinkingLabel="Prompt-scan thinking" />
            </div>
            <p className="text-xs text-ink-3">
              The prompt-scan agent reads this run's prompt: it picks the preferences that apply (with Relevant to topic), flags contradictions (your prompt always wins), and after the run turns lasting patterns into memory ({draft.memoryReview === "auto" ? "auto-saved" : "staged for diff approval"}). Your chat history is read by the separate chat-scan agents under Collate memory scan, which have their own model and thinking.
            </p>
          </div>
        </div>
      ) : (
        <p className="border-t border-line px-3 py-1.5 text-xs text-ink-3">
          Memory is off for this run — no saved preferences will be injected or curated, though you can still scan harnesses or edit memories on the right.
        </p>
      )}

      {drawer === "pending" && pending.length > 0 ? (
        <div className="space-y-2 border-t border-line bg-sunken/25 p-3">
          <p className="text-xs font-medium text-ink">
            Pending memory diffs awaiting your approval ({pending.length})
          </p>
          {pending.map(prop => (
            <MemoryDiffView
              key={prop.id}
              proposal={prop}
              categoryLabels={categoryLabels}
              busy={memory.busy}
              approveIntent="secondary"
              showRunLink={true}
              onResolve={handleResolveProposal}
            />
          ))}
        </div>
      ) : null}

      {drawer === "browse" ? <MemoryBrowserDrawer /> : null}
    </section>
  );
};

type HarnessScannerDrawerProps = {
  backend: StageProps["setup"]["draft"]["backend"];
  defaultModel: string;
  catalog: StageProps["setup"]["catalog"];
  modelsLoading: boolean;
  reviewMode: MemoryReviewMode;
  categoryLabels: ReadonlyMap<string, string>;
  onResolveProposal: (proposalId: string, action: "approve" | "dismiss", selectedOpIndices?: number[]) => void;
};

const HarnessScannerDrawer: FC<HarnessScannerDrawerProps> = ({
  backend,
  defaultModel,
  catalog,
  modelsLoading,
  reviewMode,
  categoryLabels,
  onResolveProposal,
}) => {
  const memory = useMemory();
  const sources = memory.state?.harnesses ?? [];
  const [selectedHarnesses, setSelectedHarnesses] = useState<readonly Agent[]>(
    () => ["omp", "claude", "codex", "opencode", "cursor", "gemini", "openclaw"],
  );
  const [rescanNewOnly, setRescanNewOnly] = useState(true);
  const [parallelStr, setParallelStr] = useState("4");
  const [scanModel, setScanModel] = useState("");
  const [scanThinking, setScanThinking] = useState<Thinking | undefined>("high");

  const toggleHarness = useCallback((agent: Agent) => {
    setSelectedHarnesses(prev => (prev.includes(agent) ? prev.filter(item => item !== agent) : [...prev, agent]));
  }, []);

  const selectRescanNew = useCallback(() => {
    setRescanNewOnly(true);
  }, []);

  const selectRescanAll = useCallback(() => {
    setRescanNewOnly(false);
  }, []);

  const onParallelChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setParallelStr(event.currentTarget.value);
  }, []);

  const progress = memory.scanProgress;
  const scanning = progress !== undefined
    && (progress.phase === "discovering" || progress.phase === "scanning" || progress.phase === "merging");

  const runScan = useCallback(() => {
    const parsedParallel = Number.parseInt(parallelStr, 10);
    void memory.startScan({
      harnesses: selectedHarnesses.length ? [...selectedHarnesses] : undefined,
      mode: rescanNewOnly ? "new" : "all",
      reviewMode,
      parallel: Number.isInteger(parsedParallel) && parsedParallel >= 1 ? parsedParallel : 4,
      ...(backend ? { backend } : {}),
      ...(scanModel.trim() || defaultModel.trim() ? { model: scanModel.trim() || defaultModel.trim() } : {}),
      thinking: scanThinking ?? "high",
    });
  }, [backend, defaultModel, memory, parallelStr, rescanNewOnly, reviewMode, scanModel, scanThinking, selectedHarnesses]);

  const progressRatio = useMemo(() => {
    if (!progress) return 0;
    if (progress.phase === "done" || progress.phase === "failed") return 1;
    if (progress.phase === "discovering") return 0.08;
    if (progress.phase === "merging") return 0.9;
    if (progress.chunksTotal <= 0) return 0.2;
    return Math.min(0.86, 0.12 + (progress.chunksDone / progress.chunksTotal) * 0.74);
  }, [progress]);

  return (
    <div id="memory-scan-drawer" className="space-y-2.5 border-t border-line bg-sunken/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-ink">Scan harness transcripts into memory</h3>
          <p className="text-xs text-ink-2">
            Splits each chat into small episode windows with forward-resolution turns attached so unclear mid-chat prompts never get mistaken for your settled conclusion.
          </p>
        </div>

        <Button
          size="sm"
          intent="secondary"
          disabled={scanning || selectedHarnesses.length === 0}
          onClick={runScan}
          className="border-accent-line bg-accent-soft text-ink hover:bg-accent hover:text-on-accent"
        >
          {scanning ? "Scanning harnesses…" : rescanNewOnly ? "Scan new transcripts" : "Full rescan"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {sources.map(src => {
          const checked = selectedHarnesses.includes(src.harness);
          return (
            <button
              key={src.harness}
              type="button"
              role="checkbox"
              aria-checked={checked}
              onClick={() => toggleHarness(src.harness)}
              className={cn(
                "inline-flex h-6 items-center gap-1.5 rounded-control border px-2 text-xs transition-colors duration-(--dur-press)",
                checked
                  ? "border-accent-line bg-accent-soft font-medium text-ink"
                  : "border-line bg-surface text-ink-3 hover:text-ink",
              )}
            >
              <span className="font-mono">{src.harness}</span>
              <span className="text-ink-3">
                {src.totalFiles > 0 ? `${src.newFiles} new / ${src.totalFiles}` : "0"}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line/70 pt-2">
        <label className="flex items-center gap-1.5 text-xs text-ink-2">
          <input
            type="checkbox"
            checked={rescanNewOnly}
            onChange={selectRescanNew}
            className="size-3.5 shrink-0 accent-accent"
          />
          <span>Rescan new (skip context already scanned)</span>
        </label>

        <label className="flex items-center gap-1.5 text-xs text-ink-2">
          <input
            type="checkbox"
            checked={!rescanNewOnly}
            onChange={selectRescanAll}
            className="size-3.5 shrink-0 accent-accent"
          />
          <span>Rescan (re-read full history)</span>
        </label>

        <div className="flex items-center gap-1.5">
          <label htmlFor="memory-scan-parallel" className="text-xs text-ink-2">
            Parallel agents
          </label>
          <input
            id="memory-scan-parallel"
            type="text"
            inputMode="numeric"
            value={parallelStr}
            onChange={onParallelChange}
            className={input({ class: "w-14 text-xs tabular-nums" })}
          />
        </div>

        <ThinkingToggle
          label="Chat-scan thinking"
          value={scanThinking}
          defaultLabel="high (default)"
          defaultHint="Default scan thinking level (high)"
          onChange={level => setScanThinking(level ?? "high")}
        />

        <ModelPicker
          label="Chat-scan model"
          value={scanModel}
          inheritedLabel={catalog?.defaultModel ? `Default (${catalog.defaultModel.split("/").at(-1)})` : "Harness default"}
          models={catalog?.models ?? []}
          loading={modelsLoading}
          onChange={setScanModel}
          className="w-56"
        />
      </div>

      {progress ? (
        <div className="space-y-2 rounded-panel border border-line bg-surface p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5">
              <StatusMark
                state={
                  progress.phase === "failed"
                    ? "failed"
                    : progress.phase === "done"
                      ? "done"
                      : "running"
                }
              />
              <span className="font-medium text-ink">
                {progress.phase === "discovering"
                  ? "Discovering unread harness transcripts…"
                  : progress.phase === "scanning"
                    ? `Reading chunks in parallel (${progress.chunksDone}/${progress.chunksTotal})`
                    : progress.phase === "merging"
                      ? `Curator deduplicating ${progress.candidatesFound} candidate notes into memory…`
                      : progress.phase === "failed"
                        ? `Scan failed: ${progress.error ?? "unknown error"}`
                        : progress.summary ?? "Harness scan finished."}
              </span>
            </div>
            <span className="font-mono text-ink-3 tabular-nums">
              {progress.filesScanned} files · {progress.candidatesFound} candidates
            </span>
          </div>

          <TimelineBar
            start={0}
            end={progressRatio}
            stripes={true}
            track={true}
            motion="step"
            state={
              progress.phase === "failed"
                ? "failed"
                : progress.phase === "done"
                  ? "done"
                  : "running"
            }
            className="h-2.5 w-full rounded-chip"
          />
          {progress.chunks.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {progress.chunks.map(chunk => (
                <span
                  key={chunk.id}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-chip border px-1.5 py-0.5 font-mono text-xs transition-colors duration-(--dur-press)",
                    chunk.status === "running"
                      ? "border-accent-line bg-accent-soft text-ink"
                      : chunk.status === "done"
                        ? "border-line bg-sunken text-ink-2"
                        : chunk.status === "failed"
                          ? "border-bad bg-bad-soft text-bad"
                          : "border-line text-ink-3",
                  )}
                >
                  <StatusMark state={chunk.status === "running" ? "running" : chunk.status === "done" ? "done" : chunk.status === "failed" ? "failed" : "queued"} />
                  <span>#{chunk.index}</span>
                  <span>{chunk.harnesses.join("+")}</span>
                  {chunk.candidatesFound !== undefined ? <span className="text-accent">+{chunk.candidatesFound}</span> : null}
                </span>
              ))}
            </div>
          ) : null}

          {progress.proposal ? (
            <MemoryDiffView
              proposal={progress.proposal}
              categoryLabels={categoryLabels}
              busy={memory.busy}
              approveIntent="secondary"
              onResolve={onResolveProposal}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

const MemoryBrowserDrawer: FC = () => {
  const memory = useMemory();
  const categories = memory.state?.store.categories ?? [];
  const entries = memory.state?.store.entries ?? [];
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [editingText, setEditingText] = useState("");
  const [newText, setNewText] = useState("");
  const [newCatId, setNewCatId] = useState("general");
  const [addingCategory, setAddingCategory] = useState(false);
  const [customCatLabel, setCustomCatLabel] = useState("");

  const visibleEntries = useMemo(
    () => (selectedCategory === "all" ? entries : entries.filter(item => item.category === selectedCategory)),
    [entries, selectedCategory],
  );

  const startEdit = useCallback((id: string, text: string) => {
    setEditingId(id);
    setEditingText(text);
  }, []);

  const saveEdit = useCallback(async () => {
    if (!editingId || !editingText.trim()) return;
    const ok = await memory.editMemory({ action: "update-entry", entryId: editingId, text: editingText });
    if (ok) {
      setEditingId(undefined);
      setEditingText("");
    }
  }, [editingId, editingText, memory]);

  const deleteEntry = useCallback((id: string) => {
    void memory.editMemory({ action: "delete-entry", entryId: id });
  }, [memory]);

  const addEntry = useCallback(async () => {
    if (!newText.trim()) return;
    const targetCat = selectedCategory === "all" ? newCatId : selectedCategory;
    const ok = await memory.editMemory({ action: "add-entry", category: targetCat, text: newText });
    if (ok) setNewText("");
  }, [memory, newCatId, newText, selectedCategory]);

  const createCategory = useCallback(async () => {
    const label = customCatLabel.trim();
    if (!label) return;
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const ok = await memory.editMemory({ action: "add-category", id: slug, label });
    if (ok) {
      setCustomCatLabel("");
      setAddingCategory(false);
      setSelectedCategory(slug);
      setNewCatId(slug);
    }
  }, [customCatLabel, memory]);

  return (
    <div id="memory-editor-drawer" className="space-y-2.5 border-t border-line bg-sunken/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-pressed={selectedCategory === "all"}
            onClick={() => setSelectedCategory("all")}
            className={cn(
              "rounded-control border px-2 py-0.5 text-xs transition-colors duration-(--dur-press)",
              selectedCategory === "all"
                ? "border-accent-line bg-accent-soft font-medium text-ink"
                : "border-line bg-surface text-ink-2 hover:text-ink",
            )}
          >
            All ({entries.length})
          </button>
          {categories.map(cat => {
            const count = entries.filter(item => item.category === cat.id).length;
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={selectedCategory === cat.id}
                onClick={() => {
                  setSelectedCategory(cat.id);
                  setNewCatId(cat.id);
                }}
                className={cn(
                  "rounded-control border px-2 py-0.5 text-xs transition-colors duration-(--dur-press)",
                  selectedCategory === cat.id
                    ? "border-accent-line bg-accent-soft font-medium text-ink"
                    : "border-line bg-surface text-ink-2 hover:text-ink",
                )}
              >
                {cat.label} ({count})
              </button>
            );
          })}
          {addingCategory ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={customCatLabel}
                onChange={e => setCustomCatLabel(e.currentTarget.value)}
                placeholder="Category name"
                aria-label="New memory category name"
                className={input({ class: "h-6 w-36 text-xs" })}
              />
              <Button size="sm" intent="secondary" onClick={() => void createCategory()}>
                Create
              </Button>
              <Button size="sm" intent="quiet" onClick={() => setAddingCategory(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setAddingCategory(true)}
              className="rounded-control border border-dashed border-line-strong px-2 py-0.5 text-xs text-accent hover:bg-surface"
            >
              + Category
            </button>
          )}
        </div>
      </div>

      <div className="max-h-72 divide-y divide-line overflow-auto rounded-panel border border-line bg-surface">
        {visibleEntries.length === 0 ? (
          <p className="p-3 text-xs text-ink-3">No preferences stored in this category yet.</p>
        ) : (
          visibleEntries.map(entry => {
            const isEditing = editingId === entry.id;
            const catLabel = categories.find(cat => cat.id === entry.category)?.label ?? entry.category;
            return (
              <div key={entry.id} className="space-y-1.5 p-2.5 text-sm">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-ink-3">{entry.id}</span>
                    <span className={tag()}>{catLabel}</span>
                    <span className="text-ink-3">{entry.source}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {isEditing ? (
                      <>
                        <Button size="sm" intent="secondary" disabled={memory.busy} onClick={() => void saveEdit()}>
                          Save
                        </Button>
                        <Button size="sm" intent="quiet" onClick={() => setEditingId(undefined)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button size="sm" intent="quiet" onClick={() => startEdit(entry.id, entry.text)}>
                          Edit
                        </Button>
                        <Button size="sm" intent="quiet" disabled={memory.busy} onClick={() => deleteEntry(entry.id)}>
                          Delete
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {isEditing ? (
                  <textarea
                    value={editingText}
                    onChange={e => setEditingText(e.currentTarget.value)}
                    rows={2}
                    aria-label={`Edit memory ${entry.id}`}
                    className={input({ kind: "area", class: "w-full text-sm" })}
                  />
                ) : (
                  <p className="text-sm leading-relaxed text-ink">{entry.text}</p>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {selectedCategory === "all" ? (
          <select
            aria-label="Category for new preference"
            value={newCatId}
            onChange={e => setNewCatId(e.currentTarget.value)}
            className={input({ class: "w-44 text-xs" })}
          >
            {categories.map(cat => (
              <option key={cat.id} value={cat.id}>{cat.label}</option>
            ))}
          </select>
        ) : null}
        <input
          type="text"
          value={newText}
          onChange={e => setNewText(e.currentTarget.value)}
          placeholder="Add a durable preference to memory…"
          aria-label="Add a durable preference to memory"
          className={input({ class: "min-w-60 flex-1 text-sm" })}
        />
        <Button size="sm" intent="secondary" disabled={memory.busy || !newText.trim()} onClick={() => void addEntry()}>
          Add preference
        </Button>
      </div>
    </div>
  );
};
