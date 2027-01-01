import { expect, test } from "bun:test";
import { ConfigError, checkDomains, loadConfig } from "./config.ts";

test("the server refuses portals on the web UI's registrable domain", () => {
  expect(() =>
    checkDomains("https://hd.example.lan", "husks.example-portals.lan"),
  ).not.toThrow();
  for (const portal of [
    "husks.example.lan",
    "*.husks.example.lan",
    "example.lan",
    "a.b.example.lan",
  ]) {
    expect(() => checkDomains("https://hd.example.lan", portal)).toThrow(
      ConfigError,
    );
  }
  // Public suffixes count: two sites under github.io are different domains.
  expect(() => checkDomains("https://hd.co.uk", "portals.co.uk")).not.toThrow();
  expect(() => checkDomains("https://a.hd.co.uk", "b.hd.co.uk")).toThrow();
  expect(() => checkDomains("http://hd.example.lan", "p.other.lan")).toThrow(
    "https",
  );
});

test("PORTAL_DOMAIN=local is mDNS mode, where each portal is its own site", async () => {
  // tldts gives no registrable domain for `local`, so without the mDNS rule
  // the server would refuse it.
  expect(() =>
    checkDomains("https://hd-chocolate.local", "local"),
  ).not.toThrow();
  expect(() => checkDomains("http://hd-chocolate.local", "local")).toThrow(
    "https",
  );
  // Only the exact value: another .local domain is DNS mode and is checked.
  expect(() =>
    checkDomains("https://hd.chocolate.local", "husks.chocolate.local"),
  ).toThrow(ConfigError);
  const config = await loadConfig({
    WEB_ORIGIN: "https://hd-chocolate.local",
    PORTAL_DOMAIN: "local",
  });
  expect(config.portalListen).toEqual({ hostname: "127.0.0.1", port: 3002 });
  expect(config.internalListen).toEqual({ hostname: "127.0.0.1", port: 3003 });
});

test("the four listeners need different ports", async () => {
  const env = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  const config = await loadConfig(env);
  expect(config.webListen.port).not.toBe(config.huskListen.port);
  await expect(
    loadConfig({
      ...env,
      WEB_LISTEN: "0.0.0.0:3000",
      HUSK_LISTEN: "0.0.0.0:3000",
    }),
  ).rejects.toThrow(ConfigError);
  await expect(
    loadConfig({ ...env, INTERNAL_LISTEN: "127.0.0.1:3002" }),
  ).rejects.toThrow(ConfigError);
  await expect(
    loadConfig({ ...env, PORTAL_DOMAIN: "portals.example.lan" }),
  ).rejects.toThrow("registrable domain");
});

test("GITHUB_EVENT_POLL_SECONDS sets the GitHub event poll, default 10 s (#1046)", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  expect((await loadConfig(base)).githubEventPollMs).toBe(10_000);
  expect(
    (await loadConfig({ ...base, GITHUB_EVENT_POLL_SECONDS: "60" }))
      .githubEventPollMs,
  ).toBe(60_000);
  for (const bad of ["0", "1.5", "x"]) {
    expect(
      loadConfig({ ...base, GITHUB_EVENT_POLL_SECONDS: bad }),
    ).rejects.toThrow("GITHUB_EVENT_POLL_SECONDS");
  }
});

test("#371: the husk call limits are server settings with the D3 Q2 start values", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  expect((await loadConfig(base)).agentLimits).toEqual({
    startsPerTurn: 5,
    openThreadsPerSender: 8,
    messagesPerTurn: 20,
    maxHopCount: 20,
    huskCallsPerMinute: 60,
    senderCallsPerMinute: 120,
    peerCallsPerMinute: 60,
  });
  const set = await loadConfig({
    ...base,
    AGENT_STARTS_PER_TURN: "1",
    AGENT_OPEN_THREADS_PER_SENDER: "2",
    AGENT_MESSAGES_PER_TURN: "3",
    AGENT_MAX_HOP_COUNT: "4",
    HUSK_CALLS_PER_MINUTE: "5",
    SENDER_HUSK_CALLS_PER_MINUTE: "6",
    PEER_CALLS_PER_MINUTE: "7",
  });
  expect(set.agentLimits).toEqual({
    startsPerTurn: 1,
    openThreadsPerSender: 2,
    messagesPerTurn: 3,
    maxHopCount: 4,
    huskCallsPerMinute: 5,
    senderCallsPerMinute: 6,
    peerCallsPerMinute: 7,
  });
  expect(loadConfig({ ...base, AGENT_MAX_HOP_COUNT: "0" })).rejects.toThrow(
    "AGENT_MAX_HOP_COUNT",
  );
});

test("#667: HUSK_ARCHIVED_DELETE_AFTER_SECONDS sets the delete time of an archived husk, default 1 hour, not more than HUSK_DELETE_AFTER_SECONDS", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  expect((await loadConfig(base)).lifecycle.archivedDeleteAfterMs).toBe(
    3_600_000,
  );
  expect(
    (await loadConfig({ ...base, HUSK_ARCHIVED_DELETE_AFTER_SECONDS: "600" }))
      .lifecycle.archivedDeleteAfterMs,
  ).toBe(600_000);
  // The default follows a shorter HUSK_DELETE_AFTER_SECONDS.
  expect(
    (await loadConfig({ ...base, HUSK_DELETE_AFTER_SECONDS: "60" })).lifecycle
      .archivedDeleteAfterMs,
  ).toBe(60_000);
  expect(
    (
      await loadConfig({
        ...base,
        HUSK_DELETE_AFTER_SECONDS: "600",
        HUSK_ARCHIVED_DELETE_AFTER_SECONDS: "600",
      })
    ).lifecycle.archivedDeleteAfterMs,
  ).toBe(600_000);
  await expect(
    loadConfig({
      ...base,
      HUSK_DELETE_AFTER_SECONDS: "600",
      HUSK_ARCHIVED_DELETE_AFTER_SECONDS: "601",
    }),
  ).rejects.toThrow("HUSK_ARCHIVED_DELETE_AFTER_SECONDS");
  await expect(
    loadConfig({ ...base, HUSK_ARCHIVED_DELETE_AFTER_SECONDS: "0" }),
  ).rejects.toThrow(ConfigError);
});

test("#778: HUSK_STOPPED_DELETE_AFTER_SECONDS sets the delete time of a stopped husk with a current backup, default 24 hours, not more than HUSK_DELETE_AFTER_SECONDS", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  expect((await loadConfig(base)).lifecycle.stoppedDeleteAfterMs).toBe(
    86_400_000,
  );
  expect(
    (await loadConfig({ ...base, HUSK_STOPPED_DELETE_AFTER_SECONDS: "7200" }))
      .lifecycle.stoppedDeleteAfterMs,
  ).toBe(7_200_000);
  // The default follows a shorter HUSK_DELETE_AFTER_SECONDS.
  expect(
    (await loadConfig({ ...base, HUSK_DELETE_AFTER_SECONDS: "3600" })).lifecycle
      .stoppedDeleteAfterMs,
  ).toBe(3_600_000);
  expect(
    (
      await loadConfig({
        ...base,
        HUSK_DELETE_AFTER_SECONDS: "600",
        HUSK_STOPPED_DELETE_AFTER_SECONDS: "600",
      })
    ).lifecycle.stoppedDeleteAfterMs,
  ).toBe(600_000);
  await expect(
    loadConfig({
      ...base,
      HUSK_DELETE_AFTER_SECONDS: "600",
      HUSK_STOPPED_DELETE_AFTER_SECONDS: "601",
    }),
  ).rejects.toThrow("HUSK_STOPPED_DELETE_AFTER_SECONDS");
  await expect(
    loadConfig({ ...base, HUSK_STOPPED_DELETE_AFTER_SECONDS: "0" }),
  ).rejects.toThrow(ConfigError);
});

test("#786: MAX_TURNS_PER_HUSK sets the running turns of one husk, from 1 to 16; with no value, the husk size gives it", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  expect((await loadConfig(base)).lifecycle.maxTurnsPerHusk).toBeNull();
  expect(
    (await loadConfig({ ...base, MAX_TURNS_PER_HUSK: "" })).lifecycle
      .maxTurnsPerHusk,
  ).toBeNull();
  for (const value of [1, 3, 16]) {
    expect(
      (await loadConfig({ ...base, MAX_TURNS_PER_HUSK: String(value) }))
        .lifecycle.maxTurnsPerHusk,
    ).toBe(value);
  }
  for (const value of ["0", "17", "2.5", "two", "-1"]) {
    await expect(
      loadConfig({ ...base, MAX_TURNS_PER_HUSK: value }),
    ).rejects.toThrow(
      "MAX_TURNS_PER_HUSK must be a whole number from 1 to 16.",
    );
  }
});

test("#495: NOTION_INTEGRATION=on serves Notion at NOTION_MCP_URL, default https://mcp.notion.com/mcp; off or unset serves none", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  expect((await loadConfig(base)).integrations).toEqual({});
  expect(
    (await loadConfig({ ...base, NOTION_INTEGRATION: "off" })).integrations,
  ).toEqual({});
  expect(
    (await loadConfig({ ...base, NOTION_INTEGRATION: "on" })).integrations,
  ).toEqual({ notion: { mcpUrl: "https://mcp.notion.com/mcp" } });
  expect(
    (
      await loadConfig({
        ...base,
        NOTION_INTEGRATION: "on",
        NOTION_MCP_URL: "https://notion.example/mcp",
      })
    ).integrations,
  ).toEqual({ notion: { mcpUrl: "https://notion.example/mcp" } });
  // #1024: a bad setting turns Notion off with a problem; the server starts.
  for (const [bad, problem] of [
    [{ NOTION_INTEGRATION: "yes" }, "NOTION_INTEGRATION must be on or off."],
    [
      { NOTION_INTEGRATION: "on", NOTION_MCP_URL: "http://notion.example/mcp" },
      "NOTION_MCP_URL must be an https URL with no user name and no fragment.",
    ],
    [
      {
        NOTION_INTEGRATION: "on",
        NOTION_MCP_URL: "https://u:p@notion.example/",
      },
      "NOTION_MCP_URL must be an https URL with no user name and no fragment.",
    ],
    [
      { NOTION_INTEGRATION: "on", NOTION_MCP_URL: "not a url" },
      "NOTION_MCP_URL must be a URL.",
    ],
  ] as const) {
    expect((await loadConfig({ ...base, ...bad })).integrations).toEqual({
      problems: { notion: problem },
    });
  }
});

test("#979: AMP_INTEGRATION=on serves Amp at https://ampcode.com/mcp with the CIMD client of OAUTH_CLIENT_ID_URL; without OAUTH_CLIENT_ID_URL Amp is off (#1024)", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  const cimd = "https://cimd.example/hd/oauth/hd-oauth-client.json";
  expect(
    (await loadConfig({ ...base, AMP_INTEGRATION: "off" })).integrations,
  ).toEqual({});
  expect(
    (await loadConfig({ ...base, OAUTH_CLIENT_ID_URL: cimd })).integrations,
  ).toEqual({});
  expect(
    (
      await loadConfig({
        ...base,
        AMP_INTEGRATION: "on",
        OAUTH_CLIENT_ID_URL: cimd,
      })
    ).integrations,
  ).toEqual({ amp: { mcpUrl: "https://ampcode.com/mcp", clientIdUrl: cimd } });
  expect(
    (
      await loadConfig({
        ...base,
        AMP_INTEGRATION: "on",
        OAUTH_CLIENT_ID_URL: cimd,
        NOTION_INTEGRATION: "on",
      })
    ).integrations,
  ).toEqual({
    notion: { mcpUrl: "https://mcp.notion.com/mcp" },
    amp: { mcpUrl: "https://ampcode.com/mcp", clientIdUrl: cimd },
  });
  const notSet =
    "OAUTH_CLIENT_ID_URL is not set. AMP_INTEGRATION=on needs it: the URL of the client ID metadata document.";
  const notHttps =
    "OAUTH_CLIENT_ID_URL must be an https URL with no user name and no fragment.";
  // #1024: a bad setting turns Amp off with a problem; Notion stays on.
  for (const [bad, problem] of [
    [{ AMP_INTEGRATION: "on" }, notSet],
    [
      { AMP_INTEGRATION: "yes", OAUTH_CLIENT_ID_URL: cimd },
      "AMP_INTEGRATION must be on or off.",
    ],
    [{ AMP_INTEGRATION: "on", OAUTH_CLIENT_ID_URL: "" }, notSet],
    [
      {
        AMP_INTEGRATION: "on",
        OAUTH_CLIENT_ID_URL: "http://cimd.example/a.json",
      },
      notHttps,
    ],
    [
      { AMP_INTEGRATION: "on", OAUTH_CLIENT_ID_URL: "https://cimd.example/" },
      "OAUTH_CLIENT_ID_URL must have a path.",
    ],
    [
      {
        AMP_INTEGRATION: "on",
        OAUTH_CLIENT_ID_URL: "https://u:p@cimd.example/a.json",
      },
      notHttps,
    ],
    [
      {
        AMP_INTEGRATION: "on",
        OAUTH_CLIENT_ID_URL: "https://cimd.example/a#x",
      },
      notHttps,
    ],
    [
      { AMP_INTEGRATION: "on", OAUTH_CLIENT_ID_URL: "not a url" },
      "OAUTH_CLIENT_ID_URL must be a URL.",
    ],
  ] as const) {
    expect(
      (await loadConfig({ ...base, NOTION_INTEGRATION: "on", ...bad }))
        .integrations,
    ).toEqual({
      notion: { mcpUrl: "https://mcp.notion.com/mcp" },
      problems: { amp: problem },
    });
  }
  // Both bad: each integration has its own problem.
  expect(
    (
      await loadConfig({
        ...base,
        NOTION_INTEGRATION: "maybe",
        AMP_INTEGRATION: "on",
      })
    ).integrations,
  ).toEqual({
    problems: { notion: "NOTION_INTEGRATION must be on or off.", amp: notSet },
  });
});

test("#1024: a bad core setting still stops the server, also with a bad integration setting", async () => {
  const base = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
    NOTION_INTEGRATION: "maybe",
    AMP_INTEGRATION: "on",
  };
  for (const bad of [
    { WEB_ORIGIN: "http://hd.example.lan" },
    { WEB_ORIGIN: undefined },
    { MAX_TURNS_PER_HUSK: "0" },
    { BUILD_TIMEOUT_MINUTES: "-1" },
  ]) {
    await expect(loadConfig({ ...base, ...bad })).rejects.toThrow(ConfigError);
  }
});
