import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import * as integrations from "./browser-api-integrations.ts";
import {
  type DiscordBotResponse,
  DiscordBotResponseSchema,
  type DiscordChannelsResponse,
  DiscordChannelsResponseSchema,
  DiscordSnowflakeSchema,
  GrantStateSchema,
  type IntegrationConnectResponse,
  IntegrationConnectResponseSchema,
  type IntegrationListResponse,
  IntegrationListResponseSchema,
  MAX_DISCORD_CHANNELS,
  type ProjectIntegrationsResponse,
  ProjectIntegrationsResponseSchema,
  PutDiscordBotSchema,
  PutDiscordChannelsSchema,
  PutProjectIntegrationsSchema,
  UserIntegrationNameSchema,
} from "./browser-api-integrations.ts";

// The integration routes of `apps/server/API.md`, section "Integrations"
// (#495, #976).

const list: IntegrationListResponse = {
  integrations: [
    {
      name: "notion",
      available: true,
      state: "connected",
      connectedAt: "2026-12-30T10:00:00.000Z",
      lastUsedAt: "2026-12-30T11:00:00.000Z",
    },
    {
      name: "amp",
      available: false,
      state: "not-connected",
      connectedAt: null,
      lastUsedAt: null,
    },
  ],
};

describe("IntegrationListResponseSchema", () => {
  test("parses each grant state, and null times", () => {
    expect(IntegrationListResponseSchema.parse(list)).toEqual(list);
    const notion = list.integrations[0];
    if (!notion) throw new Error("no example");
    const signIn = {
      integrations: [{ ...notion, state: "needs-sign-in", lastUsedAt: null }],
    };
    expect(IntegrationListResponseSchema.parse(signIn)).toEqual(
      signIn as IntegrationListResponse,
    );
    expect(GrantStateSchema.options).toEqual([
      "not-connected",
      "connected",
      "needs-sign-in",
    ]);
    expect(UserIntegrationNameSchema.options).toEqual(["notion", "amp"]);
  });

  test("parses an integration with and without a problem (#1024)", () => {
    const notion = list.integrations[0];
    if (!notion) throw new Error("no example");
    const problem = "OAUTH_CLIENT_ID_URL is not set.";
    const off = { ...notion, available: false, problem };
    const withProblem = { integrations: [off] };
    expect(IntegrationListResponseSchema.parse(withProblem)).toEqual(
      withProblem as IntegrationListResponse,
    );
    const discord = { name: "discord", available: false, problem };
    expect(
      IntegrationListResponseSchema.parse({ integrations: [discord] }),
    ).toEqual({ integrations: [discord] } as IntegrationListResponse);
    expect(
      IntegrationListResponseSchema.parse({
        integrations: [{ name: "discord", available: false }],
      }).integrations[0],
    ).not.toHaveProperty("problem");
    expect(IntegrationListResponseSchema.parse(list)).toEqual(list);
  });

  test("refuses an empty or non-string problem (#1024)", () => {
    const notion = list.integrations[0];
    if (!notion) throw new Error("no example");
    for (const bad of [
      { ...notion, problem: "" },
      { ...notion, problem: 1 },
      { name: "discord", available: false, problem: "" },
    ]) {
      expect(
        IntegrationListResponseSchema.safeParse({ integrations: [bad] })
          .success,
      ).toBe(false);
    }
  });

  test("refuses an unknown name, state, or field, and a bad time", () => {
    const notion = list.integrations[0];
    if (!notion) throw new Error("no example");
    for (const bad of [
      { ...notion, name: "discord" },
      { ...notion, name: "github" },
      { ...notion, state: "expired" },
      { ...notion, available: "yes" },
      { ...notion, connectedAt: "yesterday" },
      { ...notion, lastUsedAt: undefined },
      { ...notion, accessToken: "test-token-not-real" },
      { ...notion, grant: "test-token-not-real" },
    ]) {
      expect(
        IntegrationListResponseSchema.safeParse({ integrations: [bad] })
          .success,
      ).toBe(false);
    }
    expect(
      IntegrationListResponseSchema.safeParse({ ...list, extra: 1 }).success,
    ).toBe(false);
  });
});

describe("IntegrationConnectResponseSchema", () => {
  const ok: IntegrationConnectResponse = {
    url: "https://mcp.notion.com/authorize?response_type=code&state=x",
  };

  test("parses a sign-in URL", () => {
    expect(IntegrationConnectResponseSchema.parse(ok)).toEqual(ok);
  });

  test("refuses no URL, a text that is not a URL, and another field", () => {
    for (const bad of [
      {},
      { url: "" },
      { url: "not a url" },
      { ...ok, clientSecret: "test-token-not-real" },
    ]) {
      expect(IntegrationConnectResponseSchema.safeParse(bad).success).toBe(
        false,
      );
    }
  });
});

describe("ProjectIntegrationsResponseSchema", () => {
  const ok: ProjectIntegrationsResponse = {
    integrations: [
      { name: "discord", write: true },
      { name: "notion", write: false },
    ],
  };

  test("parses a list, also an empty one", () => {
    expect(ProjectIntegrationsResponseSchema.parse(ok)).toEqual(ok);
    expect(
      ProjectIntegrationsResponseSchema.parse({ integrations: [] }),
    ).toEqual({ integrations: [] });
  });

  test("refuses an unknown name or field, and no write", () => {
    for (const bad of [
      { name: "github", write: true },
      { name: "notion" },
      { name: "notion", write: "false" },
      { name: "notion", write: true, token: "test-token-not-real" },
    ]) {
      expect(
        ProjectIntegrationsResponseSchema.safeParse({ integrations: [bad] })
          .success,
      ).toBe(false);
    }
    expect(
      ProjectIntegrationsResponseSchema.safeParse({ ...ok, extra: 1 }).success,
    ).toBe(false);
  });
});

describe("PutProjectIntegrationsSchema", () => {
  test("parses a list of names and write modes", () => {
    const body = {
      integrations: [
        { name: "notion", write: false },
        { name: "amp", write: true },
      ],
    };
    expect(PutProjectIntegrationsSchema.parse(body)).toEqual(
      body as z.infer<typeof PutProjectIntegrationsSchema>,
    );
    expect(PutProjectIntegrationsSchema.parse({ integrations: [] })).toEqual({
      integrations: [],
    });
  });

  test("refuses a name two times, also with another write mode", () => {
    const result = PutProjectIntegrationsSchema.safeParse({
      integrations: [
        { name: "notion", write: false },
        { name: "notion", write: true },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(
      "Each integration may be in the list only one time.",
    );
  });

  test("refuses an unknown name or field, as the server did in #495", () => {
    for (const bad of [
      {},
      { integrations: [{ name: "github", write: true }] },
      { integrations: [{ name: "notion" }] },
      { integrations: [{ name: "notion", write: true, extra: 1 }] },
      { integrations: [], extra: 1 },
    ]) {
      expect(PutProjectIntegrationsSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("Discord schemas (#496)", () => {
  const id = "123456789012345678";
  const guild = "223456789012345678";

  test("the list has Discord with only name and available", () => {
    const body: IntegrationListResponse = {
      integrations: [
        ...list.integrations,
        { name: "discord", available: true },
      ],
    };
    expect(IntegrationListResponseSchema.parse(body)).toEqual(body);
    for (const bad of [
      { name: "discord" },
      { name: "discord", available: "yes" },
      { name: "discord", available: true, state: "connected" },
      { name: "discord", available: true, botToken: "test-token-not-real" },
    ]) {
      expect(
        IntegrationListResponseSchema.safeParse({ integrations: [bad] })
          .success,
      ).toBe(false);
    }
  });

  test("the bot body and response", () => {
    expect(
      PutDiscordBotSchema.parse({ botToken: "test-token-not-real" }),
    ).toEqual({ botToken: "test-token-not-real" });
    for (const bad of [{}, { botToken: "" }, { botToken: "x".repeat(201) }]) {
      expect(PutDiscordBotSchema.safeParse(bad).success).toBe(false);
    }
    const ok: DiscordBotResponse = {
      configured: true,
      botUserId: id,
      botName: "HD bot",
      inviteUrl: `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot&permissions=1`,
    };
    expect(DiscordBotResponseSchema.parse(ok)).toEqual(ok);
    expect(DiscordBotResponseSchema.parse({ configured: false })).toEqual({
      configured: false,
    });
    expect(
      DiscordBotResponseSchema.safeParse({
        ...ok,
        botToken: "test-token-not-real",
      }).success,
    ).toBe(false);
  });

  test("the channel allowlist: snowflakes, at most 50, each one time", () => {
    const ok: DiscordChannelsResponse = {
      channels: [{ id, name: "general", guildId: guild }],
    };
    expect(DiscordChannelsResponseSchema.parse(ok)).toEqual(ok);
    expect(PutDiscordChannelsSchema.parse({ channelIds: [id] })).toEqual({
      channelIds: [id],
    });
    const many = Array.from(
      { length: MAX_DISCORD_CHANNELS + 1 },
      (_, i) => `1${String(i).padStart(17, "0")}`,
    );
    expect(
      PutDiscordChannelsSchema.safeParse({
        channelIds: many.slice(0, MAX_DISCORD_CHANNELS),
      }).success,
    ).toBe(true);
    for (const bad of [
      { channelIds: many },
      { channelIds: [id, id] },
      { channelIds: ["../guilds/1"] },
      { channelIds: ["1234"] },
      { channelIds: [`${id}/messages`] },
      {},
    ]) {
      expect(PutDiscordChannelsSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      DiscordSnowflakeSchema.safeParse("12345678901234567890").success,
    ).toBe(true);
  });
});

/** Each field path of a schema, such as `X.integrations[].name`. */
function fields(
  schema: z.ZodType,
  path: string,
  out: Set<string>,
): Set<string> {
  const def = schema._zod.def as unknown as Record<string, unknown> & {
    type: string;
  };
  switch (def.type) {
    case "object":
      for (const [key, field] of Object.entries(
        def.shape as Record<string, z.ZodType>,
      )) {
        out.add(`${path}.${key}`);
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
    case "pipe":
      fields(def.in as z.ZodType, path, out);
      break;
    case "union":
      for (const option of def.options as z.ZodType[]) {
        fields(option, path, out);
      }
      break;
  }
  return out;
}

test("no schema has a field for a grant, a token, or a secret, except the write-only Discord bot token and link code bodies", () => {
  const all = new Set<string>();
  for (const [name, value] of Object.entries(integrations)) {
    if (name.endsWith("Schema") && typeof value === "object") {
      fields(value as z.ZodType, name, all);
    }
  }
  // The walk reaches the fields, so the check below means something.
  expect(
    all.has("IntegrationListResponseSchema.integrations[].lastUsedAt"),
  ).toBe(true);
  expect(all.has("PutProjectIntegrationsSchema.integrations[].write")).toBe(
    true,
  );
  expect(all.has("IntegrationConnectResponseSchema.url")).toBe(true);
  expect(all.has("DiscordBotResponseSchema.inviteUrl")).toBe(true);
  expect(all.has("IntegrationListResponseSchema.integrations[].name")).toBe(
    true,
  );
  // The token goes in only in the body of the admin's PUT (#496). The
  // one-time link code of `/hd link` goes in only in the body of the user's
  // POST (#1036 Q5). No response has either one.
  expect(
    [...all].filter((path) =>
      /grant|token|secret|code|verifier|password|value|hash/i.test(path),
    ),
  ).toEqual(["PostDiscordLinkSchema.code", "PutDiscordBotSchema.botToken"]);
});
