---
name: bruteforce-spec
description: Turn a rough project idea into a build spec by running bruteforce-spec, a long background planning run of many isolated model calls with blind judging. Use when the user asks to plan, spec or design a project from an idea, or types /bruteforce-spec or /spec. Not for quick answers; a run takes hours and costs real money.
license: MIT
compatibility: Needs the bruteforce-spec CLI on PATH (npm i -g bruteforce-spec, or npx -y bruteforce-spec) and one model backend - omp, claude, codex, or an OpenAI-compatible endpoint.
---

# bruteforce-spec

bruteforce-spec turns an idea into `spec.md`. It runs 20 to 80 fresh model calls at maximum thinking: blind seeds, blind judge votes, angle checks and challenge rounds. A run takes one to several hours. You only start it, relay its questions, and fetch the result. Never write into a run folder yourself.

## When to use

- The user wants a build plan or spec for a project idea, and accepts a long run.
- Do not use it for small questions or for code changes.

## Run it

Every command below returns within seconds. Run each one through your shell tool. Quote the idea as one argument.

1. **Start.** `bruteforce-spec new '<idea text or path to an idea file>' --detach --json`
   - It prints `{"event":"detached","run":"<run folder>",...}`. Tell the user the run folder.
   - Optional: `--model <model>`, `--backend omp|claude|codex|openai`, `--no-ask` (skip the questions), `--context <files>`, `--auto-scan` (let a read-only agent scan the repository and attach relevant context files automatically), `--scan-prompt '<what to look for>'` (tell the scanner specifically what information or files to find; implies `--auto-scan`), `--time-limit <minutes>m`, `--seeds-per-round <1-10>` (parallel requests per challenge round, merged into the champion after each round; default 6, more for longer time limits), `--parallel <n>` (calls at once; defaults to the round width).
   - Context files: before starting, ask the user whether they want to use `--auto-scan` (MCP: `auto_scan`) or tell you specifically which files or topics to look for as context. If the user has already asked you to inspect the repository for context files, do not turn on `--auto-scan` / `auto_scan` — pass the files you found with `--context` / `context` instead.
   - Add `--no-hedge` for nearly every idea: it strips caution and hedging from idea.md first, so the run doesn't drift toward overly safe answers. Leave it off only for work that is mostly look and feel like frontend or visual design.
2. **Wait for the intent step.** `bruteforce-spec status '<run folder>' --json`
   - Check again every minute or so until `status` is `awaiting-answers`, `completed` or `failed`. Do not loop tightly.
3. **Questions.** When `status` is `awaiting-answers`, read `<run folder>/intent.md` and show it to the user word for word. It holds what bruteforce-spec understood and up to five questions. Ask the user to answer or correct it.
4. **Continue.** `bruteforce-spec run '<run folder>' --answers '<the user's reply, word for word>' --detach --json`
   - Pass `--answers ''` if the user has nothing to add. Never invent answers for the user.
5. **Result.** When `status` is `completed`, read `<run folder>/spec.md` and `<run folder>/report.md`. Show the user the report and the "Your call" and "Where this differs from what you asked" sections first.

## Dashboard

`bruteforce-spec dashboard --detach --json` starts a local web dashboard (or reuses the running one) and prints `{"event":"dashboard","url":"..."}`. Give the user the URL: there they can start runs, answer the questions, stop and resume runs, and watch every call's thinking and output live. Add `--no-open` to skip opening their browser. `bruteforce-spec list --json` lists every run with its status.

## When something goes wrong

- `failed`: show the `error` field. After the cause is fixed (login, rate limit, network), `bruteforce-spec run '<run folder>' --detach --json` resumes. Finished calls are never repeated.
- To stop a run: `bruteforce-spec stop '<run folder>'`. It stops after its running calls finish and can be resumed later.
- To adjust a run or keep a finished one going: `bruteforce-spec run '<run folder>' --follow-up '<the user's adjustment, word for word>' --detach --json`. Add `--more-rounds <n>` for more rounds (a finished run gets 3 by default). A finished run writes its spec again; the earlier one is kept in `passes/`. Stop a running run first.
- Rate limits: the run waits and retries on its own; `--parallel 1` on resume lowers the load.

## MCP alternative

If the `bruteforce-spec` MCP server is connected, the same flow uses its tools: `spec_start`, `spec_status`, `spec_answer`, `spec_result`. `spec_dashboard` returns the dashboard URL; `spec_list`, `spec_stop` and `spec_resume` list, stop and resume runs.
