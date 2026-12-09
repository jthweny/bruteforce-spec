import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { detach, jsonEvents } from "../detach.ts";
import { readDashboardRecord } from "./server.ts";

export const DEFAULT_PORT = 4777;

/** True only when `pid` is a positive integer owned by the current user; EPERM is never treated as killable. */
export function isKillablePid(pid: number, signal: (pid: number, sig: number) => void = process.kill): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    signal(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopStale(pid: number): Promise<void> {
  if (!isKillablePid(pid)) return;
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  const deadline = Date.now() + 1_500;
  while (isKillablePid(pid) && Date.now() < deadline) {
    await delay(50);
  }
  if (isKillablePid(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { return; }
    const killDeadline = Date.now() + 500;
    while (isKillablePid(pid) && Date.now() < killDeadline) {
      await delay(25);
    }
  }
}

/** The dashboard already serving `out`, if its process lives and supports the current API surface. */
async function liveDashboard(out: string): Promise<{ url?: string; stalePort?: number }> {
  const record = await readDashboardRecord(out);
  if (!record || !isKillablePid(record.pid)) return {};
  try {
    const [metaRes, memoryRes, pricingRes] = await Promise.all([
      fetch(`${record.url}/api/meta`, { signal: AbortSignal.timeout(2_000), redirect: "manual" }),
      fetch(`${record.url}/api/memory`, { signal: AbortSignal.timeout(2_000), redirect: "manual" }),
      fetch(`${record.url}/api/pricing?peek=1`, { signal: AbortSignal.timeout(2_000), redirect: "manual" }),
    ]);
    if (!metaRes.ok) return {};
    if (memoryRes.status === 404 || pricingRes.status === 404) {
      await stopStale(record.pid);
      return { stalePort: record.port };
    }
    return memoryRes.ok && pricingRes.ok ? { url: record.url } : {};
  } catch { return {}; }
}

/** Reuses the dashboard recorded in `<out>/.dashboard.json`, else starts `bruteforce-spec dashboard` in the background. */
export async function ensureDashboard(options: { out: string; cwd: string; open: boolean; port?: number }): Promise<{ url: string; started: boolean }> {
  const out = resolve(options.cwd, options.out);
  const existing = await liveDashboard(out);
  let url = existing.url;
  const started = url === undefined;
  if (url === undefined) {
    const port = options.port ?? existing.stalePort;
    const args = ["dashboard", "--out", out, "--no-open", "--json", ...(port === undefined ? [] : ["--port", String(port)])];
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
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(url);
  if (!match || Number(match[1]) > 65535) return;
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* no opener installed */ }
}
