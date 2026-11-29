/**
 * Hash routes, so reloads and copied links land on the same page: #/new, #/runs/<id>, #/runs/<id>/<tab>,
 * each run route optionally with ?call=<call id> for the call open in the drawer.
 * The Flow tab keeps the `calls` key, so links made before the redesign open it.
 */
export const RUN_TABS = ["calls", "spec", "champion", "intent", "logs", "files"] as const;
export type RunTab = (typeof RUN_TABS)[number];

export const RUN_TAB_LABELS: Record<RunTab, string> = {
  calls: "Flow",
  spec: "Spec",
  champion: "Champion",
  intent: "Intent",
  logs: "Logs",
  files: "Files",
};

export type Route =
  | { page: "home" }
  | { page: "new" }
  | { page: "run"; id: string; tab: RunTab | undefined; call: string | undefined }
  | { page: "unknown"; hash: string };

const isRunTab = (value: string): value is RunTab => {
  return RUN_TABS.some(tab => tab === value);
};

export const parseHash = (hash: string): Route => {
  const body = hash.replace(/^#\/?/, "");
  const queryAt = body.indexOf("?");
  const path = queryAt === -1 ? body : body.slice(0, queryAt);
  const query = new URLSearchParams(queryAt === -1 ? "" : body.slice(queryAt + 1));
  const parts = path.split("/").filter(Boolean);
  const [first, id, tab] = parts;
  if (first === undefined) {
    return { page: "home" };
  }
  if (first === "new" && parts.length === 1) {
    return { page: "new" };
  }
  if (first === "runs" && id !== undefined && parts.length <= 3) {
    const call = query.get("call") ?? undefined;
    if (tab === undefined) {
      return { page: "run", id: decodeURIComponent(id), tab: undefined, call };
    }
    if (isRunTab(tab)) {
      return { page: "run", id: decodeURIComponent(id), tab, call };
    }
  }
  return { page: "unknown", hash };
};

export const HOME_HREF = "#/";
export const NEW_HREF = "#/new";

export const runHref = (id: string, tab?: RunTab, options?: { call?: string }): string => {
  const query = options?.call ? `?call=${encodeURIComponent(options.call)}` : "";
  return `#/runs/${encodeURIComponent(id)}${tab ? `/${tab}` : ""}${query}`;
};

/** Fired after every pushState/replaceState the app makes, since neither fires hashchange. */
export const ROUTE_CHANGE = "routechange";

/** History entries the app pushed when it opened the drawer from closed; Esc can then go back instead. */
type DrawerEntry = { drawer: true };

const isDrawerEntry = (state: unknown): state is DrawerEntry => {
  return typeof state === "object" && state !== null && "drawer" in state && state.drawer === true;
};

/**
 * Opens, steps or closes the call in the drawer. Opening from closed pushes an entry, so Back closes it;
 * stepping replaces it; closing goes back when the entry was pushed for the drawer, else replaces.
 */
export const setCall = (call: string | undefined, mode: "push" | "replace"): void => {
  const route = parseHash(location.hash);
  if (route.page !== "run") {
    return;
  }
  if (call === undefined && isDrawerEntry(history.state)) {
    history.back();
    return;
  }
  const href = runHref(route.id, route.tab, { call });
  if (mode === "push") {
    history.pushState({ drawer: true } satisfies DrawerEntry, "", href);
  } else {
    history.replaceState(history.state, "", href);
  }
  window.dispatchEvent(new Event(ROUTE_CHANGE));
};
