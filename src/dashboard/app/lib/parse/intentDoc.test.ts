import { describe, expect, test } from "bun:test";
import { isNoAnswer, parseIntent } from "./intentDoc.ts";

const BASE = `## What you asked for
A reader for local Markdown files.
## What I think you are really after
Find sections fast.
## Must keep
Files stay local.
## Assumptions
None
## Done means
Open a file and jump to a section.
## Questions
1. Who opens it first?
- Why I'm asking: a team needs accounts.
- Options: Just me | My team
- My pick: Just me, because it is a personal tool.
2. Why now?`;

describe("intent.md brainstorm rounds", () => {
  test("detail lines stay with their question even when the model does not indent them", () => {
    const intent = parseIntent(BASE);
    expect(intent.rounds).toHaveLength(1);
    expect(intent.questions.map(question => question.text)).toEqual(["Who opens it first?", "Why now?"]);
    expect(intent.questions[0]).toMatchObject({ explanation: "Why I'm asking: a team needs accounts.", options: ["Just me", "My team"], pick: "Just me, because it is a personal tool." });
    expect(intent.questions[1]).toMatchObject({ explanation: "", options: [], pick: undefined });
  });

  test("a later round with nothing left to ask, its replies, and follow-ups stay apart", () => {
    const text = `${BASE}

## From the user, brainstorm 1

No answers given; keep going.

## Brainstorm round 2

### Playback
You want a personal reader.
### Calls I made
None
### Approaches
None
### Questions
None. Ready to plan.

## From the user

No answers given.

## From the user, follow-up 1

Add dark mode.`;
    const intent = parseIntent(text);
    expect(intent.rounds.map(round => round.n)).toEqual([1, 2]);
    expect(intent.questionsNone).toBe(true);
    expect(intent.hasQuestions).toBe(false);
    expect(intent.rounds[1]?.discussion).toContain("### Playback");
    expect(intent.rounds.map(round => round.reply)).toEqual(["No answers given; keep going.", "No answers given."]);
    expect(intent.rounds.every(round => round.reply !== undefined && isNoAnswer(round.reply))).toBe(true);
    expect(intent.followUps).toEqual([{ n: 1, text: "Add dark mode." }]);
  });
});
