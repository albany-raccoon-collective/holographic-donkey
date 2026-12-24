import { beforeEach, describe, expect, test } from "bun:test";
import { api, type McpToken } from "../api.ts";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
  unmount,
} from "../test-dom.tsx";
import { AccountPage } from "./account.tsx";

setupDom();

let net: FakeFetch;
let prompts = 0;
beforeEach(() => {
  net = resetNetwork();
  // Each test starts without a recent authentication in the client.
  api.forgetSession();
  prompts = 0;
  api.onReauthRequired = async () => {
    prompts++;
    return true;
  };
});

test("the default model control shows the default and changes it", async () => {
  const path = "/api/me/default-model";
  net.answer(`GET ${path}`, { status: 200, body: { defaultModel: null } });
  const page = await render(<AccountPage onLoggedOut={() => {}} />);
  await settle();
  const select = page.querySelector<HTMLSelectElement>(
    'select[aria-label="Default model"]',
  );
  if (!select) throw new Error("no default model control");
  expect(select.value).toBe("");
  expect([...select.options].map((o) => o.textContent)).toEqual([
    "Claude Code default",
    "Opus",
    "Sonnet",
    "Haiku",
  ]);

  net.answer(`PUT ${path}`, { status: 200, body: { defaultModel: "opus" } });
  net.answer(`GET ${path}`, { status: 200, body: { defaultModel: "opus" } });
  await step(() => {
    select.value = "opus";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(net.sent(`PUT ${path}`).map((c) => c.body)).toEqual([
    { defaultModel: "opus" },
  ]);
  expect(select.value).toBe("opus");
});

test("the default model control names the model that Claude Code's default last ran (#386)", async () => {
  net.answer("GET /api/me/default-model", {
    status: 200,
    body: { defaultModel: null, observedDefaultModel: "claude-opus-5-5" },
  });
  const page = await render(<AccountPage onLoggedOut={() => {}} />);
  await settle();
  const select = page.querySelector<HTMLSelectElement>(
    'select[aria-label="Default model"]',
  );
  expect(select?.selectedOptions[0]?.textContent).toBe(
    "Claude Code default (Opus)",
  );
});

test("the default effort control shows the default and changes it", async () => {
  const path = "/api/me/default-effort";
  net.answer(`GET ${path}`, { status: 200, body: { defaultEffort: "high" } });
  const page = await render(<AccountPage onLoggedOut={() => {}} />);
  await settle();
  const select = page.querySelector<HTMLSelectElement>(
    'select[aria-label="Default effort"]',
  );
  if (!select) throw new Error("no default effort control");
  expect(select.value).toBe("high");
  expect([...select.options].map((o) => o.value)).toEqual([
    "",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  // "Claude Code default" clears the default with an explicit null.
  net.answer(`PUT ${path}`, { status: 200, body: { defaultEffort: null } });
  net.answer(`GET ${path}`, { status: 200, body: { defaultEffort: null } });
  await step(() => {
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(net.sent(`PUT ${path}`).map((c) => c.body)).toEqual([
    { defaultEffort: null },
  ]);
  expect(select.value).toBe("");
});

describe("MCP tokens (#510)", () => {
  const tokensPath = "/api/me/mcp-tokens";
  const value = "hd_mcp_test-token-not-real";
  const live: McpToken = {
    id: "mcp-1",
    name: "Work laptop",
    scope: "send",
    createdAt: "2026-12-01T10:00:00Z",
    expiresAt: "2026-12-31T10:00:00Z",
    lastUsedAt: "2026-12-19T15:00:00Z",
    expired: false,
  };
  const expired: McpToken = {
    id: "mcp-2",
    name: "Old notes reader",
    scope: "read",
    createdAt: "2026-11-10T10:00:00Z",
    expiresAt: "2026-12-17T10:00:00Z",
    lastUsedAt: null,
    expired: true,
  };
  const listOf = (...tokens: McpToken[]) => ({
    status: 200,
    body: { tokens },
  });

  const panel = (page: Element) => {
    const found = [...page.querySelectorAll("section")].find(
      (s) => s.querySelector("h2")?.textContent === "MCP tokens",
    );
    if (!found) throw new Error("no MCP tokens panel");
    return found;
  };
  const row = (page: Element, name: string) => {
    const found = [...panel(page).querySelectorAll("li")].find(
      (li) => li.querySelector("strong")?.textContent === name,
    );
    if (!found) throw new Error(`no token row ${name}`);
    return found;
  };
  const field = <T extends Element>(page: Element, label: string) => {
    const found = [...panel(page).querySelectorAll("label")].find(
      (l) => l.querySelector(".field-label")?.textContent === label,
    );
    const control = found?.querySelector<T & Element>("input, select");
    if (!control) throw new Error(`no field ${label}`);
    return control as T;
  };
  const choose = (select: HTMLSelectElement, choice: string) => {
    select.value = choice;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const shown = (page: Element) =>
    [
      panel(page).textContent,
      ...[...panel(page).querySelectorAll("input")].map((i) => i.value),
    ].join("\n");

  test("lists live and expired tokens, and an expired token has no Revoke", async () => {
    net.answer(`GET ${tokensPath}`, listOf(live, expired));
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();

    const liveRow = row(page, "Work laptop");
    expect(liveRow.textContent).toContain(
      "Read threads, start threads, send messages, and cancel turns · created",
    );
    expect(liveRow.textContent).toContain("· expires ");
    expect(liveRow.textContent).not.toContain("Expired");
    expect(liveRow.textContent).not.toContain("never");
    expect(button(liveRow, "Revoke")).toBeDefined();

    const expiredRow = row(page, "Old notes reader");
    expect(expiredRow.querySelector(".badge")?.textContent).toBe("Expired");
    expect(expiredRow.textContent).toContain("Read threads · created");
    expect(expiredRow.textContent).toContain("· expired ");
    expect(expiredRow.textContent).toContain("last used never");
    expect(expiredRow.querySelector("button")).toBeNull();
    expect(panel(page).textContent).not.toContain("No MCP tokens yet.");
  });

  test("an empty list says so", async () => {
    net.answer(`GET ${tokensPath}`, listOf());
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();
    expect(panel(page).querySelector(".notice")?.textContent).toBe(
      "No MCP tokens yet.",
    );
  });

  test("a create asks for reauth first, then shows the value and the command one time", async () => {
    net.answer(`GET ${tokensPath}`, listOf());
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();

    // The client has no recent authentication, so it asks before it sends.
    let postsAtPrompt = -1;
    api.onReauthRequired = async () => {
      prompts++;
      postsAtPrompt = net.sent(`POST ${tokensPath}`).length;
      return true;
    };
    const created: McpToken = {
      ...live,
      id: "mcp-3",
      name: "Laptop",
      lastUsedAt: null,
    };
    net.answer(`POST ${tokensPath}`, {
      status: 201,
      body: { value, token: created },
    });
    net.answer(`GET ${tokensPath}`, listOf(created));
    await step(() => {
      typeInto(field(page, "Name"), "  Laptop  ");
      choose(field(page, "Scope"), "send");
    });
    await step(() => button(panel(page), "Create token").click());
    await settle();

    expect(prompts).toBe(1);
    expect(postsAtPrompt).toBe(0);
    // The expiry stays at the default of 30 days.
    expect(net.sent(`POST ${tokensPath}`).map((c) => c.body)).toEqual([
      { name: "Laptop", scope: "send", expiresInDays: 30 },
    ]);
    expect(
      panel(page).querySelector<HTMLInputElement>(
        'input[aria-label="New token"]',
      )?.value,
    ).toBe(value);
    expect(panel(page).textContent).toContain("The page cannot show it again.");
    const command = `claude mcp add --transport http hd ${window.location.origin}/mcp --header "Authorization: Bearer $HD_MCP_TOKEN"`;
    expect(window.location.origin).toBe("http://localhost");
    // Two steps, and no command holds the token value.
    const steps = [...panel(page).querySelectorAll("pre")].map(
      (pre) => pre.textContent,
    );
    expect(steps).toEqual(["read -rs HD_MCP_TOKEN", command]);
    for (const step of steps) expect(step).not.toContain(value);
    expect(panel(page).textContent).not.toContain(`Bearer ${value}`);
    expect(row(page, "Laptop")).toBeDefined();
    expect(field<HTMLInputElement>(page, "Name").value).toBe("");

    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    try {
      await step(() => button(panel(page), "Copy").click());
      expect(copied).toBe(value);
      await step(() => button(panel(page), "Copy read command").click());
      expect(copied).toBe("read -rs HD_MCP_TOKEN");
      await step(() => button(panel(page), "Copy command").click());
      expect(copied).toBe(command);
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }

    await step(() => button(panel(page), "Done").click());
    expect(shown(page)).not.toContain(value);
    expect(row(page, "Laptop")).toBeDefined();
  });

  test("no value shows after the page opens again, and a new value starts at Copy", async () => {
    // A recent authentication, so each create sends at once.
    net.answer("POST /api/auth/reauth", {
      status: 200,
      body: { reauthUntil: new Date(Date.now() + 600_000).toISOString() },
    });
    await api.post("/api/auth/reauth", { password: "not-a-real-password" });
    net.answer(`GET ${tokensPath}`, listOf());
    let page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();
    const second = "hd_mcp_second-test-token-not-real";
    const create = async (name: string, newValue: string) => {
      net.answer(`POST ${tokensPath}`, {
        status: 201,
        body: { value: newValue, token: { ...live, name } },
      });
      net.answer(`GET ${tokensPath}`, listOf({ ...live, name }));
      await step(() => typeInto(field(page, "Name"), name));
      await step(() => button(panel(page), "Create token").click());
      await settle();
    };

    await create("First", value);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => {} },
    });
    try {
      await step(() => button(panel(page), "Copy").click());
      expect(button(panel(page), "Copied")).toBeDefined();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    await create("Second", second);
    expect(
      panel(page).querySelector<HTMLInputElement>(
        'input[aria-label="New token"]',
      )?.value,
    ).toBe(second);
    expect(button(panel(page), "Copy")).toBeDefined();

    // The user leaves the page while the value shows, then opens it again.
    await unmount();
    net.answer(`GET ${tokensPath}`, listOf({ ...live, name: "Second" }));
    page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();
    expect(row(page, "Second")).toBeDefined();
    expect(shown(page)).not.toContain("hd_mcp_");
    expect(panel(page).querySelector("pre")).toBeNull();
    expect(panel(page).textContent).not.toContain("HD_MCP_TOKEN");
  });

  test("a create that gets 403 reauth-required asks once and retries", async () => {
    // A recent authentication makes the client send at once.
    net.answer("POST /api/auth/reauth", {
      status: 200,
      body: { reauthUntil: new Date(Date.now() + 600_000).toISOString() },
    });
    await api.post("/api/auth/reauth", { password: "not-a-real-password" });
    net.answer(`GET ${tokensPath}`, listOf());
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();

    net.answer(`POST ${tokensPath}`, {
      status: 403,
      body: { error: { code: "reauth-required", message: "Again." } },
    });
    net.answer(`POST ${tokensPath}`, {
      status: 201,
      body: { value, token: { ...live, id: "mcp-4", name: "CI" } },
    });
    net.answer(
      `GET ${tokensPath}`,
      listOf({ ...live, id: "mcp-4", name: "CI" }),
    );
    await step(() => {
      typeInto(field(page, "Name"), "CI");
      choose(field(page, "Expires after"), "7");
    });
    await step(() => button(panel(page), "Create token").click());
    await settle();

    expect(prompts).toBe(1);
    expect(net.sent(`POST ${tokensPath}`).map((c) => c.body)).toEqual([
      { name: "CI", scope: "read", expiresInDays: 7 },
      { name: "CI", scope: "read", expiresInDays: 7 },
    ]);
    expect(
      panel(page).querySelector<HTMLInputElement>(
        'input[aria-label="New token"]',
      )?.value,
    ).toBe(value);
  });

  test("a revoke asks for confirmation and reauth, then removes the row", async () => {
    net.answer(`GET ${tokensPath}`, listOf(live, expired));
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();
    const deletePath = `DELETE ${tokensPath}/mcp-1`;
    const questions: string[] = [];
    let answer = false;
    const realConfirm = globalThis.confirm;
    globalThis.confirm = (question?: string) => {
      questions.push(String(question));
      return answer;
    };
    try {
      await step(() => button(row(page, "Work laptop"), "Revoke").click());
      await settle();
      expect(questions).toHaveLength(1);
      expect(questions[0]).toContain('"Work laptop"');
      expect(net.sent(deletePath)).toHaveLength(0);
      expect(prompts).toBe(0);

      answer = true;
      net.answer(deletePath, { status: 204 });
      net.answer(`GET ${tokensPath}`, listOf(expired));
      await step(() => button(row(page, "Work laptop"), "Revoke").click());
      await settle();
    } finally {
      globalThis.confirm = realConfirm;
    }
    expect(prompts).toBe(1);
    expect(net.sent(deletePath)).toHaveLength(1);
    expect(() => row(page, "Work laptop")).toThrow();
    expect(row(page, "Old notes reader")).toBeDefined();
  });
});

describe("password length (#625)", () => {
  const passwordInput = (page: Element, label: string) => {
    const field = [...page.querySelectorAll("label.field")].find(
      (l) => l.querySelector(".field-label")?.textContent === label,
    );
    const input = field?.querySelector("input");
    if (!input) throw new Error(`no ${label} input`);
    return input;
  };
  const change = async (next: string) => {
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();
    const input = passwordInput(page, "New password");
    // The browser counts UTF-16 units, so the input must not limit length.
    expect(input.minLength).toBe(-1);
    expect(input.maxLength).toBe(-1);
    await step(() => typeInto(passwordInput(page, "Current password"), "old"));
    await step(() => typeInto(input, next));
    await step(() => typeInto(passwordInput(page, "New password again"), next));
    await step(() => button(page, "Change password").click());
    await settle();
    return page;
  };

  test("a password of 11 emoji shows the length message and sends nothing", async () => {
    const page = await change("😀".repeat(11));
    expect(page.textContent).toContain("Use at least 12 characters.");
    expect(net.sent("PUT /api/me/password")).toEqual([]);
  });

  test("a password of 128 emoji goes to the server", async () => {
    net.answer("PUT /api/me/password", { status: 204 });
    const page = await change("😀".repeat(128));
    expect(net.sent("PUT /api/me/password")).toHaveLength(1);
    expect(page.textContent).toContain("Password changed.");
  });

  test("the server's weak-password message shows as it is", async () => {
    net.answer("PUT /api/me/password", {
      status: 400,
      body: {
        error: {
          code: "weak-password",
          message: "This password is too common. Choose another one.",
        },
      },
    });
    const page = await change("password1234");
    expect(page.textContent).toContain(
      "This password is too common. Choose another one.",
    );
    expect(page.textContent).not.toContain("list of common passwords");
  });
});

describe("usage (#717)", () => {
  const tokens = (input: number, output: number) => ({
    inputTokens: input,
    outputTokens: output,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  });
  const HOSTILE = '<img src=x onerror="alert(1)"> javascript:alert(1)';

  async function openUsage() {
    net.answer("GET /api/me/usage", {
      status: 200,
      body: {
        total: tokens(10, 4),
        byThread: [
          {
            threadId: "thread-open",
            title: "Open thread",
            state: "open",
            usage: tokens(1, 1),
          },
          {
            threadId: "thread-archived",
            title: "Archived thread",
            state: "archived",
            usage: tokens(2, 1),
          },
          {
            threadId: "thread/deleted",
            title: HOSTILE,
            state: "deleted",
            usage: tokens(3, 1),
          },
          {
            threadId: "thread-left",
            title: "Left thread",
            state: "left",
            usage: tokens(4, 1),
          },
        ],
      },
    });
    const page = await render(<AccountPage onLoggedOut={() => {}} />);
    await settle();
    const panel = [...page.querySelectorAll("section.panel")].find(
      (s) => s.querySelector("h2")?.textContent === "Your usage",
    );
    if (!panel) throw new Error("no usage panel");
    return { page, panel };
  }

  test("each row shows the thread's title from the usage, its mark, and a link", async () => {
    const { panel } = await openUsage();
    const rows = [...panel.querySelectorAll("tbody tr")].map((row) => {
      const cell = row.querySelector("td");
      return [
        cell?.querySelector("a")?.getAttribute("href") ?? null,
        cell?.querySelector(".badge")?.textContent ?? null,
        cell?.textContent,
      ];
    });
    expect(rows).toEqual([
      ["/threads/thread-open", null, "Open thread"],
      ["/threads/thread-archived", "Archived", "Archived threadArchived"],
      ["/threads/thread%2Fdeleted", "Deleted", `${HOSTILE}Deleted`],
      // The server gives 404 to a user who left, so that row has no link.
      [null, "Left", "Left threadLeft"],
      [null, null, "Total"],
    ]);
    // The usage names every thread, so the panel asks for no thread list.
    expect(net.calls.some((c) => c.path.startsWith("/api/threads"))).toBe(
      false,
    );
  });

  test("a hostile title shows as text", async () => {
    const { panel } = await openUsage();
    expect(panel.querySelectorAll("img, script, iframe")).toHaveLength(0);
    for (const link of panel.querySelectorAll("[href]"))
      expect(link.getAttribute("href")?.startsWith("/threads/")).toBe(true);
    expect(panel.textContent).not.toContain("A thread you left");
  });
});
