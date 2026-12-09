import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FC,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import { cn } from "../lib/cn.ts";
import { describeModel, filterModels } from "../lib/modelFilter.ts";
import type { BackendModelItemView } from "../lib/schema.ts";
import { hidePopover, Popover } from "../ui/Popover.tsx";
import { input, tag } from "../ui/styles.ts";

type ModelPickerProps = {
  /** Label shown inline before the button, or read by screen readers when `compactLabel` is used. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  models: readonly BackendModelItemView[];
  loading?: boolean;
  /** Shown when `value` is empty, e.g. "Same as default (Claude Opus 4.6)". */
  inheritedLabel: string;
  disabled?: boolean;
  className?: string;
};

type OptionEntry =
  | { kind: "inherit"; id: ""; label: string; detail: string }
  | { kind: "catalog"; model: BackendModelItemView }
  | { kind: "custom"; id: string };

type ProviderBucket = {
  provider: string;
  count: number;
  hasRole: boolean;
};

const INITIAL_RENDER_BATCH = 120;
const SCROLL_INCREMENT = 160;
/** Why a pick the harness does not list is flagged; shown when the short yellow label is hovered. */
const UNLISTED_REASON = "The selected harness does not list this model, so it may have none by that name: a run fails at its first call when the harness cannot find the model. Pick one from the list, or keep this one only if you know the harness accepts it.";

const formatRateBadge = (model: BackendModelItemView): string | undefined => {
  if (!model.hasPricing || model.inputPerMillion === undefined || model.outputPerMillion === undefined) {
    return undefined;
  }
  if (model.inputPerMillion === 0 && model.outputPerMillion === 0) {
    return "included";
  }
  const fmt = (n: number) => (n < 0.01 ? n.toFixed(4) : n < 1 ? n.toFixed(2).replace(/\.?0+$/, "") : n.toFixed(2).replace(/\.00$/, ""));
  return `$${fmt(model.inputPerMillion)} / $${fmt(model.outputPerMillion)}`;
};

/**
 * Searchable model dropdown scoped to the selected harness, showing ALL providers and ALL models
 * via provider filter pills + progressive infinite scroll (never cutting off at 60 items).
 */
export const ModelPicker: FC<ModelPickerProps> = ({
  label,
  value,
  onChange,
  models,
  loading = false,
  inheritedLabel,
  disabled = false,
  className,
}) => {
  const popoverId = `model-picker-${useId().replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>("__all__");
  const [renderLimit, setRenderLimit] = useState(INITIAL_RENDER_BATCH);
  const [activeIndex, setActiveIndex] = useState(0);

  const display = useMemo(() => describeModel(value, models, inheritedLabel), [inheritedLabel, models, value]);
  // A pick restored from an older draft or typed by hand; the harness may have no such model.
  const unlisted = value !== "" && !loading && models.length > 0 && !models.some(item => item.id === value);

  const providerBuckets = useMemo<readonly ProviderBucket[]>(() => {
    const counts = new Map<string, { count: number; hasRole: boolean }>();
    for (const m of models) {
      const prov = m.provider ?? (m.id.includes("/") ? m.id.slice(0, m.id.indexOf("/")) : "other");
      const cur = counts.get(prov) ?? { count: 0, hasRole: false };
      cur.count += 1;
      if (m.detail?.includes("role:")) cur.hasRole = true;
      counts.set(prov, cur);
    }
    return [...counts.entries()]
      .map(([provider, info]) => ({ provider, count: info.count, hasRole: info.hasRole }))
      .sort((a, b) => (a.hasRole === b.hasRole ? a.provider.localeCompare(b.provider) : a.hasRole ? -1 : 1));
  }, [models]);

  const providerScopedModels = useMemo(() => {
    if (selectedProvider === "__all__") return models;
    return models.filter(m => {
      const prov = m.provider ?? (m.id.includes("/") ? m.id.slice(0, m.id.indexOf("/")) : "other");
      return prov === selectedProvider;
    });
  }, [models, selectedProvider]);

  const allFiltered = useMemo(() => filterModels(providerScopedModels, query), [providerScopedModels, query]);
  const visibleCatalogModels = useMemo(() => allFiltered.slice(0, renderLimit), [allFiltered, renderLimit]);

  const options = useMemo<readonly OptionEntry[]>(() => {
    const trimmed = query.trim();
    const list: OptionEntry[] = [];
    if (!trimmed && selectedProvider === "__all__") {
      list.push({ kind: "inherit", id: "", label: inheritedLabel, detail: "Follows the upstream model automatically" });
    }
    for (const model of visibleCatalogModels) {
      list.push({ kind: "catalog", model });
    }
    if (trimmed && !models.some(item => item.id.toLowerCase() === trimmed.toLowerCase())) {
      list.push({ kind: "custom", id: trimmed });
    }
    return list;
  }, [inheritedLabel, models, query, selectedProvider, visibleCatalogModels]);

  const handleToggle = useCallback((open: boolean) => {
    if (!open) {
      return;
    }
    setQuery("");
    setSelectedProvider("__all__");
    setRenderLimit(INITIAL_RENDER_BATCH);
    setActiveIndex(0);
    requestAnimationFrame(() => {
      searchRef.current?.focus();
    });
  }, []);

  const choose = useCallback((nextId: string) => {
    onChange(nextId);
    hidePopover(popoverId);
  }, [onChange, popoverId]);

  const onQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.currentTarget.value);
    setRenderLimit(INITIAL_RENDER_BATCH);
    setActiveIndex(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, []);

  const handleSelectProvider = useCallback((provider: string) => {
    setSelectedProvider(provider);
    setRenderLimit(INITIAL_RENDER_BATCH);
    setActiveIndex(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, []);

  const handleListScroll = useCallback((event: UIEvent<HTMLUListElement>) => {
    const el = event.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240 && renderLimit < allFiltered.length) {
      setRenderLimit(curr => Math.min(allFiltered.length, curr + SCROLL_INCREMENT));
    }
  }, [allFiltered.length, renderLimit]);

  const onSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex(current => {
        const next = options.length ? (current + 1) % options.length : 0;
        if (next >= options.length - 5 && renderLimit < allFiltered.length) {
          setRenderLimit(lim => Math.min(allFiltered.length, lim + SCROLL_INCREMENT));
        }
        return next;
      });
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(current => (options.length ? (current - 1 + options.length) % options.length : 0));
      return;
    }
    if (event.key === "Enter") {
      const picked = options[activeIndex];
      if (!picked) {
        return;
      }
      event.preventDefault();
      choose(picked.kind === "catalog" ? picked.model.id : picked.id);
    }
  }, [activeIndex, allFiltered.length, choose, options, renderLimit]);

  return (
    <div className={cn("inline-flex min-w-0 items-center gap-1.5 text-sm text-ink-2", className)}>
      <span className="shrink-0 whitespace-nowrap">{label}</span>
      <Popover
        id={popoverId}
        label={`Choose ${label}`}
        onToggle={handleToggle}
        className="w-[26rem] max-w-[92vw] p-0"
        trigger={triggerProps => (
          <button
            type="button"
            disabled={disabled}
            {...triggerProps}
            title={value ? `${display.primary} (${value})` : inheritedLabel}
            className={cn(
              "inline-flex h-6 max-w-64 min-w-36 items-center justify-between gap-1.5 rounded-control border border-line-strong bg-surface px-2 text-left text-sm transition-[border-color,background-color] duration-(--dur-press) hover:bg-sunken disabled:pointer-events-none disabled:opacity-50",
              display.inherited ? "text-ink-2" : "text-ink",
            )}
          >
            <span className="min-w-0 flex-1 truncate">{display.primary}</span>
            {display.secondary ? <span className="shrink-0 font-mono text-xs text-ink-3">{display.secondary}</span> : null}
            <span aria-hidden="true" className="shrink-0 text-xs text-ink-3">▾</span>
          </button>
        )}
      >
        <div className="space-y-1.5 border-b border-line p-2">
          <div className="flex items-center gap-1.5">
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={onQueryChange}
              onKeyDown={onSearchKeyDown}
              placeholder="Filter by name, alias, provider, or ID…"
              aria-label={`Search models for ${label}`}
              spellCheck={false}
              autoComplete="off"
              className={input({ class: "h-7 min-w-0 flex-1 px-2 text-xs" })}
            />
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-3">
              {allFiltered.length} / {models.length}
            </span>
          </div>

          {providerBuckets.length > 1 ? (
            <div
              role="group"
              aria-label="Filter models by provider"
              className="flex max-h-16 flex-wrap gap-1 overflow-y-auto pt-0.5"
            >
              <button
                type="button"
                aria-pressed={selectedProvider === "__all__"}
                onClick={() => handleSelectProvider("__all__")}
                className={cn(
                  "inline-flex h-5 items-center gap-1 rounded-control border px-1.5 text-[11px] transition-colors duration-(--dur-press)",
                  selectedProvider === "__all__"
                    ? "border-accent-line bg-accent-soft font-medium text-ink"
                    : "border-line bg-surface text-ink-2 hover:bg-sunken",
                )}
              >
                <span>All</span>
                <span className="font-mono text-[10px] text-ink-3">{models.length}</span>
              </button>
              {providerBuckets.map(bucket => {
                const active = selectedProvider === bucket.provider;
                return (
                  <button
                    key={bucket.provider}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSelectProvider(bucket.provider)}
                    className={cn(
                      "inline-flex h-5 items-center gap-1 rounded-control border px-1.5 text-[11px] transition-colors duration-(--dur-press)",
                      active
                        ? "border-accent-line bg-accent-soft font-medium text-ink"
                        : "border-line bg-surface text-ink-2 hover:bg-sunken",
                    )}
                  >
                    <span className="font-mono">{bucket.provider}</span>
                    <span className="font-mono text-[10px] text-ink-3">{bucket.count}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <ul
          ref={listRef}
          role="listbox"
          aria-label={label}
          onScroll={handleListScroll}
          className="max-h-80 overflow-y-auto p-1"
        >
          {options.map((entry, index) => (
            <ModelOptionRow
              key={entry.kind === "catalog" ? entry.model.id : `${entry.kind}:${entry.id}`}
              entry={entry}
              selected={entry.kind === "catalog" ? value === entry.model.id : entry.kind === "inherit" ? value === "" : value === entry.id}
              highlighted={index === activeIndex}
              onHover={setActiveIndex}
              index={index}
              onChoose={choose}
            />
          ))}
          {renderLimit < allFiltered.length ? (
            <li className="px-2 py-1.5 text-center font-mono text-[11px] text-ink-3">
              Showing {visibleCatalogModels.length} of {allFiltered.length} — scroll to load more
            </li>
          ) : null}
          {!options.length ? (
            <li className="px-2 py-3 text-xs text-ink-3">
              {loading ? "Loading models from the selected harness…" : "No matching models."}
            </li>
          ) : null}
        </ul>
      </Popover>
      {unlisted ? (
        <span role="status" title={UNLISTED_REASON} className="shrink-0 whitespace-nowrap rounded-control border border-wait/40 bg-wait-soft/65 px-1.5 text-xs text-wait">
          <span aria-hidden="true">! </span>not in the model list
        </span>
      ) : null}
    </div>
  );
};

type ModelOptionRowProps = {
  entry: OptionEntry;
  selected: boolean;
  highlighted: boolean;
  index: number;
  onHover: (index: number) => void;
  onChoose: (id: string) => void;
};

const ModelOptionRow: FC<ModelOptionRowProps> = ({ entry, selected, highlighted, index, onHover, onChoose }) => {
  const id = entry.kind === "catalog" ? entry.model.id : entry.id;
  const onEnter = useCallback(() => {
    onHover(index);
  }, [index, onHover]);
  const onSelect = useCallback(() => {
    onChoose(id);
  }, [id, onChoose]);

  const rateText = entry.kind === "catalog" ? formatRateBadge(entry.model) : undefined;

  return (
    <li role="option" aria-selected={selected}>
      <button
        type="button"
        onMouseEnter={onEnter}
        onClick={onSelect}
        className={cn(
          "flex w-full items-start justify-between gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors duration-(--dur-press)",
          highlighted ? "bg-sunken text-ink" : "text-ink-2 hover:bg-sunken hover:text-ink",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={cn("truncate", selected && "font-medium text-ink")}>
              {entry.kind === "catalog" ? entry.model.label : entry.kind === "inherit" ? entry.label : `Use "${entry.id}"`}
            </span>
            {entry.kind === "catalog" && entry.model.provider ? (
              <span className={tag({ class: "shrink-0" })}>{entry.model.provider}</span>
            ) : null}
            {entry.kind === "custom" ? <span className={tag({ tone: "live", class: "shrink-0" })}>custom ID</span> : null}
          </div>
          {entry.kind === "catalog" ? (
            <div className="truncate font-mono text-xs text-ink-3">
              {entry.model.id}
              {entry.model.detail ? ` · ${entry.model.detail}` : ""}
            </div>
          ) : (
            <div className="truncate text-xs text-ink-3">
              {entry.kind === "inherit" ? entry.detail : "Pass this exact model identifier to the harness"}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {rateText ? (
            <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-ink-2">
              {rateText}
            </span>
          ) : null}
          {selected ? <span aria-hidden="true" className="text-xs font-medium text-accent">✓</span> : null}
        </div>
      </button>
    </li>
  );
};
