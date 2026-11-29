import type { FC } from "react";
import type { MetaState } from "../hooks/useMeta.ts";
import type { RunsState } from "../hooks/useRuns.ts";
import { IndexHeader } from "./IndexHeader.tsx";
import { RunList } from "./RunList.tsx";

type SidebarProps = {
  runs: RunsState;
  meta: MetaState;
  query: string;
  onQuery: (query: string) => void;
  activeId: string | undefined;
};

/** 224 px on run pages and New spec: the IndexHeader over the `rail` run list. Hidden under 1024 px. */
export const Sidebar: FC<SidebarProps> = ({ runs, meta, query, onQuery, activeId }) => {
  return (
    <aside aria-label="Run index" className="sticky top-0 hidden h-dvh w-56 shrink-0 flex-col border-r border-line bg-bg lg:flex">
      <IndexHeader meta={meta} query={query} onQuery={onQuery} layout="sidebar" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <RunList runs={runs} out={meta.status === "ready" ? meta.meta.out : undefined} query={query} density="rail" activeId={activeId} />
      </div>
    </aside>
  );
};
