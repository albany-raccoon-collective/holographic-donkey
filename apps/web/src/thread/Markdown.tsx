import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  memo,
  useContext,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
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

const components: Components = {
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
