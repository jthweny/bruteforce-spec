# Dashboard fake run

From the repository root, start the dashboard with the fixture model and a separate run directory:

```sh
BRUTEFORCE_SPEC_FAKE_MODEL=src/dashboard/app/dev/fake-model \
BRUTEFORCE_SPEC_RETRY_DELAY_MS=0 \
bun src/cli.ts dashboard --out "$(mktemp -d)"
```

Choose **New spec** and enter `Build a local Markdown reader`. Keep the default five seeds and three judges. Leave the question pause on. Answer any two questions, check **Preview**, and send. The fixture does not call a provider.

- The intent and seed files stream thinking and answers. Seed 3 fails once; seed 4 retries after an invalid answer. The default omp model probe steps down from max.
- Five distinct approaches use the default three lenses. The judges return different blind rankings. Their order and any tie depend on the run's shuffled labels.
- The critics read the champion from three lenses. Round 1 adds two notes from its first request and one from its second. The merge cites those notes. Subsequent rounds are quiet.
- The coverage check identifies one missing build step and calls Patch. The resulting Spec, Review, and Report appear in the document reader.
- To watch an earlier pass while rounds reopen, open **Keep going** with the default three rounds and leave the follow-up blank. Open **Spec** while those rounds run, then compare the new pass against pass 1.

The automated contract test runs the same fixture with delays set to zero. The opt-in archive test accepts `BRUTEFORCE_SPEC_PARSE_RUNS=<directory>`.
