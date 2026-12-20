import { afterEach, describe, expect, jest, test } from "bun:test";
import { button, render, setupDom, step } from "../test-dom.tsx";
import { COPIED_MS } from "./Markdown.tsx";
import { ThreadTimeline } from "./ThreadTimeline.tsx";
import { buildTimeline } from "./timeline.ts";

// The Copy button on a code block in agent text (#488).

setupDom();

const reply = (text: string) => [
  {
    type: "turn.started",
    turnId: "turn-1",
    threadId: "thread-1",
    senderUserId: "user-bob",
  },
  {
    type: "turn.event",
    turnId: "turn-1",
    event: {
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text }],
      },
      parent_tool_use_id: null,
    },
  },
];

const renderReply = (text: string) =>
  render(
    <ThreadTimeline
      timeline={buildTimeline(reply(text))}
      userName={(id) => id}
      messageText={() => undefined}
    />,
  );

/** Replaces the clipboard, and records the text that a copy writes. */
function fakeClipboard(writeText: (text: string) => Promise<void>) {
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        written.push(text);
        return writeText(text);
      },
    },
  });
  return written;
}

afterEach(() => {
  jest.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("Copy button on a code block", () => {
  test("copies the raw code of a highlighted block, one button for each block", async () => {
    const written = fakeClipboard(async () => {});
    const page = await renderReply(
      [
        "Use `inline` code, which has no button.",
        "```ts\nconst n: number = 1; // one\n\nif (n) {\n  run(n);\n}\n```",
        "```\nplain <b>block</b> & text\n```",
      ].join("\n\n"),
    );
    // The first block is colored, so the markup differs from the raw text.
    expect(page.querySelector(".hljs-keyword")).not.toBeNull();
    const buttons = [...page.querySelectorAll("button")].filter(
      (b) => b.textContent === "Copy code",
    );
    expect(buttons).toHaveLength(2);

    await step(() => buttons[0]?.click());
    await step(() => buttons[1]?.click());
    expect(written).toEqual([
      "const n: number = 1; // one\n\nif (n) {\n  run(n);\n}\n",
      "plain <b>block</b> & text\n",
    ]);
  });

  test("shows Copied for 2 seconds, then Copy code again", async () => {
    fakeClipboard(async () => {});
    const page = await renderReply("```\nx\n```");
    jest.useFakeTimers();
    await step(() => button(page, "Copy code").click());
    expect(COPIED_MS).toBe(2000);
    expect(button(page, "Copied")).toBeDefined();
    await step(() => jest.advanceTimersByTime(COPIED_MS - 1));
    expect(button(page, "Copied")).toBeDefined();
    await step(() => jest.advanceTimersByTime(1));
    expect(button(page, "Copy code")).toBeDefined();
  });

  test("tells the user to copy by hand if the copy fails, and keeps Copy code", async () => {
    fakeClipboard(() => Promise.reject(new Error("denied")));
    const page = await renderReply("```\nx\n```");
    expect(page.querySelector('[role="status"]')).toBeNull();
    await step(() => button(page, "Copy code").click());
    expect(page.querySelector('[role="status"]')?.textContent).toBe(
      "The copy did not work. Select the code and copy it by hand.",
    );
    expect(button(page, "Copy code")).toBeDefined();
  });

  test("is a real button with no inline style, so the keyboard and the CSP work", async () => {
    fakeClipboard(async () => {});
    const page = await renderReply("```ts\nconst a = 1;\n```");
    const copy = button(page, "Copy code");
    expect(copy.type).toBe("button");
    expect(copy.disabled).toBe(false);
    expect(page.outerHTML).not.toContain("style=");
  });
});
