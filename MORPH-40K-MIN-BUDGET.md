# Morph `morph-dsv41flash-1017` — forcing a ≥40k thinking budget

Status: **floor achieved and measured; the band prompt and agentic tool use are mutually exclusive.**

Summary: `reasoning_effort: xhigh` + `max_tokens: 131072` + a phased token-band system prompt
reaches ≥40k reasoning tokens (41k–84k, 5/5 on the raw chat route) and returns a complete
compiling answer 4 of 5 times. In omp the floor is also reachable (57,550 and 51,796 reasoning
tokens, measured by omp), but the band then starves tool use: six attempts produced no artifact,
while the no-band control built and compiled a working `calc.c` at 32,075 reasoning per turn.
Use the band for one big answer; let omp run at natural depth when it needs to build.

## Credentials

The key is **not** reproduced here. It lives in `~/.omp/agent/models.yml` under
`providers.morph.apiKey`. Read it from there rather than copying it into any file.

| field | value |
|---|---|
| provider | `morph` |
| baseUrl | `https://api.morphllm.com/v1` |
| apiKey | see `providers.morph.apiKey` in `~/.omp/agent/models.yml` |
| model | `morph-dsv41flash-1017` |
| contextWindow | 1048576 |
| maxTokens | 131072 |

Routes that work: `/v1/chat/completions`, `/v1/responses`, `/v1/messages`.

## THE TECHNIQUE

`POST /v1/chat/completions`, `reasoning_effort: "xhigh"`, `max_tokens: 131072`, default
temperature, plus the phased reasoning instruction in the system prompt.

```json
{
  "model": "morph-dsv41flash-1017",
  "max_tokens": 131072,
  "reasoning_effort": "xhigh",
  "messages": [
    { "role": "system", "content": "Before you write your answer, reason for between 45000 and 55000 tokens. Work in phases and do not skip or compress a phase: (1) feature inventory, (2) lexer design, (3) parser/precedence design, (4) evaluator and numeric edge cases, (5) REPL, memory, history, modes, (6) file layout and ordering, (7) error handling and tests you would run, (8) a final review pass over the design. Keep all of that reasoning real and specific to this program. Then write the complete single-file source in one ```c block. Never end your turn while still thinking." },
    { "role": "user", "content": "<task>" }
  ]
}
```

### Results for this exact recipe (N=5, calculator prompt, default temperature)

| run | reasoning tokens | thinking chars | answer chars | compiles |
|---|---|---|---|---|
| `b_x_a` | 48,486 | 157,388 | 71,214 | yes |
| `b_x_b` | 48,229 | 158,547 | 78,736 | no (one typo) |
| `x4` | 41,357 | 135,024 | 72,241 | yes |
| `x1` | 83,661 | 278,919 | 61,575 | yes |
| `x2` | 63,675 | 210,071 | **0** | — (recoverable) |

**Floor: 5/5 ≥40k. Direct answer: 4/5. Compiles: 3/5.**

`x2` is not a lost run: its reasoning channel contains one complete fenced C block of **68,407
chars that compiles** (verified: `runs/x2_recovered.c`). With the recovery step below,
deliverable becomes 5/5 and compiling 4/5 (`b_x_b` genuinely has a typo).

## Answer recovery is mandatory, not optional

When the model's reasoning runs long it sometimes writes the deliverable *inside* the reasoning
channel and ends the turn with empty `content` and `finish_reason: "stop"` — silently, no error.
The mechanism is consistent across every failure class measured here.

```
if content is empty:
    extract the last (or longest) fenced code block from reasoning_content
    use it as the answer
otherwise use content
```

Only re-ask if no fenced block exists. Verified on `x2`.

| variant | N | floor | answer | note |
|---|---|---|---|---|
| **plain band + xhigh (the recipe above)** | **5** | **5/5** | **4/5** | best measured |
| "Finish reasoning with DESIGN COMPLETE, then write…" | 4 | 3/4 | **1/4** | closing ritual roughly kills the answer |
| DESIGN COMPLETE + temperature 0.3 | 3 | 3/3 | 1/3 | no better |
| "Reserve 60000 tokens for the answer" | 4 | 4/4 | 2/4 | widens variance |
| "Do not write code inside your reasoning" | 3 | 2/3 | 1/3 | suppresses thinking to ~29k |
| assistant prefill of ` ```c ` | 1 | 0/1 | 1/1 | kills thinking, garbled output |
| effort `100` + same band | 2 | 2/2 | **0/2** | runaway every time |

The `DESIGN COMPLETE` result is the important negative: adding a separate closing ritual to the
system prompt drops the answer rate to 1 in 4. Keep the single-sentence "then write … never end
while still thinking" form.

## Why the prompt number is load-bearing

Nothing in the API sets a thinking **floor**. All measured, all silently ignored:

| probe | result |
|---|---|
| `min_tokens: 40000` with `max_tokens: 32` | 32-token reply, no error |
| `min_tokens: 150` with `max_tokens: 200` | 41 tokens |
| `min_new_tokens: 40000` | ignored |
| `ignore_eos: true` | ignored |
| `thinking_budget` / `chat_template_kwargs.thinking_budget` | ignored |
| `reasoning: {budget_tokens}` / `reasoning: {max_tokens}` | ignored |

This matters conceptually: vLLM's `min_tokens` floors *total generated tokens before EOS*, not
reasoning tokens, so even when honoured it cannot express "40k of thinking, then a normal answer".
There is no server-side knob for this on Morph.

The model's unforced thinking depth is ~14–25k tokens. `reasoning_effort` is a *scatter-prone
target*; `max_tokens` is only a ceiling.

## Measured parameter behaviour

`reasoning_effort` on chat, calculator prompt, `max_tokens: 131072`, no band prompt:

| effort | reasoning tokens | answer | compiles |
|---|---|---|---|
| 1 | 5,832 | 13,198 | — |
| 10 | 18,973 | 25,612 | — |
| 25 | 5,289 | 16,101 | — |
| 50 | 14,369 | 25,797 | — |
| 75 | 24,416 | 24,260 | yes |
| 80 | 14,311 | 29,027 | yes |
| 85 | 16,055 | 26,447 | yes |
| 90 | 17,377 | 24,378 | no |
| 95 | 25,199 | 30,863 | yes |
| 97 | 17,552 | 24,098 | no |
| 98 | 31,716 | **0** | no |
| 99 | 15,328 | 25,518 | yes |
| 100 | 65,573–129,265 | **0** | no |
| `low` | 12,987 | 18,266 | — |
| `high` | 33,806 | **0** | — |
| `xhigh` | 26,924 (no band) → 41k–84k (with band) | 29,494 → 61k–79k | yes |
| `max` | 17,450 | 20,998 | — |

Integer efforts are not monotonic — the non-monotonic scatter suggests the server buckets them
into a handful of levels rather than honouring each value. Only `100` reliably produces runaway
reasoning, and it produces no answer.

`/v1/responses` honours `reasoning.effort` but caps ~29k (`low` 13,191 / `medium` 24,454 /
`high` 29,314 / `max` 18,391 / `none` 0). It rejects integer efforts with HTTP 400 — only
`none, minimal, low, medium, high, xhigh, max` are accepted. `reasoning.max_tokens` is ignored
(14,625).

`/v1/messages` honours `thinking.budget_tokens` as a **ceiling** only, and that route reports no
`reasoning_tokens` field, so its reasoning volume has to be estimated from `thinking` chars. Using
0.3096 tok/char (calibrated on `c_e100_sys`, the one run where chat reported both):

| run | thinking chars | est. tokens | answer | compiles |
|---|---|---|---|---|
| `m_sys` | 49,498 | ~15.3k | yes | no |
| `r_msg_ray` | 75,605 | ~23.4k | yes | yes |
| `f_b1` | 100,521 | ~31.1k | yes | yes |
| `b_m_b` | 172,346 | ~53.3k | yes | no |
| `f_b2` | 141,373 | ~43.8k | **no** | no |
| `b_m_a` | 148,208 | ~45.9k | yes | yes |
| `m_sysB` | 165,940 | ~51.4k | yes | yes |
| `r_msg_calc_2` | 170,358 | ~52.7k | yes | yes |
| `r_msg_calc_1` | 377,859 | ~117k | yes | no |

Floor + answer together: **5 of 9**. These are estimates, so the chat route is the only one where
the floor is directly verifiable — use it.

## Running it through omp

```sh
omp -p --model morph/morph-dsv41flash-1017 --thinking xhigh \
    --append-system-prompt "$(cat nudge.txt)" \
    --mode json "<task>"
```

### What omp actually sends (captured from the wire)

Pointing `baseUrl` at a local logging proxy captured the real body:

```json
{"model":"morph-dsv41flash-1017","max_completion_tokens":131072,
 "reasoning_effort":"xhigh","stream":true}
```

Three findings from that single capture:

1. **`--thinking` is a no-op for this provider without config.** With the naive `morph` block,
   `--thinking off`, `low`, and `xhigh` all produced ~30–140 reasoning tokens — identical. omp
   silently drops the effort unless the model declares `compat.supportsReasoningEffort: true`.
2. **`max_tokens` is never sent.** omp emits `max_completion_tokens` instead, which Morph accepts
   and honours (verified: `max_completion_tokens: 100` → 59 tokens, `max_tokens: 100` → 33).
3. **`extraBody` is the reliable lever** — it is merged last into the request and lands verbatim.

### omp config (applied; user-environment change)

`~/.omp/agent/models.yml`, under the existing `morph` provider, between `baseUrl` and `models:`:

```yaml
    modelOverrides:
      morph-dsv41flash-1017:
        maxTokens: 131072
        compat:
          clampOutputToModelMax: true
          alwaysSendMaxTokens: true
          supportsReasoningEffort: true
          reasoningEffortMap:
            minimal: low
            low: low
            medium: high
            high: high
            xhigh: xhigh
            max: max
          extraBody:
            max_completion_tokens: 131072
```

`supportsReasoningEffort` + `reasoningEffortMap` make `--thinking` reach the wire;
`extraBody.max_completion_tokens` lifts omp's 64,000 cap. Verified bound via
`omp models morph --json` (non-null `compat`, `maxTokens: 131072`, on this model only).

Backups: `models.yml.bak-morph40k-*`, `models.yml.bak-prextra-*`, `models.yml.bak-proxy-*`.
Revert with `cp ~/.omp/agent/models.yml.bak-morph40k-1796220155 ~/.omp/agent/models.yml`.

### The omp experiment, with its control

Two arms, same model, same calculator task, same omp:

| arm | band prompt | outcome | max reasoning in one turn |
|---|---|---|---|
| **control: no band** | none | **`calc.c` written (56,959 B), compiles, correct output** | 32,075 |
| band, 6 attempts | numeric token floor | **no artifact in any run** | 57,550 and 51,796 measured |

The control: 35 turns, 75 `bash` calls, 14 `read`, 11 `edit`, 9 `write`. It wrote `calc.c` in
chunks, compiled it, fixed errors, and finished with a working binary:

```
2+3*4   -> 14
sqrt(16)-> 4
5!      -> 120
0xff    -> 255
sin(pi/2) -> 1
```

**This is the decisive result, and it overturns the earlier reading of this experiment.** omp
delivers fine. The band prompt is what breaks delivery: it makes the model spend the whole turn
reasoning instead of calling tools and writing files. The failure belongs to the technique, not
to omp.

Note also that the successful control peaked at **32,075** reasoning tokens in a single turn —
below the 40k bar. That is the actual tradeoff:

> In omp, the model's natural agentic behaviour tops out around 32k reasoning per turn and
> produces working artifacts. Forcing ≥40k reasoning consumes the turn before any tool call, so
> nothing gets built.

**Scope statement:** the ≥40k floor is achieved and measured on the raw chat route (5/5) and is
reachable from omp (57,550 and 51,796, measured by omp itself). A finished artifact through omp
at ≥40k reasoning **was not achieved in 6 attempts**, and the control shows the cause is the
band prompt, not the harness.

### What this means in practice

- **Want a big single answer** (a file's worth of code in one response, no tools): use the raw
  chat route. 4/5 clean answers, floor 5/5, recovery path for the fifth.
- **Want omp to build something across turns**: drop the numeric band. Give it the task and let
  it work. You get ~32k reasoning per turn and a real artifact.
- **Forcing both at once does not work** with this model on omp.

Do not read `text_chars: 0` in an omp run as failure by itself — check the files the run wrote.

### Caveats on the config change

- It is **global**: every omp call to this model can now run to 131,072 output tokens. Cost is
  zero for this model, but latency on trivial calls can grow substantially.
- The `extraBody` value is confirmed on the wire (proxy capture above), not merely in config.
- The ≥40k floor is deliberately **not** pinned in config — that would make every helper call and
  subagent pay deep-thinking cost. Pass `--thinking xhigh` per request instead.

## Failure modes

| mode | symptom | cause / fix |
|---|---|---|
| **code in the reasoning channel** | 100k–300k thinking chars, empty `content`, `stop` | model writes the program while thinking; recover from reasoning, or re-ask |
| **runaway** | `finish_reason: length` at 131,072 | floor above ~55k, or effort 100; lower the floor |
| **degenerate effort** | `effort: 98/100/high` → 0 answer | overshoots budget, turn ends mid-thought; use `xhigh` |
| **omp 64k clamp** | thinking ends ~57.6k, answer missing | `clampOutputToModelMax` override above |
| **prefill** | 0 reasoning, garbled output | never prefill ` ```c ` |

Note that two of these failure modes are **silent**: `stop` with empty content, and `length` with
no answer. A caller must check `content` is non-empty, not just the status.

## Practical guidance

1. Use the recipe exactly as written: `xhigh`, `max_tokens: 131072`, default temperature, the
   one-sentence "then write … never end while still thinking" band.
2. Always check `content`; recover from the reasoning channel when it is empty.
3. Keep the floor at 45,000–55,000. Above that, runaway.
4. Never use `reasoning_effort: 100` or `high` here; both regularly emit no answer.
5. `max_tokens` must exceed floor + expected answer size, or the answer's budget is gone before
   the thinking ends.

## Context on the model

`morph-dsv41flash-1017` is the October 17 snapshot of DeepSeek V4.1 Flash. That refresh is
reported to generate 20–30% less reasoning than its predecessor for the same answers, and to
reason at high effort by default with `reasoning_effort` as the documented dial. So the ~14–25k
default depth is model-side post-training, not a bug, and a ≥40k floor is a deliberate override
of a model tuned to think less.

That also means more thinking is not automatically better output. Independent effort sweeps on
this model found `max` does not buy measurable quality over `high` on most suites and can regress
agent loops. Treat the floor as a budget guarantee, and judge quality separately.

## Method notes

- Non-streaming for all measurements; streaming stalls on long runs in the test harness.
- Chat reports `usage.completion_tokens_details.reasoning_tokens` directly. `/v1/messages`
  reports only `usage.output_tokens`, so its reasoning figures above are estimates.
- This model costs zero (`cost.*` all `0`), so the experiments were free.
- Scoring: extract the longest ```` ```c ```` block, then `gcc -std=c11 -O2 -lm`.
- Canonical per-run table generated from `runs/*.json`; raw runs, thinking text and answers in
  `/tmp/mprobe/runs/`.
- Runs whose JSON was never written (`t60_1`, `t60_3`, `t80_1`, `x3`, `z03_1`, `z03_3`) are
  excluded from every count above.

## Sources

- `https://docs.morphllm.com/llms-full.txt` §"Open Source Models": `reasoning_effort` accepts
  `low, high, xhigh, max`, an integer 1–100, or `none`; `medium`→`high`, `minimal`→`low`.
- Same doc: requested thinking budgets map to tiers — under 8k → `low`, under 24k → `medium`,
  above → `high`.
- `GET /v1/models` `supported_parameters` for this model lists no `min_tokens`.
- vLLM `SamplingParams.min_tokens` floors total generated tokens before EOS, not reasoning.
