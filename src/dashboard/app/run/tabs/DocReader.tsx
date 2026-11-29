import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FC, type ReactNode, type RefObject } from "react";
import { cn } from "../../lib/cn.ts";
import { useCopy } from "../../hooks/useCopy.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { useIdRefs } from "../../ui/IdChip.tsx";
import { Markdown } from "../../ui/Markdown.tsx";
import { RawText } from "../../ui/RawText.tsx";
import { segment, segmentGroup } from "../../ui/styles.ts";
import { ReadingPanel } from "./ReadingPanel.tsx";

type DocReaderProps = {
  text: string;
  /** Controls placed before the reader's own Rendered/Raw, Copy, path and Citations. */
  toolbar?: ReactNode;
  /** The text is still streaming: a static caret marks its end. */
  live?: boolean;
  /** Sections whose heading this returns true for get an accent-line left border. */
  accentSections?: (heading: string) => boolean;
  /** Ids in the text become quiet refs (default on). */
  idRefs?: boolean;
  /** The file's absolute path, shown in the toolbar; a click copies it. */
  path?: string;
};

type OutlineItem = { id: string; text: string; level: 2 | 3 };

/** A parenthesised group of nothing but ids, with the space before it: " (N-017, N-066)". */
const CITATION_GROUP = /[ \t]?\((?:\s*[NDVXJ]-\d{3,}\s*[,;]?)+\)/g;
const HEADING_LINE = /^(#{1,2})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

type Section = { heading: string | undefined; text: string };

/** Splits the text at its level 1–2 headings (outside code fences), for per-section accents. */
const splitSections = (text: string): Section[] => {
  const sections: Section[] = [];
  let current: string[] = [];
  let heading: string | undefined;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    const match = fenced ? null : HEADING_LINE.exec(line);
    if (match) {
      if (current.length > 0) sections.push({ heading, text: current.join("\n") });
      current = [];
      heading = match[2];
    }
    current.push(line);
  }
  sections.push({ heading, text: current.join("\n") });
  return sections;
};

/**
 * A document set at 14/22 and 72ch on a surface panel, with a 192 px sticky outline of its h2 and h3 headings,
 * the current section marked. The panel's header strip holds Rendered/Raw, Copy, the path and the Citations switch.
 */
export const DocReader: FC<DocReaderProps> = ({ text, toolbar, live = false, accentSections, idRefs = true, path }) => {
  const [rendered, setRendered] = useState(true);
  const [citations, setCitations] = useState(true);
  const refs = useIdRefs();
  const shown = useMemo(() => (citations ? text : text.replace(CITATION_GROUP, "")), [citations, text]);
  const sections = useMemo(() => (accentSections ? splitSections(shown) : undefined), [accentSections, shown]);
  const documentRef = useRef<HTMLDivElement>(null);
  const outline = useOutline(documentRef, rendered ? shown : "");
  const current = useCurrentHeading(outline);

  const showRendered = useCallback(() => {
    setRendered(true);
  }, []);
  const showRaw = useCallback(() => {
    setRendered(false);
  }, []);
  const toggleCitations = useCallback(() => {
    setCitations(on => !on);
  }, []);

  const markdownRefs = idRefs ? refs : undefined;

  const controls = (
    <>
      {toolbar}
      <div role="group" aria-label="Show as" className={segmentGroup()}>
        <button type="button" aria-pressed={rendered} onClick={showRendered} className={segment()}>
          Rendered
        </button>
        <button type="button" aria-pressed={!rendered} onClick={showRaw} className={segment()}>
          Raw
        </button>
      </div>
      <CopyButton text={text} />
      {path ? <PathCopy path={path} /> : null}
      {idRefs ? (
        <button type="button" role="switch" aria-checked={citations} onClick={toggleCitations} className="inline-flex h-6 items-center gap-1.5 rounded-control px-2 text-sm font-medium text-ink-2 hover:bg-sunken hover:text-ink">
          <span aria-hidden="true" className={cn("relative h-3 w-5 rounded-full border border-ink-3", citations ? "bg-accent" : "bg-sunken")}>
            <span className={cn("absolute top-px size-2 rounded-full", citations ? "right-px bg-on-accent" : "left-px bg-ink-3")} />
          </span>
          Citations
        </button>
      ) : null}
    </>
  );

  return (
    <ReadingPanel toolbar={controls}>
      {rendered ? (
        <div className="flex gap-6">
          {outline.length > 0 ? (
            <nav aria-label="Outline" className="sticky top-18 hidden w-48 shrink-0 self-start overflow-y-auto text-sm lg:block" style={{ maxHeight: "calc(100vh - 88px)" }}>
              <ul>
                {outline.map(item => (
                  <li key={item.id}>
                    <a
                      href={`#${item.id}`}
                      onClick={event => {
                        event.preventDefault();
                        document.getElementById(item.id)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
                      }}
                      aria-current={item.id === current ? "location" : undefined}
                      className={cn(
                        "block truncate border-l-2 py-0.5 text-ink-2 hover:text-ink",
                        item.level === 3 ? "pl-5" : "pl-2",
                        item.id === current ? "border-accent font-medium text-ink" : "border-transparent",
                      )}
                    >
                      {item.text}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
          <div ref={documentRef} className="max-w-[72ch] min-w-0 flex-1">
            {sections ? (
              sections.map((section, index) => (
                <div key={index} className={cn(section.heading !== undefined && accentSections?.(section.heading) && "border-l-2 border-accent-line pl-3")}>
                  <Markdown text={section.text} density="doc" headingIds idRefs={markdownRefs} />
                </div>
              ))
            ) : (
              <Markdown text={shown} density="doc" headingIds idRefs={markdownRefs} />
            )}
            {live ? <span aria-hidden="true" className="ml-px inline-block h-4 w-[1.5px] bg-accent align-text-bottom" /> : null}
          </div>
        </div>
      ) : (
        <RawText text={text} />
      )}
    </ReadingPanel>
  );
};

/** The absolute path in 11 px mono; a click copies it. */
const PathCopy: FC<{ path: string }> = ({ path }) => {
  const { state, copy } = useCopy(path);
  return (
    <button type="button" onClick={copy} title={`Copy ${path}`} className="h-6 max-w-96 min-w-0 truncate rounded-control px-1.5 font-mono text-xs text-ink-2 hover:bg-sunken hover:text-ink">
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : path}
    </button>
  );
};

/** The rendered h2/h3 of the document (markdown levels 2 and 3), read back from the DOM after each render. */
const useOutline = (container: RefObject<HTMLDivElement | null>, text: string): OutlineItem[] => {
  const [items, setItems] = useState<OutlineItem[]>([]);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) {
      setItems(previous => (previous.length === 0 ? previous : []));
      return;
    }
    const next: OutlineItem[] = [];
    for (const heading of element.querySelectorAll<HTMLElement>("[data-level='2'][id], [data-level='3'][id]")) {
      next.push({ id: heading.id, text: heading.textContent ?? "", level: heading.dataset.level === "3" ? 3 : 2 });
    }
    setItems(previous =>
      previous.length === next.length && previous.every((item, index) => item.id === next[index]?.id && item.text === next[index]?.text) ? previous : next,
    );
  }, [container, text]);
  return items;
};

/** The heading whose section is at the top of the viewport, below the 72 px bar. */
const useCurrentHeading = (outline: readonly OutlineItem[]): string | undefined => {
  const [current, setCurrent] = useState<string | undefined>(undefined);
  useEffect(() => {
    const headings = outline.flatMap(item => {
      const element = document.getElementById(item.id);
      return element ? [element] : [];
    });
    if (headings.length === 0) return;
    const update = (): void => {
      let found = headings[0]?.id;
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= 96) found = heading.id;
        else break;
      }
      setCurrent(found);
    };
    const observer = new IntersectionObserver(update, { rootMargin: "-72px 0px 0px 0px", threshold: [0, 1] });
    for (const heading of headings) observer.observe(heading);
    update();
    return () => {
      observer.disconnect();
    };
  }, [outline]);
  return current;
};
