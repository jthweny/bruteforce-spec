import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import type { BackendModelsResponse, ResumeRequest } from "../src/dashboard/api.ts";
import type { CallRecord } from "../src/caller.ts";
import { serveDashboard } from "../src/dashboard/server.ts";
import { loadSettings } from "../src/settings.ts";
import { createRun, drive } from "../src/run.ts";
import { prepareResume } from "../src/resume-plan.ts";
import { ScriptedModel, silentUi } from "../test/helpers.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const catalog: BackendModelsResponse = {
   backend: "omp", runnerNote: "Local fixture. No provider is contacted.",
   models: Array.from({ length: 14 }, (_, index) => ({ id: index === 0 ? "google-vertex/gemini-4-neon" : `openai/test-local-model-${index}`, label: `Local fixture ${index}`, provider: "openai" })),
};
const modelsLabel = "Writing the spec models, separated by bars";
const typedModel = "openai/a-long-locally-typed-subscription-model-id";

/** No external providers are contacted; the server validates every resume before a fake continuation. */
export async function verifyRecoverySurface(): Promise<void> {
  const memory = await mkdtemp(join(tmpdir(), "bf-paused-memory-"));
  const previousMemory = process.env.BRUTEFORCE_SPEC_MEMORY_DIR;
  process.env.BRUTEFORCE_SPEC_MEMORY_DIR = memory;
  const root = await mkdtemp(join(tmpdir(), "bf-paused-browser-"));
  const settings = await loadSettings({
    out: root, "no-ask": true, thinking: "low", "max-rounds": "1", build: true,
    "finish-model": "anthropic/claude-opus-5-5", "stage-models": "intent=local/intent,review=local/reviewer",
    "stage-thinking": "intent=medium", "stage-parallel": "intent=2",
  });
  const { folder } = await createRun(["Build a tiny offline Markdown reader"], settings);
  const outcome = await drive(folder, { ui: silentUi, retryDelayMs: 0, backend: new ScriptedModel({
    "r01-s1": () => ({ exitCode: 1, stderr: "insufficient_quota: usage_limit_reached" }),
  }) });
  assert(outcome.status === "paused", `The fake run did not pause: ${outcome.status}.`);
  assert(outcome.state.calls.finished.includes("r01-s2"), "The completed sibling answer was not saved.");
  const calls = await Promise.all((await readdir(folder.file("calls"))).filter(name => name.endsWith(".json")).map(async name => JSON.parse(await readFile(folder.file(`calls/${name}`), "utf8")) as CallRecord));
  const runId = basename(folder.dir);
  console.log("Recovery fixture paused after its started calls saved.");
  const dashboard = await serveDashboard({ out: root, cwd: resolve(import.meta.dir, ".."), port: 0, version: "recovery-check" });
  const browser = await chromium.launch();
  const requests: ResumeRequest[] = [];
  const errors: string[] = [];
  let expectBadRequest = false;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("console", message => {
      if (message.type() !== "error") return;
      if (expectBadRequest && message.text().includes("400 (Bad Request)")) return;
      errors.push(message.text());
    });
    page.on("request", request => { if (!request.url().startsWith(dashboard.url) && !/^(?:data|blob):/.test(request.url())) errors.push(`External browser request: ${request.url()}`); });
    await page.route("**/api/models?backend=omp", route => route.fulfill({ json: catalog }));
    await page.route("**/api/runs/*/resume", async route => {
      const request = route.request().postDataJSON() as unknown;
      const body = typeof request === "object" && request !== null && !Array.isArray(request) ? request : {};
      const { settings: overrides = {} } = body as ResumeRequest;
      try {
        const plan = prepareResume(outcome.state, calls, overrides);
        requests.push(body as ResumeRequest);
        await route.fulfill({ json: { ok: true, message: `Validated ${plan.upcoming.length} remaining stages offline.` } });
      } catch (error) {
        await route.fulfill({ status: 400, json: { error: error instanceof Error ? error.message : String(error) } });
      }
    });
    await page.goto(`${dashboard.url}/#/runs/${runId}`);
    await page.getByRole("alert").filter({ hasText: "Provider quota exhausted" }).waitFor();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    const writeField = page.getByLabel(modelsLabel);
    await writeField.waitFor();
    assert(await page.getByLabel("Challenge calls models, separated by bars").isDisabled(), "An interrupted rounds stage was editable.");
    assert(await page.getByLabel("Judges models, separated by bars").isDisabled(), "A completed judges stage was editable.");
    const buildPicker = page.getByRole("combobox", { name: "Pick Build and conflict repair model from catalog" });
    const replacement = "openai/test-local-model-3";
    await buildPicker.selectOption(replacement);
    assert(await buildPicker.inputValue() === replacement, "The Build picker did not retain its selection.");
    await page.getByText(`On continue: ${replacement}`, { exact: true }).waitFor();
    // A draft left by the previous editor contains whole saved maps, including Intent.
    await page.evaluate(key => {
      const draft = JSON.parse(localStorage.getItem(key)!);
      draft.settings["stage-models"] += ",intent=local/intent,review=local/reviewer";
      draft.settings["stage-thinking"] = "intent=medium";
      draft.settings["stage-parallel"] = "intent=2";
      localStorage.setItem(key, JSON.stringify(draft));
    }, `bruteforce-spec:steer:${runId}`);
    await page.reload();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    assert(await buildPicker.inputValue() === replacement, "Reload lost the Build selection from the existing draft.");
    const retry = page.waitForResponse(response => response.url().endsWith("/resume"));
    await page.getByRole("button", { name: "Continue the run", exact: true }).click();
    assert((await retry).ok(), "The Build change was rejected because another stage was locked.");
    const buildRequest = requests.shift();
    assert(buildRequest?.settings?.["stage-models"] === `build=${replacement}`, "Build sent another stage's saved model.");
    assert(Object.keys(buildRequest.settings).length === 1, "Build sent untouched or locked settings.");
    await buildPicker.waitFor({ state: "hidden" });
    await page.reload();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    await page.getByRole("combobox", { name: "Pick Writing the spec model from catalog" }).selectOption("google-vertex/gemini-4-neon");
    assert(await writeField.inputValue() === "google-vertex/gemini-4-neon", "A catalog selection did not populate the model field.");
    await writeField.fill(`${typedModel}|google-vertex/gemini-4-neon`);
    await page.getByLabel("Writing the spec thinking").selectOption("low");
    await page.getByLabel("Writing the spec at once").fill("2");
    await page.getByLabel("Calls at once", { exact: true }).fill("3");
    await page.getByLabel("Verify command before fast-forward").fill("bun test");
    await page.getByLabel("Follow-up").fill("Keep the original completed answers.");
    await page.reload();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    await page.getByLabel(modelsLabel).waitFor();
    assert(await page.getByLabel(modelsLabel).inputValue() === `${typedModel}|google-vertex/gemini-4-neon`, "A typed multi-model draft did not survive reload.");
    assert(await page.getByLabel("Calls at once", { exact: true }).inputValue() === "3", "A numeric draft did not survive reload.");
    await page.getByRole("button", { name: "Reset remaining stages to defaults" }).click();
    assert(await page.getByLabel(modelsLabel).inputValue() === "", "Stage reset did not clear a custom model.");
    assert(await page.getByLabel("Intent models, separated by bars").inputValue() === "local/intent", "Reset changed the locked Intent row.");
    assert(await page.getByLabel("Calls at once", { exact: true }).inputValue() === "3", "Stage reset erased an unrelated numeric draft.");
    await page.getByLabel("Follow-up").inputValue().then(value => assert(value === "Keep the original completed answers.", "Reset erased the follow-up."));
    await page.getByRole("combobox", { name: "Writing the spec provider route", exact: true }).selectOption("openai");
    await page.getByLabel("Writing the spec provider model subscription" ).fill("local/subscription-model");
    await page.getByRole("button", { name: "Use saved subscription" }).click();
    assert(await page.getByLabel(modelsLabel).inputValue() === "openai/local/subscription-model", "Switching providers did not replace the model draft.");
    await page.getByLabel("Verify command before fast-forward").fill("bun test");
    await page.screenshot({ path: "/tmp/bf-paused-editor.png" });
    await writeField.fill("openai/bad|");
    expectBadRequest = true;
    await page.getByRole("button", { name: "Continue with the follow-up", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "must list one or more |-separated models" }).waitFor();
    expectBadRequest = false;
    assert(await writeField.inputValue() === "openai/bad|", "A rejected request lost the draft.");
    await page.reload();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    assert(await page.getByLabel(modelsLabel).inputValue() === "openai/bad|", "Reloading after the rejection lost the saved draft.");
    await page.screenshot({ path: "/tmp/bf-paused-rejected.png" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: "/tmp/bf-paused-rejected-dark.png" });
    assert(errors.length === 0, errors.join("\n"));
    const artifact = await readFile(folder.file("state.json"), "utf8");
    assert(JSON.parse(artifact).status === "paused", "The interception changed the persisted pause.");
    console.log("Paused editor: quota alert, stage locks, provider switching, scoped reset, persisted rejected draft, local-only requests.");
    await page.getByLabel(modelsLabel).fill("openai/local/subscription-model");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    const responded = page.waitForResponse(response => response.url().endsWith("/resume"));
    await page.getByRole("button", { name: "Save and continue", exact: true }).click();
    assert((await responded).status() === 200, "The valid offline resume request was rejected.");
    assert(requests.length === 1, `Expected one valid resume request, got ${requests.length}.`);
    const validRequest = requests[0]!;
    assert(validRequest.settings?.["stage-models"] === "write=openai/local/subscription-model,review=", "The selected model or the review reset was not sent.");
    assert(validRequest.settings?.["verify-cmd"] === "bun test", "The selected verification command was not sent.");
    assert(validRequest.followUp === "Keep the original completed answers.", "The follow-up was not sent.");
    assert(errors.length === 0, errors.join("\n"));

    console.log("Valid resume: selected provider/model and verification command accepted offline; paused state unchanged.");
  } finally {
    await browser.close();
    await dashboard.close();
    await rm(root, { recursive: true, force: true });
    await rm(memory, { recursive: true, force: true });
    for (const shot of ["/tmp/bf-paused-editor.png", "/tmp/bf-paused-rejected.png", "/tmp/bf-paused-rejected-dark.png"]) {
      await rm(shot, { force: true });
    }
    if (previousMemory === undefined) delete process.env.BRUTEFORCE_SPEC_MEMORY_DIR;
    else process.env.BRUTEFORCE_SPEC_MEMORY_DIR = previousMemory;
  }
}
if (import.meta.main) await verifyRecoverySurface();
