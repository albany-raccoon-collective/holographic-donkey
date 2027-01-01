import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  AdminUserListResponse,
  DiscordBotResponse,
  DiscordChannel,
  DiscordIntegrationView,
  DiscordLinkView,
  DiscordRouterView,
  IntegrationView,
  ProjectIntegration,
} from "@holographic-donkey/protocol";
import { api } from "../api.ts";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "../test-dom.tsx";
import {
  AdminIntegrationsPage,
  DiscordLinkPage,
  IntegrationsPage,
  isWebUrl,
  ProjectIntegrations,
} from "./integrations.tsx";

setupDom();

const notion = (
  state: IntegrationView["state"],
  available = true,
): IntegrationView => ({
  name: "notion",
  available,
  state,
  connectedAt: state === "not-connected" ? null : "2026-12-20T10:00:00Z",
  lastUsedAt: state === "connected" ? "2026-12-29T08:00:00Z" : null,
});
const amp: IntegrationView = {
  name: "amp",
  available: false,
  state: "not-connected",
  connectedAt: null,
  lastUsedAt: null,
};
type ListEntry = IntegrationView | DiscordIntegrationView;
const discord = (available: boolean): DiscordIntegrationView => ({
  name: "discord",
  available,
});
const listOf = (...integrations: ListEntry[]) => ({
  status: 200,
  body: { integrations },
});
const signInUrl = "https://mcp.notion.com/authorize?state=test-state-not-real";

let net: FakeFetch;
let prompts = 0;
/** The number of requests that changed data before each reauth prompt. */
let sentAtPrompt: number[] = [];
/** What the reauth dialog answers: true when the user authenticated. */
let confirmReauth = true;
let assigned: string[] = [];
let assignSpy: ReturnType<typeof spyOn> | null = null;

/** The requests that change something, not counting the reauth. */
const changesSent = () =>
  net.calls.filter(
    (c) =>
      c.method !== "GET" &&
      !c.path.endsWith("/api/auth/reauth") &&
      !c.path.endsWith("/api/auth/csrf"),
  ).length;

/** Makes the client's recent authentication fresh, as the dialog does. */
async function reauthenticated() {
  net.answer("POST /api/auth/reauth", {
    status: 200,
    body: { reauthUntil: new Date(Date.now() + 600_000).toISOString() },
  });
  await api.post("/api/auth/reauth", { password: "not-a-real-password" });
}

beforeEach(() => {
  net = resetNetwork();
  api.forgetSession();
  prompts = 0;
  sentAtPrompt = [];
  confirmReauth = true;
  assigned = [];
  api.onReauthRequired = async () => {
    prompts++;
    sentAtPrompt.push(changesSent());
    if (!confirmReauth) return false;
    await reauthenticated();
    return true;
  };
  history.replaceState(null, "", "/settings/integrations");
  assignSpy = spyOn(window.location, "assign").mockImplementation(
    (url: string | URL) => {
      assigned.push(String(url));
    },
  );
});
afterEach(() => {
  assignSpy?.mockRestore();
  api.onReauthRequired = null;
  // A fresh reauth must not stay for the test files that run next.
  api.forgetSession();
});

async function openPage(...integrations: ListEntry[]) {
  net.answer("GET /api/integrations", listOf(...integrations));
  const page = await render(<IntegrationsPage />);
  await settle();
  return page;
}

const card = (page: Element, label: string) => {
  const found = page.querySelector(`li[aria-label="Integration ${label}"]`);
  if (!found) throw new Error(`no card ${label}`);
  return found;
};
const buttons = (element: Element) =>
  [...element.querySelectorAll("button")].map((b) => b.textContent?.trim());

describe("Settings › Integrations: states", () => {
  test("not connected: Connect, and no Disconnect", async () => {
    const page = await openPage(notion("not-connected"));
    const notionCard = card(page, "Notion");
    expect(notionCard.querySelector(".badge")?.textContent).toBe(
      "Not connected",
    );
    expect(buttons(notionCard)).toEqual(["Connect"]);
    expect(notionCard.textContent).not.toContain("last used");
  });

  test("connected: the times and Disconnect, and no Connect", async () => {
    const page = await openPage(notion("connected"));
    const notionCard = card(page, "Notion");
    expect(notionCard.querySelector(".badge")?.textContent).toBe("Connected");
    expect(buttons(notionCard)).toEqual(["Disconnect"]);
    expect(notionCard.querySelector(".muted")?.textContent).toBe(
      "Connected Dec 20, 2026, 10:00 AM · last used Dec 29, 2026, 8:00 AM",
    );
  });

  test("needs sign-in: Sign in again, Disconnect, and why", async () => {
    const page = await openPage(notion("needs-sign-in"));
    const notionCard = card(page, "Notion");
    expect(notionCard.querySelector(".badge")?.textContent).toBe(
      "Needs sign-in again",
    );
    expect(buttons(notionCard)).toEqual(["Sign in again", "Disconnect"]);
    expect(notionCard.textContent).toContain("Your Notion sign-in ended.");
    expect(notionCard.textContent).toContain("last used never");
  });

  test("not available: says so, with no Connect button (#979)", async () => {
    const page = await openPage(notion("connected"), amp);
    const ampCard = card(page, "Amp");
    expect(
      [...ampCard.querySelectorAll(".badge")].map((b) => b.textContent),
    ).toEqual(["Not available yet"]);
    expect(ampCard.textContent).toContain(
      "This server does not have the Amp integration yet.",
    );
    expect(buttons(ampCard)).toEqual([]);
    expect(card(page, "Notion").textContent).not.toContain("Not available");
  });

  test("Discord (#496): set up by an admin, with its available state and no Connect or Disconnect", async () => {
    let page = await openPage(notion("connected"), amp, discord(true));
    let discordCard = card(page, "Discord");
    expect(
      [...discordCard.querySelectorAll(".badge")].map((b) => b.textContent),
    ).toEqual(["Available"]);
    expect(discordCard.textContent).toContain("Set up by an admin.");
    expect(buttons(discordCard)).toEqual([]);
    page = await openPage(notion("connected"), amp, discord(false));
    discordCard = card(page, "Discord");
    expect(
      [...discordCard.querySelectorAll(".badge")].map((b) => b.textContent),
    ).toEqual(["Not available yet"]);
    expect(buttons(discordCard)).toEqual([]);
  });

  test("a bad setting (#1024): the problem as plain text, with no Connect button", async () => {
    const problem = "OAUTH_CLIENT_ID_URL is not set. <b>bold</b>";
    const page = await openPage(
      notion("not-connected"),
      { ...amp, problem },
      { name: "discord", available: false, problem },
    );
    for (const label of ["Amp", "Discord"]) {
      const off = card(page, label);
      expect(
        [...off.querySelectorAll(".badge")].map((b) => b.textContent),
      ).toEqual(["Not available"]);
      expect(off.querySelector(".notice")?.textContent).toBe(
        `Not available: ${problem}`,
      );
      // The text is not HTML.
      expect(off.querySelector("b")).toBeNull();
      expect(off.textContent).not.toContain("yet");
      expect(buttons(off)).toEqual([]);
    }
    expect(buttons(card(page, "Notion"))).toEqual(["Connect"]);
    expect(card(page, "Notion").textContent).not.toContain("Not available");
  });

  test("a bad setting (#1024): no Connect even if the view says available, and a grant can still be removed", async () => {
    const problem = "NOTION_MCP_URL must be an https URL.";
    let page = await openPage({ ...notion("not-connected"), problem });
    expect(buttons(card(page, "Notion"))).toEqual([]);
    page = await openPage({ ...notion("needs-sign-in", false), problem });
    const notionCard = card(page, "Notion");
    expect(buttons(notionCard)).toEqual(["Disconnect"]);
    expect(notionCard.querySelector(".notice:last-child")?.textContent).toBe(
      `Not available: ${problem}`,
    );
  });

  test("not available with no problem keeps its look (#1024)", async () => {
    const page = await openPage(amp, discord(false));
    const ampCard = card(page, "Amp");
    expect(ampCard.textContent).toContain(
      "This server does not have the Amp integration yet.",
    );
    expect(ampCard.textContent).not.toContain("Not available:");
    expect(card(page, "Discord").textContent).not.toContain("Not available:");
    expect(card(page, "Discord").querySelector(".badge")?.textContent).toBe(
      "Not available yet",
    );
  });

  test("a grant of an integration that is not served can still be removed", async () => {
    const page = await openPage(notion("connected", false));
    expect(buttons(card(page, "Notion"))).toEqual(["Disconnect"]);
  });
});

describe("Settings › Integrations: callback result", () => {
  const openWith = async (query: string) => {
    history.replaceState(null, "", `/settings/integrations?${query}`);
    return openPage(notion("connected"));
  };

  test("connected shows a status, and the query leaves the URL", async () => {
    const page = await openWith("integration=notion&result=connected");
    expect(page.querySelector(".ok")?.textContent).toBe("Notion is connected.");
    expect(location.search).toBe("");
    expect(location.pathname).toBe("/settings/integrations");
  });

  test("denied says that nothing changed", async () => {
    const page = await openWith("integration=notion&result=denied");
    expect(page.querySelector('[role="status"]')?.textContent).toBe(
      "You did not give access to Notion. Nothing changed.",
    );
    expect(page.querySelector(".error")).toBeNull();
  });

  test("failed is an alert", async () => {
    const page = await openWith("integration=amp&result=failed");
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "Amp did not connect. Try again.",
    );
  });

  test("an unknown integration or result shows nothing", async () => {
    for (const query of [
      "integration=discord&result=connected",
      "integration=notion&result=maybe",
      "integration=<b>x</b>&result=failed",
    ]) {
      const page = await openWith(query);
      expect(page.querySelector('[role="status"], [role="alert"]')).toBeNull();
    }
  });
});

describe("Settings › Integrations: reauth on each write", () => {
  test("Connect asks for reauth before it sends, then goes to the sign-in URL", async () => {
    const page = await openPage(notion("not-connected"));
    net.answer("POST /api/me/integrations/notion/connect", {
      status: 200,
      body: { url: signInUrl },
    });
    await step(() => button(page, "Connect").click());
    await settle();
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(
      net.sent("POST /api/me/integrations/notion/connect").map((c) => c.body),
    ).toEqual([{}]);
    expect(assigned).toEqual([signInUrl]);
  });

  test("Sign in again uses the same connect route", async () => {
    await reauthenticated();
    const page = await openPage(notion("needs-sign-in"));
    net.answer("POST /api/me/integrations/notion/connect", {
      status: 200,
      body: { url: signInUrl },
    });
    await step(() => button(page, "Sign in again").click());
    await settle();
    expect(prompts).toBe(0);
    expect(assigned).toEqual([signInUrl]);
  });

  test("a cancelled reauth sends nothing", async () => {
    confirmReauth = false;
    const page = await openPage(notion("connected"));
    await step(() => button(page, "Disconnect").click());
    await settle();
    expect(prompts).toBe(1);
    expect(changesSent()).toBe(0);
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "You must confirm your identity to do this.",
    );
  });

  test("Disconnect asks for reauth before it sends, then reads the list again", async () => {
    const page = await openPage(notion("connected"));
    net.answer("DELETE /api/me/integrations/notion", { status: 204 });
    net.answer("GET /api/integrations", listOf(notion("not-connected")));
    await step(() => button(page, "Disconnect").click());
    await settle();
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent("DELETE /api/me/integrations/notion")).toHaveLength(1);
    expect(buttons(card(page, "Notion"))).toEqual(["Connect"]);
  });

  test("a 403 reauth-required with a fresh session asks once and retries", async () => {
    await reauthenticated();
    const page = await openPage(notion("connected"));
    net.answer("DELETE /api/me/integrations/notion", {
      status: 403,
      body: { error: { code: "reauth-required", message: "Again." } },
    });
    net.answer("DELETE /api/me/integrations/notion", { status: 204 });
    net.answer("GET /api/integrations", listOf(notion("not-connected")));
    await step(() => button(page, "Disconnect").click());
    await settle();
    expect(prompts).toBe(1);
    expect(net.sent("DELETE /api/me/integrations/notion")).toHaveLength(2);
  });

  test("Connect shows the server's 409 text, and does not leave the page", async () => {
    await reauthenticated();
    const page = await openPage(notion("not-connected"));
    net.answer("POST /api/me/integrations/notion/connect", {
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: "The notion sign-in could not start. Try again later.",
        },
      },
    });
    await step(() => button(page, "Connect").click());
    await settle();
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "The notion sign-in could not start. Try again later.",
    );
    expect(assigned).toEqual([]);
  });

  test("Connect does not go to a URL that is not a web page", async () => {
    await reauthenticated();
    const page = await openPage(notion("not-connected"));
    net.answer("POST /api/me/integrations/notion/connect", {
      status: 200,
      body: { url: "javascript:alert(1)" },
    });
    await step(() => button(page, "Connect").click());
    await settle();
    expect(assigned).toEqual([]);
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "The server sent a sign-in URL that is not a web page.",
    );
  });
});

describe("isWebUrl", () => {
  test("accepts only http and https URLs", () => {
    expect(isWebUrl(signInUrl)).toBe(true);
    expect(isWebUrl("http://localhost:5173/dev/integration-approve")).toBe(
      true,
    );
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
    expect(isWebUrl("data:text/html,x")).toBe(false);
    expect(isWebUrl("/relative")).toBe(false);
  });
});

describe("project integrations", () => {
  const path = "/api/projects/proj-1/integrations";
  async function openProject(
    rows: ProjectIntegration[],
    ...served: ListEntry[]
  ) {
    net.answer(`GET ${path}`, { status: 200, body: { integrations: rows } });
    net.answer("GET /api/integrations", listOf(...served));
    const page = await render(<ProjectIntegrations projectId="proj-1" />);
    expect(net.calls).toHaveLength(0);
    await step(() => {
      const details = page.querySelector("details") as HTMLDetailsElement;
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    await settle();
    return page;
  }
  const row = (page: Element, label: string) => {
    const found = page.querySelector(
      `li[aria-label="Project integration ${label}"]`,
    );
    if (!found) throw new Error(`no row ${label}`);
    return found;
  };
  const checkbox = (page: Element, label: string) =>
    row(page, label).querySelector("input") as HTMLInputElement;
  const access = (page: Element, label: string) =>
    row(page, label).querySelector("select") as HTMLSelectElement | null;
  const choose = (select: HTMLSelectElement, value: string) => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const answerPut = (integrations: ProjectIntegration[]) =>
    net.answer(`PUT ${path}`, { status: 200, body: { integrations } });

  test("off: the box is clear, with no access menu", async () => {
    const page = await openProject([], notion("connected"));
    expect(checkbox(page, "Notion").checked).toBe(false);
    expect(access(page, "Notion")).toBeNull();
  });

  test("read-only shows in the access menu", async () => {
    const page = await openProject(
      [{ name: "notion", write: false }],
      notion("connected"),
    );
    expect(checkbox(page, "Notion").checked).toBe(true);
    expect(access(page, "Notion")?.value).toBe("read");
    expect(access(page, "Notion")?.selectedOptions[0]?.textContent).toBe(
      "Read-only",
    );
  });

  test("read and write shows in the access menu", async () => {
    const writes = await openProject(
      [{ name: "notion", write: true }],
      notion("connected"),
    );
    expect(access(writes, "Notion")?.value).toBe("write");
    expect(access(writes, "Notion")?.selectedOptions[0]?.textContent).toBe(
      "Read and write",
    );
  });

  test("the page shows the PUT answer, not the request (#995 review)", async () => {
    const page = await openProject([], notion("connected"), discord(true));
    // The server can change the list, for example drop a row that it does
    // not serve. The page shows what the server kept.
    answerPut([{ name: "discord", write: true }]);
    await step(() => checkbox(page, "Notion").click());
    await settle();
    expect(net.sent(`PUT ${path}`).map((c) => c.body)).toEqual([
      { integrations: [{ name: "notion", write: false }] },
    ]);
    expect(checkbox(page, "Notion").checked).toBe(false);
    expect(checkbox(page, "Discord").checked).toBe(true);
    expect(access(page, "Discord")?.value).toBe("write");
  });

  test("turning one on asks for reauth first and starts read-only, and keeps other rows", async () => {
    const discord = { name: "discord", write: true } as const;
    const page = await openProject([discord], notion("connected"));
    answerPut([discord, { name: "notion", write: false }]);
    await step(() => checkbox(page, "Notion").click());
    await settle();
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`PUT ${path}`).map((c) => c.body)).toEqual([
      { integrations: [discord, { name: "notion", write: false }] },
    ]);
    expect(access(page, "Notion")?.value).toBe("read");
  });

  test("read and write, then off, each send the whole list with reauth", async () => {
    const page = await openProject(
      [{ name: "notion", write: false }],
      notion("connected"),
    );
    answerPut([{ name: "notion", write: true }]);
    await step(() =>
      choose(access(page, "Notion") as HTMLSelectElement, "write"),
    );
    await settle();
    expect(prompts).toBe(1);
    expect(access(page, "Notion")?.value).toBe("write");
    answerPut([]);
    await step(() => checkbox(page, "Notion").click());
    await settle();
    expect(net.sent(`PUT ${path}`).map((c) => c.body)).toEqual([
      { integrations: [{ name: "notion", write: true }] },
      { integrations: [] },
    ]);
    expect(checkbox(page, "Notion").checked).toBe(false);
  });

  test("a cancelled reauth sends no PUT and keeps the setting", async () => {
    confirmReauth = false;
    const page = await openProject([], notion("connected"));
    await step(() => checkbox(page, "Notion").click());
    await settle();
    expect(net.sent(`PUT ${path}`)).toHaveLength(0);
    expect(checkbox(page, "Notion").checked).toBe(false);
  });

  test("an integration that is not available cannot go on", async () => {
    const page = await openProject([], notion("connected"), amp);
    expect(row(page, "Amp").textContent).toContain("Not available yet");
    expect(checkbox(page, "Amp").disabled).toBe(true);
    expect(checkbox(page, "Notion").disabled).toBe(false);
  });
});

// --- Discord (#497 part 2) ---

const BOT_PATH = "/api/admin/integrations/discord";
const botToken = "test-bot-token-not-real";
const botSet: DiscordBotResponse = {
  configured: true,
  botUserId: "1300000000000000001",
  botName: "HD Helper",
  inviteUrl:
    "https://discord.com/oauth2/authorize?client_id=1300000000000000001&scope=bot&permissions=274877975552",
};

describe("Admin › Integrations: the Discord bot", () => {
  let realConfirm: typeof globalThis.confirm;
  let confirmAnswer = true;
  let asked: string[] = [];
  beforeEach(() => {
    realConfirm = globalThis.confirm;
    confirmAnswer = true;
    asked = [];
    globalThis.confirm = (question?: string) => {
      asked.push(String(question));
      return confirmAnswer;
    };
  });
  afterEach(() => {
    globalThis.confirm = realConfirm;
  });

  async function openAdmin(bot: DiscordBotResponse) {
    net.answer(`GET ${BOT_PATH}`, { status: 200, body: bot });
    const page = await render(<AdminIntegrationsPage />);
    await settle();
    return page;
  }
  const tokenField = (page: Element) =>
    page.querySelector('input[name="botToken"]') as HTMLInputElement;
  async function submitToken(page: Element, value = botToken) {
    await step(() => typeInto(tokenField(page), value));
    await step(() =>
      page
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    await settle();
  }
  /** The token in any form on the page: text, attributes, or a field value. */
  const shows = (page: Element, text: string) =>
    page.innerHTML.includes(text) ||
    [...page.querySelectorAll("input")].some((i) => i.value.includes(text));

  test("not set: says so, with Set token and no Remove or invite link", async () => {
    const page = await openAdmin({ configured: false });
    const panel = page.querySelector('[aria-label="Discord bot"]') as Element;
    expect(panel.querySelector(".badge")?.textContent).toBe("Not set");
    expect(panel.textContent).toContain("No Discord bot is set.");
    expect(buttons(panel)).toEqual(["Set token"]);
    expect(panel.querySelector("a")).toBeNull();
    expect(tokenField(page).type).toBe("password");
    expect(tokenField(page).autocomplete).toBe("off");
    // The GET needs no reauth.
    expect(prompts).toBe(0);
  });

  test("set: the bot name, its ID, the invite link, Replace token, Remove, and the intent help", async () => {
    const page = await openAdmin(botSet);
    const panel = page.querySelector('[aria-label="Discord bot"]') as Element;
    expect(panel.querySelector(".badge")?.textContent).toBe("Set");
    expect(panel.textContent).toContain("HD Helper");
    expect(panel.textContent).toContain("1300000000000000001");
    const link = panel.querySelector("a") as HTMLAnchorElement;
    expect(link.textContent).toBe("Add the bot to a Discord server");
    expect(link.getAttribute("href")).toBe(botSet.inviteUrl as string);
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(buttons(panel)).toEqual(["Replace token", "Remove"]);
    expect(panel.textContent).toContain("turn on the Message Content intent");
  });

  test("an invite URL that is not a web page gets no link", async () => {
    const page = await openAdmin({
      ...botSet,
      inviteUrl: "javascript:alert(1)",
    });
    expect(
      page.querySelector('[aria-label="Discord bot"]')?.querySelector("a"),
    ).toBeNull();
  });

  test("Set token asks for reauth before the PUT, sends the token, clears the field, and never shows the token", async () => {
    const page = await openAdmin({ configured: false });
    net.answer(`PUT ${BOT_PATH}`, { status: 200, body: botSet });
    await submitToken(page);
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`PUT ${BOT_PATH}`).map((c) => c.body)).toEqual([
      { botToken },
    ]);
    expect(tokenField(page).value).toBe("");
    expect(shows(page, botToken)).toBe(false);
    expect(page.textContent).toContain("HD Helper");
    expect(buttons(page)).toEqual(["Replace token", "Remove"]);
  });

  test("a refused token shows the server's text, and the field is still cleared", async () => {
    await reauthenticated();
    const page = await openAdmin({ configured: false });
    net.answer(`PUT ${BOT_PATH}`, {
      status: 400,
      body: {
        error: {
          code: "invalid-request",
          message: "Discord refused the bot token.",
        },
      },
    });
    await submitToken(page);
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "Discord refused the bot token.",
    );
    expect(tokenField(page).value).toBe("");
    expect(shows(page, botToken)).toBe(false);
  });

  test("a cancelled reauth sends no PUT, and the field is cleared", async () => {
    confirmReauth = false;
    const page = await openAdmin({ configured: false });
    await submitToken(page);
    expect(prompts).toBe(1);
    expect(changesSent()).toBe(0);
    expect(tokenField(page).value).toBe("");
  });

  test("an empty token sends nothing", async () => {
    const page = await openAdmin({ configured: false });
    await submitToken(page, "   ");
    expect(prompts).toBe(0);
    expect(changesSent()).toBe(0);
  });

  test("Remove asks first, then reauth, then sends DELETE and shows not set", async () => {
    const page = await openAdmin(botSet);
    net.answer(`DELETE ${BOT_PATH}`, { status: 204 });
    await step(() => button(page, "Remove").click());
    await settle();
    expect(asked).toHaveLength(1);
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`DELETE ${BOT_PATH}`)).toHaveLength(1);
    expect(page.querySelector(".badge")?.textContent).toBe("Not set");
    expect(buttons(page)).toEqual(["Set token"]);
  });

  test("Remove sends nothing when the admin does not confirm, or cancels reauth", async () => {
    confirmAnswer = false;
    const page = await openAdmin(botSet);
    await step(() => button(page, "Remove").click());
    await settle();
    expect(prompts).toBe(0);
    expect(changesSent()).toBe(0);
    confirmAnswer = true;
    confirmReauth = false;
    await step(() => button(page, "Remove").click());
    await settle();
    expect(prompts).toBe(1);
    expect(changesSent()).toBe(0);
    expect(page.textContent).toContain("HD Helper");
  });
});

describe("project Discord settings and channel allowlist", () => {
  const path = "/api/projects/proj-1/integrations";
  const channelsPath = `${path}/discord/channels`;
  const general: DiscordChannel = {
    id: "1310000000000000001",
    name: "general",
    guildId: "1320000000000000001",
  };
  const agents: DiscordChannel = {
    id: "1310000000000000002",
    name: "agents",
    guildId: "1320000000000000001",
  };
  async function openProject(
    rows: ProjectIntegration[],
    channels: DiscordChannel[],
    available = true,
  ) {
    net.answer(`GET ${path}`, { status: 200, body: { integrations: rows } });
    net.answer(
      "GET /api/integrations",
      listOf(notion("connected"), discord(available)),
    );
    net.answer(`GET ${channelsPath}`, { status: 200, body: { channels } });
    const page = await render(<ProjectIntegrations projectId="proj-1" />);
    await step(() => {
      const details = page.querySelector("details") as HTMLDetailsElement;
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    await settle();
    return page;
  }
  const discordRow = (page: Element) =>
    page.querySelector(
      'li[aria-label="Project integration Discord"]',
    ) as Element;
  const discordBox = (page: Element) =>
    discordRow(page).querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
  const editor = (page: Element) =>
    page.querySelector(
      'fieldset[aria-label="Discord channels"]',
    ) as HTMLFieldSetElement;
  const channelNames = (page: Element) =>
    [...editor(page).querySelectorAll("li")].map(
      (li) => li.querySelector("span")?.textContent,
    );
  const idField = (page: Element) =>
    editor(page).querySelector(
      'input[aria-label="Channel ID"]',
    ) as HTMLInputElement;
  async function addChannel(page: Element, id: string) {
    await step(() => typeInto(idField(page), id));
    await step(() => button(page, "Add channel").click());
    await settle();
  }
  const answerChannels = (channels: DiscordChannel[]) =>
    net.answer(`PUT ${channelsPath}`, { status: 200, body: { channels } });

  test("Discord is a project row with on or off and read-only or read and write", async () => {
    const page = await openProject([{ name: "discord", write: true }], []);
    expect(discordBox(page).checked).toBe(true);
    expect(
      (discordRow(page).querySelector("select") as HTMLSelectElement).value,
    ).toBe("write");
    net.answer(`PUT ${path}`, { status: 200, body: { integrations: [] } });
    await step(() => discordBox(page).click());
    await settle();
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`PUT ${path}`).map((c) => c.body)).toEqual([
      { integrations: [] },
    ]);
    expect(discordBox(page).checked).toBe(false);
  });

  test("bot not set: says that an admin must set it up, and the editor and the box are off", async () => {
    const page = await openProject([], [general], false);
    expect(editor(page).textContent).toContain(
      "An admin must set up the Discord bot.",
    );
    expect(editor(page).disabled).toBe(true);
    expect(discordBox(page).disabled).toBe(true);
    // The list stays when the bot is removed, so it still shows.
    expect(channelNames(page)).toEqual([`#general ${general.id}`]);
  });

  test("bot set: the editor is on, with no admin note", async () => {
    const page = await openProject([], [general]);
    expect(editor(page).disabled).toBe(false);
    expect(editor(page).textContent).not.toContain("An admin must");
    expect(discordBox(page).disabled).toBe(false);
  });

  test("an empty allowlist says so", async () => {
    const page = await openProject([], []);
    expect(editor(page).textContent).toContain("No channels yet.");
    expect(channelNames(page)).toEqual([]);
  });

  test("with channels: each name and ID, with Remove", async () => {
    const page = await openProject([], [general, agents]);
    expect(channelNames(page)).toEqual([
      `#general ${general.id}`,
      `#agents ${agents.id}`,
    ]);
    expect(buttons(editor(page))).toEqual(["Remove", "Remove", "Add channel"]);
  });

  test("Add asks for reauth before the PUT, sends the whole list, shows the answer, and clears the field", async () => {
    const page = await openProject([], [general]);
    // The server's answer, with its names, is what the page shows.
    answerChannels([general, { ...agents, name: "agents-from-discord" }]);
    await addChannel(page, ` ${agents.id} `);
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`PUT ${channelsPath}`).map((c) => c.body)).toEqual([
      { channelIds: [general.id, agents.id] },
    ]);
    expect(channelNames(page)).toEqual([
      `#general ${general.id}`,
      `#agents-from-discord ${agents.id}`,
    ]);
    expect(idField(page).value).toBe("");
  });

  test("a refused channel shows the server's 400 text, and keeps the list and the field", async () => {
    await reauthenticated();
    const page = await openProject([], [general]);
    const voice = "1310000000000000004";
    const refusal = `The channel ${voice} is not a text or announcement channel. Only these can be on the list; a thread is allowed by its channel.`;
    net.answer(`PUT ${channelsPath}`, {
      status: 400,
      body: { error: { code: "invalid-request", message: refusal } },
    });
    await addChannel(page, voice);
    expect(editor(page).querySelector('[role="alert"]')?.textContent).toBe(
      refusal,
    );
    expect(channelNames(page)).toEqual([`#general ${general.id}`]);
    expect(idField(page).value).toBe(voice);
  });

  test("Remove sends the list without the channel, with reauth", async () => {
    const page = await openProject([], [general, agents]);
    answerChannels([agents]);
    await step(() =>
      button(
        editor(page).querySelector(
          `li[aria-label="Discord channel general"]`,
        ) as Element,
        "Remove",
      ).click(),
    );
    await settle();
    expect(prompts).toBe(1);
    expect(net.sent(`PUT ${channelsPath}`).map((c) => c.body)).toEqual([
      { channelIds: [agents.id] },
    ]);
    expect(channelNames(page)).toEqual([`#agents ${agents.id}`]);
  });

  test("a cancelled reauth sends no PUT and keeps the list", async () => {
    confirmReauth = false;
    const page = await openProject([], [general]);
    await addChannel(page, agents.id);
    expect(prompts).toBe(1);
    expect(net.sent(`PUT ${channelsPath}`)).toHaveLength(0);
    expect(channelNames(page)).toEqual([`#general ${general.id}`]);
  });

  test("an ID that is not a snowflake, or one on the list already, sends nothing", async () => {
    const page = await openProject([], [general]);
    await addChannel(page, "general");
    expect(editor(page).querySelector('[role="alert"]')?.textContent).toBe(
      "A Discord channel ID has 17 to 20 digits.",
    );
    await addChannel(page, general.id);
    expect(editor(page).querySelector('[role="alert"]')?.textContent).toBe(
      "This channel is on the list already.",
    );
    expect(prompts).toBe(0);
    expect(changesSent()).toBe(0);
  });
});

// --- Discord account link and router (#1048) ---

const LINK_PATH = "/api/me/integrations/discord/link";
const ROUTER_PATH = "/api/admin/integrations/discord/router";
const linked: DiscordLinkView = {
  discordUserId: "1320000000000000001",
  discordName: "<b>alice</b>",
  linkedAt: "2026-12-30T09:00:00Z",
};

/** Replaces `confirm` for each test, and records what it asked. */
function fakeConfirm() {
  const state = { answer: true, asked: [] as string[] };
  let realConfirm: typeof globalThis.confirm;
  beforeEach(() => {
    realConfirm = globalThis.confirm;
    state.answer = true;
    state.asked = [];
    globalThis.confirm = (question?: string) => {
      state.asked.push(String(question));
      return state.answer;
    };
  });
  afterEach(() => {
    globalThis.confirm = realConfirm;
  });
  return state;
}

describe("Settings › Integrations: the Discord link on the card", () => {
  test("no link: Not linked, and a link to the entry page", async () => {
    net.answer(`GET ${LINK_PATH}`, { status: 200, body: { link: null } });
    const page = await openPage(discord(true));
    const discordCard = card(page, "Discord");
    expect(discordCard.textContent).toContain("Set up by an admin.");
    expect(discordCard.textContent).toContain("Not linked");
    const entry = discordCard.querySelector("a") as HTMLAnchorElement;
    expect(entry.getAttribute("href")).toBe("/settings/integrations/discord");
    expect(entry.textContent).toBe("Link your Discord account");
    expect(buttons(discordCard)).toEqual([]);
  });

  test("a link: the Discord user ID and name as plain text", async () => {
    net.answer(`GET ${LINK_PATH}`, { status: 200, body: { link: linked } });
    const page = await openPage(discord(true));
    const discordCard = card(page, "Discord");
    expect(discordCard.textContent).toContain(
      "Linked to Discord user 1320000000000000001 (<b>alice</b>)",
    );
    expect(discordCard.querySelector("b")).toBeNull();
    expect(discordCard.textContent).not.toContain("Not linked");
  });
});

describe("Settings › Integrations › Discord: the entry page", () => {
  const confirmed = fakeConfirm();

  async function openLinkPage(link: DiscordLinkView | null) {
    net.answer(`GET ${LINK_PATH}`, { status: 200, body: { link } });
    const page = await render(<DiscordLinkPage />);
    await settle();
    return page;
  }
  const codeField = (page: Element) =>
    page.querySelector('input[name="linkCode"]') as HTMLInputElement;
  async function submitCode(page: Element, value: string) {
    await step(() => typeInto(codeField(page), value));
    await step(() =>
      page
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    await settle();
  }

  test("the help text, the field settings, and Not linked", async () => {
    const page = await openLinkPage(null);
    expect(page.textContent).toContain(
      "In Discord, run /hd link. The bot gives you a code that only you see. Enter it here within 10 minutes. The code works one time.",
    );
    const field = codeField(page);
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(field.getAttribute("spellcheck")).toBe("false");
    expect(field.maxLength).toBe(8);
    expect(page.textContent).toContain("Not linked");
    expect(buttons(page)).toEqual(["Link"]);
  });

  test("a bad code gets a message, no call, and the field is cleared", async () => {
    const page = await openLinkPage(null);
    await submitCode(page, "ABC");
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "A link code has 8 characters: digits and upper-case letters.",
    );
    await submitCode(page, "ILOU1234");
    expect(prompts).toBe(0);
    expect(changesSent()).toBe(0);
    expect(codeField(page).value).toBe("");
  });

  test("a good code is trimmed and upper-cased, posted with reauth, and the new link shows", async () => {
    const page = await openLinkPage(null);
    net.answer(`POST ${LINK_PATH}`, { status: 200, body: { link: linked } });
    await submitCode(page, "  7k3qx9pm ");
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`POST ${LINK_PATH}`).map((c) => c.body)).toEqual([
      { code: "7K3QX9PM" },
    ]);
    expect(codeField(page).value).toBe("");
    expect(page.innerHTML.toUpperCase()).not.toContain("7K3QX9PM");
    expect(location.href.toUpperCase()).not.toContain("7K3QX9PM");
    expect(page.textContent).toContain(
      "Linked to Discord user 1320000000000000001",
    );
    expect(buttons(page)).toEqual(["Unlink", "Link"]);
  });

  test("a refused code shows the server's text", async () => {
    await reauthenticated();
    const page = await openLinkPage(null);
    net.answer(`POST ${LINK_PATH}`, {
      status: 400,
      body: {
        error: {
          code: "invalid-request",
          message: "The link code is wrong, used, or too old.",
        },
      },
    });
    await submitCode(page, "7K3QX9PM");
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "The link code is wrong, used, or too old.",
    );
    expect(codeField(page).value).toBe("");
    expect(page.textContent).toContain("Not linked");
  });

  test("Unlink asks first, then sends DELETE with reauth, and shows Not linked", async () => {
    const page = await openLinkPage(linked);
    confirmed.answer = false;
    await step(() => button(page, "Unlink").click());
    await settle();
    expect(changesSent()).toBe(0);
    confirmed.answer = true;
    net.answer(`DELETE ${LINK_PATH}`, { status: 204 });
    await step(() => button(page, "Unlink").click());
    await settle();
    expect(confirmed.asked).toHaveLength(2);
    expect(prompts).toBe(1);
    expect(net.sent(`DELETE ${LINK_PATH}`)).toHaveLength(1);
    expect(page.textContent).toContain("Not linked");
    expect(buttons(page)).toEqual(["Link"]);
  });
});

describe("Admin › Integrations: the Discord router", () => {
  const confirmed = fakeConfirm();
  const routerOff: DiscordRouterView = {
    enabled: false,
    projectId: "proj-discord",
    threadId: null,
    threadCreatorUserId: null,
  };
  const routerOn: DiscordRouterView = {
    enabled: true,
    projectId: "proj-discord",
    threadId: "thread-router",
    threadCreatorUserId: "user-alice",
  };
  const user = (id: string, username: string, displayName: string) => ({
    id,
    username,
    displayName,
    isAdmin: true,
    hasSecondFactor: true,
    maxConcurrentTurns: null,
    createdAt: "2026-12-01T00:00:00Z",
  });
  const users: AdminUserListResponse = {
    users: [
      user("user-bob", "bob", "Bob Ito"),
      user("user-alice", "alice", "Alice Kim"),
    ],
  };

  async function openRouter(router: DiscordRouterView, bot = botSet) {
    net.answer(`GET ${BOT_PATH}`, { status: 200, body: bot });
    net.answer(`GET ${ROUTER_PATH}`, { status: 200, body: router });
    net.answer("GET /api/admin/users", { status: 200, body: users });
    const page = await render(<AdminIntegrationsPage />);
    await settle();
    return page;
  }
  const panel = (page: Element) =>
    page.querySelector('[aria-label="Discord router"]') as Element;

  test("no bot: no router panel, and no router call", async () => {
    const page = await openRouter(routerOff, { configured: false });
    expect(panel(page)).toBeNull();
    expect(net.sent(`GET ${ROUTER_PATH}`)).toHaveLength(0);
  });

  test("never on: Off, the billing text for the first enable, and the channel rules", async () => {
    const page = await openRouter(routerOff);
    const router = panel(page);
    expect(router.querySelector(".badge")?.textContent).toBe("Off");
    expect(buttons(router)).toEqual(["Turn on"]);
    expect(router.textContent).toContain(
      "is billed to, your Anthropic account",
    );
    expect(router.textContent).toContain("Off stops all router turns at once.");
    expect(router.textContent).toContain(
      "in a channel with no Discord subscription goes to the router thread",
    );
    expect(router.textContent).toContain("Discord text is data for the agent");
    expect(net.sent("GET /api/admin/users")).toHaveLength(0);
  });

  test("the router thread exists: the payer from the users list, and the thread link", async () => {
    const page = await openRouter(routerOn);
    const router = panel(page);
    expect(router.querySelector(".badge")?.textContent).toBe("On");
    expect(router.querySelector(".router-payer")?.textContent).toBe(
      "Each router turn is billed to Alice Kim (alice), the creator of the router thread. Turning the router off and on again does not change who pays.",
    );
    const thread = router.querySelector("a") as HTMLAnchorElement;
    expect(thread.getAttribute("href")).toBe("/threads/thread-router");
    expect(router.textContent).toContain("public to all users");
  });

  test("a payer that is not in the users list shows the ID", async () => {
    const page = await openRouter({
      ...routerOn,
      threadCreatorUserId: "user-gone",
    });
    expect(panel(page).querySelector(".router-payer")?.textContent).toContain(
      "billed to user-gone,",
    );
  });

  test("the first enable asks first, then PUTs enabled true with reauth, and shows the payer", async () => {
    const page = await openRouter(routerOff);
    confirmed.answer = false;
    await step(() => button(panel(page), "Turn on").click());
    await settle();
    expect(changesSent()).toBe(0);
    expect(prompts).toBe(0);
    confirmed.answer = true;
    net.answer(`PUT ${ROUTER_PATH}`, { status: 200, body: routerOn });
    await step(() => button(panel(page), "Turn on").click());
    await settle();
    expect(confirmed.asked).toHaveLength(2);
    expect(confirmed.asked[1]).toContain("billed to, your Anthropic account");
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent(`PUT ${ROUTER_PATH}`).map((c) => c.body)).toEqual([
      { enabled: true },
    ]);
    expect(panel(page).querySelector(".badge")?.textContent).toBe("On");
    expect(panel(page).textContent).toContain("billed to Alice Kim (alice)");
  });

  test("off PUTs enabled false, with no confirm", async () => {
    const page = await openRouter(routerOn);
    net.answer(`PUT ${ROUTER_PATH}`, {
      status: 200,
      body: { ...routerOn, enabled: false },
    });
    await step(() => button(panel(page), "Turn off").click());
    await settle();
    expect(confirmed.asked).toHaveLength(0);
    expect(net.sent(`PUT ${ROUTER_PATH}`).map((c) => c.body)).toEqual([
      { enabled: false },
    ]);
    expect(panel(page).querySelector(".badge")?.textContent).toBe("Off");
    expect(buttons(panel(page))).toEqual(["Turn on"]);
    expect(panel(page).textContent).toContain("billed to Alice Kim (alice)");
  });

  test("on again after the thread exists asks no confirm", async () => {
    const page = await openRouter({ ...routerOn, enabled: false });
    net.answer(`PUT ${ROUTER_PATH}`, { status: 200, body: routerOn });
    await step(() => button(panel(page), "Turn on").click());
    await settle();
    expect(confirmed.asked).toHaveLength(0);
    expect(net.sent(`PUT ${ROUTER_PATH}`).map((c) => c.body)).toEqual([
      { enabled: true },
    ]);
  });

  test("a 409 anthropic-credential-missing says that the admin must add a credential", async () => {
    await reauthenticated();
    const page = await openRouter(routerOff);
    net.answer(`PUT ${ROUTER_PATH}`, {
      status: 409,
      body: {
        error: {
          code: "anthropic-credential-missing",
          message: "Add your Anthropic credential first.",
        },
      },
    });
    await step(() => button(panel(page), "Turn on").click());
    await settle();
    expect(panel(page).querySelector('[role="alert"]')?.textContent).toBe(
      "You have no Anthropic credential. The router thread runs on the credential of its creator. Add your credential in Account settings, then turn the router on.",
    );
    expect(panel(page).querySelector(".badge")?.textContent).toBe("Off");
  });
});
