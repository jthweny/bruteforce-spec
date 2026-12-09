import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelBackend, ModelOutput, ModelRequest, ModelStart, ModelStream } from "../src/contracts.ts";
import type { Ui } from "../src/pipeline.ts";
import { createRun, drive, type Outcome } from "../src/run.ts";
import { DEFAULTS, validateSettings, type Settings } from "../src/settings.ts";
import type { RunFolder } from "../src/store.ts";

export const RESEARCH_BRIEF = `## Angle
Whether a local proxy can carry a logged-in session without breaking it.
## Questions
- Does Node's http proxy keep cookies and headers intact?
- Which reverse proxies issue local HTTPS certificates?
- What breaks WebSocket upgrades through a proxy?
## Hypotheses
Cookies survive when the Host header is rewritten; a pinned certificate would prove this wrong.
## Where to look
Node documentation, proxy changelogs and issue trackers.`;

export const RESEARCH_RATING = `## Well supported
- Node's proxy keeps cookies intact — primary documentation (https://nodejs.org/api/http.html)
## Contested or weak
None
## Gaps
- What breaks WebSocket upgrades through a proxy?
## What matters most
1. Cookie handling, because the session depends on it.`;

export const RESEARCH_REPORT = `## Question
Can one website be served through a localhost connection?
## Short answer
Yes, with high confidence for plain HTTP traffic.
## Findings
- Node's proxy keeps cookies and headers intact (https://nodejs.org/api/http.html), confidence high.
## Contested or uncertain
None
## Gaps
- WebSocket upgrades were not answered.
## What this means for a spec
Rewrite the Host header and keep cookies untouched.
## Sources
- https://nodejs.org/api/http.html — proxy header and cookie behavior`;

/** `thinking` is streamed as the model's thinking before its answer; `thinkingTokens` is a provider-reported count. */
export type Reply = string | { text?: string; exitCode?: number; stderr?: string; webRequests?: number; thinking?: string; thinkingTokens?: number };
export type Handler = (request: ModelRequest) => Reply | Promise<Reply>;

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

/** A brainstorm round: playback, one call it made, two approaches, and one question with options. */
export const BRAINSTORM_ROUND = `## Playback
You want one website served from a localhost address for your own browser. You said one site; I inferred plain browser use.
What is wrong or missing?
## Calls I made
- Plain HTTP on localhost, because only you use it.
## Approaches
- Reverse proxy: forwards each request live; needs the site online.
- Mirror: saves the site once; works offline but goes stale.
My pick: Reverse proxy, because you did not ask for offline use.
## Questions
1. Does it have to keep working when the site is down?
   - Why I'm asking: offline use needs a saved copy.
   - Options: Must work offline | Online is fine
   - My pick: Online is fine, because you did not mention offline use.`;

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

/** A post-seeding web-research answer with questions, findings and sources. */
export function webResearch(note = "HTTP/2 reverse proxy keeps cookies and headers intact."): string {
  return `## Questions investigated
- Does Node's built-in http/https proxy preserve target cookies cleanly?
## Findings
- ${note} (https://nodejs.org/api/http.html)
## Sources
- https://nodejs.org/api/http.html — verified Node HTTP proxy header and cookie behavior`;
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
  brainstorm: () => BRAINSTORM_ROUND,
  seed: request => approach(`P${request.id.slice(-1)}`),
  // Ranks by plan name, so every judge agrees no matter how the approaches were shuffled.
  ranking: request => {
    const blocks = approaches(request.prompt);
    const ranking = Object.keys(blocks).sort((a, b) => blocks[a]!.localeCompare(blocks[b]!));
    return `## Reasons\n${ranking.map(label => `${label}: it serves the one site with a working proxy.`).join("\n")}\n## Parts worth keeping\nNone\n## Verdict\n${JSON.stringify({ ranking })}`;
  },
  critic: () => critic(),
  loopback: () => loopback(),
  "web-research": () => webResearch(),
  "research-seed": () => RESEARCH_BRIEF,
  "research-judge": () => RESEARCH_RATING,
  "research-report": () => RESEARCH_REPORT,
  round: () => round(),
  vote: () => vote("none"),
  // Hands the champion back unchanged; tests that need a real merge script their own.
  merge: request => block(request.prompt, "champion") ?? "",
  sort: request => `## Verdict\n${JSON.stringify({ notes: [...(block(request.prompt, "notes") ?? "").matchAll(/^- (N-\d+) /gm)].map(match => ({ id: match[1], status: "keep" })) })}`,
  compress: request => compress(request),
  "quick-spec": () => [
    "## Where this differs from what you asked", "Nothing. This follows your idea as written.",
    "## Goal", "Serve one site at a localhost address.",
    "## The approach", "A local reverse proxy, chosen directly from the brief.",
    "## Parts", "- Config loader and proxy.",
    "## How it works", "The proxy forwards each request to the site.",
    "## Build order", "1. Config loader, 2 hours. 2. Proxy, 4 hours.",
    "## Edge cases and failures", "Redirects to other hosts are rewritten.",
    "## Out of scope", "Any other site.",
    "## Risks and open questions", "None",
    "## Approaches we rejected", "None",
    "## Done means", "One page of the site loads at the localhost address.",
  ].join("\n"),
  coverage: request => `## Verdict\n${JSON.stringify({ items: (JSON.parse(block(request.prompt, "required-refs") ?? "[]") as { ref: string }[]).map(item => ({ ref: item.ref, status: "in" })) })}`,
  patch: request => block(request.prompt, "spec") ?? "",
  review: () => "## Findings\n- [minor] The local port number is not named.",
  scout: () => "## Summary\nInspected entry points and contracts.\n## Findings\n- `src/cli.ts`: CLI entry point.\n- `src/pipeline.ts`: state machine.",
  "scout-merge": () => "## Summary\nMerged scout findings into compact map.\n## Codebase Map\n### Core files\n- `src/cli.ts` — CLI entry\n- `src/pipeline.ts` — pipeline driver",
  "propose-seed": () => `## Summary\nBalanced additions and simplifications.\n## Proposals\n${JSON.stringify({
    proposals: [
      { title: "Prune dead helper", size: "small", kind: "simplification", summary: "Delete unused helper in utils.", files: ["src/utils.ts"], impact: "Less dead code", effort: "15m", risk: "Low — unused helper" },
      { title: "Cache config parse", size: "medium", kind: "addition", summary: "Memoize config load across commands.", files: ["src/settings.ts"], impact: "Faster startup", effort: "1h", risk: "Stale cache in tests" },
      { title: "Worktree slice runner", size: "large", kind: "addition", summary: "Run slices in isolated git worktrees.", files: ["src/worktree-builder.ts"], impact: "Parallel safe builds", effort: "4h", risk: "Merge conflicts" },
    ],
  })}`,
  "propose-merge": () => {
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Small improvement ${i + 1}`,
        size: "small",
        kind: i === 0 ? "simplification" : "addition",
        summary: `Focused small change ${i + 1} grounded in repo map.`,
        files: [`src/small-${i + 1}.ts`],
        impact: "Cleaner module boundary",
        effort: "20m",
        risk: "Low",
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Medium improvement ${i + 1}`,
        size: "medium",
        kind: i === 0 ? "simplification" : "addition",
        summary: `Cohesive medium upgrade ${i + 1}.`,
        files: [`src/medium-${i + 1}.ts`],
        impact: "Faster workflow",
        effort: "1h",
        risk: "Moderate",
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Large capability ${i + 1}`,
        size: "large",
        kind: "addition",
        summary: `Cross-cutting architectural capability ${i + 1}.`,
        files: [`src/large-${i + 1}.ts`],
        impact: "Major capability",
        effort: "4h",
        risk: "Cross-module coordination",
      })),
    ];
    return `## Summary\nSelected 5 small, 5 medium, and 5 large proposals.\n## Proposals\n${JSON.stringify({ proposals: items })}`;
  },
  "spec-items": () => {
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Small improvement ${i + 1}`,
        size: "small",
        kind: i === 0 ? "simplification" : "addition",
        summary: `Focused small change ${i + 1} grounded in spec.md.`,
        specExcerpt: `Spec passage for small improvement ${i + 1}: update src/small-${i + 1}.ts cleanly.`,
        files: [`src/small-${i + 1}.ts`],
        impact: "Cleaner module boundary",
        effort: "20m",
        risk: "Low",
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Medium improvement ${i + 1}`,
        size: "medium",
        kind: i === 0 ? "simplification" : "addition",
        summary: `Cohesive medium upgrade ${i + 1}.`,
        specExcerpt: `Spec passage for medium improvement ${i + 1}: upgrade src/medium-${i + 1}.ts.`,
        files: [`src/medium-${i + 1}.ts`],
        impact: "Faster workflow",
        effort: "1h",
        risk: "Moderate",
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Large capability ${i + 1}`,
        size: "large",
        kind: "addition",
        summary: `Cross-cutting architectural capability ${i + 1}.`,
        specExcerpt: `Spec passage for large capability ${i + 1}: build src/large-${i + 1}.ts.`,
        files: [`src/large-${i + 1}.ts`],
        impact: "Major capability",
        effort: "4h",
        risk: "Cross-module coordination",
      })),
    ];
    return `## Summary\nExtracted 15 reviewable items from spec.md.\n## Proposals\n${JSON.stringify({ proposals: items })}`;
  },
  "taste-judge": request => {
    const match = /Required proposal ids \(judge every id once\): ([^\n]+)/.exec(request.prompt);
    const ids = (match?.[1] ?? "P-01, P-02, P-03").split(",").map(item => item.trim()).filter(Boolean);
    const decisions = ids.map((id, idx) => ({
      id,
      verdict: idx === 0 ? "approve" : idx === 1 ? "reject" : "defer",
      reason: idx === 0 ? "High-leverage small cleanup" : idx === 1 ? "Out of scope per taste ledger" : "Hold for a later pass",
    }));
    return `## Reasoning\nApplied project taste ledger and complexity cap.\n## Verdict\n${JSON.stringify({ decisions })}`;
  },
  "build-plan": () => `## Summary\nSingle clean slice.\n## Slices\n${JSON.stringify({
    slices: [{ id: "slice-1", title: "Implement spec", files: ["src/feature.ts"], dependsOn: [], instructions: "Create src/feature.ts per spec." }],
  })}`,
  "build-slice": () => "## Summary\nImplemented assigned slice files.\n## Verification\nChecked imports and types.",
  "build-fix": () => "## Summary\nResolved verification issue.\n## Resolution\nUpdated target file cleanly.",
};

/** A FileModel fixture folder (BRUTEFORCE_SPEC_FAKE_MODEL) that answers a whole run, plus `extra` files. */
export async function writeFixtures(extra: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-fixtures-"));
  const refs = ["champion: Parts 1", "champion: Parts 2", "champion: Build order step 1", "champion: Build order step 2"];
  const files: Record<string, string> = {
    "context-scan.md": '## Summary\nScanned the repository and found no extra files.\n## Files\n{"files":[]}',
    "un-mutate.md": "## Done\nNo changes needed.",
    "intent.md": INTENT, "brainstorm.md": BRAINSTORM_ROUND, "seed.md": approach("P"), "merge.md": approach("P"), "loopback.md": loopback(), "web-research.md": webResearch(), "critic.md": critic(), "round.md": round(), "vote.md": vote("none"),
    "ranking.md": `## Reasons\nA: it works.\nB: it works.\nC: it works.\nD: it works.\nE: it works.\n## Parts worth keeping\nNone\n## Verdict\n{"ranking":["A","B","C","D","E"]}`,
    "compress.md": compress({ id: "compress", kind: "compress", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }),
    "coverage.md": `## Verdict\n${JSON.stringify({ items: refs.map(ref => ({ ref, status: "in" })) })}`,
    "review.md": "## Findings\nNone",
    "scout.md": DEFAULT_HANDLERS.scout!({ id: "scout-01", kind: "scout", attempt: 1, prompt: "", system: "", tools: "scan", thinking: "max", timeoutMs: 1 }) as string,
    "scout-merge.md": DEFAULT_HANDLERS["scout-merge"]!({ id: "scout-merge", kind: "scout-merge", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }) as string,
    "propose-seed.md": DEFAULT_HANDLERS["propose-seed"]!({ id: "propose-seed-01", kind: "propose-seed", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }) as string,
    "propose-merge.md": DEFAULT_HANDLERS["propose-merge"]!({ id: "propose-merge", kind: "propose-merge", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }) as string,
    "quick-spec.md": DEFAULT_HANDLERS["quick-spec"]!({ id: "quick-spec", kind: "quick-spec", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }) as string,
    "spec-items.md": DEFAULT_HANDLERS["spec-items"]!({ id: "spec-items", kind: "spec-items", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }) as string,
    "build-plan.md": DEFAULT_HANDLERS["build-plan"]!({ id: "build-plan", kind: "build-plan", attempt: 1, prompt: "", system: "", tools: "none", thinking: "max", timeoutMs: 1 }) as string,
    "build-slice.md": DEFAULT_HANDLERS["build-slice"]!({ id: "build-slice-1", kind: "build-slice", attempt: 1, prompt: "", system: "", tools: "build", thinking: "max", timeoutMs: 1 }) as string,
    "build-fix.md": DEFAULT_HANDLERS["build-fix"]!({ id: "build-fix", kind: "build-fix", attempt: 1, prompt: "", system: "", tools: "build", thinking: "max", timeoutMs: 1 }) as string,
    ...extra,
  };
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(dir, name), text)));
  return dir;
}

/** Each stage prompt's fixed opening, so an out-of-process fake agent can answer from the prompt alone. */
const OPENINGS: [RegExp, ModelRequest["kind"]][] = [
  [/^Reply with the single word: ready/, "probe"], [/^Explore the current repository/, "context-scan"], [/^Scout this repository/, "scout"], [/^Merge the parallel repository scout/, "scout-merge"],
  [/^Take idea\.md/, "un-mutate"], [/^Below is a rough idea/, "intent"], [/^A user is talking a project idea through/, "brainstorm"],
  [/^Generate high-leverage, concrete improvement proposals/, "propose-seed"], [/^Several independent agents proposed improvements/, "propose-merge"], [/^Break the completed specification/, "spec-items"], [/^Evaluate every numbered proposal/, "taste-judge"],
  [/^Write one complete approach/, "seed"], [/^Below are \d+ approaches/, "ranking"], [/^You wrote the approach below/, "loopback"], [/^Research concrete technical questions/, "web-research"],
  [/^Below are two approaches/, "vote"], [/^A project has a current best approach, called the champion\. Your only job/, "critic"],
  [/^A project has a current best approach, called the champion\. Your job/, "round"], [/^A project has a current best approach, called the champion\. Several reviewers/, "merge"], [/^The champion approach just changed/, "sort"],
  [/^Write the final spec/, "compress"], [/^Write the build specification directly/, "quick-spec"], [/^Check that the spec lost nothing/, "coverage"], [/^Put each lost item/, "patch"], [/^You are seeing this spec/, "review"],
  [/^Break the specification below into clean/, "build-plan"], [/^Implement your assigned build slice/, "build-slice"], [/^Merging slice |^The verification step failed/, "build-fix"],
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
  async callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput> {
    this.requests.push(request);
    const command = ["omp", "-p", "--thinking", request.thinking, ...(request.model ? ["--model", request.model] : []), request.tools === "none" ? "--no-tools" : "--tools"];
    await onStart?.(command, request.workDir ?? "/tmp/empty");
    const handler = this.handlers[`${request.id}#${request.attempt}`] ?? this.handlers[request.id] ?? this.handlers[request.kind] ?? DEFAULT_HANDLERS[request.kind]!;
    const pendingReply = handler(request);
    const reply = pendingReply instanceof Promise ? await pendingReply : pendingReply;
    const result = typeof reply === "string" ? { text: reply } : reply;
    const webRequests = result.webRequests ?? (request.minWebRequests ? request.minWebRequests : undefined);
    if (result.thinking) onStream?.({ kind: "thinking", text: result.thinking });
    return {
      text: result.text ?? "", stderr: result.stderr ?? "", command, exitCode: result.exitCode ?? 0, timedOut: false,
      ...(webRequests !== undefined ? { webRequests } : {}), ...(result.thinkingTokens !== undefined ? { thinkingTokens: result.thinkingTokens } : {}),
    };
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

export async function callRecords(folder: RunFolder): Promise<{ id: string; kind: string; status: string; attempts: { n: number; command?: string[]; formatRetry: boolean; round: number; webRequests?: number; model?: string | null; thinking?: import("../src/contracts.ts").Thinking }[]; thinking: string; model: string | null; tools: "none" | "web" | "edit" | "scan" | "build" }[]> {
  const names = (await readdir(folder.file("calls"))).filter(name => name.endsWith(".json"));
  return Promise.all(names.map(async name => JSON.parse(await readFile(folder.file(`calls/${name}`), "utf8"))));
}
