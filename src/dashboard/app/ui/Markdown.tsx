import { createContext, Fragment, memo, use, useMemo, type ComponentPropsWithoutRef, type FC, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Element, ElementContent, Root } from "hast";
import { cn, tv } from "../lib/cn.ts";

export type MarkdownDensity = "doc" | "compact";

/** Turns a run of plain text into nodes (quiet refs for ledger ids), or undefined to leave it as is. */
export type IdRefs = (text: string, key: string) => ReactNode[] | undefined;

type MarkdownProps = {
  text: string;
  /** `doc` is 14/22 for documents; `compact` is 12/18 for cards and drawers. Default `doc`. */
  density?: MarkdownDensity;
  /** Applied to text outside links and code. */
  idRefs?: IdRefs;
  /** Gives every heading a stable slug id (`doc-<slug>`) and the scroll margin, for an outline. */
  headingIds?: boolean;
};

type Settings = { density: MarkdownDensity; idRefs: IdRefs | undefined };

const SettingsContext = createContext<Settings>({ density: "doc", idRefs: undefined });

const root = tv({
  base: "text-ink",
  variants: { density: { doc: "text-md", compact: "text-sm" } },
});

const block = tv({
  base: "first:mt-0 last:mb-0",
  variants: { density: { doc: "my-3", compact: "my-2" } },
});

const heading = tv({
  base: "font-heading tracking-heading text-ink first:mt-0",
  variants: {
    density: { doc: "", compact: "mt-3 mb-1 text-base" },
    level: { 1: "", 2: "", 3: "", 4: "" },
  },
  compoundVariants: [
    { density: "doc", level: 1, class: "mt-6 mb-3 text-xl" },
    { density: "doc", level: 2, class: "mt-5 mb-2 text-lg" },
    { density: "doc", level: 3, class: "mt-4 mb-2 text-md" },
    { density: "doc", level: 4, class: "mt-4 mb-2 text-md" },
  ],
});

/** Swaps plain-text children for whatever `idRefs` makes of them; strings inside elements are left to those elements. */
const useTextRefs = (children: ReactNode, node: Element | undefined): ReactNode => {
  const { idRefs } = use(SettingsContext);
  if (!idRefs) return children;
  const base = node?.position?.start.offset ?? 0;
  const swap = (child: ReactNode, index: number): ReactNode => {
    if (typeof child !== "string") return child;
    const key = `${base}-${index}`;
    const nodes = idRefs(child, key);
    return nodes ? <Fragment key={key}>{nodes}</Fragment> : child;
  };
  return Array.isArray(children) ? children.map(swap) : swap(children, 0);
};

type Props<Tag extends "p" | "li" | "em" | "strong" | "del" | "th" | "td" | "h1" | "a" | "img" | "ul" | "ol" | "pre" | "code" | "blockquote" | "table" | "hr"> =
  ComponentPropsWithoutRef<Tag> & ExtraProps;

/*
 * Model output starts its headings at h1, but the page already has its own h1, so markdown headings
 * shift down one level (h1 → h2 … h5/h6 → h6); `data-level` keeps the markdown level for outlines.
 */
const HEADING_TAGS = { 1: "h2", 2: "h3", 3: "h4", 4: "h5", 5: "h6", 6: "h6" } as const;

const makeHeading = (level: keyof typeof HEADING_TAGS): FC<Props<"h1">> => {
  const Heading: FC<Props<"h1">> = ({ node, children, className, ...props }) => {
    const { density } = use(SettingsContext);
    const Tag = HEADING_TAGS[level];
    const content = useTextRefs(children, node);
    return (
      <Tag
        data-level={level}
        className={cn(heading({ density, level: level > 4 ? 4 : (level as 1 | 2 | 3 | 4) }), props.id && "scroll-target", className)}
        {...props}
      >
        {content}
      </Tag>
    );
  };
  Heading.displayName = `MarkdownH${level}`;
  return Heading;
};

const Paragraph: FC<Props<"p">> = ({ node, children, ...props }) => {
  const { density } = use(SettingsContext);
  return <p className={block({ density })} {...props}>{useTextRefs(children, node)}</p>;
};

/** Inline elements whose own text may hold ids. */
const makeInline = (Tag: "em" | "strong" | "del" | "li"): FC<Props<"em">> => {
  const Inline: FC<Props<"em">> = ({ node, children, ...props }) => <Tag {...props}>{useTextRefs(children, node)}</Tag>;
  Inline.displayName = `Markdown${Tag}`;
  return Inline;
};

const LIST_CLASS = "space-y-1 pl-5 marker:text-ink-2 [li>&]:my-1 [&.contains-task-list]:list-none [&.contains-task-list]:pl-1";

const List: FC<Props<"ul">> = ({ node, className, ...props }) => {
  const { density } = use(SettingsContext);
  return <ul className={cn(block({ density }), "list-disc", LIST_CLASS, className)} {...props} />;
};

const OrderedList: FC<Props<"ol">> = ({ node, className, ...props }) => {
  const { density } = use(SettingsContext);
  return <ol className={cn(block({ density }), "list-decimal", LIST_CLASS, className)} {...props} />;
};

const Quote: FC<Props<"blockquote">> = ({ node, ...props }) => {
  const { density } = use(SettingsContext);
  return <blockquote className={cn(block({ density }), "border-l-2 border-line pl-3 text-ink-2")} {...props} />;
};

const Pre: FC<Props<"pre">> = ({ node, ...props }) => {
  const { density } = use(SettingsContext);
  return (
    <pre
      className={cn(block({ density }), "overflow-x-auto rounded-panel border border-line bg-sunken p-3 font-mono text-sm [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[1em]")}
      {...props}
    />
  );
};

const Code: FC<Props<"code">> = ({ node, className, ...props }) => {
  return <code className={cn("rounded-chip bg-sunken px-1 font-mono text-[0.9em]", className)} {...props} />;
};

const SAFE_HREF = /^(?:https?:|mailto:|#)/i;

/** Only http(s), mailto, `#` and `#/` links keep their href; everything else is dropped and renders as text. */
const urlTransform: UrlTransform = (url, key) => {
  if (key !== "href") return url;
  const trimmed = url.trim();
  return SAFE_HREF.test(trimmed) ? trimmed : null;
};

const Link: FC<Props<"a">> = ({ node, href, children, ...props }) => {
  const { density } = use(SettingsContext);
  const plain = useMemo<Settings>(() => ({ density, idRefs: undefined }), [density]);
  const content = <SettingsContext value={plain}>{children}</SettingsContext>;
  if (!href) return <span>{content}</span>;
  const external = /^https?:/i.test(href);
  return (
    <a
      href={href}
      className="text-accent underline underline-offset-2 hover:text-accent-hover"
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      {...props}
    >
      {content}
    </a>
  );
};

/** Images never load: their alt text and address show as text. */
const Image: FC<Props<"img">> = ({ alt, src }) => {
  return (
    <span className="text-ink-2">
      {alt || "image"}
      {src ? <span className="font-mono text-[0.9em] break-all"> ({String(src)})</span> : null}
    </span>
  );
};

const Table: FC<Props<"table">> = ({ node, ...props }) => {
  const { density } = use(SettingsContext);
  return (
    <div className={cn(block({ density }), "overflow-x-auto")}>
      <table className="border-collapse text-sm" {...props} />
    </div>
  );
};

const HeaderCell: FC<Props<"th">> = ({ node, children, ...props }) => {
  return <th className="border border-line bg-sunken px-2 py-1 text-left font-semibold" {...props}>{useTextRefs(children, node)}</th>;
};

const Cell: FC<Props<"td">> = ({ node, children, ...props }) => {
  return <td className="border border-line px-2 py-1 align-top" {...props}>{useTextRefs(children, node)}</td>;
};

const Rule: FC<Props<"hr">> = ({ node, ...props }) => {
  return <hr className="my-4 border-line" {...props} />;
};

const COMPONENTS: Components = {
  h1: makeHeading(1), h2: makeHeading(2), h3: makeHeading(3), h4: makeHeading(4), h5: makeHeading(5), h6: makeHeading(6),
  p: Paragraph, em: makeInline("em"), strong: makeInline("strong"), del: makeInline("del"), li: makeInline("li"),
  ul: List, ol: OrderedList, blockquote: Quote, pre: Pre, code: Code, a: Link, img: Image,
  table: Table, th: HeaderCell, td: Cell, hr: Rule,
};

const textOf = (nodes: ElementContent[]): string =>
  nodes.map(child => ("value" in child ? child.value : "children" in child ? textOf(child.children) : "")).join("");

const HEADING = /^h[1-6]$/;

/** Rehype step: stable `doc-<slug>` ids on headings, numbered when a title repeats. */
const rehypeHeadingIds = () => (tree: Root) => {
  const seen = new Map<string, number>();
  const walk = (nodes: Root["children"] | ElementContent[]) => {
    for (const child of nodes) {
      if (child.type !== "element") continue;
      if (HEADING.test(child.tagName)) {
        const slug = textOf(child.children).toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-") || "section";
        const count = seen.get(slug) ?? 0;
        seen.set(slug, count + 1);
        child.properties.id = count === 0 ? `doc-${slug}` : `doc-${slug}-${count}`;
      } else {
        walk(child.children);
      }
    }
  };
  walk(tree.children);
};

const REMARK_PLUGINS = [remarkGfm];
const HEADING_ID_PLUGINS = [rehypeHeadingIds];

/**
 * Markdown from the run, GitHub flavoured and inert: raw HTML shows as its source text, images show
 * as alt text and address, and only http(s), mailto and in-page links stay links.
 */
export const Markdown: FC<MarkdownProps> = memo(({ text, density = "doc", idRefs, headingIds = false }) => {
  const settings = useMemo<Settings>(() => ({ density, idRefs }), [density, idRefs]);
  return (
    <SettingsContext value={settings}>
      <div className={root({ density })}>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={headingIds ? HEADING_ID_PLUGINS : undefined}
          components={COMPONENTS}
          urlTransform={urlTransform}
        >
          {text}
        </ReactMarkdown>
      </div>
    </SettingsContext>
  );
});
Markdown.displayName = "Markdown";
