/**
 * Screenshots the dashboard in light and dark at 1440×900 and 768×900, plus reduced motion, against fake-model runs:
 * one completed, one waiting for answers and one still running. It fails when a request leaves 127.0.0.1, when the
 * bundled fonts did not load, or when the page logs an error.
 *
 *   bun scripts/verify-dashboard-theme.ts [screenshot folder]
 *
 * Uses the Chromium that playwright-core expects (`npx playwright-core install chromium` if it is missing).
 */
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { serveDashboard } from "../src/dashboard/server.ts";

const ROOT = resolve(import.meta.dir, "..");
const FIXTURE = join(ROOT, "src/dashboard/app/dev/fake-model");
const CLI = join(ROOT, "src/cli.ts");
const TABS = ["/calls", "/spec", "/champion", "/intent", "/logs", "/files"] as const;
const LOOKS = [
  { name: "light-1440", colorScheme: "light", width: 1440, reducedMotion: "no-preference" },
  { name: "dark-1440", colorScheme: "dark", width: 1440, reducedMotion: "no-preference" },
  { name: "light-768", colorScheme: "light", width: 768, reducedMotion: "no-preference" },
  { name: "dark-768", colorScheme: "dark", width: 768, reducedMotion: "no-preference" },
  { name: "dark-1440-reduced", colorScheme: "dark", width: 1440, reducedMotion: "reduce" },
] as const;

const shots = resolve(process.argv[2] ?? await mkdtemp(join(tmpdir(), "dashboard-shots-")));
const runs = await mkdtemp(join(tmpdir(), "dashboard-runs-"));
await mkdir(shots, { recursive: true });

const cli = async (args: string[], fixture: string): Promise<void> => {
  const child = Bun.spawn(["bun", CLI, ...args, "--out", runs], {
    cwd: ROOT,
    env: { ...process.env, BRUTEFORCE_SPEC_FAKE_MODEL: fixture, BRUTEFORCE_SPEC_RETRY_DELAY_MS: "0" },
    stdout: "ignore",
    stderr: "pipe",
  });
  if (await child.exited !== 0) throw new Error(`bruteforce-spec ${args.join(" ")} failed: ${await new Response(child.stderr).text()}`);
};

/** A copy of the fixture whose calls stream 40 times slower, so a run stays running while the pages are captured. */
const slowFixture = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), "fake-model-slow-"));
  await cp(FIXTURE, folder, { recursive: true });
  for (const name of await readdir(folder)) {
    if (!name.endsWith(".json")) continue;
    const sidecar = JSON.parse(await readFile(join(folder, name), "utf8")) as { delayMs?: number };
    if (sidecar.delayMs) await writeFile(join(folder, name), JSON.stringify({ ...sidecar, delayMs: sidecar.delayMs * 40 }));
  }
  return folder;
};

process.stdout.write(`Runs in ${runs}\n`);
await cli(["new", "Build a local Markdown reader", "--no-ask"], FIXTURE);
await cli(["new", "Build a small offline todo app"], FIXTURE);
await cli(["new", "Build a slow streaming viewer", "--no-ask", "--detach"], await slowFixture());
await Bun.sleep(8000);

const ids = (await readdir(runs, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
const dashboard = await serveDashboard({ out: runs, cwd: ROOT, port: 0, version: "verify" });
const origin = new URL(dashboard.url).origin;
const browser = await chromium.launch();
const failures: string[] = [];

const settle = async (page: Page, hash: string): Promise<void> => {
  await page.goto(`${dashboard.url}/${hash}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
};

try {
  for (const look of LOOKS) {
    const context = await browser.newContext({ viewport: { width: look.width, height: 900 }, colorScheme: look.colorScheme, reducedMotion: look.reducedMotion });
    const page = await context.newPage();
    page.on("request", request => {
      const url = request.url();
      if (!url.startsWith(origin) && !url.startsWith("data:") && !url.startsWith("blob:")) failures.push(`${look.name}: external request ${url}`);
    });
    page.on("console", message => {
      if (message.type() === "error") failures.push(`${look.name}: console error ${message.text()}`);
    });

    const pages = [["home", "#/"], ["new", "#/new"], ["new-evolve", "#/new?template=evolve-ask"], ...ids.flatMap(id => TABS.map(tab => [`${id}-${tab.slice(1)}`, `#/runs/${id}${tab}`]))];
    for (const [name, hash] of pages) {
      await settle(page, hash!);
      await page.screenshot({ path: join(shots, `${look.name}-${name}.png`) });
    }

    // Browsers report a family with the quotes it was declared with.
    const loaded = await page.evaluate(() => [...document.fonts].filter(face => face.status === "loaded").map(face => face.family.replace(/^"|"$/g, "")));
    for (const family of ["Inter Variable", "Geist Mono Variable"]) {
      if (!loaded.includes(family)) failures.push(`${look.name}: font ${family} did not load`);
    }

    // The call drawer and the keyboard-shortcut popover, the two raised overlays every run page has.
    const completed = ids.find(id => id.includes("markdown-reader"));
    if (completed) {
      await settle(page, `#/runs/${completed}?call=seed-01`);
      await page.screenshot({ path: join(shots, `${look.name}-drawer.png`) });
    }
    await settle(page, "#/");
    await page.keyboard.press("?");
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shots, `${look.name}-keys-popover.png`) });
    await context.close();
  }
} finally {
  await browser.close();
  await dashboard.close();
  const running = ids.find(id => id.includes("slow-streaming"));
  if (running) await Bun.spawn(["bun", CLI, "stop", join(runs, running)], { stdout: "ignore", stderr: "ignore" }).exited;
}

process.stdout.write(`Screenshots in ${shots}\n`);
if (failures.length) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write("No external requests, fonts loaded, no console errors.\n");
