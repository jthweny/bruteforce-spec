import { useCallback, useMemo, useState, type ChangeEvent, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useRunModel } from "../../hooks/useRunModel.ts";
import { useRunTexts, type FileText } from "../../hooks/useRunTexts.ts";
import { cn } from "../../lib/cn.ts";
import { useFlash } from "../../lib/motion.ts";
import { runHref } from "../../lib/route.ts";
import type { TimelineEvent } from "../../lib/parse/types.ts";
import { Button } from "../../ui/Button.tsx";
import { DiffView } from "../../ui/DiffView.tsx";
import { useIdRefs } from "../../ui/IdChip.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { Skeleton } from "../../ui/Skeleton.tsx";
import { chip, help, input, label, segment, segmentGroup } from "../../ui/styles.ts";
import { ChampionTimeline } from "./ChampionTimeline.tsx";
import { DocReader } from "./DocReader.tsx";
import { openFilesPath } from "./FilesTab.tsx";
import { ReadingPanel } from "./ReadingPanel.tsx";
import { createTabRequest } from "./tabRequest.ts";

const championRequest = createTabRequest<"latest-merge">("champion");

/** Opens the Champion tab on the latest merge row (Spec's History). */
export const openChampionLatest = (): void => {
  championRequest.request("latest-merge");
};

/** Every champion text in the run folder, for the Against select. */
const CHAMPION_FILE = /^(?:champion\.md|champions\/v\d+\.md|merges\/round-\d+(?:-before)?\.md)$/;

type Mode = "read" | "diff";

const textOf = (text: FileText | undefined): string | undefined => {
  if (text?.status === "ready") return text.text;
  if (text?.status === "loading") return text.text;
  return undefined;
};

/** Champion history as events: Read a row, or Diff it against any champion text. */
export const ChampionTab: FC = () => {
  const { runId, detail, research } = useRunData();
  const { timeline } = useRunModel();
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<Mode>("read");
  const [against, setAgainst] = useState<{ row: string; path: string } | undefined>(undefined);
  const refs = useIdRefs();
  const championVersion = detail.summary.championVersion;
  /* One accent wash on the version chip when a new champion is crowned, never on re-reads. */
  const washed = useFlash(championVersion, 1200, (a, b) => b > a);

  championRequest.useRequest(() => {
    const latest = timeline.findLast(event => event.kind === "merge");
    if (latest) setSelectedKey(latest.key);
    setMode("read");
  });

  const selected: TimelineEvent | undefined = timeline.find(event => event.key === selectedKey) ?? timeline.at(-1);
  const index = selected ? timeline.indexOf(selected) : -1;
  const defaultAgainst = selected ? (selected.basePath ?? timeline[index - 1]?.path) : undefined;
  const againstPath = against && selected && against.row === selected.key ? against.path : defaultAgainst;

  const options = useMemo(() => {
    const labels = new Map<string, string>();
    for (const event of timeline) {
      if (!labels.has(event.path)) labels.set(event.path, `${event.label} · ${event.path}`);
    }
    for (const file of detail.files) {
      if (CHAMPION_FILE.test(file.path) && !labels.has(file.path)) labels.set(file.path, file.path);
    }
    return [...labels].map(([path, text]) => ({ path, text }));
  }, [detail.files, timeline]);

  const wanted = useMemo(() => [...new Set([...timeline.map(event => event.path), ...(againstPath ? [againstPath] : [])])], [againstPath, timeline]);
  const texts = useRunTexts(wanted);

  const sameAsAbove = useMemo(() => {
    const same = new Set<string>();
    timeline.forEach((event, at) => {
      const above = timeline[at - 1];
      const text = textOf(texts.get(event.path));
      if (above && text !== undefined && text === textOf(texts.get(above.path))) same.add(event.key);
    });
    return same;
  }, [texts, timeline]);

  const onAgainst = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    const path = event.currentTarget.value;
    setAgainst(selected ? { row: selected.key, path } : undefined);
  }, [selected]);
  const showRead = useCallback(() => {
    setMode("read");
  }, []);
  const showDiff = useCallback(() => {
    setMode("diff");
  }, []);
  const diffReplaced = useCallback(() => {
    if (!selected?.basePath) return;
    setAgainst({ row: selected.key, path: selected.basePath });
    setMode("diff");
  }, [selected]);
  const renderText = useCallback((text: string) => refs(text, "diff") ?? text, [refs]);

  if (!selected) {
    if (research) {
      return (
        <Notice>
          A research-only run picks no champion: its seeds write research briefs and its judges rate the findings.{" "}
          <a href={runHref(runId, "spec")} className="text-accent underline underline-offset-2 hover:text-accent-hover">
            Report
          </a>
        </Notice>
      );
    }
    return <Notice>No champion yet. The first judge picks one.</Notice>;
  }

  const oneVersion = timeline.length < 2;
  const diffing = mode === "diff" && !oneVersion;
  const rowText = texts.get(selected.path);
  const beforeText = againstPath ? texts.get(againstPath) : undefined;
  const labelOf = (path: string): string => options.find(option => option.path === path)?.text ?? path;

  const toolbar = (
    <>
      <div role="group" aria-label="Champion view" className={segmentGroup()}>
        <button type="button" aria-pressed={!diffing} onClick={showRead} className={segment()}>
          Read
        </button>
        <button type="button" aria-pressed={diffing} onClick={showDiff} disabled={oneVersion} aria-describedby={oneVersion ? "champion-diff-reason" : undefined} className={segment({ class: "disabled:opacity-50" })}>
          Diff
        </button>
      </div>
      {oneVersion ? (
        <span id="champion-diff-reason" className={help()}>
          Only one champion text so far, so there is nothing to diff.
        </span>
      ) : null}
    </>
  );

  return (
    <div className="flex gap-4">
      <ChampionTimeline events={timeline} selected={selected.key} onSelect={setSelectedKey} sameAsAbove={sameAsAbove} />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="text-md font-heading tracking-heading text-ink">{selected.heading ?? selected.label}</h2>
          {!diffing && selected.heading && selected.basePath ? (
            <Button intent="quiet" size="sm" onClick={diffReplaced}>
              Diff against the replaced version
            </Button>
          ) : null}
          {championVersion > 0 ? (
            <span className="ml-auto inline-flex items-center gap-1.5 text-sm text-ink-2">
              Current champion
              <span className={chip({ class: cn("tabular-nums", washed && "flash-wash") })}>v{championVersion}</span>
            </span>
          ) : null}
        </div>
        {diffing ? (
          <ReadingPanel
            toolbar={
              <>
                {toolbar}
                <label htmlFor="champion-against" className={label({ class: "ml-2" })}>
                  Against
                </label>
                <select id="champion-against" value={againstPath ?? ""} onChange={onAgainst} className={input({ mono: true, class: "h-6 w-auto max-w-96" })}>
                  {againstPath === undefined ? <option value="">Pick a text</option> : null}
                  {options.map(option => (
                    <option key={option.path} value={option.path}>
                      {option.text}
                    </option>
                  ))}
                </select>
              </>
            }
          >
            {againstPath === undefined ? (
              <Notice>Pick a text to compare against.</Notice>
            ) : beforeText?.status === "ready" && rowText?.status === "ready" ? (
              <DiffView
                before={beforeText.text}
                after={rowText.text}
                beforeLabel={labelOf(againstPath)}
                afterLabel={selected.label}
                renderText={renderText}
                rawLinks={
                  <>
                    <Button intent="quiet" size="sm" onClick={() => openFilesPath(againstPath)}>
                      Raw {againstPath}
                    </Button>
                    <Button intent="quiet" size="sm" onClick={() => openFilesPath(selected.path)}>
                      Raw {selected.path}
                    </Button>
                  </>
                }
              />
            ) : (
              <TextState text={beforeText?.status === "ready" ? rowText : beforeText} path={beforeText?.status === "ready" ? selected.path : againstPath} />
            )}
          </ReadingPanel>
        ) : textOf(rowText) !== undefined ? (
          <DocReader key={selected.path} text={textOf(rowText) ?? ""} toolbar={toolbar} path={`${detail.summary.dir}/${selected.path}`} />
        ) : (
          <ReadingPanel toolbar={toolbar}>
            <TextState text={rowText} path={selected.path} />
          </ReadingPanel>
        )}
      </div>
    </div>
  );
};

const TextState: FC<{ text: FileText | undefined; path: string }> = ({ text, path }) => {
  switch (text?.status) {
    case "missing":
      return <Notice>{path} is not in the run folder.</Notice>;
    case "error":
      return (
        <Notice tone="bad" role="alert">
          {text.message}
        </Notice>
      );
    default:
      return <Skeleton lines={8} height={18} className="max-w-[72ch]" />;
  }
};
