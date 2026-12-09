---
name: spec
description: Turn an idea into a build spec with bruteforce-loop (a long background run)
---
Start a bruteforce-loop run for the idea I typed after /spec.

1. Run `bruteforce-loop new '<idea>' --detach --json` in the terminal. Put the idea in single quotes as one argument; pass any `--model`, `--backend`, `--no-ask` or `--brainstorm` flags I gave after it. It returns at once and prints the run folder.
2. Tell me the run folder. The run continues in the background for a long time.
3. Check `bruteforce-loop status '<run folder>' --json` about once a minute. When `status` is `awaiting-answers`, show me `<run folder>/intent.md` word for word and wait for my reply. If the status has `"brainstorm": true`, also ask whether I want to start planning or keep talking it through.
4. Continue with `bruteforce-loop run '<run folder>' --answers '<my reply, word for word>' --detach --json`. If I want to keep talking, add `--chat-more`: the run comes back with its next batch of questions.
5. When `status` is `completed`, show me `<run folder>/report.md` and the top sections of `<run folder>/spec.md`. On `failed`, show the error.
