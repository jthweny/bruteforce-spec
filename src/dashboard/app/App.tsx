import { useEffect, useMemo, useState, type FC } from "react";
import { useHotkeys, type HotkeyMap } from "./hooks/useHotkeys.ts";
import { MemoryProvider } from "./hooks/useMemory.ts";
import { useMeta, type MetaState } from "./hooks/useMeta.ts";
import { NotificationsProvider } from "./hooks/useNotifications.ts";
import { useRoute } from "./hooks/useRoute.ts";
import { useRuns, type RunsState } from "./hooks/useRuns.ts";
import { cn } from "./lib/cn.ts";
import { NEW_HREF, parseHash, type Route } from "./lib/route.ts";
import { waitingCount } from "./lib/runList.ts";
import { NewSpecPage } from "./new/NewSpecPage.tsx";
import { RunPage } from "./run/RunPage.tsx";
import { HomePage } from "./shell/HomePage.tsx";
import { RUN_FILTER_ID } from "./shell/IndexHeader.tsx";
import { KEYS_POPOVER_ID } from "./shell/KeysPopover.tsx";
import { NotFound } from "./shell/NotFound.tsx";
import { ServerBanner } from "./shell/ServerBanner.tsx";
import { Sidebar } from "./shell/Sidebar.tsx";
import { ToastStack } from "./shell/ToastStack.tsx";
import { showPopover } from "./ui/Popover.tsx";

/** Global keys; 1–6, f, [ and ] belong to the run page. */
const HOTKEYS: HotkeyMap = {
  "/": event => {
    const filter = document.getElementById(RUN_FILTER_ID);
    if (filter) {
      event.preventDefault();
      filter.focus();
    }
  },
  "n": () => {
    location.hash = NEW_HREF;
  },

  "?": () => {
    if (document.getElementById(KEYS_POPOVER_ID)) {
      showPopover(KEYS_POPOVER_ID);
    }
  },
};

const pageTitle = (route: Route): string => {
  switch (route.page) {
    case "new":
      return "New spec, bruteforce-loop";
    case "run":
      return `${route.id}, bruteforce-loop`;
    default:
      return "bruteforce-loop dashboard";
  }
};

/** sessionStorage marker: this tab's session has already shown Home once. */
const HOME_ENTERED_KEY = "bf-home-entered";

/**
 * Read once at boot and marked straight away whatever the route, so the Home entrance plays at most once per
 * session and only when the app opened on Home; a deep link to a run, then Home, stays still.
 */
const readHomeEntrance = (): boolean => {
  try {
    const entered = sessionStorage.getItem(HOME_ENTERED_KEY) !== null;
    sessionStorage.setItem(HOME_ENTERED_KEY, "1");
    return !entered && parseHash(location.hash).page === "home";
  } catch {
    return false;
  }
};

const BOOT_HOME_ENTRANCE = readHomeEntrance();

/** The shell: the sidebar on run pages and New spec, the server banner and the routed page. */
export const App: FC = () => {
  const route = useRoute();
  const runs = useRuns();
  const meta = useMeta();
  const [query, setQuery] = useState("");
  /* Leaving Home spends the entrance, so coming back never replays it. */
  const [homeEntrance, setHomeEntrance] = useState(BOOT_HOME_ENTRANCE);
  if (homeEntrance && route.page !== "home") {
    setHomeEntrance(false);
  }
  const activeRun = route.page === "run" ? route.id : undefined;
  const waiting = useMemo(() => waitingCount(runs.runs), [runs.runs]);

  useHotkeys(HOTKEYS);

  // A new page or another run starts at the top; switching tabs inside a run keeps the place.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.page, activeRun]);

  const title = pageTitle(route);
  useEffect(() => {
    document.title = waiting ? `(${waiting} waiting) ${title}` : title;
  }, [title, waiting]);

  const withSidebar = route.page === "run" || route.page === "new";

  return (
    <MemoryProvider>
      <NotificationsProvider runs={runs}>
        <div className="flex min-h-dvh bg-bg">
          {withSidebar ? <Sidebar runs={runs} meta={meta} query={query} onQuery={setQuery} activeId={activeRun} /> : null}
          <main className={cn("min-w-0 flex-1 overflow-x-clip px-4", route.page === "new" && "lg:px-6")}>
            <ServerBanner runs={runs} />
            <Page route={route} runs={runs} meta={meta} query={query} onQuery={setQuery} homeEntrance={homeEntrance} />
          </main>
          <ToastStack />
        </div>
      </NotificationsProvider>
    </MemoryProvider>
  );
};

type PageProps = {
  route: Route;
  runs: RunsState;
  meta: MetaState;
  query: string;
  onQuery: (query: string) => void;
  /** Home may play its one-time entrance. */
  homeEntrance: boolean;
};

const Page: FC<PageProps> = ({ route, runs, meta, query, onQuery, homeEntrance }) => {
  switch (route.page) {
    case "home":
      return <HomePage runs={runs} meta={meta} query={query} onQuery={onQuery} entrance={homeEntrance} />;
    case "new":
      return <NewSpecPage meta={meta} runs={runs} template={route.template} />;
    case "run":
      return <RunPage key={route.id} id={route.id} tab={route.tab} call={route.call} meta={meta} />;
    case "unknown":
      return <NotFound what={`No page at ${route.hash}.`} />;
    default:
      return null;
  }
};
