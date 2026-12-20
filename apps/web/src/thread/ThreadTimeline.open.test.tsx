import { describe, expect, test } from "bun:test";
import { useState } from "react";
import { render, setupDom, step } from "../test-dom.tsx";
import { ThreadTimeline } from "./ThreadTimeline.tsx";
import { buildTimeline } from "./timeline.ts";

setupDom();

const turnEvent = (event: object) => ({
  type: "turn.event",
  turnId: "turn-1",
  event,
});
const started = {
  type: "turn.started",
  turnId: "turn-1",
  threadId: "thread-1",
  senderUserId: "user-alice",
};
const toolUse = turnEvent({
  type: "assistant",
  message: {
    id: "msg_1",
    model: "claude-sonnet-5-5",
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "Bash",
        input: { command: "ls" },
      },
    ],
  },
  parent_tool_use_id: null,
});
const toolResult = turnEvent({
  type: "user",
  message: {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" },
    ],
  },
  parent_tool_use_id: null,
});
const text = turnEvent({
  type: "assistant",
  message: {
    id: "msg_2",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text: "Done." }],
  },
  parent_tool_use_id: null,
});

// Takes the next event of a turn, as the stream does.
let push: (message: unknown) => void = () => {};

function Harness() {
  const [messages, setMessages] = useState<unknown[]>([started, toolUse]);
  push = (message) => setMessages((all) => [...all, message]);
  return (
    <ThreadTimeline timeline={buildTimeline(messages)} userName={(id) => id} />
  );
}

describe("a tool call while its turn streams (#476)", () => {
  test("keeps the choice of the user when the result and later events arrive", async () => {
    const page = await render(<Harness />);
    const call = () =>
      page.querySelector("details.item-tool") as HTMLDetailsElement;
    const first = call();
    expect(first.open).toBe(false);
    expect(first.textContent).toContain("running");

    // The user opens the call, then its result arrives.
    first.open = true;
    await step(() => push(toolResult));
    expect(call()).toBe(first);
    expect(call().open).toBe(true);
    expect(call().textContent).toContain("a.txt");
    expect(call().textContent).not.toContain("running");
    await step(() => push(text));
    expect(call().open).toBe(true);
  });

  test("keeps a call closed when its result arrives", async () => {
    const page = await render(<Harness />);
    await step(() => push(toolResult));
    const call = page.querySelector("details.item-tool") as HTMLDetailsElement;
    expect(call.open).toBe(false);
  });
});
