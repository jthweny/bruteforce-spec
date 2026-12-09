# bruteforce-loop

`bruteforce-loop` turns a rough idea into a spec you can build from — and optionally scouts your codebase, enforces owner preference memory, reviews 15-item evolution plans, and implements + verifies slices in parallel git worktrees.

With `--no-hedge` (MCP: `no_hedge`), the first step un-mutates the idea: one fixed-model call reviews `idea.md` using a sandboxed `edit` tool before any other step reads it (context files are never mutated). Where `idea.md` contains caution or hedging that would steer later stages toward overly safe answers, it makes small targeted edits in place (leaving it untouched if nothing needs changing). The original is kept beside it as `idea.original.md`. It is off by default on the CLI and MCP server and on by default in the dashboard's start form, where it is called Un-mutate; leave it off for work that is mostly look and feel, like frontend design. The stage is shown on the dashboard only and hidden from both the CLI and MCP outputs.

All the logic lives in one CLI. Model calls go through a backend: omp, Claude Code, Codex, or any OpenAI-compatible endpoint. Coding agents reach the CLI through an MCP server, an Agent Skill, or a `/spec` command; each is a thin wrapper that runs `bruteforce-spec`.

## Setup

Needs Node 22 or newer (or Bun), plus one backend with a working login.

```sh
npm i -g bruteforce-loop          # or: npx -y bruteforce-loop --help, bunx bruteforce-loop --help
bruteforce-loop install --all     # adds /spec, the skill and the MCP server to every agent it finds
```

From a checkout: `bun install && bun link`, or run `bun src/cli.ts` in place of `bruteforce-loop`.
## Use

Type `bruteforce-spec` (or `bruteforce-spec new` without an idea) at a terminal for the step-by-step flow. Its first question is whether to open the dashboard and set the run up there. If you stay in the terminal it asks, one step at a time, for the idea (typed, or a file you pick), context files (auto-scan the repository with a read-only agent and select/unselect from what it finds, prompt the scanner for specific code or info, defer auto-scan to run start, or pick files manually), a time limit in minutes, the backend and model, whether to pause for your answers after the intent step, and any other setting you want to change. It then shows the equivalent `bruteforce-spec new ...` command and runs here or in the background. Run here, it asks the intent questions in the terminal and keeps going with your answers. When unfinished runs exist, it also offers to continue one of them.

The same steps as commands:

```sh
bruteforce-spec new idea.md --model <model>        # makes the run folder, runs the intent step and pauses (add --auto-scan to scan the repo for context, --no-hedge to un-mutate first)
bruteforce-spec run <run-folder> --answers "Only the one site for now. It must work offline."
bruteforce-spec new idea.md --brainstorm           # the pause becomes a brainstorm: playback, approaches and sharper questions in batches
bruteforce-spec run <run-folder> --answers "..." --chat-more   # keep talking: the next batch comes back instead of planning
bruteforce-spec status <run-folder>
bruteforce-spec stop <run-folder>                  # running calls finish, then the run saves and exits
bruteforce-spec run <run-folder> --follow-up "Also cover the API under /api."   # keep going with an adjustment
bruteforce-spec run <run-folder> --more-rounds 3   # or just keep going
bruteforce-spec list                               # every run under ./specs with its status
```

**Mimic a website:** Open **New spec → Task templates → Mimic a website**. Enter a public page URL for its visible layout, or attach a **Signed-in walkthrough** for screens behind a login. You can use either source or both. For the walkthrough, sign in yourself and write down what each role can see and do in a project-relative `.md` or `.txt` file (UTF-8, up to 32 KiB). For example: “Settings → API keys: owners can create a key, see its value once, and revoke it. Members see only the name and status.” Include documented request/response field names or invented examples, not live values, private customer data or browser traffic. The file is shared with the selected model and saved in `context/website-reference.md`; review it before starting.

From the destination Git repository: `bruteforce-loop new --mimic-guide notes/signed-in.md --propose --build`. Add `--mimic-url https://example.com/` to capture a public page too. The walkthrough is a per-run attachment, not a setting inherited from a project or home config. Leave the URL blank for a walkthrough-only run: Mimic won’t contact the site, even if a config specifies a default URL. Planning web search is off when a walkthrough is attached. Resuming after spec approval uses the same evidence even if you edit or remove the original file.

**Backend too:** Mimic rebuilds the server behind the screens as working code, not mocks. With a public URL the run also gathers read-only evidence and saves it under `## Backend evidence` in `context/website-reference.md`: form targets and field names, response headers and cookie names, routes named in the page's scripts, `robots.txt` paths, a published OpenAPI or Swagger description, up to three linked documentation pages (on the site or on another host such as `docs.example.com`, plus an API file they link), and the field shapes of up to four public GET endpoints. Every request is a GET without credentials. Requests the page did not make itself follow that host's `robots.txt` and skip paths that name an action such as delete or logout. Only names, types and paths are saved, never values. Each line is labelled `documented`, `observed` or `giveaway`; the spec marks anything it adds beyond them `inferred`.

**Whole site:** once the run has started it crawls the rest of the site from the page you gave: it follows the sitemap and same-site links, obeys `robots.txt`, skips links that name an action such as delete or log out, and stops at `--mimic-pages` pages (default 100, at most 500; `1` keeps only the page given). One large section, such as a blog, contributes only part of its pages so the others fit. The reference gets a `## Site map` and one outline per captured page, and the evidence above is gathered across all of them. If the crawl fails, the run continues with the first page and says so in `decisions.md`.

**Source maps:** when the site's scripts publish source maps (a `sourceMappingURL` comment, a `SourceMap` header, or a `.map` file beside the script), the run downloads them and rebuilds the original client files from their embedded contents, with dependencies left out and issued tokens redacted. The reference lists every recovered file and includes the most relevant ones in full (API clients, routes, pages, components, up to about 120,000 characters). This is a shortcut for the client only: a browser bundle holds no server code, and a map without embedded contents yields nothing.

**What build agents can read:** the run folder keeps the whole capture in `site-reference/`, read-only: `source/` holds every recovered client file and `pages/` one full outline per captured page. Build agents can list, search and read that folder beside their worktree, so they build from the site's real front end and not only from the part quoted in the reference. They cannot write there.

**JavaScript-only and signed-in pages:** a page that builds its screens in the browser is rendered in a Browserbase session when the Browserbase API key and project ID are saved; the requests its own scripts make are recorded as field shapes. Without the keys such a page is still accepted when its source maps rebuild the source, and rejected otherwise. For a site behind a login, use **Sign in for capture** under Mimic a website: a Browserbase browser opens, you sign in there yourself (CAPTCHA and 2FA included), and saving keeps that sign-in for the site in `~/.bruteforce-spec/site-mapping/`. Tick **Capture this page signed in** (CLI: `--mimic-signed-in`) and the run opens the page, and each page it crawls, read-only with that sign-in in one browser session: page loads only, nothing clicked, typed or submitted. The pages' visible text is saved with the run and sent to your model, with emails and long numbers masked.

**Site-mapping credentials:** open **Mimic a website → Site-mapping credentials** to save, replace, generate or remove the Browserbase and broker-vault values. They are saved once per user in `~/.bruteforce-spec/site-mapping/credentials.env` (mode `0600`, outside every repository), so they stay configured when you start the dashboard or CLI in another project; an exported environment variable wins over the file. Inputs are write-only: saved values never come back to the browser, drafts, run requests or model prompts. `.env.example` documents the variables. The staged crawler, authenticated-capture and approval design is in [`docs/site-mapping-harness.md`](docs/site-mapping-harness.md).

`bruteforce-spec new "the idea as text" --no-ask` runs everything without the pause. `bruteforce-spec run` also resumes a run that stopped, failed or was killed; a finished call is never run again. `bruteforce-spec --help` lists every setting. Settings can also live in `bruteforce-spec.json` in the project folder or your home folder, with camelCase keys (`{"backend": "claude", "maxCalls": 100}`); flags win over the project file, which wins over the home file. Settings are locked when a run starts. On resume, limits may always change; model, thinking, concurrency and verification options may change only for unfinished stages. Use `--model <id>`, `--stage-models write=<id>` (or `rounds=<id>|other-model` for per-agent slots), `--stage-thinking write=low`, `--stage-parallel write=2`, and `--verify-cmd "bun test"` / `--e2e-cmd "..."`. A blank stage-map (`--stage-models=`) clears only the saved maps for upcoming stages. Completed and in-flight stage settings are rejected, including a completed judge when only the generic default still applies. `--max-prompt-chars` defaults to 1,000,000 characters. A run that failed because its compress prompt is over `--max-prompt-chars` continues with a higher limit: `bruteforce-spec run <run-folder> --max-prompt-chars 2000000`.

`--finish-model` runs the finishing steps (compress, coverage check, patch, and the fresh review unless `--review-model` is set) on another model. It can be set on resume, so a stopped run can end its rounds and write its spec elsewhere: `bruteforce-spec run <run-folder> --max-rounds <current round> --finish-model antigravity-cli/gemini-4-neon`. Finishing calls that already answered are not run again.

`--min-thinking-tokens <n>` (dashboard: **Min thinking tokens** under the other options) sets the fewest thinking tokens a model must spend before it starts its answer. Each call is told the minimum, and an answer that follows less thinking is discarded and asked for again once, with the shortfall named. A model that still falls short cannot reach the minimum, so it is dropped from it for the rest of the run: the log and `decisions.md` say which model and how far it got, its answers are used as they are, and its later calls are not repeated. Other models keep the minimum. Thinking is counted from the provider's reasoning-token count when it reports one, otherwise from the thinking it streams at about four characters per token, so a provider that sends only a summary counts lower than it thought. Also left out: providers and models that send no thinking to count (the run log names each one), calls that edit files, and the short thinking probes. Each attempt shows its count in the dashboard's call inspector. `0` (the default) means no minimum.

`--research-only` (dashboard: the **Research only** goal) researches a question instead of writing a spec. Blind agents each write a research brief of what must be found out; web-research agents answer the briefs in layers (`--research-layers`, default 2, at most 4), where each later layer re-reads the findings so far, verifies weak claims, fills gaps and looks for contradicting sources; judges rate which findings are well supported, which are contested and what is missing; and one call writes `research-report.md` in the run folder, with a short answer, findings with sources and confidence, gaps, and what the research means for a spec. `--blind-seeds` sets the briefs, `--web-research-calls` and `--web-research-min` the agents per layer and their minimum web requests, and `--judge-votes` the judges. No spec is written and nothing is built, so it cannot run with `--build`, `--propose` or `--quick-spec`, and it needs a backend with web search. To plan from the research, start the next run with the report as a source: `bruteforce-spec new "the idea" --context <run-folder>/research-report.md`, or tick it under **Use research** on the New spec page.

**Sequences.** On the New spec page, mode cards (the goals and the task templates) can be dragged into chronological slots, for example Research only → Just the spec → Implement → UI polish; a mode that would cancel the current one becomes the next slot instead. Clicking a card in its slot opens that step's own settings. Each step is an ordinary run, started when the step before it completes, and it receives the earlier steps' `research-report.md` and `spec.md` as sources. A building step can instead take the previous step's spec as it stands (`--spec-from <spec.md>`: no seeds, judges, rounds or review, straight to item review and the build). A step that waits for your answers holds the sequence until you answer in its run; a failed or stopped step ends the sequence there and Resume continues from that step. Sequences are saved under `<out>/.sequences/`; `bruteforce-spec sequence list` shows them, and `sequence run <folder>` / `sequence stop <folder>` walk or stop one from the terminal.

`--brainstorm` turns the pause after the intent step into a conversation in batches, adapted from the brainstorming skill in [obra/superpowers](https://github.com/obra/superpowers). The first batch asks the questions that change what gets built, starting with why you want it. Each `--chat-more` reply is saved word for word under "From the user, brainstorm N", and the next round plays back what it now understands, lists the calls it made for you, lays out two or three approaches with their trade-offs and its pick, and asks again. Answer as much or as little as you like; questions you skip keep the model's assumption. Plain `--answers` without `--chat-more` starts planning at any batch.

### Keep going, or follow up

A run can be stopped at any point (`bruteforce-spec stop`, the dashboard's Stop button, `spec_stop`) and resumed later; finished calls are never repeated. To steer it, or to keep a finished run going, resume it with a follow-up:

- `--follow-up "..."` is saved word for word in `intent.md` under "From the user, follow-up N", which every later prompt reads. It is also logged as a `must` note, so the next round's merge works it into the champion and the final spec has to cite it.
- `--more-rounds <n>` adds rounds: a finished run gets up to n new rounds (it stops earlier if they go quiet), an unfinished run gets n past its `--max-rounds`.
- On a finished run, either flag reopens the challenge rounds (a follow-up alone gives 3 more) and then writes the spec again as finishing pass 2, 3 and so on. The earlier `spec.md`, `review.md` and `report.md` move to `passes/pass-N/`, and the finishing calls run under new ids (`compress-p2`, `review-p2`), so nothing is replayed.
- Unless you pass `--max-calls` or `--time-limit` too, both grow to fit the extra rounds: the call budget by their calls, the time limit by what they should take at this run's average call time.

A running run takes a follow-up after it stops. The dashboard shows a Keep going panel on a finished run and a follow-up box under Continue on a stopped or failed one; the terminal flow lists finished runs under "Keep going with"; the MCP tool is `spec_resume` with `follow_up` and `more_rounds`.

`--time-limit 3h` caps how long a run goes. It counts the run's active time across resumes (not the pause for your answers, but including waits for rate limits). Before each round, angle check or challenger vote, bruteforce-spec estimates from this run's average call time whether that work and the finishing steps (compress, coverage check, patch, review) still fit. If not, it skips straight to writing the spec. The cap is soft: the finishing steps always run, so a run can end a little after the limit, but it never ends without a spec. Add it to a running run by stopping and resuming: `bruteforce-spec run <run-folder> --time-limit 3h`.

`--detach` (with `new` or `run`) starts the run in the background and returns as soon as the run folder exists. Agents use this, because a run takes hours. With `dashboard`, it starts the dashboard in the background.

`--json` prints one JSON line per event (`created`, `status`, `paused`, `completed`, `stopped`, `failed`, and `detached` with `--detach`) for scripts and adapters.

## Dashboard

```sh
bruteforce-spec dashboard                 # serves http://127.0.0.1:4777 and opens it; Ctrl-C stops it
bruteforce-spec dashboard --detach        # starts it in the background (or reuses the one running) and prints the URL
```

The dashboard covers everything the CLI does for the runs under `--out` (default `./specs`):

- **New spec** puts every choice on one collated page. **Memory** sits at the top. Right under it, **What should this run do?** asks the one big question: **Just the spec** ends at a checked `spec.md` and locks every building stage (Item review, Implement, Verify, Repeat) off, while **Do everything automatically** writes the spec, builds it in git worktrees and keeps Implement on; leave both unpicked to set every stage yourself. Pressing a goal opens its compact 5-stop preset stepper (`0` Off, then `1` to `4` ramping up in automation and scope): `Quick spec`, `Spec from my brief`, `Spec a change to this repo` and `Find 15 improvements, spec only` for the spec; `Build my idea`, the two 15-item improvement flows (pause for your approval, or let the taste judge pick within caps) and `Keep improving unattended` (3 passes in a clone sandbox) for doing everything. Focused **Task templates** (such as `Match UI design`, which scans the current UI and recent commits to cautiously bring older, uncompressed UI in line with the newest commit) sit in a slim strip directly above the prompt so future task recipes scale without crowding either 0–4 ladder. The **Intent pause** sits right under the prompt: **Questions** asks once, **Brainstorm** (on by default) talks the idea through in batches. **Harness and defaults** comes next, so picking `omp`, `claude`, `codex` or `openai` updates every model dropdown below it with a smart search filter over model names, aliases, roles and IDs, followed by every pipeline stage in run order.
- When a brainstorm run pauses, its card shows what the model understands now, its approaches, and the next questions with clickable options (its pick is marked). At the very end, **Start planning** sends your answers and goes on; **Chat more about this** sends them and brings the next batch. Earlier rounds and your replies stay beside it.
- Every stage shows its thinking toggle, parallel concurrency (`At once`) and searchable model picker inline, with a **Pick per agent** checkbox on parallel stages to assign individual models per scout, seed, judge, researcher, critic, round reviewer or worktree builder. Deep scout can sync its merged map into a fenced `bruteforce-spec:codebase-map` block inside `<repo>/AGENTS.md` while leaving your hand-written rules untouched, so worktree builders and future coding agents already know the repo. Stages that cannot run with the rest as set stay visible, explain why they are dimmed, and switch on with one click.
- **Recovery and continue**: a quota-spent account pauses after started model calls finish. Their answers stay saved. Steer edits the models, thinking, concurrency and verification commands only for unfinished stages. In-flight and completed stages stay locked. Build checkpoints preserve committed slice refs for resume, including when verification fails or a dirty target repository cannot fast-forward yet.
- **Flow**: a live timeline of every model call at the top (one bar per call, growing while it runs, with failed attempts and pauses shown; finished stages fold into one line on long runs), then each stage with its calls, grouped by challenge round (its parallel requests, votes and merge). Click a call to see each attempt's thinking and answer as they stream in, its prompt, error and backend command, and a diff against the previous attempt.
- **Results**: `spec.md`, the review and report, the champion's history (each round's merge before and after, and every replaced version) with a diff between any two texts, `intent.md`, the logs, and every file in the run folder, rendered or raw, with a compare mode for any two files.

`--port` picks the port (it moves to a free one if 4777 is taken), `--no-open` skips opening the browser. The dashboard listens on 127.0.0.1 only, refuses requests whose Host or Origin is not its own address, and reads files only inside run folders. While it runs, `<out>/.dashboard.json` records its address so `--detach`, the terminal flow and the MCP tool reuse it.

The dashboard follows the computer's light or dark setting and works offline: its fonts (Inter and Geist Mono) are bundled with it. Motion marks changes in a run (a call starting, finishing or failing, a round ending, a new champion) and turns off with the system's reduce-motion setting; keyboard shortcuts never animate.

## Challenge rounds run in parallel and merge

Stage 4 is a loop of fan-out and fan-in:

```mermaid
flowchart LR
  C[champion.md, notes, deviations, rejected] --> R1[request 1] & R2[request 2] & Rn[request N]
  R1 & R2 & Rn --> N[new notes, disputes, challengers]
  N --> V[blind votes on challengers]
  V --> M[merge call: works every unmerged note into the champion]
  M --> C
```

Each round sends `--seeds-per-round` requests at the same time, each with its own focus (missing requirements, edge cases, existing tools, what to remove, an experienced builder's view, open). Their notes are logged with ids, any challenger gets a blind vote, and then one merge call rewrites the champion with every note not yet in it, citing each note id beside what it added. The next round reviews that merged text, and notes already merged are marked so nobody raises them again. A merge never replaces the champion: only a won vote does, and a new champion starts with nothing merged. Each merge is kept as `merges/round-NN-before.md` and `merges/round-NN.md`.

Rounds repeat until they go quiet: no `must` note, fewer `should` notes than requests in the round, and no new champion, for `--quiet-rounds` rounds in a row (or `--max-rounds`, `--max-calls`, `--time-limit`).

Without `--seeds-per-round`, the width follows the time limit: 6 requests for runs up to an hour or with no limit, one more per extra hour, at most 10 (`--time-limit 3h` gives 8). `--parallel` defaults to the same number so a round goes out at once; a rate limit halves it, and `bruteforce-spec run <folder> --parallel <n>` changes it on resume. `--max-calls` defaults to 30 plus `--max-rounds` times (width + 1), so every round fits. The width is locked when the run starts. The dashboard sets it on the Time and width step, the terminal flow asks for it after the time limit, and the MCP tool `spec_start` takes `requests_per_round` and `parallel`.

## Personalities

Calls that run side by side would otherwise all think alike. Each blind seed, challenge-round request, angle critic and loopback gets one of eight personalities in its prompt: pragmatist, first-principles, user-advocate, inventor, contrarian, systems-thinker, stress-tester and high-bar (`PERSONALITIES` in `src/prompts.ts`). Seeds take them in that order; round requests continue the count, so the same focus gets a different personality each round; critics rotate per angle check. A personality shapes how the model thinks, never the task or the answer format, and it stacks with the seed lenses and round focuses. Judges, votes, merges, note sorts and the finishing steps stay neutral, so scoring never depends on a style. `decisions.md` names the personality beside each seed, request and critic.

## The loopback

After the first judge, the seeds in the top `--loopback-top` percent (default 15, so the winner of 5 seeds; always at least the winner, `0` turns it off) are asked back. Each runs again on the model it used, with its personality and lens, sees its own approach, its place and the judges' reasons about it, and must name its approach's potential issues and write a contrarian approach on other core choices that avoids them. The seed whose thinking landed best is likelier to find a better second answer than a fresh call that never had its ideas. Each contrarian approach faces the champion in the usual blind vote and replaces it on a majority; a new champion then gets its angle check. The answers are kept in `loopbacks/` and the approaches in `challengers/loopback-seed-NN.md`. Runs made before the loopback existed skip it on resume.

## Web research

After the first judge and loopback, half as many parallel research agents as the blind seeds that succeeded (override with `--web-research-calls`) run with web search and fetch enabled at `low` thinking by default (`--web-research-thinking`). Each agent must execute at least `--web-research-min` combined `web_search` and `web_fetch` requests (default 15; counted from backend tool events, with automatic retry if short; `0` or `--no-search` disables it). Their findings are saved under `research/` and attached as `web-research.md` in `context/`, so angle checks, challenge rounds, and finishing stages use verified context.

## Backends

`--backend` picks who runs the model calls. Without it, bruteforce-spec uses the first of `omp`, `claude`, `codex` found on your PATH, then `openai` if `BRUTEFORCE_SPEC_OPENAI_BASE_URL` or `OPENAI_API_KEY` is set. The backend is saved in the run, so a resume uses the same one.

The un-mutate step (`--no-hedge`) is the exception: it always runs on `uberllm/abliteration-ai/abliteration-abliterated-model-large-v2`, whatever the backend and `--model` say, and that model is probed like any other at the start. It has to be reachable through the backend you pick.

The model is saved in the run too. Without `--model`, `bruteforce-spec new` reads the backend's current default (omp's `modelRoles.default`, Claude Code's `ANTHROPIC_MODEL` or `model` in `~/.claude/settings.json`, Codex's top-level `model` in `~/.codex/config.toml`), prints it, and uses it for every call to the end. Changing your default model in that agent while a run is going does not switch the run. `bruteforce-spec status` shows the run's model. A run made before models were saved can be given one once, on resume: `bruteforce-spec run <run-folder> --model <model>`.

| Backend | One call runs | "Max thinking" means | Isolation |
| --- | --- | --- | --- |
| `omp` | `omp -p --mode json --thinking <level> ...` | `--thinking max` | `--no-session --no-tools --no-extensions --no-skills --no-rules --no-context-files`, plus a private home with only your login and model settings |
| `claude` | `claude -p --output-format stream-json --verbose --include-partial-messages ...` | `--effort max` | `--safe-mode` (no CLAUDE.md, skills, plugins, hooks, MCP or memory; your normal login still works), `--tools ""`, `--strict-mcp-config`, `--disable-slash-commands`, `--no-session-persistence` |
| `codex` | `codex exec - --json ...` | `-c model_reasoning_effort="max"` | `--ephemeral --ignore-user-config --ignore-rules --sandbox read-only`, approval `never`, `project_doc_max_bytes=0` (no AGENTS.md), a replaced system prompt, and shell, exec, agents, apps, plugins, images, memories and hooks turned off |
| `openai` | `POST <base>/chat/completions` with `stream: true` | `reasoning_effort: "xhigh"` (the API's highest) | Plain HTTP: no tools, no session |

Every backend streams: while a call runs, its thinking goes to `calls/<id>.<n>.thinking.md` and its answer so far to `calls/<id>.<n>.out.md`, which the final answer replaces when the call ends. omp and Claude Code stream token by token; Codex streams one reasoning summary or message at a time; an OpenAI-compatible server streams whatever it sends as `reasoning_content`/`reasoning` and `content`. Models that hide their thinking leave no thinking file.

Every call gets the prompt on stdin and runs from an empty temporary folder, so no project files are read. The single exception is `Un-mutate`, which runs in a temporary staging folder containing only `idea.md`, with only sandboxed `read` and `edit` tools enabled (`omp`: extension `read,edit`; `claude`: `Read,Edit`; `codex`: `workspace-write` with shell disabled; `openai`: function-calling `read`/`edit` loop) — and `Context scan` (`--auto-scan`), which runs read-only against the repository folder. Each chosen model is tested once with a tiny call at `max`, then `xhigh`, then `high`; the first level that works is printed, saved in `state.json`, and used for every later call.

The "existing tools" round seeds and the outside-view critic may search the web: omp gets only `web_search` and a network-only `web_fetch` (omp's own `read` is never enabled on web or planning calls); Claude Code gets `WebSearch` and `WebFetch`; Codex gets `web_search="live"`. The `openai` backend has no web search tool, so those calls run without search. `--no-search` turns search off everywhere.
The `openai` backend reads `BRUTEFORCE_SPEC_OPENAI_BASE_URL` (or `OPENAI_BASE_URL`, default `https://api.openai.com/v1`), `BRUTEFORCE_SPEC_OPENAI_API_KEY` (or `OPENAI_API_KEY`, optional for local servers) and `BRUTEFORCE_SPEC_OPENAI_MODEL` (or `--model`). That covers OpenRouter (`https://openrouter.ai/api/v1`), vLLM, Ollama (`http://localhost:11434/v1`) and similar servers.

`BRUTEFORCE_SPEC_OMP`, `BRUTEFORCE_SPEC_CLAUDE` and `BRUTEFORCE_SPEC_CODEX` point at a different binary.

## Agents

`bruteforce-spec install <agent>` (or `--all` for every agent it detects) copies that agent's adapter into its user config folder and registers the MCP server. Every adapter only runs the `bruteforce-spec` CLI, so it must be on your PATH (`npm i -g bruteforce-spec`).

The MCP server (`bruteforce-spec mcp`, stdio) has eight tools. None of them waits for a run, because MCP calls time out (Codex after 60 s by default):

| Tool | Does |
| --- | --- |
| `spec_start(idea, model?, backend?, no_ask?, brainstorm?, no_hedge?, time_limit_minutes?, context?, requests_per_round?, parallel?)` | Starts a run and returns its folder at once. The tool description tells the agent to set `no_hedge` for nearly every idea and leave it off for look-and-feel work such as frontend design, and to set `brainstorm` when you want to talk the idea through first |
| `spec_status(run)` | Stage, round, calls and last decision. At a pause, returns the spec and its review items, or the intent questions for a plain run; `brainstorm: true` marks a brainstorm pause |
| `spec_answer(run, answers, chat_more?)` | Saves your answers word for word and continues the run; for a brainstorm, `chat_more` brings the next batch instead of planning |
| `spec_result(run)` | The report and `spec.md`, once the run is complete |
| `spec_dashboard(open?)` | Starts the dashboard (or finds the running one), opens it unless `open` is false, and returns its URL |
| `spec_list()` | Every run with its status, stage and calls |
| `spec_stop(run)` | Stops a run after its running calls finish |
| `spec_resume(run, follow_up?, more_rounds?, max_calls?, max_rounds?, time_limit_minutes?, call_timeout_minutes?, parallel?, model?, seed_models?, finish_model?, judge_model?, review_model?, thinking?, stage_models?, stage_thinking?, stage_parallel?, verify_cmd?, e2e_cmd?, build_agents?)` | Continues a stopped, failed or quota-paused run with new limits and settings for unfinished stages only; completed and in-flight stages stay locked. With `follow_up` or `more_rounds` it also steers the run or keeps a completed one going |

The Agent Skill (`skills/bruteforce-spec/SKILL.md`, open Agent Skills format) tells an agent when to use bruteforce-spec, how to start it, how to show you the intent questions and pass your answers back, and how to fetch the spec.

### omp

`bruteforce-spec install omp` writes `~/.omp/agent/extensions/bruteforce-spec.ts` (the `/spec` command), the skill, and the MCP server in `~/.omp/agent/mcp.json`. In this checkout `/spec` also loads from `.omp/extensions/spec.ts`. Restart omp after installing.

```
/spec <idea file or "text"> [--model <model>] [--<setting> <value>]...
```

The idea comes first: a file path, or the idea in quotes. Every setting from `bruteforce-spec --help` can follow, in any order. `/spec` starts the run in the background, shows the intent questions in an editor, resumes with your answers, and notifies you at each stage and at the end. For a `--brainstorm` run it then asks whether to start planning or chat more. Pressing Escape in the answer editor leaves the run paused and shows the resume command. The run keeps going if omp exits; follow it with `bruteforce-spec status`.

Completion: after the idea, type a space or `--` and omp lists the settings with their defaults. After `--model`, `--judge-model`, `--review-model` or `--seed-models`, type part of a name or an alias such as `opus` or `gpt`: the full model id that alias means comes first (`anthropic/claude-opus-5-5`), then every model whose id or name contains it. With `--backend claude` or `--backend codex` earlier on the line, it offers the bare ids those CLIs take. `--backend` and `--lenses` complete their choices, and number settings offer their default.

### Claude Code

`bruteforce-spec install claude` adds `~/.claude/commands/spec.md` (`/spec <idea>`), `~/.claude/skills/bruteforce-spec/`, and the MCP server with `claude mcp add --scope user bruteforce-spec -- bruteforce-spec mcp`. The command may run only `bruteforce-spec` (`allowed-tools: Bash(bruteforce-spec *)`).

### Codex

Codex has no custom command files any more; its skill is the command. `bruteforce-spec install codex` adds `~/.agents/skills/bruteforce-spec/` (use `$bruteforce-spec` or `/skills`) and runs `codex mcp add bruteforce-spec -- bruteforce-spec mcp`.

### OpenCode

`bruteforce-spec install opencode` adds `~/.config/opencode/commands/spec.md` (`/spec <idea>`), `~/.agents/skills/bruteforce-spec/`, and runs `opencode mcp add bruteforce-spec --global -- bruteforce-spec mcp`.

### Cursor

`bruteforce-spec install cursor` adds `~/.agents/skills/bruteforce-spec/` (`/bruteforce-spec` in Agent chat) and the MCP server in `~/.cursor/mcp.json`. Cursor documents `/` command files only per project: to get `/spec` too, copy `adapters/cursor/commands/spec.md` into your project's `.cursor/commands/`.

### Gemini CLI

`bruteforce-spec install gemini` adds `~/.gemini/commands/spec.toml` (`/spec <idea>`; Gemini asks you to confirm the shell command), `~/.agents/skills/bruteforce-spec/`, and runs `gemini mcp add -s user bruteforce-spec bruteforce-spec mcp`.

### OpenClaw

OpenClaw turns skills into `/name` commands. `bruteforce-spec install openclaw` adds `~/.openclaw/skills/bruteforce-spec/` (`/bruteforce-spec`) and runs `openclaw mcp set bruteforce-spec '{"command":"bruteforce-spec","args":["mcp"]}'`. OpenClaw changes its MCP config only while the Gateway is stopped; if that step fails, stop the Gateway and run the printed command, or add the server in the Control UI under Settings → MCP.

### Any other agent

Any agent that reads `.agents/skills/` (Amp, Goose, Devin Desktop and others) picks up the skill from `~/.agents/skills/bruteforce-spec/`. Any MCP client can run `bruteforce-spec mcp` (or `npx -y bruteforce-spec mcp`) as a stdio server.

## The run folder

Each run gets `./specs/<date>-<short-name>/` (`--out` changes the parent). Only the script writes there.

| File | Holds |
| --- | --- |
| `idea.md` | Your idea, exactly as given |
| `intent.md` | What you asked for, what you are after, must-keeps, assumptions; each brainstorm round and your replies under "From the user, brainstorm N"; your final answers word for word under "From the user" |
| `seeds/`, `challengers/`, `angle-checks/`, `loopbacks/`, `research/` | Every approach, critic, loopback, and web-research answer, written once |
| `champion.md`, `champions/vN.md` | The current champion (with every merged note worked in) and every former one |
| `merges/round-NN-before.md`, `merges/round-NN.md` | The champion before and after each round's merge |
| `notes.md`, `deviations.md`, `decisions.md`, `rejected.md` | Append-only logs with ids (`N-`, `D-`, `V-`, `J-`, `X-`) |
| `spec.md`, `review.md`, `report.md` | The result, the fresh review and the final report |
| `passes/pass-N/` | The spec, review and report of each earlier finishing pass, when a follow-up reopened a finished run |
| `calls/` | The exact prompt, raw answer, streamed thinking (`.thinking.md`) and backend command of every attempt |
| `context/` | Copies of `--context` files, shaped like the idea; each raw copy stays as `<file>.original` |
| `idea.original.md` | The idea exactly as you gave it |
| `state.json` | Progress, settings and counters, saved after every call |

A note is active until an entry in `rejected.md` names it (`[note N-012] ...`). The spec cites every note it uses by id.

## Choices the build spec left open

- Defaults follow the spec: 3 plain and 2 lensed seeds, 3 judge votes, 3 critics per angle check with at most 3 checks, one model unless you pass `--judge-model` or `--review-model`, a pause after the intent step and `--call-timeout 45m`. The challenge rounds are wider than the spec's two seeds and add a merge step (see above). Personalities and the loopback go beyond the spec (see above).
- `--max-calls` counts each distinct call once, including the thinking probes. Retries of a call do not count again.
- A failed call is retried twice with longer waits (15 s, then 60 s). On a rate limit the retry also waits out the provider's `retry-after` window (or the "Resets in 32m41s" a quota notice gives), and `--parallel` halves for the rest of the run. A quota notice sent back as the model's answer counts as a rate limit, not a format miss, so it never triggers a format retry. A format miss gets one format retry inside each attempt, so a call that keeps missing the format makes at most six requests before it fails. Every prompt ends by naming its headings again after the source material, so a long context cannot bury the format.
- Thinking and answer share the model's output token limit. An attempt that spends all of it before it finishes its answer (omp `stopReason length`) is recorded with `outputLimit: true`, and its retry thinks one level lower (`max`, then `xhigh`, then `high`); this holds across a resume. The cut-off thinking itself is never sent back: Anthropic refuses prompts that replay a model's reasoning (`Refusal (reasoning_extraction)`).
- List sections (parts, build steps, additions, disputes, findings) accept indented sub-bullets; they join the item above.
- Stage 4 ties: the tied approach with more first places goes first, then the lower seed number; each other tied approach must beat it in a blind vote.
- The compress step must cite every accepted deviation by id under "Where this differs", and every note by id or drop it with a reason. A missing id counts as a format miss.

## Development

```sh
bun install
bun test
bunx tsc --noEmit
bun run build        # dist/cli.js, the Node bundle that npm and npx run
```

The tests use fake models and cost nothing. Every backend runs the full fake run through its real command builder against a stand-in CLI (or HTTP server), and every adapter is checked by running the CLI commands it tells the agent to run. `BRUTEFORCE_SPEC_FAKE_MODEL=<folder>` makes the CLI answer every call from files in that folder (`<call-id>.<attempt>.md`, `<call-id>.md` or `<kind>.md`, with an optional `.json` sidecar for `exitCode`, `stderr` or `delayMs`, and an optional `.thinking.md` sibling streamed as thinking). The answer streams in pieces spread across `delayMs`, so a fake run shows live output in the dashboard. `BRUTEFORCE_SPEC_RETRY_DELAY_MS` shortens retry waits.

The dashboard's web app lives in `src/dashboard/app` (React and Tailwind). `bun run build` bundles it into `dist/dashboard`, which the Node build serves; `bun src/cli.ts dashboard` builds it in memory at start, so a checkout needs no build step. `bun run verify:dashboard [folder]` starts fake runs (completed, waiting for answers, running), screenshots every page in light and dark at 1440 and 768 px wide plus reduced motion, and fails on any request that leaves 127.0.0.1, fonts that did not load, or console errors. It uses the Chromium that `playwright-core` expects (`npx playwright-core install chromium`).
