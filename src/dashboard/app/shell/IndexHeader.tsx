import { useCallback, type ChangeEvent, type FC } from "react";
import type { MetaState } from "../hooks/useMeta.ts";
import { useRoute } from "../hooks/useRoute.ts";
import { cn } from "../lib/cn.ts";
import { HOME_HREF, NEW_HREF } from "../lib/route.ts";
import { button, input } from "../ui/styles.ts";
import { KeysButton } from "./KeysPopover.tsx";
import { NotificationsButton } from "./NotificationsPopover.tsx";
import { SoundToggle } from "./SoundToggle.tsx";
/** The `/` key focuses the field with this id. */
export const RUN_FILTER_ID = "run-filter";

type IndexHeaderProps = {
  meta: MetaState;
  query: string;
  onQuery: (query: string) => void;
  /** `sidebar` stacks brand row, out path and filter; `toolbar` is Home's one 36 px row. */
  layout: "sidebar" | "toolbar";
};

/** Brand, Keys, New, the out path and the run filter, above either run list. */
export const IndexHeader: FC<IndexHeaderProps> = ({ meta, query, onQuery, layout }) => {
  const route = useRoute();
  const onNew = route.page === "new";
  const out = meta.status === "ready" ? meta.meta.out : undefined;
  const onFilter = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onQuery(event.currentTarget.value);
  }, [onQuery]);

  const newButton = (
    <a
      href={NEW_HREF}
      aria-current={onNew ? "page" : undefined}
      aria-keyshortcuts="n"
      title="New spec (n)"
      className={button({
        intent: route.page === "home" ? "primary" : "secondary",
        size: "sm",
        class: cn(layout === "sidebar" && "flex-1 justify-center", onNew && "bg-accent-soft border-accent-line text-ink"),
      })}
    >
      New spec
    </a>
  );
  const brand = (
    <a href={HOME_HREF} title={meta.status === "ready" ? `bruteforce-loop ${meta.meta.version}` : undefined} className="block truncate font-mono text-sm font-semibold text-ink hover:text-accent">
      bruteforce-loop
    </a>
  );
  const outPath = out ? (
    <p title={out} className={cn("min-w-0 truncate font-mono text-xs text-ink-2", layout === "toolbar" && "flex-1")}>
      {out}
    </p>
  ) : null;
  const filter = (
    <input
      id={RUN_FILTER_ID}
      type="search"
      value={query}
      onChange={onFilter}
      placeholder="Filter runs"
      aria-label="Filter runs"
      aria-keyshortcuts="/"
      title="Filter runs (/)"
      spellCheck={false}
      autoComplete="off"
      className={input({ class: layout === "toolbar" ? "w-60 shrink-0" : undefined })}
    />
  );
  if (layout === "toolbar") {
    return (
      <div className="flex h-9 items-center gap-3">
        {brand}
        {outPath ?? <span className="flex-1" />}
        {filter}
        <div className="flex items-center gap-1">
          <SoundToggle />
          <NotificationsButton />
          <KeysButton />
          {newButton}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-1.5 p-2">
      <div className="flex h-7 items-center gap-1">
        <div className="min-w-0 flex-1">{brand}</div>
        <SoundToggle />
        <KeysButton />
      </div>
      <div className="flex items-center gap-1">
        {newButton}
        <NotificationsButton />
      </div>
      {outPath}
      {filter}
    </div>
  );
};
