import { memo, useCallback, useMemo, useState, type ChangeEvent, type FC } from "react";
import { useListNav } from "../../hooks/useListNav.ts";
import { cn } from "../../lib/cn.ts";
import { formatBytes } from "../../lib/format.ts";
import type { RunFileView } from "../../lib/schema.ts";
import { Notice } from "../../ui/Notice.tsx";
import { input, panel } from "../../ui/styles.ts";

type FileGroup = { key: string; label: string; files: RunFileView[] };

const PASS_PREFIX = /^(passes\/pass-\d+)\//;

const groupOf = (path: string): string => {
  const pass = PASS_PREFIX.exec(path);
  if (pass) return pass[1]!;
  const slash = path.indexOf("/");
  return slash === -1 ? "root" : path.slice(0, slash);
};

const groupLabel = (key: string): string => (key === "root" ? "Run folder" : `${key}/`);

const groupKey = (key: string): string => `group:${key}`;

type FileListProps = {
  files: readonly RunFileView[];
  selected: string | undefined;
  onSelect: (path: string) => void;
};

/**
 * Run files grouped by top folder (`passes/pass-N/` each their own group, `calls/` collapsed by default),
 * with one filter field and ↑/↓ keyboard navigation.
 */
export const FileList: FC<FileListProps> = memo(({ files, selected, onSelect }) => {
  const [filter, setFilter] = useState("");
  const [openGroups, setOpenGroups] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const query = filter.trim().toLowerCase();
  const groups = useMemo((): FileGroup[] => {
    const map = new Map<string, FileGroup>();
    for (const file of files) {
      if (query !== "" && !file.path.toLowerCase().includes(query)) continue;
      const key = groupOf(file.path);
      const existing = map.get(key);
      if (existing) existing.files.push(file);
      else map.set(key, { key, label: groupLabel(key), files: [file] });
    }
    return [...map.values()];
  }, [files, query]);

  const isOpen = useCallback((key: string): boolean => {
    if (query !== "") return true;
    const explicit = openGroups.get(key);
    if (explicit !== undefined) return explicit;
    return key !== "calls";
  }, [openGroups, query]);

  const toggleGroup = useCallback((key: string) => {
    setOpenGroups(previous => {
      const next = new Map(previous);
      const current = previous.get(key) ?? (key !== "calls");
      next.set(key, !current);
      return next;
    });
  }, []);

  const navIds = useMemo(
    () =>
      groups.flatMap(group => [
        groupKey(group.key),
        ...(isOpen(group.key) ? group.files.map(file => file.path) : []),
      ]),
    [groups, isOpen],
  );
  const onOpen = useCallback((id: string) => {
    if (id.startsWith("group:")) toggleGroup(id.slice("group:".length));
    else onSelect(id);
  }, [onSelect, toggleGroup]);
  const { containerProps, itemProps } = useListNav<HTMLButtonElement>({ ids: navIds, onOpen });
  const onFilter = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFilter(event.currentTarget.value);
  }, []);

  return (
    <div className={panel({ layer: "surface", class: "min-w-0 self-start overflow-clip" })}>
      <div className="border-b border-line p-2">
        <input type="search" value={filter} onChange={onFilter} placeholder="Filter" aria-label="Filter files" className={input()} />
      </div>
      {groups.length === 0 ? (
        <Notice className="px-3 py-2">No file matches.</Notice>
      ) : (
        <ul aria-label="Run files" {...containerProps} className="max-h-160 overflow-y-auto">
          {groups.map(group => {
            const open = isOpen(group.key);
            const gNav = itemProps(groupKey(group.key));
            return (
              <li key={group.key} className="border-b border-line last:border-b-0">
                <button
                  type="button"
                  {...gNav}
                  aria-expanded={open}
                  onClick={() => toggleGroup(group.key)}
                  className="flex h-7 w-full items-center gap-1.5 bg-bg px-2 text-left text-xs font-medium text-ink-2 hover:text-ink focus-visible:-outline-offset-2"
                >
                  <span aria-hidden="true" className="w-3">{open ? "▾" : "▸"}</span>
                  <span className="min-w-0 flex-1 truncate">{group.label}</span>
                  <span className="font-mono tabular-nums">{group.files.length}</span>
                </button>
                {open ? (
                  <ul className="border-t border-line">
                    {group.files.map(file => {
                      const fNav = itemProps(file.path);
                      const active = file.path === selected;
                      const short = group.key === "root" ? file.path : file.path.slice(`${group.key}/`.length);
                      return (
                        <li key={file.path} className="border-b border-line last:border-b-0">
                          <button
                            type="button"
                            {...fNav}
                            onClick={() => onSelect(file.path)}
                            aria-current={active ? "true" : undefined}
                            title={file.path}
                            className={cn(
                              "flex h-7 w-full items-center gap-2 border-l-2 border-transparent px-2 text-left text-xs hover:bg-sunken focus-visible:-outline-offset-2",
                              active && "border-accent bg-accent-soft",
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate font-mono text-ink">{short}</span>
                            <span className="shrink-0 font-mono text-ink-2 tabular-nums">{formatBytes(file.size)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
FileList.displayName = "FileList";
