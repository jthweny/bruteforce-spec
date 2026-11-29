import { describe, expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./Markdown.tsx";

const render = (text: string, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(Markdown, { text, ...props }));

describe("Markdown output is inert", () => {
  test("raw HTML shows as text and runs no script", () => {
    const html = render('Before <script>alert("x")</script> after\n\n<script>alert(1)</script>');
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
  });

  test("raw <img> tags show as text and load nothing", () => {
    const html = render('<img src="https://example.com/a.png" onerror="alert(1)">');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=");
  });

  test("markdown images show alt text and the address, never an img", () => {
    const html = render("![a chart](https://example.com/chart.png)");
    expect(html).not.toContain("<img");
    expect(html).toContain("a chart");
    expect(html).toContain("https://example.com/chart.png");
  });

  test("javascript: links keep their text but lose the href", () => {
    const html = render("[click me](javascript:alert(1))");
    expect(html).toContain("click me");
    expect(html).not.toContain("href");
    expect(html).not.toContain("javascript:");
  });

  test("external links open in a new tab without opener or referrer", () => {
    const html = render("[site](https://example.com/page)");
    expect(html).toContain('href="https://example.com/page"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  test("in-page links stay in the tab", () => {
    const html = render("[run](#/runs/abc) [mail](mailto:a@b.c)");
    expect(html).toContain('href="#/runs/abc"');
    expect(html).toContain('href="mailto:a@b.c"');
    expect(html).not.toContain("_blank");
  });
});

describe("Markdown ids and headings", () => {
  const idRefs = (text: string, key: string): ReactNode[] | undefined => {
    if (!text.includes("N-001")) return undefined;
    return text.split(/(N-001)/).map((part, index) =>
      part === "N-001" ? createElement("b", { key: `${key}-${index}`, "data-ref": part }, part) : part,
    );
  };

  test("idRefs replaces ids in text with elements, but not inside links or code", () => {
    const html = render("See N-001 here. [N-001](https://x.y) `N-001`", { idRefs });
    expect(html.match(/data-ref="N-001"/g)?.length).toBe(1);
    expect(html).toContain("<code");
  });

  test("headingIds gives headings slug ids and the scroll margin", () => {
    const html = render("# Title\n\n## Part one\n\n## Part one", { headingIds: true });
    expect(html).toContain('id="doc-title"');
    expect(html).toContain('id="doc-part-one"');
    expect(html).toContain('id="doc-part-one-1"');
    expect(html).toContain("scroll-target");
  });
});
