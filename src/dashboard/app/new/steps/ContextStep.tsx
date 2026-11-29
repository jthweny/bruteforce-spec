import { useCallback, useMemo, useState, type ChangeEvent, type FC, type KeyboardEvent } from "react";
import type { ContextMode, NewSpec } from "../../hooks/useNewSpec.ts";
import { Button } from "../../ui/Button.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { help, input, label } from "../../ui/styles.ts";
import { PathInput } from "../PathInput.tsx";
import { ChoiceList, type Choice } from "./ChoiceList.tsx";

type StepProps = {
  spec: NewSpec;
};

const isContextMode = (value: string): value is ContextMode => {
  return value === "auto" || value === "prompt" || value === "manual";
};

export const ContextStep: FC<StepProps> = ({ spec }) => {
  const { draft, meta, scan, update, addContext, removeContext, toggleContext, setContextSelection, runScan, checking } = spec;
  const [path, setPath] = useState("");

  const choices = useMemo<Choice[]>(() => [
    { value: "auto", label: "Auto-scan this repository", detail: "An agent finds relevant files so you can select or unselect them" },
    { value: "prompt", label: "Tell an agent what context to look for", detail: "Describe the code, modules, or info you want added" },
    { value: "manual", label: "Pick files manually", detail: meta.cwd },
  ], [meta.cwd]);

  const onMode = useCallback((value: string) => {
    if (isContextMode(value)) {
      update("contextMode", value);
    }
  }, [update]);
  const onScanPrompt = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    update("scanPrompt", event.currentTarget.value);
  }, [update]);
  const onAutoScan = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    update("autoScan", event.currentTarget.checked);
  }, [update]);
  const onRunScan = useCallback(() => {
    if (draft.contextMode === "auto" || draft.contextMode === "prompt") {
      void runScan(draft.contextMode);
    }
  }, [draft.contextMode, runScan]);

  const add = useCallback(() => {
    void addContext(path).then(added => {
      if (added) {
        setPath("");
      }
    });
  }, [addContext, path]);
  // Enter with a path typed adds it; Enter on an empty field goes on to the next step.
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && path.trim()) {
      event.preventDefault();
      add();
    }
  }, [add, path]);

  const scanning = scan.status === "pending";
  const scannedFiles = scan.status === "done" ? scan.files : [];
  const scannedPaths = useMemo(() => scannedFiles.map(file => file.path), [scannedFiles]);
  const scannedSet = useMemo(() => new Set(scannedPaths), [scannedPaths]);
  const selectedScannedCount = useMemo(
    () => scannedPaths.filter(item => draft.contextPaths.includes(item)).length,
    [draft.contextPaths, scannedPaths],
  );
  const extraManualPaths = useMemo(
    () => draft.contextPaths.filter(item => !scannedSet.has(item)),
    [draft.contextPaths, scannedSet],
  );

  const selectAllScanned = useCallback(() => {
    setContextSelection(scannedPaths, true);
  }, [scannedPaths, setContextSelection]);
  const unselectAllScanned = useCallback(() => {
    setContextSelection(scannedPaths, false);
  }, [scannedPaths, setContextSelection]);

  const scanDisabled = scanning || (draft.contextMode === "prompt" && !draft.scanPrompt.trim());

  return (
    <div className="space-y-4">
      <ChoiceList name="context-mode" legend="How to find context files" value={draft.contextMode} choices={choices} onChange={onMode} />

      {draft.contextMode !== "manual" ? (
        <div className="space-y-3 rounded-panel border border-line p-3">
          {draft.contextMode === "prompt" ? (
            <div className="space-y-1">
              <label htmlFor="scan-prompt" className={label()}>
                What should the scanner look for?
              </label>
              <textarea
                id="scan-prompt"
                rows={2}
                value={draft.scanPrompt}
                onChange={onScanPrompt}
                placeholder="e.g. authentication flow, database schema, API routes"
                className={input({ kind: "area" })}
              />
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={onRunScan} disabled={scanDisabled}>
              {scanning ? "Scanning repository..." : scan.status === "done" ? "Scan again" : "Scan repository now"}
            </Button>
            <label htmlFor="auto-scan-on-start" className="flex h-7 items-center gap-2 text-sm text-ink">
              <input
                id="auto-scan-on-start"
                type="checkbox"
                checked={draft.autoScan}
                onChange={onAutoScan}
                className="size-3.5 shrink-0 accent-accent"
              />
              Or scan automatically when the run starts
            </label>
          </div>
          {scan.status === "pending" ? (
            <Notice role="status">An agent is reading {meta.cwd} to find relevant context files.</Notice>
          ) : null}
          {scan.status === "error" ? (
            <Notice tone="bad" compact role="alert">{scan.message}</Notice>
          ) : null}
          {scan.status === "done" ? (
            <div className="space-y-2 border-t border-line pt-2">
              <p className="text-sm text-ink">{scan.summary}</p>
              {scannedFiles.length ? (
                <>
                  <div className="flex items-center justify-between gap-2 text-sm text-ink-2">
                    <span>
                      {selectedScannedCount} of {scannedFiles.length} suggested {scannedFiles.length === 1 ? "file" : "files"} selected
                    </span>
                    <div className="flex items-center gap-1">
                      <Button intent="quiet" size="sm" onClick={selectAllScanned} disabled={selectedScannedCount === scannedFiles.length}>
                        Select all
                      </Button>
                      <Button intent="quiet" size="sm" onClick={unselectAllScanned} disabled={selectedScannedCount === 0}>
                        Unselect all
                      </Button>
                    </div>
                  </div>
                  <ul aria-label="Scanned context files" className="divide-y divide-line border-t border-line">
                    {scannedFiles.map(file => (
                      <ScannedContextItem
                        key={file.path}
                        path={file.path}
                        reason={file.reason}
                        checked={draft.contextPaths.includes(file.path)}
                        onToggle={toggleContext}
                      />
                    ))}
                  </ul>
                </>
              ) : (
                <Notice>No relevant files were suggested in this repository.</Notice>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-2">
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <PathInput
              id="context-path"
              labelText={draft.contextMode === "manual" ? `Add a file, relative to ${meta.cwd}` : `Add another file manually, relative to ${meta.cwd}`}
              value={path}
              onChange={setPath}
              onKeyDown={onKeyDown}
            />
          </div>
          <Button onClick={add} disabled={checking || !path.trim()}>
            Add file
          </Button>
        </div>
        <p className={help()}>Optional. Selected files are copied into the run folder so every prompt sees them.</p>
        {extraManualPaths.length ? (
          <ul aria-label="Context files">
            {extraManualPaths.map(item => (
              <ContextItem key={item} path={item} onRemove={removeContext} />
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
};

type ScannedContextItemProps = {
  path: string;
  reason: string;
  checked: boolean;
  onToggle: (path: string) => void;
};

const ScannedContextItem: FC<ScannedContextItemProps> = ({ path, reason, checked, onToggle }) => {
  const handleChange = useCallback(() => {
    onToggle(path);
  }, [onToggle, path]);
  return (
    <li className="py-1.5">
      <label className="flex cursor-pointer items-start gap-2 rounded-control px-1 py-0.5 hover:bg-sunken">
        <input
          type="checkbox"
          checked={checked}
          onChange={handleChange}
          className="mt-1 size-3.5 shrink-0 accent-accent"
        />
        <span className="min-w-0 flex-1">
          <span title={path} className="block truncate font-mono text-sm text-ink">{path}</span>
          <span className="block text-sm text-ink-2">{reason}</span>
        </span>
      </label>
    </li>
  );
};

type ContextItemProps = {
  path: string;
  onRemove: (path: string) => void;
};

const ContextItem: FC<ContextItemProps> = ({ path, onRemove }) => {
  const remove = useCallback(() => {
    onRemove(path);
  }, [onRemove, path]);
  return (
    <li className="flex h-7 items-center gap-2 border-b border-line">
      <span title={path} className="min-w-0 flex-1 truncate font-mono text-sm text-ink">{path}</span>
      <Button intent="quiet" size="sm" onClick={remove} aria-label={`Remove ${path}`}>
        Remove
      </Button>
    </li>
  );
};
