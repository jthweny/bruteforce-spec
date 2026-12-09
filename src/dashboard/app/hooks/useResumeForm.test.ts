import { describe, expect, test } from "bun:test";
import type { RunDetailView } from "../lib/schema.ts";
import { scopeSettings } from "./useResumeForm.ts";

type ResumeView = RunDetailView["resume"];

const makePlan = (upcoming: NonNullable<ResumeView>["upcoming"], values: Record<string, string> = {}): ResumeView => ({
  upcoming,
  values,
  locked: {},
});

describe("useResumeForm scopeSettings", () => {
  test("prunes non-limit settings whose owning stages are no longer upcoming", () => {
    const plan = makePlan(["write", "build"], {
      "seed-models": "old-seed",
      "finish-model": "old-finish",
      "verify-cmd": "bun test",
      parallel: "4",
    });

    const { settings } = scopeSettings(
      {
        settings: {
          "seed-models": "new-seed",
          "judge-model": "new-judge",
          "review-model": "new-review",
          "loopback-top": "40",
          "web-research-calls": "3",
          "web-research-min": "10",
          "no-search": "true",
          "max-angle-checks": "2",
          "no-review": "true",
          "auto-approve": "small",
          "max-approve": "5",
          "finish-model": "new-finish",
          "verify-cmd": "bun test --bail",
          "build-agents": "3",
          model: "new-default",
          parallel: "6",
          "unknown-legacy-flag": "abc",
        },
        cleared: ["seed-models", "e2e-cmd"],
      },
      plan,
    );

    expect(settings).toEqual({
      "finish-model": "new-finish",
      "verify-cmd": "bun test --bail",
      "build-agents": "3",
      model: "new-default",
      parallel: "6",
    });
  });

  test("prunes cleared entries once their owning stages finish and keeps active clears that differ from plan values", () => {
    const afterBuild = makePlan(["review"], {
      "verify-cmd": "bun test",
      "e2e-cmd": "bun run e2e",
      "review-model": "opus",
    });

    expect(
      scopeSettings(
        {
          settings: {},
          cleared: ["verify-cmd", "e2e-cmd", "review-model"],
        },
        afterBuild,
      ).settings,
    ).toEqual({
      "review-model": "",
    });

    // Clearing a setting that is already empty/unset on the plan is a no-op and dropped.
    const beforeBuild = makePlan(["build"], { "verify-cmd": "bun test" });
    expect(
      scopeSettings(
        {
          settings: {},
          cleared: ["verify-cmd", "e2e-cmd"],
        },
        beforeBuild,
      ).settings,
    ).toEqual({
      "verify-cmd": "",
    });
  });

  test("drops unchanged settings that match plan.values and keeps limit changes even when no stages remain", () => {
    const donePlan = makePlan([], {
      model: "opus",
      parallel: "4",
      "max-rounds": "3",
    });

    const { settings } = scopeSettings(
      {
        settings: {
          model: "sonnet",
          thinking: "high",
          parallel: "4",
          "max-rounds": "6",
          "max-calls": "80",
        },
      },
      donePlan,
    );

    expect(settings).toEqual({
      "max-rounds": "6",
      "max-calls": "80",
    });
  });

  test("drops stage-owned settings equal to plan.values while keeping genuine edits", () => {
    const plan = makePlan(["propose", "judges"], {
      "judge-model": "opus",
      "finish-model": "sonnet",
    });

    const { settings } = scopeSettings(
      {
        settings: {
          "judge-model": "opus",
          "finish-model": "gpt-5",
          "auto-approve": "small",
        },
      },
      plan,
    );

    expect(settings).toEqual({
      "finish-model": "gpt-5",
      "auto-approve": "small",
    });
  });
});
