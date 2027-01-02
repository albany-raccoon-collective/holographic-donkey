// A fake Anthropic Messages server for tests of a real harness, such as the
// seed contract test (#1088). It keeps the JSON body of each request, and
// answers each one with one streamed text block, `FAKE-OK`. With `toolCall`,
// it answers a request whose last message has no `tool_result` with one
// streamed `tool_use` block of that tool (#1069). It checks no credential:
// the tests give the harness a dummy key.

export interface FakeAnthropic {
  /** The origin, such as `http://127.0.0.1:1234`. */
  url: string;
  /** The JSON body of each `POST /v1/messages`, in order. */
  requests: unknown[];
  /** The `x-api-key` header of each of these requests, in the same order. */
  keys: (string | null)[];
  stop: () => void;
}

/** The text of each answer. */
export const FAKE_ANSWER = "FAKE-OK";

export interface FakeAnthropicOptions {
  /** The tool call of each request whose last message has no `tool_result`. */
  toolCall?: { name: string; input: Record<string, unknown> };
}

/** The `id` of the `tool_use` block of `toolCall`. */
export const FAKE_TOOL_USE_ID = "toolu_fake_1";

function hasToolResult(body: { messages?: unknown }): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const content = (messages[messages.length - 1] as { content?: unknown })
    ?.content;
  return (
    Array.isArray(content) &&
    content.some((part) => (part as { type?: unknown })?.type === "tool_result")
  );
}

export function startFakeAnthropic(
  options: FakeAnthropicOptions = {},
): FakeAnthropic {
  const requests: unknown[] = [];
  const keys: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || !url.pathname.endsWith("/v1/messages")) {
        // Such as `count_tokens`, or a HEAD check. Claude Code needs no answer.
        return Response.json(
          { type: "error", error: { type: "not_found_error" } },
          { status: 404 },
        );
      }
      const body = (await req.json()) as {
        model?: string;
        stream?: boolean;
        messages?: unknown;
      };
      requests.push(body);
      keys.push(req.headers.get("x-api-key"));
      const model = body.model ?? "claude-test";
      const message = {
        id: `msg_fake_${requests.length}`,
        type: "message",
        role: "assistant",
        model,
        content: [] as unknown[],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      };
      if (!body.stream) {
        return Response.json({
          ...message,
          content: [{ type: "text", text: FAKE_ANSWER }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 2 },
        });
      }
      const tool = options.toolCall;
      if (tool && body.stream && !hasToolResult(body)) {
        return sse([
          { type: "message_start", message },
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: FAKE_TOOL_USE_ID,
              name: tool.name,
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(tool.input),
            },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 4 },
          },
          { type: "message_stop" },
        ]);
      }
      const events = [
        { type: "message_start", message },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: FAKE_ANSWER },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 2 },
        },
        { type: "message_stop" },
      ];
      return sse(events);
    },
  });
  function sse(
    events: ({ type: string } & Record<string, unknown>)[],
  ): Response {
    return new Response(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    keys,
    stop: () => server.stop(true),
  };
}
