/**
 * Myers' O(ND) line diff in linear space (middle-snake divide and conquer), with a budget so a huge
 * pair of texts cannot freeze the page: more than 20,000 lines in total, or 150 ms of work, gives up.
 */

export const DIFF_MAX_LINES = 20_000;
export const DIFF_BUDGET_MS = 150;

/** One line of the diff; `oldNo`/`newNo` are 1-based and present on the sides the line exists in. */
export type DiffOp =
  | { kind: "same"; text: string; oldNo: number; newNo: number }
  | { kind: "del"; text: string; oldNo: number }
  | { kind: "add"; text: string; newNo: number };

export type LineDiff = { tooLarge: false; ops: DiffOp[] } | { tooLarge: true; lines: number };

export type DiffOptions = {
  /** False runs to the end however long it takes ("Compare anyway"). Default true. */
  budget?: boolean;
};

class OverBudget extends Error {}

/** Splits text into lines; a trailing newline does not make an extra empty line. */
export const splitLines = (text: string): string[] => {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

export const diffLines = (before: string, after: string, options: DiffOptions = {}): LineDiff => {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const total = oldLines.length + newLines.length;
  const budget = options.budget ?? true;
  if (budget && total > DIFF_MAX_LINES) return { tooLarge: true, lines: total };

  const ids = new Map<string, number>();
  const toIds = (lines: string[]) => Int32Array.from(lines, line => {
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    return id;
  });
  const deadline = budget ? performance.now() + DIFF_BUDGET_MS : Number.POSITIVE_INFINITY;
  const edits: Edit[] = [];
  try {
    new Differ(toIds(oldLines), toIds(newLines), deadline, edits).run(0, oldLines.length, 0, newLines.length);
  } catch (error) {
    if (error instanceof OverBudget) return { tooLarge: true, lines: total };
    throw error;
  }
  return { tooLarge: false, ops: toOps(edits, oldLines, newLines) };
};

/** "same" covers a[x..x+count) = b[y..y+count); "del" a[x..x+count); "add" b[y..y+count). */
type Edit = { kind: DiffOp["kind"]; x: number; y: number; count: number };

class Differ {
  private readonly forward: Int32Array;
  private readonly backward: Int32Array;
  private readonly offset: number;

  constructor(
    private readonly a: Int32Array,
    private readonly b: Int32Array,
    private readonly deadline: number,
    private readonly edits: Edit[],
  ) {
    const size = a.length + b.length + 2;
    this.offset = size;
    this.forward = new Int32Array(size * 2 + 1);
    this.backward = new Int32Array(size * 2 + 1);
  }

  run(aLo: number, aHi: number, bLo: number, bHi: number): void {
    const { a, b } = this;
    let prefix = 0;
    while (aLo + prefix < aHi && bLo + prefix < bHi && a[aLo + prefix] === b[bLo + prefix]) prefix++;
    this.push("same", aLo, bLo, prefix);
    aLo += prefix;
    bLo += prefix;
    let suffix = 0;
    while (aHi - suffix > aLo && bHi - suffix > bLo && a[aHi - suffix - 1] === b[bHi - suffix - 1]) suffix++;
    aHi -= suffix;
    bHi -= suffix;

    if (aLo === aHi) this.push("add", aLo, bLo, bHi - bLo);
    else if (bLo === bHi) this.push("del", aLo, bLo, aHi - aLo);
    else {
      const [xStart, yStart, xEnd, yEnd] = this.middleSnake(aLo, aHi, bLo, bHi);
      const shrinks = !(xStart === aLo && yStart === bLo && xEnd === aHi && yEnd === bHi);
      if (shrinks) {
        this.run(aLo, xStart, bLo, yStart);
        this.push("same", xStart, yStart, xEnd - xStart);
        this.run(xEnd, aHi, yEnd, bHi);
      } else {
        this.push("del", aLo, bLo, aHi - aLo);
        this.push("add", aHi, bLo, bHi - bLo);
      }
    }
    this.push("same", aHi, bHi, suffix);
  }

  private push(kind: Edit["kind"], x: number, y: number, count: number): void {
    if (count > 0) this.edits.push({ kind, x, y, count });
  }

  /** The snake (x0, y0) to (x1, y1) where the forward and backward searches meet, in absolute indexes. */
  private middleSnake(aLo: number, aHi: number, bLo: number, bHi: number): [number, number, number, number] {
    const { a, b, forward, backward, offset } = this;
    const n = aHi - aLo;
    const m = bHi - bLo;
    const delta = n - m;
    const odd = (delta & 1) === 1;
    const maxD = Math.ceil((n + m) / 2);
    forward[offset + 1] = 0;
    backward[offset + 1] = 0;
    for (let d = 0; d <= maxD; d++) {
      if (performance.now() > this.deadline) throw new OverBudget();
      for (let k = -d; k <= d; k += 2) {
        const down = k === -d || (k !== d && forward[offset + k - 1]! < forward[offset + k + 1]!);
        let x = down ? forward[offset + k + 1]! : forward[offset + k - 1]! + 1;
        let y = x - k;
        const x0 = x;
        const y0 = y;
        while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
          x++;
          y++;
        }
        forward[offset + k] = x;
        const c = delta - k;
        if (odd && c >= -(d - 1) && c <= d - 1 && x + backward[offset + c]! >= n) {
          return [aLo + x0, bLo + y0, aLo + x, bLo + y];
        }
      }
      for (let c = -d; c <= d; c += 2) {
        const down = c === -d || (c !== d && backward[offset + c - 1]! < backward[offset + c + 1]!);
        let x = down ? backward[offset + c + 1]! : backward[offset + c - 1]! + 1;
        let y = x - c;
        const x0 = x;
        const y0 = y;
        while (x < n && y < m && a[aHi - x - 1] === b[bHi - y - 1]) {
          x++;
          y++;
        }
        backward[offset + c] = x;
        const k = delta - c;
        if (!odd && k >= -d && k <= d && forward[offset + k]! + x >= n) {
          return [aHi - x, bHi - y, aHi - x0, bHi - y0];
        }
      }
    }
    throw new Error("Myers diff found no middle snake.");
  }
}

/** Expands edits into lines, deletions before additions inside each change. */
const toOps = (edits: Edit[], oldLines: string[], newLines: string[]): DiffOp[] => {
  const ops: DiffOp[] = [];
  let dels: DiffOp[] = [];
  let adds: DiffOp[] = [];
  const flush = () => {
    ops.push(...dels, ...adds);
    dels = [];
    adds = [];
  };
  for (const edit of edits) {
    for (let i = 0; i < edit.count; i++) {
      if (edit.kind === "same") {
        flush();
        ops.push({ kind: "same", text: oldLines[edit.x + i]!, oldNo: edit.x + i + 1, newNo: edit.y + i + 1 });
      } else if (edit.kind === "del") {
        dels.push({ kind: "del", text: oldLines[edit.x + i]!, oldNo: edit.x + i + 1 });
      } else {
        adds.push({ kind: "add", text: newLines[edit.y + i]!, newNo: edit.y + i + 1 });
      }
    }
  }
  flush();
  return ops;
};
