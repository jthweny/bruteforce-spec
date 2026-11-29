import { useCallback, useId, useMemo, useRef, useState, type FC, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { panelId, tabId, TabsContext, useTabs, type TabsContextValue } from "./context.ts";

type TabsRootProps = {
  children: ReactNode;
  defaultValue: string;
  /** Controlled use: the parent owns the selection. */
  value?: string;
  onValueChange?: (value: string) => void;
  className?: string;
};

const TabsRoot: FC<TabsRootProps> = ({ children, defaultValue, value: controlled, onValueChange, className }) => {
  const [internal, setInternal] = useState(defaultValue);
  const baseId = useId();
  const value = controlled ?? internal;

  const select = useCallback((next: string) => {
    if (controlled === undefined) {
      setInternal(next);
    }
    onValueChange?.(next);
  }, [controlled, onValueChange]);

  const context = useMemo<TabsContextValue>(() => ({ state: { value }, actions: { select }, meta: { baseId } }), [value, select, baseId]);

  return (
    <TabsContext.Provider value={context}>
      <div className={className}>{children}</div>
    </TabsContext.Provider>
  );
};

const KEY_STEPS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

type TabsListProps = {
  children: ReactNode;
  label: string;
  className?: string;
};

/** Arrow keys move between tabs and select them; Home and End jump to the ends. */
const TabsList: FC<TabsListProps> = ({ children, label, className }) => {
  const ref = useRef<HTMLDivElement>(null);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const tabs = [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? [])];
    const current = tabs.findIndex(tab => tab === document.activeElement);
    if (current === -1) {
      return;
    }
    const step = KEY_STEPS[event.key];
    const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : step === undefined ? undefined : (current + step + tabs.length) % tabs.length;
    if (target === undefined) {
      return;
    }
    event.preventDefault();
    tabs[target]?.focus();
    tabs[target]?.click();
  }, []);

  return (
    <div ref={ref} role="tablist" aria-label={label} onKeyDown={handleKeyDown} className={cn("flex flex-wrap gap-x-1 border-b border-line", className)}>
      {children}
    </div>
  );
};

/**
 * Linear's quiet tabs: ink-2 labels, the selected one in ink over a 2 px accent underline as wide as its label.
 * Nothing animates on a switch; tabs are switched by key as often as by pointer.
 */
const TAB = [
  "relative h-7 px-2 text-base font-medium text-ink-2 hover:text-ink aria-selected:text-ink",
  "after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-accent after:opacity-0 aria-selected:after:opacity-100",
].join(" ");

type TabsTabProps = {
  value: string;
  children: ReactNode;
};

const TabsTab: FC<TabsTabProps> = ({ value, children }) => {
  const { state, actions, meta } = useTabs();
  const selected = state.value === value;
  const handleClick = useCallback(() => {
    actions.select(value);
  }, [actions, value]);

  return (
    <button
      type="button"
      role="tab"
      id={tabId(meta.baseId, value)}
      aria-selected={selected}
      aria-controls={panelId(meta.baseId, value)}
      tabIndex={selected ? 0 : -1}
      onClick={handleClick}
      className={TAB}
    >
      {children}
    </button>
  );
};

type TabsPanelProps = {
  value: string;
  children: ReactNode;
  className?: string;
};

/** Only the selected panel mounts, so hidden panels fetch nothing. */
const TabsPanel: FC<TabsPanelProps> = ({ value, children, className }) => {
  const { state, meta } = useTabs();
  if (state.value !== value) {
    return null;
  }
  return (
    <div role="tabpanel" id={panelId(meta.baseId, value)} aria-labelledby={tabId(meta.baseId, value)} className={cn("pt-3", className)}>
      {children}
    </div>
  );
};

export const Tabs = Object.assign(TabsRoot, { List: TabsList, Tab: TabsTab, Panel: TabsPanel });
