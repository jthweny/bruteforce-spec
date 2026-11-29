import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RANKINGS = [[1, 2, 4, 3, 5], [3, 1, 2, 5, 4], [2, 3, 1, 4, 5]];
const LABELS = "ABCDE";

/** FileModel can't see the prompt. Match the CLI's seeded shuffle to make the test independent of date and run id. */
const random = (seed: string): (() => number) => {
  let state = 2166136261;
  for (let index = 0; index < seed.length; index++) state = Math.imul(state ^ seed.charCodeAt(index), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

export const prepareCrowningFixture = async (directory: string, id: string): Promise<void> => {
  const seen = new Set<string>();
  for (const [index, ranks] of RANKINGS.entries()) {
    const judge = index + 1;
    const rng = random(`${id}:judge-${judge}`);
    let order = [1, 2, 3, 4, 5];
    for (let tries = 0; tries < 20; tries++) {
      order = [1, 2, 3, 4, 5];
      for (let at = order.length - 1; at >= 1; at--) {
        const other = Math.floor(rng() * (at + 1));
        const currentSeed = order[at];
        const otherSeed = order[other];
        if (currentSeed !== undefined && otherSeed !== undefined) [order[at], order[other]] = [otherSeed, currentSeed];
      }
      if (!seen.has(order.join())) break;
    }
    seen.add(order.join());
    const ranking = ranks.map(seed => LABELS[order.indexOf(seed)]);
    const reasons = ranking.map(label => `${label}: It presents a usable local reading workflow.`).join("\n");
    await writeFile(join(directory, `judge-${judge}.md`), `## Reasons\n\n${reasons}\n\n## Parts worth keeping\n\nNone\n\n## Verdict\n\n${JSON.stringify({ ranking })}\n`);
  }
  const vote = await readFile(join(directory, "vote.md"), "utf8");
  const flip = random(`${id}:r02-s1-vote`)() < 0.5;
  for (let judge = 0; judge < 3; judge++) {
    const challenger = (judge % 2 === 0) !== flip ? "B" : "A";
    const answer = vote.replace('"winner":"none"', `"winner":"${challenger}"`);
    await writeFile(join(directory, `r02-s1-vote-j${judge + 1}.md`), answer);
  }
  const challenger = await readFile(join(directory, "crowning/r02-s1.md"), "utf8");
  await writeFile(join(directory, "r02-s1.md"), challenger);
  await writeFile(join(directory, "sort-v2.md"), '## Verdict\n\n{"notes":[{"id":"N-001","status":"keep"},{"id":"N-002","status":"keep"},{"id":"N-003","status":"old","reason":"The note describes a removed action."}]}\n');
  for (const file of ["compress.md", "patch.md", "merge.md"]) {
    const original = await readFile(join(directory, file), "utf8");
    const revised = original.replace(/,? and show the file path \(N-003\)/, "").replace(/, keep paragraphs selectable/, " and keep paragraphs selectable").replace(/, leave text selectable/, " and leave text selectable");
    // Round 1 keeps all three citations. The second merge and finishing pass omit the rejected note.
    await writeFile(join(directory, file === "merge.md" ? "r02-merge.md" : file), revised);
  }
  const coverage = await readFile(join(directory, "coverage.md"), "utf8");
  await writeFile(join(directory, "coverage.md"), coverage.replace(/\{"ref": "N-003", "status": "in"\}, /, ""));
};
