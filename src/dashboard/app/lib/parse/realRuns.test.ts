import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { serveDashboard } from "../../../server.ts";
import type { FileText } from "../../hooks/useRunTexts.ts";
import { basePaths, buildRunModel, wantedPaths } from "../runModel.ts";
import { isUnreadableRun, runDetailSchema, runListSchema } from "../schema.ts";

const directory = process.env.BRUTEFORCE_SPEC_PARSE_RUNS;
test.skipIf(!directory)("archived runs retain call membership and ledger references", async () => {
  if (!directory) return;
  const dashboard = await serveDashboard({ out: resolve(directory), cwd: process.cwd(), port: 0, version: "archive-test" });
  try {
    const list = runListSchema.parse(await (await fetch(`${dashboard.url}/api/runs`)).json());
    const totals = new Map<string, number>();
    for (const item of list) {
      if (isUnreadableRun(item)) continue;
      const url = `${dashboard.url}/api/runs/${encodeURIComponent(item.id)}`;
      const detail = runDetailSchema.parse(await (await fetch(url)).json());
      const files = new Set(detail.files.map(file => file.path));
      const texts = new Map<string, FileText>();
      const load = async (paths: readonly string[]): Promise<void> => {
        for (const path of new Set(paths)) {
          if (!files.has(path) || texts.has(path)) continue;
          const response = await fetch(`${url}/file?path=${encodeURIComponent(path)}`);
          expect(response.ok, path).toBe(true);
          texts.set(path, { status: "ready", text: await response.text() });
        }
      };
      await load(basePaths(detail));
      const base = buildRunModel({ detail, texts });
      await load(base.blocks.flatMap(block => wantedPaths(block, detail)));
      const model = buildRunModel({ detail, texts });
      expect(model.blocks.flatMap(block => block.calls.map(call => call.id)).sort()).toEqual(detail.calls.map(call => call.id).sort());
      for (const [id, entry] of model.ledger.entries) expect(entry.id).toBe(id);
      for (const miss of model.misses) totals.set(miss.view, (totals.get(miss.view) ?? 0) + 1);
    }
    console.info(`Dashboard archive fallbacks across ${list.length} runs: ${JSON.stringify(Object.fromEntries(totals))}`);
  } finally {
    dashboard.close();
  }
}, 30_000);
