import { useCallback, useMemo, useState, type ChangeEvent, type FC, type KeyboardEvent } from "react";
import { Button } from "../ui/Button.tsx";
import { input } from "../ui/styles.ts";
import { FlagField } from "./FlagField.tsx";
import { PathInput } from "./PathInput.tsx";
import { StageControls } from "./StageControls.tsx";
import { StageRow, type StageProps } from "./StageRow.tsx";

export const ContextStage: FC<StageProps> = ({ setup }) => {
  const { draft, fields, scan, checking, set, runScan, addContext, removeContext } = setup;
  const [path, setPath] = useState("");
  const reasons = useMemo(() => {
    return new Map<string, string>(scan.status === "done" ? scan.files.map(file => [file.path, file.reason] as const) : []);
  }, [scan]);

  const onAutoScan = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("autoScan", event.currentTarget.checked);
  }, [set]);

  const onScanPrompt = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("scanPrompt", event.currentTarget.value);
  }, [set]);

  const onScan = useCallback(() => {
    void runScan();
  }, [runScan]);

  const add = useCallback(() => {
    void addContext(path).then(added => {
      if (added) {
        setPath("");
      }
    });
  }, [addContext, path]);

  const onPathKey = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && path.trim()) {
      event.preventDefault();
      add();
    }
  }, [add, path]);

  const scanning = scan.status === "pending";

  return (
    <StageRow
      setup={setup}
      id="context"
      title="Context files"
      hint="Specific files included verbatim in every prompt, found by a read-only scanner or picked by hand"
    >
      <label title={fields.get("auto-scan")?.help} className="flex items-center gap-1.5 text-sm text-ink-2">
        <input type="checkbox" checked={draft.autoScan} onChange={onAutoScan} className="size-3.5 shrink-0 accent-accent" />
        Scan at run start
      </label>

      <label title={fields.get("scan-prompt")?.help} className="flex items-center gap-1.5 text-sm text-ink-2">
        <span>Look for</span>
        <input
          value={draft.scanPrompt}
          onChange={onScanPrompt}
          placeholder="anything relevant to the prompt"
          spellCheck={false}
          autoComplete="off"
          className={input({ class: "h-6 w-52 px-1.5 text-sm" })}
        />
      </label>

      <Button size="sm" onClick={onScan} disabled={scanning}>
        {scanning ? "Scanning…" : "Scan now"}
      </Button>

      <div className="flex items-center gap-1.5">
        <PathInput
          id="setup-context-path"
          labelText="Add a context file"
          placeholder="add a file path"
          value={path}
          onChange={setPath}
          onKeyDown={onPathKey}
          className="w-48"
        />
        <Button size="sm" onClick={add} disabled={checking || !path.trim()}>
          Add
        </Button>
      </div>

      {draft.autoScan ? (
        <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line/70 pt-1.5">
          <StageControls setup={setup} control="scan" modelLabel="Scanner model" thinkingLabel="Scanner thinking" />
        </div>
      ) : null}

      {draft.contextPaths.length ? (
        <ul aria-label="Context files" className="flex w-full flex-wrap gap-1">
          {draft.contextPaths.map(item => (
            <ContextChip key={item} path={item} reason={reasons.get(item)} onRemove={removeContext} />
          ))}
        </ul>
      ) : null}

      <ScanStatus setup={setup} />
    </StageRow>
  );
};

type ContextChipProps = {
  path: string;
  reason: string | undefined;
  onRemove: (path: string) => void;
};

/**
 * The name a context file's chip shows. A file outside the project (a research report in a run folder) is an
 * absolute path whose start says nothing, so it shows its folder and file name; the full path stays on hover.
 */
const chipLabel = (path: string): string => {
  if (!/^(?:[A-Za-z]:)?[\\/]/.test(path)) {
    return path;
  }
  return `…/${path.split(/[\\/]/).slice(-2).join("/")}`;
};

const ContextChip: FC<ContextChipProps> = ({ path, reason, onRemove }) => {
  const remove = useCallback(() => {
    onRemove(path);
  }, [onRemove, path]);
  return (
    <li
      title={reason ?? path}
      className="inline-flex h-6 max-w-72 items-center gap-0.5 rounded-chip border border-line bg-sunken pl-1.5 font-mono text-xs text-ink"
    >
      <span className="truncate">{chipLabel(path)}</span>
      <button
        type="button"
        onClick={remove}
        aria-label={`Remove ${path}`}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-chip text-ink-3 transition-colors duration-(--dur-press) hover:bg-raised hover:text-ink"
      >
        ×
      </button>
    </li>
  );
};

const ScanStatus: FC<StageProps> = ({ setup }) => {
  const { scan, contextError } = setup;
  if (contextError) {
    return <p role="alert" className="w-full text-xs text-bad">{contextError}</p>;
  }
  switch (scan.status) {
    case "idle":
      return null;
    case "pending":
      return <p role="status" className="w-full text-xs text-ink-2">An agent is reading the repository for files that matter to the prompt.</p>;
    case "error":
      return <p role="alert" className="w-full text-xs text-bad">{scan.message}</p>;
    case "done": {
      const added = scan.files.length
        ? `Added ${scan.files.length} ${scan.files.length === 1 ? "file" : "files"}; remove any you do not want.`
        : "It suggested no files.";
      return <p role="status" className="w-full text-xs text-ink-2">{scan.summary} {added}</p>;
    }
  }
};

export const ScoutStage: FC<StageProps> = ({ setup }) => {
  const { draft, fields, set } = setup;
  const onSync = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("syncAgents", event.currentTarget.checked);
  }, [set]);

  return (
    <StageRow
      setup={setup}
      id="scout"
      title="Deep scout"
      hint="Parallel scouts read architecture, contracts, commands and sharp edges, then merge one codebase map"
    >
      <FlagField setup={setup} name="scout-seeds" width="xs" />
      <StageControls setup={setup} control="scout" builtInThinking="low" parallel />

      <div className="w-full space-y-1 border-t border-line/70 pt-1.5">
        <label title={fields.get("sync-agents")?.help} className="flex items-center gap-1.5 text-sm text-ink-2">
          <input type="checkbox" checked={draft.syncAgents} onChange={onSync} className="size-3.5 shrink-0 accent-accent" />
          <span>Sync codebase map into <code className="font-mono text-xs text-ink">AGENTS.md</code></span>
        </label>
        <p className="pl-5 text-xs text-ink-3">
          {draft.syncAgents
            ? "Why AGENTS.md: coding agents (omp, Claude Code, Codex, Cursor) read AGENTS.md automatically when they open a repo. Syncing updates only a fenced <!-- bruteforce-spec:codebase-map --> block and leaves your own rules untouched, so worktree builders in this run and any agent you open months later know the architecture and test commands without re-scouting."
            : "Sync is off: the merged map stays inside this run folder (context/agents.md) for planning only and leaves your repo's AGENTS.md untouched."}
        </p>
      </div>
    </StageRow>
  );
};
