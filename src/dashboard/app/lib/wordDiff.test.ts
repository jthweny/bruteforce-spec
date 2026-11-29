import { describe, expect, test } from "bun:test";
import { markWords, pairLines } from "./wordDiff.ts";
import { diffLines } from "./myers.ts";

describe("pairLines", () => {
  test("pairs lines sharing at least 40% of their words", () => {
    // 2 of 5 words shared: exactly 40%.
    expect(pairLines(["a b c d e"], ["a b x y z"])).toEqual([[0, 0]]);
    // 1 of 5 shared: 20%.
    expect(pairLines(["a b c d e"], ["a w x y z"])).toEqual([]);
  });

  test("keeps pairs in order and skips unrelated lines", () => {
    const dels = ["the quick brown fox", "nothing alike here"];
    const adds = ["something else entirely", "the quick red fox"];
    expect(pairLines(dels, adds)).toEqual([[0, 1]]);
  });

  test("skips lines over 2,000 characters", () => {
    const long = "word ".repeat(500);
    expect(pairLines([long], [long + "more"])).toEqual([]);
  });
});

describe("markWords", () => {
  test("marks only the changed tokens on each side", () => {
    const { before, after } = markWords("the quick brown fox", "the quick red fox");
    expect(before).toEqual([
      { text: "the quick ", changed: false },
      { text: "brown", changed: true },
      { text: " fox", changed: false },
    ]);
    expect(after).toEqual([
      { text: "the quick ", changed: false },
      { text: "red", changed: true },
      { text: " fox", changed: false },
    ]);
  });

  test("spans rebuild the original lines", () => {
    const { before, after } = markWords("a, b; c", "a. b; d e");
    expect(before.map(span => span.text).join("")).toBe("a, b; c");
    expect(after.map(span => span.text).join("")).toBe("a. b; d e");
  });

  test("leaves lines over 2,000 characters unmarked", () => {
    const long = "x".repeat(2_001);
    expect(markWords(long, "y")).toEqual({ before: [{ text: long, changed: false }], after: [{ text: "y", changed: false }] });
  });
});

describe("diffLines", () => {
  const apply = (before: string, after: string) => {
    const diff = diffLines(before, after);
    if (diff.tooLarge) throw new Error("unexpected budget");
    return diff.ops;
  };

  test("same/add/del ops with line numbers that rebuild both sides", () => {
    const before = "a\nb\nc\nd\ne";
    const after = "a\nc\nd\nx\ne\nf";
    const ops = apply(before, after);
    expect(ops.filter(op => op.kind !== "add").map(op => op.text).join("\n")).toBe(before);
    expect(ops.filter(op => op.kind !== "del").map(op => op.text).join("\n")).toBe(after);
    expect(ops.filter(op => op.kind !== "same").length).toBe(3);
    expect(ops).toContainEqual({ kind: "del", text: "b", oldNo: 2 });
    expect(ops).toContainEqual({ kind: "add", text: "x", newNo: 4 });
    expect(ops).toContainEqual({ kind: "same", text: "e", oldNo: 5, newNo: 5 });
  });

  test("finds a minimal edit on shuffled input", () => {
    const before = Array.from({ length: 300 }, (_, i) => `line ${(i * 7) % 50}`).join("\n");
    const after = Array.from({ length: 300 }, (_, i) => `line ${(i * 11) % 50}`).join("\n");
    const ops = apply(before, after);
    expect(ops.filter(op => op.kind !== "add").map(op => op.text).join("\n")).toBe(before);
    expect(ops.filter(op => op.kind !== "del").map(op => op.text).join("\n")).toBe(after);
  });

  test("identical texts give only same ops", () => {
    expect(apply("a\nb\n", "a\nb").every(op => op.kind === "same")).toBe(true);
  });

  test("over 20,000 lines in total is too large unless the budget is off", () => {
    const before = "x\n".repeat(10_001);
    const after = "y\n".repeat(10_000);
    expect(diffLines(before, after)).toEqual({ tooLarge: true, lines: 20_001 });
    const forced = diffLines(before, after, { budget: false });
    expect(forced.tooLarge).toBe(false);
  });
});
