import { describe, expect, test } from "bun:test";
import { FakeControlPlane, FakeHostAgent } from "./fakes.ts";
import {
  ControlPlaneMessageSchema,
  HostMessageSchema,
  type HuskMcp,
  HuskMcpResultSchema,
  HuskMcpSchema,
} from "./host-protocol.ts";
import {
  parseRelayTurnIdHeader,
  RELAY_BAD_REQUEST_STATUS,
  RELAY_MCP_ENDPOINT,
  RELAY_MCP_MAX_BODY_BYTES,
  RELAY_PAYLOAD_TOO_LARGE_STATUS,
  RELAY_TURN_ID_HEADER,
  RelayMcpRequestSchema,
  RelayMcpResponseSchema,
  relayMcpStatus,
} from "./husk.ts";
import { type JsonRpcCall, JsonRpcResponseSchema } from "./json-rpc.ts";
import { PROTOCOL_VERSION } from "./versioning.ts";
import {
  createTransportPair,
  decodeHostMessage,
  encodeControl,
} from "./wire.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function connect(host: FakeHostAgent, cp: FakeControlPlane) {
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  return host.connect(hostEnd);
}

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: { roots: { listChanged: true }, unknownCapability: {} },
    clientInfo: { name: "bridge", version: "1.0.0" },
  },
} satisfies JsonRpcCall;
const toolsList = {
  jsonrpc: "2.0",
  id: "list-1",
  method: "tools/list",
} satisfies JsonRpcCall;
const toolsCall = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: {
    name: "start_thread",
    arguments: { projectId: "project-1", text: "hi", clientId: "u-1" },
    _meta: { progressToken: 7, futureField: [1, { a: null }] },
  },
} satisfies JsonRpcCall;
const initialized = {
  jsonrpc: "2.0",
  method: "notifications/initialized",
} satisfies JsonRpcCall;

describe("POST /mcp takes one JSON-RPC request or notification", () => {
  test("the endpoint is POST /mcp, with limits of 1 MiB, 400, and 413", () => {
    expect(RELAY_MCP_ENDPOINT).toEqual({ method: "POST", path: "/mcp" });
    expect(RELAY_MCP_MAX_BODY_BYTES).toBe(1024 * 1024);
    expect(RELAY_BAD_REQUEST_STATUS).toBe(400);
    expect(RELAY_PAYLOAD_TOO_LARGE_STATUS).toBe(413);
  });

  for (const [name, body] of [
    ["initialize", initialize],
    ["tools/list", toolsList],
    ["tools/call", toolsCall],
    ["a notification", initialized],
  ] as const) {
    test(`${name} is accepted, with every field of params kept`, () => {
      const parsed = RelayMcpRequestSchema.parse(body);
      expect(parsed).toEqual(body);
    });
  }

  const malformed: [string, unknown][] = [
    ["a batch", [toolsList, initialized]],
    ["an empty batch", []],
    ["no jsonrpc", { id: 1, method: "tools/list" }],
    ["jsonrpc 1.0", { ...toolsList, jsonrpc: "1.0" }],
    ["a huskId", { ...toolsCall, huskId: "husk-2" }],
    ["a huskId in a notification", { ...initialized, huskId: "husk-2" }],
    ["a turnId", { ...toolsCall, turnId: "turn-2" }],
    ["a turnId in a notification", { ...initialized, turnId: "turn-2" }],
    ["no method", { jsonrpc: "2.0", id: 1 }],
    ["an empty method", { ...toolsList, method: "" }],
    ["a null id", { ...toolsList, id: null }],
    ["a fractional id", { ...toolsList, id: 1.5 }],
    ["params as an array", { ...toolsList, params: [1, 2] }],
    ["an answer instead of a call", { jsonrpc: "2.0", id: 1, result: {} }],
    ["a husk.mcp message", { type: "husk.mcp", message: toolsList }],
    ["a JSON string", "tools/list"],
  ];
  for (const [name, body] of malformed) {
    test(`a body with ${name} is refused`, () => {
      expect(RelayMcpRequestSchema.safeParse(body).success).toBe(false);
    });
  }
});

describe("husk.mcp.result carries the JSON-RPC answer unchanged", () => {
  test("a result keeps unknown fields", () => {
    const answer = {
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [{ type: "text", text: "started", annotations: { x: 1 } }],
        structuredContent: { threadId: "thread-1" },
        isError: false,
        futureField: { deep: [true] },
      },
    };
    expect(JsonRpcResponseSchema.parse(answer) as unknown).toEqual(answer);
    const message = {
      type: "husk.mcp.result",
      requestId: "mcp-1",
      response: { ok: true, answer },
    };
    expect(HuskMcpResultSchema.parse(message) as unknown).toEqual(message);
  });

  test("a JSON-RPC error keeps its data", () => {
    const answer = {
      jsonrpc: "2.0",
      id: "list-1",
      error: { code: -32602, message: "bad params", data: { field: "name" } },
    };
    expect(JsonRpcResponseSchema.parse(answer) as unknown).toEqual(answer);
  });

  test("a notification is accepted with no answer", () => {
    expect(
      RelayMcpResponseSchema.safeParse({ ok: true, accepted: true }).success,
    ).toBe(true);
    expect(
      RelayMcpResponseSchema.safeParse({ ok: true, accepted: false }).success,
    ).toBe(false);
  });

  const malformed: [string, unknown][] = [
    [
      "an answer with result and error",
      { jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "x" } },
    ],
    ["an answer with no id", { jsonrpc: "2.0", result: {} }],
    ["an answer with no jsonrpc", { id: 1, result: {} }],
    ["a result that is not an object", { jsonrpc: "2.0", id: 1, result: 3 }],
  ];
  for (const [name, answer] of malformed) {
    test(`${name} is refused`, () => {
      expect(
        RelayMcpResponseSchema.safeParse({ ok: true, answer }).success,
      ).toBe(false);
    });
  }

  test("only no-active-turn and unavailable are relay errors", () => {
    const error = (code: string) => ({
      ok: false,
      error: { code, message: "no" },
    });
    expect(
      RelayMcpResponseSchema.safeParse(error("no-active-turn")).success,
    ).toBe(true);
    expect(RelayMcpResponseSchema.safeParse(error("unavailable")).success).toBe(
      true,
    );
    expect(
      RelayMcpResponseSchema.safeParse(error("repo-not-allowed")).success,
    ).toBe(false);
  });
});

test("the relay status is 200 for an answer or an accepted notification, 403 for no-active-turn, and 503 for unavailable", () => {
  const answer = { jsonrpc: "2.0" as const, id: 1, result: {} };
  expect(relayMcpStatus({ ok: true, answer })).toBe(200);
  // A tool error is inside the answer, so it is still 200.
  expect(
    relayMcpStatus({
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "no" }], isError: true },
      },
    }),
  ).toBe(200);
  // A JSON-RPC error is inside the answer too, so it is also 200.
  expect(
    relayMcpStatus({
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "no method" },
      },
    }),
  ).toBe(200);
  expect(relayMcpStatus({ ok: true, accepted: true })).toBe(200);
  expect(
    relayMcpStatus({
      ok: false,
      error: { code: "no-active-turn", message: "no turn" },
    }),
  ).toBe(403);
  expect(
    relayMcpStatus({
      ok: false,
      error: { code: "unavailable", message: "no connection" },
    }),
  ).toBe(503);
});

test("husk.mcp goes only from the host agent, and husk.mcp.result only from the control plane", () => {
  const request = {
    type: "husk.mcp",
    requestId: "mcp-1",
    huskId: "husk-1",
    turnId: "turn-1",
    turnIdFrom: "host",
    message: toolsCall,
  };
  const result = {
    type: "husk.mcp.result",
    requestId: "mcp-1",
    response: { ok: true, accepted: true },
  };
  expect(HostMessageSchema.safeParse(request).success).toBe(true);
  expect(ControlPlaneMessageSchema.safeParse(request).success).toBe(false);
  expect(ControlPlaneMessageSchema.safeParse(result).success).toBe(true);
  expect(HostMessageSchema.safeParse(result).success).toBe(false);
  // huskId is a husk ID, never a path, and is required.
  expect(HuskMcpSchema.safeParse({ ...request, huskId: "../h" }).success).toBe(
    false,
  );
  const { huskId: _, ...noHusk } = request;
  expect(HuskMcpSchema.safeParse(noHusk).success).toBe(false);
  // turnId is required and is a non-empty ID (#592).
  const { turnId: __, ...noTurn } = request;
  expect(HuskMcpSchema.safeParse(noTurn).success).toBe(false);
  expect(HostMessageSchema.safeParse(noTurn).success).toBe(false);
  expect(HuskMcpSchema.safeParse({ ...request, turnId: "" }).success).toBe(
    false,
  );
  expect(HuskMcpSchema.safeParse({ ...request, turnId: null }).success).toBe(
    false,
  );
  expect(
    HuskMcpSchema.safeParse({ ...request, message: [toolsCall] }).success,
  ).toBe(false);
  // turnIdFrom says where turnId came from, and is required (#616).
  expect(
    HuskMcpSchema.safeParse({ ...request, turnIdFrom: "husk" }).success,
  ).toBe(true);
  const { turnIdFrom: ___, ...noFrom } = request;
  expect(HuskMcpSchema.safeParse(noFrom).success).toBe(false);
  expect(
    HuskMcpSchema.safeParse({ ...request, turnIdFrom: "relay" }).success,
  ).toBe(false);
  expect(
    HuskMcpSchema.safeParse({ ...request, turnIdFrom: "husk", turnId: "" })
      .success,
  ).toBe(false);
});

test("x-hd-turn-id is optional, at most once, and an Id (#616)", () => {
  expect(RELAY_TURN_ID_HEADER).toBe("x-hd-turn-id");
  expect(parseRelayTurnIdHeader(undefined)).toEqual({ ok: true, turnId: null });
  expect(parseRelayTurnIdHeader([])).toEqual({ ok: true, turnId: null });
  expect(parseRelayTurnIdHeader(["turn-1"])).toEqual({
    ok: true,
    turnId: "turn-1",
  });
  // An Id can hold a comma, so the values are never split.
  expect(parseRelayTurnIdHeader(["a,b"])).toEqual({ ok: true, turnId: "a,b" });
  expect(parseRelayTurnIdHeader(["t".repeat(128)]).ok).toBe(true);
  expect(parseRelayTurnIdHeader(["turn-1", "turn-1"])).toEqual({
    ok: false,
    message: "The request has the x-hd-turn-id header more than once.",
  });
  expect(parseRelayTurnIdHeader(["turn-1", "turn-2"]).ok).toBe(false);
  expect(parseRelayTurnIdHeader([""])).toEqual({
    ok: false,
    message: "The x-hd-turn-id header is not a valid ID.",
  });
  expect(parseRelayTurnIdHeader(["t".repeat(129)]).ok).toBe(false);
});

test("the fake host agent sends turnIdFrom host by default, and husk when a test names it (#616)", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane({
    mcp: () => ({ ok: true, accepted: true }),
  });
  await connect(host, cp);
  await host.callMcp("husk-1", "turn-1", initialized);
  await host.callMcp("husk-1", "turn-2", initialized, "husk");
  expect(
    cp.mcpRequests.map(({ turnId, turnIdFrom }) => ({ turnId, turnIdFrom })),
  ).toEqual([
    { turnId: "turn-1", turnIdFrom: "host" },
    { turnId: "turn-2", turnIdFrom: "husk" },
  ]);
});

test("a call through both fakes gets its answer, and a notification is accepted", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane({
    mcp: ({ message }) =>
      "id" in message
        ? {
            ok: true,
            answer: {
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: message.method }] },
            },
          }
        : { ok: true, accepted: true },
  });
  await connect(host, cp);

  expect(await host.callMcp("husk-1", "turn-1", toolsCall)).toEqual({
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: "tools/call" }] },
    },
  });
  expect(await host.callMcp("husk-1", "turn-1", initialized)).toEqual({
    ok: true,
    accepted: true,
  });
  expect(await host.callMcp("husk-1", "turn-2", toolsList)).toEqual({
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: "list-1",
      result: { content: [{ type: "text", text: "tools/list" }] },
    },
  });
  // The control plane got the message unchanged, with the host's huskId and
  // the turnId of each call.
  expect(cp.mcpRequests.map((r) => [r.huskId, r.turnId, r.message])).toEqual([
    ["husk-1", "turn-1", toolsCall],
    ["husk-1", "turn-1", initialized],
    ["husk-1", "turn-2", toolsList],
  ]);
});

test("the default fake control plane answers a request with method not found", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  expect(await host.callMcp("husk-1", "turn-1", toolsList)).toEqual({
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: "list-1",
      error: { code: -32601, message: "no method tools/list" },
    },
  });
  expect(await host.callMcp("husk-1", "turn-1", initialized)).toEqual({
    ok: true,
    accepted: true,
  });
});

test("an unanswered husk.mcp is sent again after a reconnect, and gets its answer", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  let drop = true;
  const cp = new FakeControlPlane({
    mcp: ({ message }) => {
      if (drop) return undefined;
      return {
        ok: true,
        answer: {
          jsonrpc: "2.0",
          id: (message as { id: number | string }).id,
          result: {},
        },
      };
    },
  });
  await connect(host, cp);

  let answer: unknown;
  void host.callMcp("husk-1", "turn-1", toolsCall).then((a) => {
    answer = a;
  });
  await settle();
  expect(cp.mcpRequests).toHaveLength(1);
  expect(answer).toBeUndefined();

  host.disconnect();
  await settle();
  // Turn T2 starts while the host agent is away, and makes a call of its own.
  void host.callMcp("husk-1", "turn-2", toolsList);
  drop = false;
  await connect(host, cp);
  await settle();

  expect(answer).toEqual({
    ok: true,
    answer: { jsonrpc: "2.0", id: 2, result: {} },
  });
  // The same request ID came again, so the control plane can see the repeat.
  // It keeps the first turnId, not the turn that runs now (#592).
  const [first, second, third] = cp.mcpRequests as [HuskMcp, HuskMcp, HuskMcp];
  expect(cp.mcpRequests).toHaveLength(3);
  expect(first.turnId).toBe("turn-1");
  expect(second).toEqual(first);
  expect(third.turnId).toBe("turn-2");
  expect(third.message).toEqual(toolsList);

  // An answered call is not sent again after the next reconnect.
  host.disconnect();
  await settle();
  await connect(host, cp);
  await settle();
  expect(cp.mcpRequests).toHaveLength(3);
});

test("a late second answer to one requestId changes nothing: the call resolves once, with the first answer", async () => {
  const [hostEnd, cpEnd] = createTransportPair();
  const answer = (requestId: string, text: string) =>
    encodeControl({
      type: "husk.mcp.result",
      requestId,
      response: {
        ok: true,
        answer: {
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text }] },
        },
      },
    });
  cpEnd.onFrame = (frame) => {
    const message = decodeHostMessage(frame as string);
    if (message.type === "register") {
      cpEnd.send(
        encodeControl({
          type: "register.accepted",
          heartbeatIntervalMs: 10_000,
        }),
      );
    } else if (message.type === "husk.mcp") {
      // The first answer, then a late one, as after a resend.
      cpEnd.send(answer(message.requestId, "first"));
      cpEnd.send(answer(message.requestId, "late"));
    }
  };
  const host = new FakeHostAgent({ hostId: "chocolate" });
  await host.connect(hostEnd);

  const answers: unknown[] = [];
  const call = host.callMcp("husk-1", "turn-1", toolsCall);
  void call.then((a) => answers.push(a));
  await settle();

  expect(answers).toEqual([
    {
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "first" }] },
      },
    },
  ]);
  expect(host.connected).toBe(true);
});

test("a host agent with protocol version 16 is refused with the text to upgrade it", async () => {
  expect(PROTOCOL_VERSION).toBe(17);
  const host = new FakeHostAgent({ hostId: "chocolate", protocolVersion: 16 });
  const cp = new FakeControlPlane();
  const reply = await connect(host, cp);
  expect(reply).toEqual({
    type: "register.rejected",
    reason: "incompatible-protocol",
    requiredProtocolVersion: 17,
    message:
      "This control plane needs host protocol version 17, but the host agent speaks version 16. Upgrade the host agent.",
  });
});

test("the fake host agent sends husk.mcp as an encoded frame that the validators read", () => {
  const [hostEnd, cpEnd] = createTransportPair();
  const frames: string[] = [];
  cpEnd.onFrame = (frame) => frames.push(frame as string);
  const host = new FakeHostAgent({ hostId: "chocolate" });
  void host.connect(hostEnd);
  void host.callMcp("husk-1", "turn-1", toolsList);
  return settle().then(() => {
    const messages = frames.map(decodeHostMessage);
    expect(messages.map((m) => m.type)).toEqual(["register", "husk.mcp"]);
  });
});
