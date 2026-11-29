import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelBackend, ModelOutput, ModelRequest, ModelStart } from "../src/contracts.ts";
import type { Ui } from "../src/pipeline.ts";
import { createRun, drive, type Outcome } from "../src/run.ts";
import { DEFAULTS, validateSettings, type Settings } from "../src/settings.ts";
import type { RunFolder } from "../src/store.ts";

export type Reply = string | { text?: string; exitCode?: number; stderr?: string };
export type Handler = (request: ModelRequest) => Reply;

export const silentUi: Ui = { log() {}, stage() {} };

export function block(prompt: string, tag: string): string | undefined {
  return new RegExp(`<${tag}(?: [^>]*)?>\\n([\\s\\S]*?)\\n</${tag}>`).exec(prompt)?.[1];
}

/** The approach blocks a judge sees, keyed by label. */
export function approaches(prompt: string): Record<string, string> {
  return Object.fromEntries([...prompt.matchAll(/<approach id="([A-Z])">\n([\s\S]*?)\n<\/approach>/g)].map(match => [match[1]!, match[2]!]));
}

export function approach(name: string, options: { deviations?: string; effort?: boolean; heading?: "##" | "###" } = {}): string {
  const h = options.heading ?? "##";
  return [
    `${h} Summary`, `Plan ${name}: one local reverse proxy for the single site.`,
    `${h} Approach`, `Plan ${name} runs a small reverse proxy on localhost that forwards to the one site.`,
    `${h} Parts`, "- Config loader: takes the site address and returns proxy settings.", "- Proxy: takes browser requests and returns the site's responses.",
    `${h} Build order`, "1. Build the config loader and test it with one address.", "2. Build the proxy and test that one page loads.",
    ...(options.effort === false ? [] : [`${h} Build effort`, "6 hours. TLS handling is the most likely delay."]),
    `${h} Risks and unknowns`, "The site may block proxied requests.",
    `${h} Alternatives I rejected`, "- A browser extension: it cannot serve a localhost address.",
    `${h} Deviations`, options.deviations ?? "None",
  ].join("\n");
}

export const INTENT = `## What you asked for
Make one website reachable through a localhost address.
## What I think you are really after
Use one site locally as if it ran on this machine. Told: one site. Inferred: plain browser use.
## Must keep
One specific website.
## Assumptions
The site allows proxied requests.
## Done means
The site loads at a localhost address.
## Questions
Should it work offline?`;

export function vote(winner: "A" | "B" | "none"): string {
  return `## Differences
- the config handling differs between the plans: favours A, because the address is checked before start
- the proxy test step differs between the plans: favours B, because one page proves the forwarding
## Verdict
${JSON.stringify({ winner, changes: [] })}`;
}

/** A judge that picks the approach whose text contains `marker`. */
export const pick = (marker: string): Handler => request => {
  const blocks = approaches(request.prompt);
  return vote(blocks.A?.includes(marker) ? "A" : blocks.B?.includes(marker) ? "B" : "none");
};

export function round(options: { additions?: string[]; disputes?: string[]; challenger?: string } = {}): string {
  return [
    "## Additions", options.additions?.length ? options.additions.join("\n") : "None",
    "## Disputes", options.disputes?.length ? options.disputes.join("\n") : "None",
    "## Challenger", options.challenger ?? "None\nThe champion already serves the one site.",
    ...(options.challenger ? ["## Why the challenger is better", "It removes the config step for the one site.", "## What the challenger costs", "Changing the site needs a rebuild."] : []),
  ].join("\n");
}

export function critic(challenger?: string): string {
  return `## The problem, restated
Serve one website through a localhost address.
## Core choices of the champion
A local reverse proxy with a config file.
## Strongest other angle
A hosts-file redirect. Its result is worse because certificates break, and the effort is about the same.
## Verdict
${JSON.stringify({ angle: challenger ? "challenger" : "holds" })}${challenger ? `\n## Challenger\n${challenger}` : ""}`;
}

/** A loopback answer: the named issues of the seed's own approach, then the contrarian approach. */
export function loopback(name = "CONTRA"): string {
  return `## Potential issues
- Proxy: the site may block proxied requests.
## Contrarian approach
${approach(name, { heading: "###" })}`;
}

/** A compress answer that cites every note it was given, unless listed in `drop`. */
export function compress(request: ModelRequest, drop: string[] = []): string {
  const notes = [...(block(request.prompt, "notes") ?? "").matchAll(/^- (N-\d+) /gm)].map(match => match[1]!);
  const deviations = [...(block(request.prompt, "deviations") ?? "").matchAll(/^- (V-\d+) /gm)].map(match => match[1]!);
  const yourCall = (block(request.prompt, "your-call") ?? "None").trim() !== "None";
  const kept = notes.filter(id => !drop.includes(id));
  return [
    ...(yourCall ? ["## Your call", "Option 1 keeps the final plan. Option 2 takes the earlier plan."] : []),
    "## Where this differs from what you asked", deviations.length ? deviations.map(id => `- ${id}: accepted.`).join("\n") : "Nothing. This follows your idea as written.",
    "## Goal", "Serve one site at a localhost address.",
    "## The approach", "A local reverse proxy, chosen over a hosts-file redirect.",
    "## Parts", `- Config loader and proxy.${kept.length ? ` Notes: ${kept.map(id => `[${id}]`).join(" ")}` : ""}`,
    "## How it works", "The proxy forwards each request to the site.",
    "## Build order", "1. Config loader, 2 hours. 2. Proxy, 4 hours.",
    "## Edge cases and failures", "Redirects to other hosts are rewritten.",
    "## Out of scope", "Any other site.",
    "## Risks and open questions", "None",
    "## Approaches we rejected", "None",
    "## Done means", "One page of the site loads at the localhost address.",
    "## Dropped notes", JSON.stringify({ dropped: drop.filter(id => notes.includes(id)).map(id => ({ id, reason: "it conflicts with the one-site intent" })) }),
  ].join("\n");
}

export const DEFAULT_HANDLERS: Record<string, Handler> = {
  probe: () => "ready",
  "context-scan": () => '## Summary\nScanned the repository and found no extra files.\n## Files\n{"files":[]}',
  "un-mutate": () => "## Done\nNo changes needed.",
  intent: () => INTENT,
  seed: request => approach(`P${request.id.slice(-1)}`),
  // Ranks by plan name, so every judge agrees no matter how the approaches were shuffled.
  ranking: request => {
    const blocks = approaches(request.prompt);
    const ranking = Object.keys(blocks).sort((a, b) => blocks[a]!.localeCompare(blocks[b]!));
    return `## Reasons\n${ranking.map(label => `${label}: it serves the one site with a working proxy.`).join("\n")}\n## Parts worth keeping\nNone\n## Verdict\n${JSON.stringify({ ranking })}`;
  },
  critic: () => critic(),
  loopback: () => loopback(),
  round: () => round(),
  vote: () => vote("none"),
  // Hands the champion back unchanged; tests that need a real merge script their own.
  merge: request => block(request.prompt, "champion") ?? "",
  sort: request => `## Verdict\n${JSON.stringify({ notes: [...(block(request.prompt, "notes") ?? "").matchAll(/^- (N-\d+) /gm)].map(match => ({ id: match[1], status: "keep" })) })}`,
  compress: request => compress(request),
  coverage: request => `## Verdict\n${JSON.stringify({ items: (JSON.parse(block(request.prompt, "required-refs") ?? "[]") as { ref: string }[]).map(item => ({ ref: item.ref, status: "in" })) })}`,
  patch: request => block(request.prompt, "spec") ?? "",
  review: () => "## Findings\n- [minor] The local port number is not named.",
};

/** A FileModel fixture folder (BRUTEFORCE_SPEC_FAKE_MODEL) that answers a whole run, plus `extra` files. */
export async function writeFixtures(extra: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-fixtures-"));
  const refs = ["champion: Parts 1", "champion: Parts 2", "champion: Build order step 1", "champion: Build order step 2"];
  const files: Record<string, string> = {
    "context-scan.md": '## Summary\nScanned the repository and found no extra files.\n## Files\n{"files":[]}',
    "un-mutate.md": "## Done\nNo changes needed.",
    "intent.md": INTENT, "seed.md": approach("P"), "merge.md": approach("P"), "loopback.md": loopback(), "critic.md": critic(), "round.md": round(), "vote.md": vote("none"),
    "ranking.md": `## Reasons\nA: it works.\nB: it works.\nC: it works.\nD: it works.\nE: it works.\n## Parts worth keeping\nNone\n## Verdict\n{"ranking":["A","B","C","D","E"]}`,
    "compress.md": compress({ id: "compress", kind: "compress", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }),
    "coverage.md": `## Verdict\n${JSON.stringify({ items: refs.map(ref => ({ ref, status: "in" })) })}`,
    "review.md": "## Findings\nNone",
    ...extra,
  };
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(dir, name), text)));
  return dir;
}

/** Each stage prompt's fixed opening, so an out-of-process fake agent can answer from the prompt alone. */
const OPENINGS: [RegExp, ModelRequest["kind"]][] = [
  [/^Reply with the single word: ready/, "probe"], [/^Explore the current repository/, "context-scan"], [/^Take idea\.md/, "un-mutate"],
  [/^Below is a rough idea/, "intent"], [/^Write one complete approach/, "seed"],
  [/^Below are \d+ approaches/, "ranking"], [/^You wrote the approach below/, "loopback"], [/^Below are two approaches/, "vote"], [/^A project has a current best approach, called the champion\. Your only job/, "critic"],
  [/^A project has a current best approach, called the champion\. Your job/, "round"], [/^A project has a current best approach, called the champion\. Several reviewers/, "merge"], [/^The champion approach just changed/, "sort"],
  [/^Write the final spec/, "compress"], [/^Check that the spec lost nothing/, "coverage"], [/^Put each lost item/, "patch"], [/^You are seeing this spec/, "review"],
];

/** The default fake answer for a prompt, as the in-process ScriptedModel would give it. */
export function answerPrompt(prompt: string): string {
  const kind = OPENINGS.find(([pattern]) => pattern.test(prompt))?.[1];
  if (!kind) throw new Error(`Unrecognized prompt: ${prompt.slice(0, 80)}`);
  const reply = DEFAULT_HANDLERS[kind]!({ id: `${kind}-1`, kind, attempt: 1, prompt, system: "", tools: "none", thinking: "max", timeoutMs: 1 });
  if (typeof reply !== "string") throw new Error("Default handlers answer with text.");
  return reply;
}

export class ScriptedModel implements ModelBackend {
  requests: ModelRequest[] = [];
  constructor(private handlers: Record<string, Handler> = {}) {}
  async callModel(request: ModelRequest, onStart?: ModelStart): Promise<ModelOutput> {
    this.requests.push(request);
    const command = ["omp", "-p", "--thinking", request.thinking, ...(request.model ? ["--model", request.model] : []), request.tools === "none" ? "--no-tools" : "--tools"];
    await onStart?.(command, request.workDir ?? "/tmp/empty");
    const handler = this.handlers[`${request.id}#${request.attempt}`] ?? this.handlers[request.id] ?? this.handlers[request.kind] ?? DEFAULT_HANDLERS[request.kind]!;
    const reply = handler(request);
    const result = typeof reply === "string" ? { text: reply } : reply;
    return { text: result.text ?? "", stderr: result.stderr ?? "", command, exitCode: result.exitCode ?? 0, timedOut: false };
  }
  ids(): string[] { return this.requests.map(request => request.id); }
}

export async function testSettings(overrides: Partial<Settings> = {}): Promise<Settings> {
  const out = await mkdtemp(join(tmpdir(), "bruteforce-spec-test-"));
  return validateSettings({ ...DEFAULTS, noAsk: true, ...overrides, out });
}

export async function fakeRun(handlers: Record<string, Handler> = {}, overrides: Partial<Settings> = {}): Promise<{ folder: RunFolder; outcome: Outcome; model: ScriptedModel }> {
  const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings(overrides));
  const model = new ScriptedModel(handlers);
  const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
  return { folder, outcome, model };
}

export async function callRecords(folder: RunFolder): Promise<{ id: string; kind: string; status: string; attempts: { n: number; command?: string[]; formatRetry: boolean; round: number }[]; thinking: string; model: string | null; tools: "none" | "web" | "edit" | "scan" }[]> {
  const names = (await readdir(folder.file("calls"))).filter(name => name.endsWith(".json"));
  return Promise.all(names.map(async name => JSON.parse(await readFile(folder.file(`calls/${name}`), "utf8"))));
}
