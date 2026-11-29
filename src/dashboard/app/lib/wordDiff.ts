/**
 * Word marks for a line diff: pair each removed line with the added line it became, then mark the
 * tokens that changed between them. Lines over 2,000 characters are never paired.
 */

export const WORD_DIFF_MAX_CHARS = 2_000;
export const PAIR_MIN_SHARED = 0.4;

export type WordSpan = { text: string; changed: boolean };

/** Shared words over the longer line's word count, counting repeats. */
const sharedRatio = (a: string, b: string): number => {
  const left = a.split(/\s+/).filter(Boolean);
  const right = b.split(/\s+/).filter(Boolean);
  const longest = Math.max(left.length, right.length);
  if (longest === 0) return 0;
  const counts = new Map<string, number>();
  for (const word of left) counts.set(word, (counts.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of right) {
    const count = counts.get(word) ?? 0;
    if (count === 0) continue;
    counts.set(word, count - 1);
    shared++;
  }
  return shared / longest;
};

/** Pairs, in order, removed and added lines sharing at least 40% of their words: [delIndex, addIndex][]. */
export const pairLines = (dels: readonly string[], adds: readonly string[]): Array<[number, number]> => {
  const pairs: Array<[number, number]> = [];
  let next = 0;
  dels.forEach((del, delIndex) => {
    if (del.length > WORD_DIFF_MAX_CHARS) return;
    for (let addIndex = next; addIndex < adds.length; addIndex++) {
      const add = adds[addIndex]!;
      if (add.length > WORD_DIFF_MAX_CHARS || sharedRatio(del, add) < PAIR_MIN_SHARED) continue;
      pairs.push([delIndex, addIndex]);
      next = addIndex + 1;
      return;
    }
  });
  return pairs;
};

const tokens = (line: string): string[] => line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];

/** Marks the tokens of `before` and `after` outside their longest common token sequence. */
export const markWords = (before: string, after: string): { before: WordSpan[]; after: WordSpan[] } => {
  if (before.length > WORD_DIFF_MAX_CHARS || after.length > WORD_DIFF_MAX_CHARS) {
    return { before: [{ text: before, changed: false }], after: [{ text: after, changed: false }] };
  }
  const a = tokens(before);
  const b = tokens(after);
  const width = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const left: WordSpan[] = [];
  const right: WordSpan[] = [];
  const add = (spans: WordSpan[], text: string, changed: boolean) => {
    const last = spans[spans.length - 1];
    if (last && last.changed === changed) last.text += text;
    else spans.push({ text, changed });
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      add(left, a[i++]!, false);
      add(right, b[j++]!, false);
    } else if (j < b.length && (i === a.length || lcs[i * width + j + 1]! >= lcs[(i + 1) * width + j]!)) {
      add(right, b[j++]!, true);
    } else {
      add(left, a[i++]!, true);
    }
  }
  return { before: left, after: right };
};
