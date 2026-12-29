import { describe, expect, test } from "bun:test";
import {
  MCP_TOKEN_PREFIX,
  McpTokenNameSchema,
  type PersonTurnSource,
  PersonTurnSourceSchema,
  type Turn,
  TurnSchema,
  type TurnSource,
  TurnSourceSchema,
} from "./browser-api.ts";
import { CreateMcpTokenRequestSchema } from "./browser-api-auth.ts";

// The path of a person's turn (#939). The token value in these tests is a
// dummy value.
const dummyValue = `${MCP_TOKEN_PREFIX}test-token-not-real`;

const web = { kind: "person", via: "web" } satisfies PersonTurnSource;
const mcp = {
  kind: "person",
  via: "mcp",
  tokenId: "mcp-token-1",
  tokenName: "hd-orch",
} satisfies PersonTurnSource;

describe("the path of a person's turn (#939)", () => {
  test("a web turn and an MCP turn parse, and have a different via", () => {
    expect(TurnSourceSchema.parse(web)).toEqual(web);
    expect(TurnSourceSchema.parse(mcp)).toEqual(mcp);
    expect(PersonTurnSourceSchema.parse(web).via).toBe("web");
    expect(PersonTurnSourceSchema.parse(mcp).via).toBe("mcp");
  });

  test("an MCP turn names its token", () => {
    const source = PersonTurnSourceSchema.parse(mcp);
    expect(source.via === "mcp" && source.tokenName).toBe("hd-orch");
    expect(source.via === "mcp" && source.tokenId).toBe("mcp-token-1");
  });

  test("an old person turn with no via still parses, as an unknown path", () => {
    expect(TurnSourceSchema.parse("person")).toBe("person");
    const turn: Turn = {
      id: "turn-1",
      threadId: "thread-1",
      senderUserId: "user-1",
      text: "hello",
      source: "person",
      hopCount: 0,
      model: null,
      effort: null,
      status: "completed",
      reason: null,
      waiting: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      startedAt: "2026-12-01T10:00:01.000Z",
      endedAt: "2026-12-01T10:00:02.000Z",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      },
    };
    expect(TurnSchema.parse(turn)).toEqual(turn);
    expect(TurnSchema.parse({ ...turn, source: mcp }).source).toEqual(mcp);
  });

  test("refuses a person source with a missing, unknown, or extra field", () => {
    for (const source of [
      { kind: "person" },
      { kind: "person", via: "github" },
      { kind: "person", via: "unknown" },
      { kind: "person", via: "mcp" },
      { kind: "person", via: "mcp", tokenId: "mcp-token-1" },
      { kind: "person", via: "mcp", tokenName: "hd-orch" },
      { kind: "person", via: "mcp", tokenId: "", tokenName: "hd-orch" },
      { kind: "person", via: "mcp", tokenId: "mcp-token-1", tokenName: "" },
      { ...web, tokenId: "mcp-token-1", tokenName: "hd-orch" },
      { ...web, tokenName: "hd-orch" },
      { ...mcp, token: dummyValue },
      { ...mcp, tokenValue: dummyValue },
      { ...mcp, kind: "agent" },
    ]) {
      expect(TurnSourceSchema.safeParse(source).success).toBe(false);
    }
  });

  test("a token name never holds a token value", () => {
    for (const tokenName of [
      dummyValue,
      `orch ${dummyValue}`,
      MCP_TOKEN_PREFIX,
      "x".repeat(65),
    ]) {
      expect(McpTokenNameSchema.safeParse(tokenName).success).toBe(false);
      expect(TurnSourceSchema.safeParse({ ...mcp, tokenName }).success).toBe(
        false,
      );
      expect(
        CreateMcpTokenRequestSchema.safeParse({
          name: tokenName,
          scope: "send",
        }).success,
      ).toBe(false);
    }
    expect(McpTokenNameSchema.parse("hd_mcp")).toBe("hd_mcp");
    expect(McpTokenNameSchema.parse("x".repeat(64))).toBe("x".repeat(64));
    expect(
      CreateMcpTokenRequestSchema.parse({ name: " hd-orch ", scope: "send" })
        .name,
    ).toBe("hd-orch");
  });

  test("the other sources still parse", () => {
    for (const source of [
      "github",
      { kind: "agent", threadId: "thread-1", turnId: "turn-1" },
      { kind: "peer", peerId: "peer-1", inReplyTo: null },
      { kind: "wake", wake: "husk" },
    ] satisfies TurnSource[]) {
      expect(TurnSourceSchema.parse(source)).toEqual(source);
    }
  });
});
