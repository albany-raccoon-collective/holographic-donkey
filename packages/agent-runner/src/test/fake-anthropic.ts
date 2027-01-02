// A fake Anthropic Messages server for tests of a real harness, such as the
// seed contract test (#1088). It keeps the JSON body of each request, and
// answers each one with one streamed text block, `FAKE-OK`. It checks no
// credential: the tests give the harness a dummy key.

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

export function startFakeAnthropic(): FakeAnthropic {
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
      const body = (await req.json()) as { model?: string; stream?: boolean };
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
      return new Response(
        events
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    keys,
    stop: () => server.stop(true),
  };
}
