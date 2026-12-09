import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createRun, drive } from "../src/run.ts";
import { DEFAULT_HANDLERS, ScriptedModel, silentUi, testSettings, type Handler } from "./helpers.ts";

const MISSING = "ghost/qwen";

test("a model the harness does not have fails at the first probe with where it is saved and how to replace it, and is tried again once it exists", async () => {
  const settings = await testSettings({ quickSpec: true, noReview: true, model: MISSING, stageModels: { memory: [MISSING], write: ["other/writer"] } });
  const { folder } = await createRun(["Convert one website into a localhost connection."], settings);
  let exists = false;
  const probe: Handler = request => request.model === MISSING && !exists
    ? { exitCode: 1, stderr: `Model "${MISSING}" not found\n\nRun \`omp models find <pattern>\` to search.` }
    : DEFAULT_HANDLERS.probe!(request);
  const model = new ScriptedModel({ probe });
  try {
    const failed = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
    expect(failed.status).toBe("failed");
    // One probe, not one per thinking level: no level can make the model exist.
    expect(model.requests).toHaveLength(1);
    expect(failed.state.error).toBe([
      `omp has no model "${MISSING}", so no call with it can run; another thinking level cannot help.`,
      `omp exited with code 1: Model "${MISSING}" not found`,
      "The run has it saved as the default model and the model of stage memory.",
      "Either add the model to omp and continue, or replace it with a model omp lists: choose it under Resume options in the dashboard, or add --model <model> --stage-models 'memory=<model>,write=other/writer' to the command below with <model> filled in.",
    ].join("\n"));

    // The same model, now added to the harness: the saved failure is not held against it.
    exists = true;
    expect((await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 })).status).toBe("completed");
  } finally { await rm(settings.out, { recursive: true, force: true }); }
});
