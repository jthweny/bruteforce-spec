import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { detach, jsonEvents } from "../detach.ts";
import { readDashboardRecord } from "./server.ts";

export const DEFAULT_PORT = 4777;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The dashboard already serving `out`, if its process lives and its API answers. */
async function liveDashboard(out: string): Promise<string | undefined> {
  const record = await readDashboardRecord(out);
  if (!record || !alive(record.pid)) return undefined;
  try {
    const response = await fetch(`${record.url}/api/meta`, { signal: AbortSignal.timeout(2_000) });
    return response.ok ? record.url : undefined;
  } catch { return undefined; }
}

/** Reuses the dashboard recorded in `<out>/.dashboard.json`, else starts `bruteforce-spec dashboard` in the background. */
export async function ensureDashboard(options: { out: string; cwd: string; open: boolean; port?: number }): Promise<{ url: string; started: boolean }> {
  const out = resolve(options.cwd, options.out);
  let url = await liveDashboard(out);
  const started = url === undefined;
  if (url === undefined) {
    const args = ["dashboard", "--out", out, "--no-open", "--json", ...(options.port === undefined ? [] : ["--port", String(options.port)])];
    const child = await detach(args, options.cwd, stdout => jsonEvents(stdout).some(event => event.event === "dashboard" || event.event === "failed"));
    const events = jsonEvents(child.stdout);
    const found = events.find(event => event.event === "dashboard")?.url;
    if (typeof found !== "string") {
      const failed = events.find(event => event.event === "failed")?.error;
      throw new Error(`The dashboard did not start: ${typeof failed === "string" ? failed : child.stdout.trim() || "no output"} (log: ${child.log})`);
    }
    url = found;
  }
  if (options.open) openBrowser(url);
  return { url, started };
}

/** Opens `url` in the default browser. Best effort: a headless machine just has the printed URL. */
export function openBrowser(url: string): void {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* no opener installed */ }
}
