# Dashboard fake run

From the repository root, start the dashboard with the fixture model and a separate run directory:

```sh
BRUTEFORCE_SPEC_FAKE_MODEL=src/dashboard/app/dev/fake-model \
BRUTEFORCE_SPEC_RETRY_DELAY_MS=0 \
bun src/cli.ts dashboard --out "$(mktemp -d)"
```

Choose **New spec** and enter `Build a local Markdown reader`. Keep the default five seeds and three judges. Leave the intent pause on with **Brainstorm** picked. Answer any two questions and press **Chat more about this**; the second round (`brainstorm.md`) plays back the idea, lays out two approaches and offers option chips. Pick an option and press **Start planning**. The fixture does not call a provider.

- The intent and seed files stream thinking and answers. Seed 3 fails once; seed 4 retries after an invalid answer. The default omp model probe steps down from max.
- Five distinct approaches use the default three lenses. The judges return different blind rankings. Their order and any tie depend on the run's shuffled labels.
- The critics read the champion from three lenses. Round 1 adds two notes from its first request and one from its second. The merge cites those notes. Subsequent rounds are quiet.
- The coverage check identifies one missing build step and calls Patch. The resulting Spec, Review, and Report appear in the document reader.
- To watch an earlier pass while rounds reopen, open **Keep going** with the default three rounds and leave the follow-up blank. Open **Spec** while those rounds run, then compare the new pass against pass 1.
- To watch a research run, pick **Research only** instead. The seeds write research briefs (`research-seed.md`), every research layer answers from `web-research.md`, the judges rate the findings (`research-judge.md`), and `research-report.md` appears under **Report**. On the next **New spec**, tick that run under **Use research** to attach its report as a context file.

The automated contract test runs the same fixture with delays set to zero, once as a spec run and once as a research run. The opt-in archive test accepts `BRUTEFORCE_SPEC_PARSE_RUNS=<directory>`.
