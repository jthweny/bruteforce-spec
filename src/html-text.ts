import type { DefaultTreeAdapterTypes } from "parse5";

export type Element = DefaultTreeAdapterTypes.Element;
export type Child = DefaultTreeAdapterTypes.ChildNode;

export const compact = (text: string, limit: number): string => text.replace(/\s+/gu, " ").trim().slice(0, limit);
export const attr = (node: Element, name: string): string => node.attrs.find(item => item.name === name)?.value ?? "";
export const textOf = (node: Element): string => node.childNodes.map(child => "value" in child ? child.value : "").join("");

export function webLink(raw: string, base: URL): URL | undefined {
  if (!raw || !URL.canParse(raw, base)) return undefined;
  const url = new URL(raw, base);
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password ? url : undefined;
}

/** `root` and every element under it in document order. Iterative and bounded, so a hostile page cannot exhaust the stack. */
export function elementsOf(root: Element, limit = 20_000): Element[] {
  const found: Element[] = [];
  const stack: Child[] = [root];
  while (stack.length && found.length < limit) {
    const node = stack.pop();
    if (!node || !("tagName" in node)) continue;
    found.push(node);
    for (let i = node.childNodes.length - 1; i >= 0; i--) {
      const child = node.childNodes[i];
      if (child) stack.push(child);
    }
  }
  return found;
}

/** All text under `root`, nested elements included, cut at `limit` characters. */
export function deepText(root: Element, limit = 20_000): string {
  let text = "";
  const stack: Child[] = [root];
  while (stack.length && text.length < limit) {
    const node = stack.pop();
    if (!node) break;
    if ("value" in node) text += node.value;
    else if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        const child = node.childNodes[i];
        if (child) stack.push(child);
      }
    }
  }
  return text.slice(0, limit);
}
