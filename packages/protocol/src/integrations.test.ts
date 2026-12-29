import { describe, expect, test } from "bun:test";
import {
  TURN_START_OPTIONAL_FIELDS,
  type TurnStart,
  TurnStartSchema,
  withAcceptedFields,
} from "./agent-events.ts";
import { FakeControlPlane, FakeHostAgent } from "./fakes.ts";
import {
  DEFAULT_MCP_SERVER,
  HostMessageSchema,
  type HuskMcp,
  HuskMcpSchema,
  huskMcpServer,
  IntegrationNameSchema,
  type McpServerName,
  McpServerNameSchema,
} from "./host-protocol.ts";
import {
  RelayMcpBodySchema,
  RelayMcpRequestSchema,
  splitRelayMcpBody,
} from "./husk.ts";
import type { JsonRpcCall } from "./json-rpc.ts";
import { PROTOCOL_VERSION } from "./versioning.ts";
import { createTransportPair } from "./wire.ts";

// The MCP server name of a husk's MCP call, and the integrations of a turn
// (#491 I1 A1, #493).

const SERVERS = ["hd", "amp", "notion", "discord"] as const;
const UNKNOWN_SERVERS: unknown[] = [
  "github",
  "HD",
  "Notion",
  "",
  " hd",
  null,
  1,
  ["hd"],
  { name: "hd" },
];

const toolsList = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
} satisfies JsonRpcCall;
const initialized = {
  jsonrpc: "2.0",
  method: "notifications/initialized",
} satisfies JsonRpcCall;

const huskMcp: HuskMcp = {
  type: "husk.mcp",
  requestId: "mcp-1",
  huskId: "husk-1",
  turnId: "turn-1",
  turnIdFrom: "host",
  message: toolsList,
};

test("the protocol version is 20", () => {
  expect(PROTOCOL_VERSION).toBe(20);
});

test("the server names are hd and the three integrations, and the default is hd", () => {
  expect(McpServerNameSchema.options).toEqual([...SERVERS]);
  expect(IntegrationNameSchema.options).toEqual(["amp", "notion", "discord"]);
  expect(DEFAULT_MCP_SERVER).toBe("hd");
});

describe("husk.mcp names its MCP server", () => {
  test("a husk.mcp with no server parses, and its server is hd", () => {
    const parsed = HuskMcpSchema.parse(huskMcp);
    expect("server" in parsed).toBe(false);
    expect(huskMcpServer(parsed)).toBe("hd");
    expect(huskMcpServer(HostMessageSchema.parse(huskMcp) as HuskMcp)).toBe(
      "hd",
    );
  });

  for (const server of SERVERS) {
    test(`a husk.mcp with server ${server} parses, and keeps it`, () => {
      const parsed = HuskMcpSchema.parse({ ...huskMcp, server });
      expect(parsed.server).toBe(server);
      expect(huskMcpServer(parsed)).toBe(server);
      expect(HostMessageSchema.parse({ ...huskMcp, server })).toEqual({
        ...huskMcp,
        server,
      });
    });
  }

  for (const server of UNKNOWN_SERVERS) {
    test(`a husk.mcp with server ${JSON.stringify(server)} fails schema parsing`, () => {
      expect(HuskMcpSchema.safeParse({ ...huskMcp, server }).success).toBe(
        false,
      );
      expect(HostMessageSchema.safeParse({ ...huskMcp, server }).success).toBe(
        false,
      );
    });
  }

  test("server goes on husk.mcp, not in its message", () => {
    expect(
      HuskMcpSchema.safeParse({
        ...huskMcp,
        message: { ...toolsList, server: "notion" },
      }).success,
    ).toBe(false);
  });
});

describe("the POST /mcp body can name its MCP server", () => {
  for (const [name, message] of [
    ["a request", toolsList],
    ["a notification", initialized],
  ] as const) {
    test(`${name} with no server parses, and splits to server hd and the message`, () => {
      const body = RelayMcpBodySchema.parse(message);
      expect(splitRelayMcpBody(body)).toEqual({ server: "hd", message });
    });

    for (const server of SERVERS) {
      test(`${name} with server ${server} splits to that server and the message without server`, () => {
        const body = RelayMcpBodySchema.parse({ ...message, server });
        const split = splitRelayMcpBody(body);
        expect(split).toEqual({ server, message });
        expect("server" in split.message).toBe(false);
        // The parts make a valid husk.mcp.
        expect(
          HuskMcpSchema.parse({
            ...huskMcp,
            server: split.server,
            message: split.message,
          }),
        ).toEqual({ ...huskMcp, server, message });
      });
    }

    for (const server of UNKNOWN_SERVERS) {
      test(`${name} with server ${JSON.stringify(server)} fails schema parsing`, () => {
        expect(
          RelayMcpBodySchema.safeParse({ ...message, server }).success,
        ).toBe(false);
      });
    }

    test(`${name} with a huskId or a turnId is still refused`, () => {
      for (const extra of [{ huskId: "husk-2" }, { turnId: "turn-2" }]) {
        expect(
          RelayMcpBodySchema.safeParse({ ...message, server: "hd", ...extra })
            .success,
        ).toBe(false);
        expect(
          RelayMcpBodySchema.safeParse({ ...message, ...extra }).success,
        ).toBe(false);
      }
    });

    test(`RelayMcpRequestSchema still refuses ${name} with a server, so an older host agent never puts server in message`, () => {
      expect(RelayMcpRequestSchema.safeParse(message).success).toBe(true);
      for (const server of SERVERS) {
        expect(
          RelayMcpRequestSchema.safeParse({ ...message, server }).success,
        ).toBe(false);
      }
    });
  }

  test("splitRelayMcpBody does not change its input", () => {
    const body = RelayMcpBodySchema.parse({ ...toolsList, server: "amp" });
    splitRelayMcpBody(body);
    expect(body).toEqual({ ...toolsList, server: "amp" });
  });
});

describe("the fakes pass server through", () => {
  async function connected() {
    const host = new FakeHostAgent({ hostId: "chocolate" });
    const cp = new FakeControlPlane();
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    await host.connect(hostEnd);
    return { host, cp };
  }

  test("callMcp with no server sends a husk.mcp with no server", async () => {
    const { host, cp } = await connected();
    await host.callMcp("husk-1", "turn-1", initialized);
    expect(cp.mcpRequests).toHaveLength(1);
    const [sent] = cp.mcpRequests as [HuskMcp];
    expect("server" in sent).toBe(false);
    expect(huskMcpServer(sent)).toBe("hd");
  });

  test("callMcp sends each server unchanged, and the control plane fake answers each one", async () => {
    const { host, cp } = await connected();
    for (const server of SERVERS) {
      expect(
        await host.callMcp("husk-1", "turn-1", initialized, "host", server),
      ).toEqual({ ok: true, accepted: true });
    }
    expect(cp.mcpRequests.map((r) => r.server)).toEqual([...SERVERS]);
    expect(cp.mcpRequests.map(huskMcpServer)).toEqual<McpServerName[]>([
      ...SERVERS,
    ]);
  });
});

describe("turn.start names the integrations of the turn", () => {
  const start: TurnStart = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Read the Notion page",
    resumeSessionId: null,
    model: null,
    ghToken: null,
    integrations: ["notion", "discord"],
  };

  test("integrations is an optional turn.start field", () => {
    expect(TURN_START_OPTIONAL_FIELDS).toContain("integrations");
    expect(TurnStartSchema.parse(start)).toEqual(start);
    const { integrations: _, ...without } = start;
    expect(TurnStartSchema.parse(without)).toEqual(without);
    expect(
      TurnStartSchema.parse({ ...start, integrations: [] }).integrations,
    ).toEqual([]);
    expect(
      TurnStartSchema.parse({
        ...start,
        integrations: ["amp", "notion", "discord"],
      }).integrations,
    ).toEqual(["amp", "notion", "discord"]);
  });

  const refused: [string, unknown][] = [
    ["hd", ["hd"]],
    ["hd with an integration", ["notion", "hd"]],
    ["a name two times", ["notion", "notion"]],
    ["a name two times among others", ["amp", "discord", "amp"]],
    ["an unknown name", ["github"]],
    ["a name in capitals", ["Notion"]],
    ["null", null],
    ["a string", "notion"],
  ];
  for (const [name, integrations] of refused) {
    test(`integrations with ${name} fails schema parsing`, () => {
      expect(
        TurnStartSchema.safeParse({ ...start, integrations }).success,
      ).toBe(false);
    });
  }

  test("withAcceptedFields drops integrations for a runner that does not accept it", () => {
    const { integrations: _, ...without } = start;
    const forOlder = withAcceptedFields(start, ["effort", "turnIdEnv"]);
    expect(forOlder).toEqual(without);
    expect("integrations" in forOlder).toBe(false);
    expect(withAcceptedFields(start, ["integrations"])).toEqual(start);
    expect(
      TurnStartSchema.omit({ integrations: true }).strict().safeParse(forOlder)
        .success,
    ).toBe(true);
  });
});
