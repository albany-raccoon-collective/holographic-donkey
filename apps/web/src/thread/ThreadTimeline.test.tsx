import { describe, expect, test } from "bun:test";
import {
  recordedAgentEvents,
  streamJsonExamples,
} from "@holographic-donkey/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { ThreadTimeline } from "./ThreadTimeline.tsx";
import { buildTimeline } from "./timeline.ts";

const names: Record<string, string> = {
  "user-alice": "Alice",
  "user-bob": "Bob",
};
const userName = (id: string) => names[id] ?? id;

function render(messages: readonly unknown[]) {
  const markup = renderToStaticMarkup(
    <ThreadTimeline timeline={buildTimeline(messages)} userName={userName} />,
  );
  // One string per turn, so a test can look inside one turn.
  const turns = markup.split('<div class="turn-group"').slice(1);
  return { markup, turns };
}

const turnEvent = (turnId: string, event: object) => ({
  type: "turn.event",
  turnId,
  event,
});
const started = (turnId: string) => ({
  type: "turn.started",
  turnId,
  threadId: "thread-1",
  senderUserId: "user-bob",
});

describe("ThreadTimeline", () => {
  test("renders the recorded thread as three turns", () => {
    const { turns } = render(recordedAgentEvents);
    expect(turns).toHaveLength(3);
    const [first, second, third] = turns as [string, string, string];

    expect(first).toContain("Alice");
    expect(first).toContain("Completed");
    expect(first).toContain("My codeword is periwinkle.");
    // The Write call, with its result inside the same tool block.
    const tool = first.slice(first.indexOf("item-tool"));
    expect(tool).toContain("Write");
    expect(tool).toContain("File created successfully at: …/notes.txt");
    expect(first).toContain(
      "I created <code>notes.txt</code> containing the word",
    );

    expect(second).toContain("Bob");
    expect(second).toContain("Your codeword is periwinkle.");

    expect(third).toContain("Alice");
    expect(third).toContain("Failed");
    expect(third).toContain(
      "Your Anthropic credential was rejected. Reconnect it in settings.",
    );
    expect(third).toContain("api_error, HTTP 401, authentication_error");
  });

  test("shows an unknown event type and an unknown content block generically", () => {
    const { turns } = render([
      started("turn-1"),
      turnEvent("turn-1", { type: "rate_limit_event", retry_in_ms: 500 }),
      turnEvent("turn-1", {
        ...streamJsonExamples.assistantText,
        message: {
          ...streamJsonExamples.assistantText.message,
          content: [
            { type: "server_tool_use", id: "srv_1", name: "web_search" },
          ],
        },
      }),
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("Unsupported event rate_limit_event");
    expect(turns[0]).toContain("Unsupported block server_tool_use");
  });

  test("skips messages that fail AgentEventSchema and says so", () => {
    const { markup, turns } = render([
      started("turn-1"),
      { type: "turn.paused", turnId: "turn-1" },
      // A listed Claude Code type that does not match its schema.
      turnEvent("turn-1", { type: "assistant", message: "not an object" }),
      { type: "turn.ended", turnId: "turn-1", outcome: { status: "done" } },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("Running");
    expect(markup).toContain("Skipped 3 messages");
  });

  test("streams partial text, then replaces it with the full block", () => {
    const delta = (text: string) => ({
      type: "turn.event",
      turnId: "turn-1",
      events: [
        {
          kind: "part.delta",
          parentCallId: null,
          partId: "msg_1.0",
          part: "text",
          text,
        },
      ],
    });
    const partial = [started("turn-1"), delta("Hello, "), delta("wor")];
    const streaming = render(partial).turns[0] ?? "";
    expect(streaming).toContain("Hello, wor");
    expect(streaming).toContain("streaming");

    // An old `assistant` line gives the part ID `<message ID>.<index>`.
    const done = render([
      ...partial,
      turnEvent("turn-1", {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "Hello, world." }],
        },
        parent_tool_use_id: null,
      }),
    ]).turns[0];
    expect(done).toContain("Hello, world.");
    expect(done).not.toContain("Hello, wor<");
    expect(done).not.toContain("streaming");
  });

  describe("tool_progress", () => {
    const toolUse = turnEvent("turn-1", {
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-sonnet-5-5",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Bash",
            input: { command: "sleep 30" },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    // The heartbeat line captured from Claude Code 2.1.337 for a 30-second
    // Bash call. The Bash progress event, the hook heartbeat, and the 0-second
    // placeholder below come from the 2.1.337 binary, not from a capture.
    const heartbeat = (fields: object) =>
      turnEvent("turn-1", {
        type: "tool_progress",
        tool_use_id: "toolu_1-heartbeat-0",
        tool_name: "Bash",
        parent_tool_use_id: "toolu_1",
        elapsed_time_seconds: 30,
        heartbeat: true,
        session_id: "session-1",
        uuid: "7126b2ef-893d-4f01-9c51-3ac083b9014f",
        ...fields,
      });
    const toolState = (messages: unknown[]) => {
      const turn = buildTimeline(messages).turns[0];
      const item = turn?.items.find((i) => i.kind === "tool");
      return { turn, item };
    };

    test("shows the elapsed time on the matching running tool", () => {
      const messages = [started("turn-1"), toolUse, heartbeat({})];
      const turn = render(messages).turns[0] ?? "";
      expect(turn).toContain("running 30s");
      expect(turn).not.toContain("Unsupported");
      // A Bash progress event carries the tool's own ID.
      const bashProgress = heartbeat({
        tool_use_id: "toolu_1",
        parent_tool_use_id: null,
        elapsed_time_seconds: 45,
        heartbeat: undefined,
      });
      expect(render([...messages, bashProgress]).turns[0]).toContain(
        "running 45s",
      );
      // A placeholder of 0 seconds, such as an API retry, keeps the time.
      const placeholder = heartbeat({ elapsed_time_seconds: 0 });
      const kept = render([...messages, placeholder]).turns[0];
      expect(kept).toContain("running 30s");
      expect(kept).not.toContain("running 0s");
      // As the first event, it leaves the tool at "running", with no time.
      const first = render([...[started("turn-1"), toolUse], placeholder])
        .turns[0];
      expect(first).toContain("running<");
      expect(first).not.toContain("running 0s");
    });

    test("ignores an event with no match or with missing or bad fields", () => {
      const base = [started("turn-1"), toolUse];
      const before = toolState(base);
      for (const event of [
        heartbeat({ parent_tool_use_id: "toolu_other" }),
        // A hook heartbeat is named after its hook, not the tool.
        heartbeat({ tool_name: "PreToolUse" }),
        heartbeat({ elapsed_time_seconds: undefined }),
        heartbeat({ tool_name: undefined }),
        heartbeat({ elapsed_time_seconds: Number.POSITIVE_INFINITY }),
        heartbeat({ elapsed_time_seconds: -5 }),
      ]) {
        const { turn, item } = toolState([...base, event]);
        expect(item).toEqual(before.item);
        expect(turn?.items).toHaveLength(1);
      }
      // `fromClaudeCode()` rounds a time down to whole seconds.
      expect(
        toolState([...base, heartbeat({ elapsed_time_seconds: 1.5 })]).item,
      ).toEqual({ ...before.item, elapsedSeconds: 1 } as typeof before.item);
      // An event that comes after the tool result changes nothing.
      const result = turnEvent("turn-1", {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "1" },
          ],
        },
        parent_tool_use_id: null,
      });
      const done = toolState([...base, result]);
      expect(toolState([...base, result, heartbeat({})]).item).toEqual(
        done.item,
      );
    });
  });

  test("never renders agent output as HTML", () => {
    const { markup } = render([
      started("turn-1"),
      turnEvent("turn-1", {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: '<img src=x onerror="alert(1)">' }],
        },
        parent_tool_use_id: null,
      }),
    ]);
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;img src=x onerror=");
  });

  describe("the sender's message", () => {
    const messages: Record<string, string> = {
      "turn-1": "Please fix the flaky test.",
      "turn-2": "Now run it twice.",
      "turn-3": "Deploy it.",
    };
    const reply = (turnId: string, text: string) =>
      turnEvent(turnId, {
        type: "assistant",
        message: {
          id: `msg_${turnId}`,
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text }],
        },
        parent_tool_use_id: null,
      });
    const renderWithMessages = (list: readonly unknown[]) => {
      const markup = renderToStaticMarkup(
        <ThreadTimeline
          timeline={buildTimeline(list)}
          userName={userName}
          messageText={(turnId) => messages[turnId]}
        />,
      );
      return markup.split('<div class="turn-group"').slice(1);
    };

    test("shows above the reply for a started, completed, and failed turn", () => {
      const turns = renderWithMessages([
        started("turn-1"),
        reply("turn-1", "Reply one."),
        started("turn-2"),
        reply("turn-2", "Reply two."),
        {
          type: "turn.ended",
          turnId: "turn-2",
          outcome: { status: "completed" },
        },
        {
          type: "turn.ended",
          turnId: "turn-3",
          outcome: { status: "failed", reason: "The husk did not start." },
        },
      ]);
      expect(turns).toHaveLength(3);
      const [running, completed, failed] = turns as [string, string, string];
      expect(running).toContain("Running");
      expect(completed).toContain("Completed");
      expect(failed).toContain("Failed");
      for (const [turn, message, answer] of [
        [running, messages["turn-1"], "Reply one."],
        [completed, messages["turn-2"], "Reply two."],
      ] as const) {
        expect(turn.indexOf(message ?? "")).toBeGreaterThan(-1);
        expect(turn.indexOf(message ?? "")).toBeLessThan(turn.indexOf(answer));
      }
      expect(failed).toContain("Deploy it.");
      expect(failed.indexOf("Deploy it.")).toBeLessThan(
        failed.indexOf("The husk did not start."),
      );
    });

    // The sender's message and Claude's reply, as two strings.
    const parts = (turn: string) => {
      const [user = "", agent = ""] = turn.split("<article").slice(1);
      return { user, agent };
    };

    test("labels a message from a peer apart from a person's message (#709)", () => {
      const markup = renderToStaticMarkup(
        <ThreadTimeline
          timeline={buildTimeline([started("turn-1"), started("turn-2")])}
          userName={userName}
          messageText={(turnId) => messages[turnId]}
          source={(turnId) =>
            turnId === "turn-1"
              ? { kind: "peer", peerId: "peer-1", inReplyTo: null }
              : "person"
          }
        />,
      );
      const [peer = "", person = ""] = markup
        .split('<div class="turn-group"')
        .slice(1)
        .map((turn) => parts(turn).user);
      expect(peer).toContain(
        'aria-label="Message from a peer outside HD, sent as Bob"',
      );
      expect(peer).toContain("From a peer (outside HD)");
      expect(person).toContain('aria-label="Message from Bob"');
    });

    test("names the MCP token of a person turn, and shows a web turn and an old turn as before (#939)", () => {
      const markup = renderToStaticMarkup(
        <ThreadTimeline
          timeline={buildTimeline([
            started("turn-1"),
            started("turn-2"),
            started("turn-3"),
          ])}
          userName={userName}
          messageText={(turnId) => messages[turnId]}
          source={(turnId) =>
            turnId === "turn-1"
              ? {
                  kind: "person",
                  via: "mcp",
                  tokenId: "mcp-token-1",
                  tokenName: "hd-orch",
                }
              : turnId === "turn-2"
                ? { kind: "person", via: "web" }
                : "person"
          }
        />,
      );
      const [mcp = "", web = "", old = ""] = markup
        .split('<div class="turn-group"')
        .slice(1)
        .map((turn) => parts(turn).user);
      expect(mcp).toContain(
        'aria-label="Message from Bob, sent through an MCP token"',
      );
      expect(mcp).toContain("sent through Bob&#x27;s MCP token hd-orch");
      expect(mcp).not.toContain("mcp-token-1");
      for (const turn of [web, old]) {
        expect(turn).toContain('aria-label="Message from Bob"');
        expect(turn).not.toContain("sent through");
        expect(turn).not.toContain("source-mark");
      }
    });

    test("shows the reply as its own message, with the model, the payer, and the usage (#477)", () => {
      const markup = renderToStaticMarkup(
        <ThreadTimeline
          timeline={buildTimeline([
            started("turn-1"),
            reply("turn-1", "Reply one."),
          ])}
          userName={userName}
          payerName={(id) => (id === "user-bob" ? "you" : id)}
          model={() => "opus"}
          billed={() => ({
            inputTokens: 1200,
            outputTokens: 34,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          })}
          messageText={(turnId) => messages[turnId]}
        />,
      );
      const [turn = ""] = markup.split('<div class="turn-group"').slice(1);
      const { user, agent } = parts(turn);
      expect(user).toContain('aria-label="Message from Bob"');
      expect(user).toContain("Please fix the flaky test.");
      for (const text of [
        "Reply one.",
        "Opus",
        "billed to",
        "Running",
        " in · ",
      ])
        expect(user).not.toContain(text);
      expect(agent).toContain('aria-label="Reply from Claude"');
      expect(agent).toContain('class="turn-sender">Claude<');
      expect(agent).toContain(">Opus<");
      // The payer name, not the display name.
      expect(agent).toContain(">billed to you<");
      expect(agent).toContain("Running");
      expect(agent).toContain("1,200 in · 34 out");
      expect(agent).toContain("Reply one.");
      expect(agent).not.toContain("Please fix");
    });

    test("shows the reply message once the turn starts, before any output", () => {
      const [turn = ""] = renderWithMessages([started("turn-1")]);
      const { user, agent } = parts(turn);
      expect(user).toContain("Please fix the flaky test.");
      expect(agent).toContain(">billed to Bob<");
      expect(agent).toContain("Running");
    });

    test("shows why a turn failed or that it was cancelled in the reply message", () => {
      const ended = (turnId: string, outcome: object) => ({
        type: "turn.ended",
        turnId,
        outcome,
      });
      const [failed = "", cancelled = "", completed = ""] = renderWithMessages([
        started("turn-1"),
        ended("turn-1", {
          status: "failed",
          reason: "The husk did not start.",
        }),
        started("turn-2"),
        ended("turn-2", { status: "cancelled" }),
        started("turn-3"),
        ended("turn-3", { status: "completed" }),
      ]);
      expect(parts(failed).agent).toContain("The husk did not start.");
      expect(parts(failed).user).not.toContain("The husk did not start.");
      expect(parts(cancelled).agent).toContain("The turn was cancelled.");
      expect(parts(cancelled).user).not.toContain("cancelled");
      expect(completed).not.toContain("turn-reason");
    });

    test("shows the message when a user event has only a text block next to a tool result", () => {
      const [turn = ""] = renderWithMessages([
        started("turn-1"),
        turnEvent("turn-1", {
          type: "assistant",
          message: {
            id: "msg_tool",
            model: "claude-sonnet-5-5",
            content: [
              { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
            ],
          },
          parent_tool_use_id: null,
        }),
        turnEvent("turn-1", {
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: "ok" },
              {
                type: "text",
                text: "<system-reminder>Be brief.</system-reminder>",
              },
            ],
          },
          parent_tool_use_id: null,
        }),
        reply("turn-1", "Reply one."),
      ]);
      const { user, agent } = parts(turn);
      expect(user).toContain("Please fix the flaky test.");
      // The later text block stays in the reply, next to its tool result.
      expect(agent).toContain("Bash");
      expect(agent).toContain("Be brief.");
      expect(user).not.toContain("Bash");
    });

    test("shows the message once when a user event carries it", () => {
      const [turn = ""] = renderWithMessages([
        started("turn-1"),
        turnEvent("turn-1", {
          type: "user",
          // The event's text can be a shortened copy of the turn's text.
          message: { role: "user", content: "Please fix the flaky…" },
          parent_tool_use_id: null,
        }),
        reply("turn-1", "Reply one."),
      ]);
      expect(turn.split("Please fix the flaky")).toHaveLength(2);
      expect(parts(turn).user).toContain("Please fix the flaky…");
      expect(parts(turn).agent).toContain("Reply one.");
    });
  });

  test("names the sender of a turn that failed before it started", () => {
    // A failed spawn sends turn.ended without turn.started.
    const ended = {
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "failed", reason: "The husk did not start." },
    };
    const markup = renderToStaticMarkup(
      <ThreadTimeline
        timeline={buildTimeline([ended])}
        userName={userName}
        sender={(turnId) => (turnId === "turn-1" ? "user-alice" : undefined)}
      />,
    );
    expect(markup).toContain("Alice");
    expect(markup).not.toContain("Unknown sender");
    expect(markup).toContain("The husk did not start.");
    // Without the page's sender, the turn still renders.
    expect(render([ended]).markup).toContain("Unknown sender");
  });

  test("links a URL of this site in a failed turn's reason, and only such a URL (#437)", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", {
      value: { origin: "https://hd.example.lan" },
      configurable: true,
    });
    try {
      const reason =
        "Rebuild on the Projects page: https://hd.example.lan/projects\n\nBuild error: see https://evil.example.lan/projects and https://hd.example.lan//evil.example.lan/x and https://hd.example.lan/\\evil.example.lan";
      const { markup } = render([
        {
          type: "turn.ended",
          turnId: "turn-1",
          outcome: { status: "failed", reason },
        },
      ]);
      expect(markup).toContain(
        'Projects page: <a href="https://hd.example.lan/projects">https://hd.example.lan/projects</a>\n\nBuild error: see https://evil.example.lan/projects and ',
      );
      // A path that starts with // or \ stays on this site's origin.
      const hrefs = [...markup.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1]);
      expect(hrefs).toEqual([
        "https://hd.example.lan/projects",
        "https://hd.example.lan//evil.example.lan/x",
        "https://hd.example.lan//evil.example.lan",
      ]);
    } finally {
      if (saved) Object.defineProperty(globalThis, "location", saved);
      else Reflect.deleteProperty(globalThis, "location");
    }
  });

  describe("a tool call (#476)", () => {
    const command = "cd /tmp\nls -la\ncat <notes>.txt";
    const bash = (id: string, input: object) =>
      turnEvent("turn-1", {
        type: "assistant",
        message: {
          id: `msg_${id}`,
          model: "claude-sonnet-5-5",
          content: [{ type: "tool_use", id, name: "Bash", input }],
        },
        parent_tool_use_id: null,
      });
    const result = (id: string, isError: boolean) =>
      turnEvent("turn-1", {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: "out",
              is_error: isError,
            },
          ],
        },
        parent_tool_use_id: null,
      });

    test("starts collapsed, also while it runs or after it fails", () => {
      const { markup } = render([
        started("turn-1"),
        bash("t1", { command: "sleep 30" }),
        bash("t2", { command: "false" }),
        result("t2", true),
        bash("t3", { command: "true" }),
        result("t3", false),
      ]);
      const calls = [
        ...markup.matchAll(/<details class="item-tool"[^>]*>/g),
      ].map((m) => m[0]);
      expect(calls).toEqual(Array(3).fill('<details class="item-tool">'));
      expect(markup).toContain('<span class="tool-state">running</span>');
      expect(markup).toContain(
        '<span class="tool-state tool-error">error</span>',
      );
    });

    test("puts the whole summary in title, with its line breaks", () => {
      const { markup } = render([started("turn-1"), bash("t1", { command })]);
      // The text is the same in the title and in the header, and the line
      // breaks stay (the CSS shows them with `white-space: pre-wrap`).
      expect(markup).toContain(
        `<span class="tool-summary" title="cd /tmp\nls -la\ncat &lt;notes&gt;.txt">cd /tmp\nls -la\ncat &lt;notes&gt;.txt</span>`,
      );
    });

    test("has no title when the call has no summary", () => {
      const { markup } = render([started("turn-1"), bash("t1", { x: 1 })]);
      expect(markup).toContain('<span class="tool-summary"></span>');
    });
  });
});
