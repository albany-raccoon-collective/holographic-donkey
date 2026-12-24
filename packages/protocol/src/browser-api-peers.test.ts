import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { type TurnSource, TurnSourceSchema } from "./browser-api.ts";
import * as peers from "./browser-api-peers.ts";
import {
  CreatePeerRequestSchema,
  CreatePeerTokenRequestSchema,
  CreatePeerTokenResponseSchema,
  PEER_TOKEN_PREFIX,
  PeerDescriptionSchema,
  PeerListResponseSchema,
  PeerMessageListResponseSchema,
  PeerMessageViewSchema,
  PeerModeSchema,
  PeerNameSchema,
  PeerResponseSchema,
  PeerTokenViewSchema,
  PeerViewSchema,
  UpdatePeerRequestSchema,
} from "./browser-api-peers.ts";
import { peerExamples } from "./fixtures.ts";

describe("TurnSourceSchema (#705)", () => {
  test("parses all four forms", () => {
    for (const source of [
      "person",
      "github",
      { kind: "agent", threadId: "thread-1", turnId: "turn-1" },
      { kind: "peer", peerId: "peer-1", inReplyTo: null },
      { kind: "peer", peerId: "peer-1", inReplyTo: "pmsg-1" },
    ] satisfies TurnSource[]) {
      expect(TurnSourceSchema.parse(source)).toEqual(source);
    }
  });

  test("refuses a peer source with no peerId, or with a field it does not know", () => {
    for (const source of [
      { kind: "peer", inReplyTo: null },
      { kind: "peer", peerId: "", inReplyTo: null },
      { kind: "peer", peerId: "peer-1" },
      { kind: "peer", peerId: "peer-1", inReplyTo: null, token: "x" },
      { kind: "peer", threadId: "thread-1", turnId: "turn-1" },
      { kind: "outside", peerId: "peer-1", inReplyTo: null },
      "peer",
    ]) {
      expect(TurnSourceSchema.safeParse(source).success).toBe(false);
    }
  });
});

describe("a peer name", () => {
  test("takes 1 to 64 letters, digits, - and _", () => {
    for (const name of ["chocolate-deploy", "a", "A_9-z", "x".repeat(64)]) {
      expect(PeerNameSchema.parse(name)).toBe(name);
    }
  });

  test("refuses a space, more than 64 characters, and other characters", () => {
    for (const name of [
      "chocolate deploy",
      " a",
      "x".repeat(65),
      "",
      "a.b",
      "a/b",
      "pëer",
      "a\n",
    ]) {
      expect(PeerNameSchema.safeParse(name).success).toBe(false);
      expect(
        CreatePeerRequestSchema.safeParse({ name, mode: "off" }).success,
      ).toBe(false);
    }
  });
});

test("the fixtures parse with the response schemas", () => {
  const { deployAgent, newPeer, fromPeer, toPeer, fromPeerSource } =
    peerExamples;
  expect(
    PeerListResponseSchema.parse({ peers: [deployAgent, newPeer] }),
  ).toEqual({ peers: [deployAgent, newPeer] });
  expect(PeerResponseSchema.parse({ peer: newPeer }).peer.token).toBeNull();
  expect(
    PeerMessageListResponseSchema.parse({ messages: [toPeer, fromPeer] }),
  ).toEqual({ messages: [toPeer, fromPeer] });
  expect(TurnSourceSchema.parse(fromPeerSource)).toEqual(fromPeerSource);
});

test("a peer view and a message view refuse fields they do not know", () => {
  const { deployAgent, toPeer } = peerExamples;
  for (const extra of [{ value: "hd_peer_x" }, { hash: "x" }, { text: "x" }]) {
    expect(PeerViewSchema.safeParse({ ...deployAgent, ...extra }).success).toBe(
      false,
    );
    expect(
      PeerViewSchema.safeParse({
        ...deployAgent,
        token: { ...deployAgent.token, ...extra },
      }).success,
    ).toBe(false);
    expect(
      PeerMessageViewSchema.safeParse({ ...toPeer, ...extra }).success,
    ).toBe(false);
  }
  for (const field of ["direction", "state"] as const) {
    expect(
      PeerMessageViewSchema.safeParse({ ...toPeer, [field]: "sent" }).success,
    ).toBe(false);
  }
  expect(PeerViewSchema.safeParse({ ...deployAgent, mode: "on" }).success).toBe(
    false,
  );
});

/** Each field of an object schema in `schema`, as `path` → the field schema. */
function fields(
  schema: z.ZodType,
  path: string,
  out: Map<string, z.ZodType>,
): Map<string, z.ZodType> {
  const def = schema._zod.def as unknown as Record<string, unknown> & {
    type: string;
  };
  switch (def.type) {
    case "object":
      for (const [key, field] of Object.entries(
        def.shape as Record<string, z.ZodType>,
      )) {
        out.set(`${path}.${key}`, field);
        fields(field, `${path}.${key}`, out);
      }
      break;
    case "optional":
    case "nullable":
    case "default":
      fields(def.innerType as z.ZodType, path, out);
      break;
    case "array":
      fields(def.element as z.ZodType, `${path}[]`, out);
      break;
    case "union":
      for (const option of def.options as z.ZodType[])
        fields(option, path, out);
      break;
  }
  return out;
}

test("no schema has a field for a token value, except the token creation response", () => {
  const all = new Map<string, z.ZodType>();
  fields(TurnSourceSchema, "TurnSourceSchema", all);
  for (const [name, value] of Object.entries(peers)) {
    if (name.endsWith("Schema") && typeof value === "object") {
      fields(value as z.ZodType, name, all);
    }
  }
  // The walk reaches the schemas, so the check below means something.
  expect(all.has("PeerViewSchema.token.expiresAt")).toBe(true);
  expect(all.has("PeerListResponseSchema.peers[].token.lastUsedAt")).toBe(true);
  const secret = [...all.keys()].filter((path) =>
    /\.\w*(value|hash|secret|bearer|password)$/i.test(path),
  );
  expect(secret).toEqual(["CreatePeerTokenResponseSchema.value"]);
  // Each `token` field is the token view, with no value.
  for (const [path, schema] of all) {
    if (path.endsWith(".token")) {
      const view = fields(schema, "", new Map());
      expect([...view.keys()].sort()).toEqual([
        ".expired",
        ".expiresAt",
        ".lastUsedAt",
      ]);
    }
  }
});

test("a token creation response holds a peer token and its view", () => {
  const token = peerExamples.deployAgent.token;
  const value = `${PEER_TOKEN_PREFIX}test-token-not-real`;
  expect(CreatePeerTokenResponseSchema.parse({ value, token })).toEqual({
    value,
    token,
  });
  for (const bad of ["hdm_test-token-not-real", "test-token-not-real", ""]) {
    expect(
      CreatePeerTokenResponseSchema.safeParse({ value: bad, token }).success,
    ).toBe(false);
  }
  expect(CreatePeerTokenRequestSchema.parse({})).toEqual({ expiresInDays: 30 });
  expect(
    CreatePeerTokenRequestSchema.safeParse({ expiresInDays: 365 }).success,
  ).toBe(false);
});

test("a new peer is off by default, with no description and no linked thread", () => {
  expect(CreatePeerRequestSchema.parse({ name: "chocolate-deploy" })).toEqual({
    name: "chocolate-deploy",
    description: "",
    mode: "off",
    threadIds: [],
  });
  const tooMany = Array.from({ length: 101 }, (_, i) => `thread-${i}`);
  for (const body of [
    { name: "p", mode: "closed" },
    { name: "p", description: "line 1\nline 2" },
    { name: "p", description: "x".repeat(501) },
    { name: "p", threadIds: tooMany },
    { name: "p", allowedSenderUserIds: tooMany },
    { name: "p", threadIds: [""] },
  ]) {
    expect(CreatePeerRequestSchema.safeParse(body).success).toBe(false);
  }
});

test("a peer update changes only the fields it gives", () => {
  expect(UpdatePeerRequestSchema.parse({})).toEqual({});
  expect(UpdatePeerRequestSchema.parse({ mode: "open" })).toEqual({
    mode: "open",
  });
  expect(UpdatePeerRequestSchema.safeParse({ name: "a b" }).success).toBe(
    false,
  );
});

test("a message view takes turnId null in both directions", () => {
  const { toPeer, fromPeer } = peerExamples;
  for (const view of [toPeer, fromPeer]) {
    const message = { ...view, turnId: null };
    expect(PeerMessageViewSchema.parse(message)).toEqual(message);
  }
});

test("a token view takes lastUsedAt null before the first use", () => {
  const token = {
    expiresAt: "2027-01-22T10:00:00.000Z",
    lastUsedAt: null,
    expired: false,
  };
  expect(PeerTokenViewSchema.parse(token)).toEqual(token);
});

test("the peer modes are off, reply-only, and open, and no other", () => {
  expect(PeerModeSchema.options).toEqual(["off", "reply-only", "open"]);
});

test("a message view refuses a negative hop count", () => {
  expect(
    PeerMessageViewSchema.safeParse({ ...peerExamples.toPeer, hopCount: -1 })
      .success,
  ).toBe(false);
});

describe("a peer description refuses each class of character that breaks its line or order", () => {
  const classes: [string, string[]][] = [
    ["C0 controls and DEL", ["\u0000", "\t", "\n", "\r", "\u001f", "\u007f"]],
    ["C1 controls, with NEL", ["\u0080", "\u0085", "\u009f"]],
    ["the line separator", ["\u2028"]],
    ["the paragraph separator", ["\u2029"]],
    [
      "the bidi embeddings and overrides",
      ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e"],
    ],
    ["the bidi isolates", ["\u2066", "\u2067", "\u2068", "\u2069"]],
  ];
  for (const [name, characters] of classes) {
    test(name, () => {
      for (const c of characters) {
        const description = `Deploys HD${c} on chocolate.`;
        expect(PeerDescriptionSchema.safeParse(description).success).toBe(
          false,
        );
        expect(
          CreatePeerRequestSchema.safeParse({ name: "p", description }).success,
        ).toBe(false);
        expect(UpdatePeerRequestSchema.safeParse({ description }).success).toBe(
          false,
        );
      }
    });
  }

  test("and takes other text, also outside ASCII", () => {
    for (const description of [
      "",
      "The deploy agent on chocolate. It updates HD.",
      "Déploie HD — 日本語 ok, with emoji 🦝.",
      "\u200e left-to-right mark",
    ]) {
      expect(PeerDescriptionSchema.parse(description)).toBe(description);
    }
  });
});
