import { expect, test } from "bun:test";
import { Glob } from "bun";

const style = await Bun.file(new URL("./styles.css", import.meta.url)).text();

/** The --t-* declarations inside the first block that opens with `opener`. */
const block = (opener: string): Map<string, string> => {
  const start = style.indexOf(opener);
  if (start < 0) throw new Error(`Missing block: ${opener}`);
  const open = style.indexOf("{", start + opener.length - 1);
  let depth = 0;
  let end = open;
  for (; end < style.length; end++) {
    if (style[end] === "{") depth++;
    if (style[end] === "}" && --depth === 0) break;
  }
  return new Map([...style.slice(open, end).matchAll(/--t-([a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
};

const light = block(":root {");
const darkMedia = block(":root:not([data-theme=\"light\"]) {");
const darkPinned = block(":root[data-theme=\"dark\"] {");
const palettes = { light, dark: darkMedia } as const;

test("both dark blocks set the same values, and every mode sets every token", () => {
  expect(Object.fromEntries(darkPinned)).toEqual(Object.fromEntries(darkMedia));
  expect([...darkMedia.keys()].sort()).toEqual([...light.keys()].sort());
});

test("every --t-* token is bound into @theme", () => {
  for (const name of light.keys()) {
    const bound = name.startsWith("shadow-") ? `--${name}: var(--t-${name});` : `--color-${name}: var(--t-${name});`;
    expect(style).toContain(bound);
  }
});

const luminance = (hex: string) => {
  const channels = [1, 3, 5].map(offset => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return (channels[0] ?? 0) * 0.2126 + (channels[1] ?? 0) * 0.7152 + (channels[2] ?? 0) * 0.0722;
};

const PAIRS = [
  ["ink", "bg", 4.5], ["ink", "surface", 4.5], ["ink", "raised", 4.5],
  ["ink-2", "bg", 4.5], ["ink-2", "surface", 4.5], ["ink-2", "raised", 4.5], ["ink-2", "sunken", 4.5],
  ["accent", "surface", 4.5], ["accent", "raised", 4.5], ["accent", "accent-soft", 4.5], ["on-accent", "accent", 4.5],
  ["on-bar-done", "bar-done", 4.5], ["wait", "wait-soft", 4.5], ["wait", "surface", 4.5],
  ["bad", "bad-soft", 4.5], ["bad", "surface", 4.5], ["on-bad", "bad", 4.5],
  ["add-ink", "add-bg", 4.5], ["add-ink", "add-mark", 4.5], ["del-ink", "del-bg", 4.5], ["del-ink", "del-mark", 4.5],
  ["ink-3", "bg", 3], ["ink-3", "surface", 3], ["ink-3", "raised", 3], ["ink-3", "sunken", 3],
] as const;

for (const [mode, palette] of Object.entries(palettes)) {
  for (const [foreground, background, minimum] of PAIRS) {
    test(`${mode}: ${foreground} on ${background} has at least ${minimum}:1 contrast`, () => {
      const a = palette.get(foreground);
      const b = palette.get(background);
      if (!a?.startsWith("#") || !b?.startsWith("#")) throw new Error(`Missing hex token: ${foreground} or ${background}`);
      const x = luminance(a);
      const y = luminance(b);
      expect((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)).toBeGreaterThanOrEqual(minimum);
    });
  }
}

test("components never branch on mode or transition every property", async () => {
  const offenders: string[] = [];
  for await (const path of new Glob("**/*.{ts,tsx,css}").scan(import.meta.dir)) {
    if (path.endsWith(".test.ts")) continue;
    const text = await Bun.file(`${import.meta.dir}/${path}`).text();
    if (/(?:^|[\s"'`])dark:/.test(text)) offenders.push(`${path}: dark:`);
    if (/\btransition-all\b|transition:\s*all\b/.test(text)) offenders.push(`${path}: transition-all`);
  }
  expect(offenders).toEqual([]);
});
