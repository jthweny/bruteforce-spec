import { memo, type FC } from "react";
import { useListNav } from "../../hooks/useListNav.ts";
import { cn } from "../../lib/cn.ts";
import type { TimelineEvent } from "../../lib/parse/types.ts";
import { panel, tag } from "../../ui/styles.ts";

type ChampionTimelineProps = {
  events: readonly TimelineEvent[];
  selected: string | undefined;
  onSelect: (key: string) => void;
  /** Rows whose text equals the row above. */
  sameAsAbove: ReadonlySet<string>;
};

/** The 256 px list of champion events on a surface panel: picked, merges, crownings and Current. ↑/↓ step through them. */
export const ChampionTimeline: FC<ChampionTimelineProps> = memo(({ events, selected, onSelect, sameAsAbove }) => {
  const ids = events.map(event => event.key);
  const { containerProps, itemProps } = useListNav<HTMLButtonElement>({ ids, onOpen: onSelect });
  return (
    <ul aria-label="Champion history" {...containerProps} className={panel({ layer: "surface", class: "w-64 shrink-0 self-start overflow-clip" })}>
      {events.map(event => {
        const nav = itemProps(event.key);
        const same = sameAsAbove.has(event.key);
        const active = event.key === selected;
        return (
          <li key={event.key} className="border-b border-line last:border-b-0">
            <button
              type="button"
              {...nav}
              onFocus={() => {
                nav.onFocus();
                onSelect(event.key);
              }}
              onClick={() => {
                onSelect(event.key);
              }}
              aria-current={active ? "true" : undefined}
              className={cn(
                "flex w-full flex-col justify-center border-l-2 border-transparent px-2 text-left text-sm hover:bg-sunken focus-visible:-outline-offset-2",
                same ? "h-10" : "h-7",
                active && "border-accent bg-accent-soft",
              )}
            >
              <span className="flex min-w-0 items-center gap-1">
                <span className={cn("truncate tabular-nums", active ? "font-medium text-ink" : "text-ink")}>{event.label}</span>
                {event.aliases.map(alias => (
                  <span key={alias} className={tag()}>
                    {alias}
                  </span>
                ))}
              </span>
              {same ? <span className="truncate text-xs text-ink-2">Same text as the row above</span> : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
});
ChampionTimeline.displayName = "ChampionTimeline";
