import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ThreadTimeline } from "./ThreadTimeline.tsx";
import { buildTimeline } from "./timeline.ts";

// Agent text as Markdown (#486), through the timeline as the page shows it.

const started = {
  type: "turn.started",
  turnId: "turn-1",
  threadId: "thread-1",
  senderUserId: "user-bob",
};
const event = (event: object) => ({
  type: "turn.event",
  turnId: "turn-1",
  event,
});
const reply = (text: string) =>
  event({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text }],
    },
    parent_tool_use_id: null,
  });
const deltas = (...texts: string[]) => [
  event({
    type: "stream_event",
    event: { type: "message_start", message: { id: "msg_1" } },
  }),
  ...texts.map((text) =>
    event({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    }),
  ),
];

function render(messages: readonly unknown[], prompt?: string) {
  return renderToStaticMarkup(
    <ThreadTimeline
      timeline={buildTimeline([started, ...messages])}
      userName={(id) => id}
      messageText={() => prompt}
    />,
  );
}

/** The markup of Claude's reply, without the sender's message. */
const replyOf = (markup: string) =>
  markup.slice(markup.indexOf('aria-label="Reply from Claude"'));

describe("agent text as Markdown", () => {
  test("renders each Markdown element", () => {
    const markup = replyOf(
      render([
        reply(
          [
            "## Plan",
            "Some **bold**, *italic*, and `code`.",
            "- one\n- two\n\n1. first",
            "> quoted",
            "| a | b |\n|---|:-:|\n| 1 | 2 |",
            "```\nplain block\n```",
            "[docs](https://example.com/docs)",
          ].join("\n\n"),
        ),
      ]),
    );
    expect(markup).toContain("<h2>Plan</h2>");
    expect(markup).toContain(
      "<strong>bold</strong>, <em>italic</em>, and <code>code</code>",
    );
    expect(markup).toContain("<ul>\n<li>one</li>\n<li>two</li>\n</ul>");
    expect(markup).toContain("<ol>\n<li>first</li>\n</ol>");
    expect(markup).toContain("<blockquote>\n<p>quoted</p>\n</blockquote>");
    expect(markup).toContain(
      '<div class="md-table"><table><thead><tr><th>a</th><th class="align-center">b</th></tr></thead><tbody><tr><td>1</td><td class="align-center">2</td></tr></tbody></table></div>',
    );
    // No language, so no syntax classes.
    expect(markup).toContain("<pre><code>plain block\n</code></pre>");
    expect(markup).toContain(
      '<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">docs</a>',
    );
  });

  test("colors a code block with a language with classes, and writes no style attribute", () => {
    const markup = render([
      reply(
        "```ts\nconst n: number = 1; // one\n```\n\n| l | c | r |\n|:-|:-:|-:|\n| 1 | 2 | 3 |",
      ),
    ]);
    expect(markup).toContain(
      '<code class="hljs language-ts"><span class="hljs-keyword">const</span>',
    );
    expect(markup).toContain('<span class="hljs-comment">// one</span>');
    expect(markup).toContain('<td class="align-right">3</td>');
    expect(markup).not.toContain("style=");
  });

  test("shows raw HTML as text and makes only http, https, and mailto links clickable", () => {
    const markup = replyOf(
      render([
        reply(
          [
            "<script>alert(1)</script>",
            'Inline <img src=x onerror="alert(2)"> and <a href="https://evil.example">a</a>',
            "[js](javascript:alert(3)) [JS](JAVASCRIPT:alert(4)) [tab](java\tscript:alert(5))",
            "[data](data:text/html;base64,PHNjcmlwdD5hbGVydCg2KTwvc2NyaXB0Pg==)",
            "[vb](vbscript:msgbox) [file](file:///etc/passwd) [rel](notes.md) [irc](irc://irc.example/x)",
            "[![linked](https://evil.example/badge.png)](https://example.com/b)",
            "[web](http://example.com/a) [mail](mailto:a@example.com) <https://auto.example>",
            "![pixel](https://evil.example/pixel.png) ![inline](data:image/png;base64,AAAA)",
          ].join("\n\n"),
        ),
      ]),
    );
    expect(markup).not.toContain("<script");
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(markup).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;");
    for (const label of ["js", "JS", "data", "vb", "file", "rel", "irc"])
      expect(markup).toContain(`<span class="md-link-text">${label}</span>`);
    expect(markup).toContain('<span class="md-link-text">Image: inline</span>');
    // An image inside a link is text, so a link never holds a link.
    expect(markup).toContain(
      '<a href="https://example.com/b" target="_blank" rel="noopener noreferrer"><span class="md-link-text">Image: linked</span></a>',
    );
    // The only links: the safe ones, each in a new tab without an opener.
    const links = [...markup.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(links).toEqual(
      [
        "https://example.com/b",
        "http://example.com/a",
        "mailto:a@example.com",
        "https://auto.example/",
        "https://evil.example/pixel.png",
      ].map(
        (href) =>
          `<a href="${href}" target="_blank" rel="noopener noreferrer">`,
      ),
    );
  });

  test("keeps the sender's message as plain text", () => {
    const markup = render([], "**not bold** <b>x</b>");
    expect(markup).toContain(
      '<p class="item-prompt">**not bold** &lt;b&gt;x&lt;/b&gt;</p>',
    );
  });

  test("renders a half-written code block and table while the text streams", () => {
    const fence = replyOf(
      render(deltas("Here:\n\n```py\ndef f(", "x):\n    return x")),
    );
    expect(fence).toContain('<div class="markdown item-text streaming">');
    // The open fence is already a code block, so the layout does not jump
    // when the closing fence comes.
    expect(fence).toContain(
      '<pre><code class="hljs language-py"><span class="hljs-keyword">def</span>',
    );
    expect(fence).toContain("return</span> x");

    // A header row alone is text, then a table once the delimiter row comes.
    const header = replyOf(render(deltas("| a | b |\n")));
    expect(header).toContain("<p>| a | b |</p>");
    const table = replyOf(render(deltas("| a | b |\n", "|---|---|\n| 1")));
    expect(table).toContain(
      "<thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody>",
    );

    // The full message replaces the streamed text with the same elements.
    const done = replyOf(
      render([...deltas("Hello **wor"), reply("Hello **world**.")]),
    );
    expect(done).toContain(
      '<div class="markdown item-text"><p>Hello <strong>world</strong>.</p></div>',
    );
    expect(done).not.toContain("streaming");
  });
});
