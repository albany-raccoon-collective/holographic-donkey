import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  memo,
  useContext,
  useEffect,
  useState,
} from "react";
import ReactMarkdown, {
  type Components,
  type ExtraProps,
} from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";

// Agent text as Markdown (#486). The text is untrusted: a prompt injection
// can make the agent write HTML, `javascript:` links, or image URLs.
// - react-markdown builds React elements. Without `rehype-raw`, raw HTML in
//   the text shows as text and never runs.
// - A link is clickable only with an http, https, or mailto URL. Other links,
//   such as `javascript:` and `data:` links, show as text.
// - Images show as their alt text with a link, so the page loads no image
//   that the agent names. An image inside a link is plain text, so a link
//   never holds another link.
// - Syntax colors come from highlight.js classes and `markdown.css`, and
//   table alignment from classes, so no element gets a `style` attribute and
//   the strict CSP (`style-src 'self'`) holds.
// - A fenced code block has a Copy button (#488). It copies the text of the
//   block's syntax tree, so the clipboard gets the raw code and none of the
//   highlight markup.

const remarkPlugins = [remarkGfm];
const rehypePlugins = [rehypeHighlight];

/** The URL of a link that may be clickable, or null. */
function safeHref(href: string | undefined): string | null {
  if (!href) return null;
  const url = URL.parse(href);
  if (!url || !["http:", "https:", "mailto:"].includes(url.protocol))
    return null;
  return url.href;
}

/** True inside a clickable link. */
const InLink = createContext(false);

function alignClass(style: CSSProperties | undefined): string | undefined {
  const align = style?.textAlign;
  return typeof align === "string" ? `align-${align}` : undefined;
}

/** How long the Copy button says "Copied". */
export const COPIED_MS = 2000;

/** The text under a syntax tree node, without its markup. */
function textOf(node: { value?: unknown; children?: unknown[] }): string {
  if (typeof node.value === "string") return node.value;
  return (node.children ?? [])
    .map((child) => textOf(child as Parameters<typeof textOf>[0]))
    .join("");
}

/**
 * A fenced code block with a Copy button in a bar above the code, so the
 * button never covers a code line.
 */
function CodeBlock({ node, children }: ComponentProps<"pre"> & ExtraProps) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const code = node ? textOf(node) : "";
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <button
          type="button"
          className="small"
          onClick={() =>
            navigator.clipboard.writeText(code).then(
              () => {
                setCopied(true);
                setCopyFailed(false);
              },
              () => setCopyFailed(true),
            )
          }
        >
          {copied ? "Copied" : "Copy code"}
        </button>
      </div>
      <pre>{children}</pre>
      {copyFailed && (
        <p className="notice" role="status">
          The copy did not work. Select the code and copy it by hand.
        </p>
      )}
    </div>
  );
}

const components: Components = {
  pre: CodeBlock,
  a({ href, children }) {
    const safe = safeHref(href);
    if (safe === null) return <span className="md-link-text">{children}</span>;
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer">
        <InLink.Provider value={true}>{children}</InLink.Provider>
      </a>
    );
  },
  img: function Image({ src, alt }) {
    const inLink = useContext(InLink);
    const safe = safeHref(typeof src === "string" ? src : undefined);
    const label = `Image: ${alt || "no description"}`;
    if (safe === null || inLink)
      return <span className="md-link-text">{label}</span>;
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    );
  },
  th: ({
    node: _,
    style,
    ...props
  }: ComponentProps<"th"> & { node?: unknown }) => (
    <th {...props} className={alignClass(style)} />
  ),
  td: ({
    node: _,
    style,
    ...props
  }: ComponentProps<"td"> & { node?: unknown }) => (
    <td {...props} className={alignClass(style)} />
  ),
  // A wide table scrolls inside its own box, not the page.
  table: ({ node: _, ...props }) => (
    <div className="md-table">
      <table {...props} />
    </div>
  ),
};

// Memoized: each streamed delta renders the timeline again, and without memo
// every earlier reply would be parsed again too.
export const Markdown = memo(function Markdown({
  text,
  className,
}: {
  text: string;
  className: string;
}) {
  return (
    <div className={`markdown ${className}`}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
