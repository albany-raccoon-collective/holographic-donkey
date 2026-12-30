import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  DiscordIntegrationView,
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
} from "../test-dom.tsx";
import {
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

  test("Discord in the server list gets no project row here (#497 part 2)", async () => {
    const page = await openProject([], notion("connected"), discord(true));
    expect(
      page.querySelector('li[aria-label="Project integration Discord"]'),
    ).toBeNull();
    expect(
      page.querySelectorAll("li[aria-label^='Project integration']"),
    ).toHaveLength(1);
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
