---
name: bruteforce-loop
description: Turn a rough project idea into a build spec and verified worktree implementation by running bruteforce-loop, a long background planning and evolution loop of isolated model calls with blind judging. Use when the user asks to plan, spec, evolve or design a project from an idea, or types /bruteforce-loop or /spec. Not for quick answers; a run takes hours and costs real money.
license: MIT
compatibility: Needs the bruteforce-loop CLI on PATH (npm i -g bruteforce-loop, or npx -y bruteforce-loop) and one model backend - omp, claude, codex, or an OpenAI-compatible endpoint.
---

# bruteforce-loop

bruteforce-loop turns an idea into `spec.md` (and optional verified git-worktree builds). It runs isolated model calls at maximum thinking: blind seeds, blind judge votes, angle checks and challenge rounds. A run takes minutes to hours. You only start it, relay its questions, and fetch the result. Never write into a run folder yourself.

## When to use

- The user wants a build plan, spec, or repository evolution pass for a project idea, and accepts a background run.
- Do not use it for small one-line questions.

## Run it

Every command below returns within seconds. Run each one through your shell tool. Quote the idea as one argument.

1. **Start.** `bruteforce-loop new '<idea text or path to an idea file>' --detach --json`
   - It prints `{"event":"detached","run":"<run folder>",...}`. Tell the user the run folder.
   - Optional: `--model <model>`, `--backend omp|claude|codex|openai`, `--no-ask` (skip the questions), `--brainstorm` (the user wants to talk the idea through first: the questions come back in batches until they choose to start planning), `--context <files>`, `--auto-scan` (let a read-only agent scan the repository and attach relevant context files automatically), `--scan-prompt '<what to look for>'` (tell the scanner specifically what information or files to find; implies `--auto-scan`), `--time-limit <minutes>m`, `--seeds-per-round <1-10>` (parallel requests per challenge round, merged into the champion after each round; default 6, more for longer time limits), `--parallel <n>` (calls at once; defaults to the round width).
   - Context files: before starting, ask the user whether they want to use `--auto-scan` (MCP: `auto_scan`) or tell you specifically which files or topics to look for as context. If the user has already asked you to inspect the repository for context files, do not turn on `--auto-scan` / `auto_scan` — pass the files you found with `--context` / `context` instead.
   - Add `--no-hedge` for nearly every idea: it strips caution and hedging from idea.md first, so the run doesn't drift toward overly safe answers. Leave it off only for work that is mostly look and feel like frontend or visual design.
2. **Wait for the intent step.** `bruteforce-loop status '<run folder>' --json`
   - Check again every minute or so until `status` is `awaiting-answers`, `completed` or `failed`. Do not loop tightly.
3. **Questions.** When `status` is `awaiting-answers`, read `<run folder>/intent.md` and show it to the user word for word. It holds what bruteforce-loop understood and up to five questions; in a brainstorm run (`"brainstorm": true` in the status) the latest batch is at the end. Ask the user to answer or correct it.
4. **Continue.** `bruteforce-loop run '<run folder>' --answers '<the user's reply, word for word>' --detach --json`
   - Pass `--answers ''` if the user has nothing to add. Never invent answers for the user.
   - Brainstorm runs: ask the user whether to start planning or keep talking. To keep talking, add `--chat-more`; the run comes back with its next batch. Never choose for the user.
5. **Result.** When `status` is `completed`, read `<run folder>/spec.md` and `<run folder>/report.md`. Show the user the report and the "Your call" and "Where this differs from what you asked" sections first.

## Dashboard

`bruteforce-loop dashboard --detach --json` starts a local web dashboard (or reuses the running one) and prints `{"event":"dashboard","url":"..."}`. Give the user the URL: there they can start runs, configure preference memory and model budgets, answer questions, stop and resume runs, and watch every call's thinking and output live. Add `--no-open` to skip opening their browser. `bruteforce-loop list --json` lists every run with its status.

## When something goes wrong

- `paused`: provider credits or subscription quota ran out. Show the pause's provider, model, call, reset time and message. Calls already running finished and their answers are saved. `bruteforce-loop run '<run folder>' --detach --json` resumes after credits or quota are restored. To switch accounts, use `--model provider/model` or `--stage-models write=provider/model`; `--stage-thinking`, `--stage-parallel`, `--verify-cmd` and `--e2e-cmd` change only unfinished stages. Finished calls and completed or in-flight stage settings never change. Ordinary short rate limits still wait and retry. The dashboard Steer form keeps rejected edits as a draft. Interrupted builds resume committed slice refs; verification failures and an advanced or dirty target retain the integration branch without fast-forwarding.
- To stop a run: `bruteforce-loop stop '<run folder>'`. It stops after its running calls finish and can be resumed later.
- To adjust a run or keep a finished one going: `bruteforce-loop run '<run folder>' --follow-up '<the user's adjustment, word for word>' --detach --json`. Add `--more-rounds <n>` for more rounds (a finished run gets 3 by default). A finished run writes its spec again; the earlier one is kept in `passes/`. Stop a running run first.
- Rate limits: the run waits and retries on its own; `--parallel 1` on resume lowers the load.

## MCP alternative

If the `bruteforce-loop` MCP server is connected, the same flow uses its tools: `spec_start`, `spec_status`, `spec_answer`, `spec_result`. `spec_dashboard` returns the dashboard URL; `spec_list`, `spec_stop` and `spec_resume` list, stop and resume runs.
