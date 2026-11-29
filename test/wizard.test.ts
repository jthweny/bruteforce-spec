import { describe, expect, test } from "bun:test";
import { shellQuote, wizardArgs, wizardOptions, type WizardAnswers } from "../src/wizard.ts";

const answers = (overrides: Partial<WizardAnswers> = {}): WizardAnswers => ({ idea: { kind: "text", text: "a todo app" }, context: [], ask: true, settings: {}, ...overrides });

describe("wizard args", () => {
  test("minutes become --time-limit <n>m and the idea comes last", () => {
    expect(wizardArgs(answers({ minutes: 90, backend: "claude", model: "opus" }))).toEqual(["--backend", "claude", "--model", "opus", "--time-limit", "90m", "a todo app"]);
  });

  test("declining the pause adds --no-ask; extra settings follow", () => {
    expect(wizardArgs(answers({ ask: false, settings: { "max-calls": "120", "no-search": true } }))).toEqual(["--no-ask", "--max-calls", "120", "--no-search", "a todo app"]);
  });

  test("context files join into one comma list; an idea file is passed by path", () => {
    const args = wizardArgs(answers({ idea: { kind: "file", path: "idea.md" }, context: ["a.md", "docs/b.md"] }));
    expect(args).toEqual(["--context", "a.md,docs/b.md", "idea.md"]);
    expect(wizardOptions(answers({ context: ["a.md", "b.md"] })).context).toEqual(["a.md", "b.md"]);
  });

  test("an idea that looks like a flag goes after --", () => {
    expect(wizardArgs(answers({ idea: { kind: "text", text: "--fast mode for the app" } })).slice(-2)).toEqual(["--", "--fast mode for the app"]);
  });

  test("no answers beyond the idea give just the idea", () => {
    expect(wizardArgs(answers())).toEqual(["a todo app"]);
  });
});

describe("shellQuote", () => {
  test("plain words stay bare", () => {
    expect(shellQuote("--time-limit")).toBe("--time-limit");
    expect(shellQuote("docs/a.md,b.md")).toBe("docs/a.md,b.md");
  });

  test("spaces, quotes and empty strings are quoted", () => {
    expect(shellQuote("a todo app")).toBe("'a todo app'");
    expect(shellQuote("it's \"done\"")).toBe(`'it'\\''s "done"'`);
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("$HOME")).toBe("'$HOME'");
  });
});
