import { beforeEach, describe, expect, test } from "bun:test";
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
  PUBLIC_READ_WARNING,
  PUBLIC_WRITE_WARNING,
} from "../thread/Visibility.tsx";
import { AdminPage, FORGET_HOST_WARNING, forgotText } from "./admin.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
  // Every admin route needs recent authentication. Here it is always given.
  api.onReauthRequired = async () => true;
});

function answerVisibility(defaultVisibility = "private") {
  net.answer("GET /api/admin/thread-visibility", {
    status: 200,
    body: { defaultVisibility },
  });
}

// Renders the Admin page with this answer to GET /api/admin/auto-update, and
// returns the Auto-update panel.
async function panel(autoUpdate: unknown) {
  net.answer("GET /api/admin/users", { status: 200, body: { users: [] } });
  net.answer("GET /api/admin/invites", { status: 200, body: { invites: [] } });
  net.answer("GET /api/admin/hosts", { status: 200, body: { hosts: [] } });
  answerVisibility();
  net.answer("GET /api/admin/auto-update", {
    status: 200,
    body: { autoUpdate },
  });
  const page = await render(<AdminPage currentUserId="u1" />);
  await settle();
  const section = [...page.querySelectorAll("section")].find(
    (s) => s.querySelector("h2")?.textContent === "Auto-update",
  );
  if (!section) throw new Error("no Auto-update panel");
  return { page, section };
}

const at = "2026-12-15T03:51:31Z";
const reason =
  "The update from aaaaaaaaaaaa to bbbbbbbbbbbb failed: the services do not answer after the restart.";

test("the Auto-update panel shows a failure with its time and reason, and Off (#67)", async () => {
  const { page, section } = await panel({
    on: false,
    lastCheck: "2026-12-15T03:50:02Z",
    lastResult: `failed: ${reason}`,
    failed: { at, reason },
  });
  const alert = section.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain(
    new Date(at).toLocaleString("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }),
  );
  expect(alert?.textContent).toContain(reason);
  expect(section.querySelector(".badge")?.textContent).toBe("Off");
  expect(section.textContent).toContain("auto-update on");
  // The page has no other error.
  expect(page.querySelectorAll('[role="alert"]')).toHaveLength(1);
});

test("the Auto-update panel shows On or Off with no notice when nothing failed (#67)", async () => {
  for (const on of [true, false]) {
    const { section } = await panel({
      on,
      lastCheck: "2026-12-15T03:50:02Z",
      lastResult: "no update: up to date at aaaaaaaaaaaa",
      failed: null,
    });
    expect(section.querySelector(".badge")?.textContent).toBe(
      on ? "On" : "Off",
    );
    expect(section.querySelector('[role="alert"]')).toBeNull();
    expect(section.textContent).not.toContain("failed");
    net = resetNetwork();
  }
});

test("the Auto-update panel shows unknown, not an error, when the server cannot read the status (#67)", async () => {
  const { page, section } = await panel(null);
  expect(section.textContent).toContain("Auto-update is unknown.");
  expect(section.querySelector(".badge")).toBeNull();
  expect(page.querySelector('[role="alert"]')).toBeNull();
  expect(page.querySelector(".error")).toBeNull();
});

// Renders the Admin page with these hosts, and returns the page and the row
// of each host in the host auto-update table.
async function hostsPage(hosts: unknown[]) {
  net.answer("GET /api/admin/users", { status: 200, body: { users: [] } });
  net.answer("GET /api/admin/invites", { status: 200, body: { invites: [] } });
  net.answer("GET /api/admin/hosts", { status: 200, body: { hosts } });
  answerVisibility();
  net.answer("GET /api/admin/auto-update", {
    status: 200,
    body: { autoUpdate: null },
  });
  const page = await render(<AdminPage currentUserId="u1" />);
  await settle();
  const row = (id: string) => {
    const found = page.querySelector(
      `table.host-auto-update tr[data-host="${id}"]`,
    );
    if (!found) throw new Error(`no auto-update row for ${id}`);
    return found;
  };
  return { page, row };
}

const sha = "3118a3d0494e5f1c2b7a9d8e6f0c4b2a1d3e5f7a";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60 * 1000;
const formatted = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });

function host(
  id: string,
  autoUpdate: unknown,
  connected = true,
  registration = connected ? "accepted" : "none",
) {
  return {
    id,
    connected,
    connectedSince: connected ? ago(60 * MIN) : null,
    registration,
    capacity: null,
    husks: 0,
    autoUpdate,
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    on: true,
    lastCheck: ago(2 * MIN),
    lastResult: "no update: up to date at 3118a3d0494e",
    failed: null,
    deployedCommit: sha,
    ...overrides,
  };
}

test("a host row shows on/off, the last check, the last result, the short commit, and the registration (#703)", async () => {
  const lastCheck = ago(2 * MIN);
  const { page, row } = await hostsPage([
    host("chocolate", {
      report: report({ lastCheck }),
      receivedAt: ago(2 * MIN),
    }),
    host(
      "mint",
      { report: report({ on: false }), receivedAt: ago(MIN) },
      false,
    ),
  ]);
  const chocolate = row("chocolate");
  expect(chocolate.textContent).toContain("Connected");
  expect(chocolate.textContent).toContain("On");
  expect(chocolate.textContent).toContain(formatted(lastCheck));
  expect(chocolate.textContent).toContain(
    "no update: up to date at 3118a3d0494e",
  );
  expect(chocolate.textContent).toContain("3118a3d0494e");
  expect(chocolate.textContent).not.toContain(sha);
  expect(chocolate.textContent).not.toContain("No report since");
  const mint = row("mint");
  expect(mint.textContent).toContain("Disconnected");
  expect(mint.textContent).toContain("Off");
  // Nothing failed, so the page has no warning.
  expect(page.querySelector('[role="alert"]')).toBeNull();
});

test("the Registration column shows Connected, Disconnected, or Refused: protocol version with the update hint (#733)", async () => {
  const { row } = await hostsPage([
    host("chocolate", null),
    host("vanilla", null, false),
    host(
      "strawberry",
      { report: report(), receivedAt: ago(MIN) },
      false,
      "refused-protocol",
    ),
  ]);
  const cell = (id: string) => row(id).querySelector("td[data-registration]");
  expect(cell("chocolate")?.textContent).toBe("Connected");
  expect(cell("vanilla")?.textContent).toBe("Disconnected");
  expect(cell("strawberry")?.textContent).toBe(
    "Refused: protocol versionUpdate the host agent: sudo ~/holographic-donkey/deploy/hd-setup update on that machine",
  );
  expect(cell("strawberry")?.querySelector("code")?.textContent).toBe(
    "sudo ~/holographic-donkey/deploy/hd-setup update",
  );
  for (const id of ["chocolate", "vanilla"]) {
    expect(cell(id)?.textContent).not.toContain("Refused");
  }
});

test("a report older than 15 minutes shows no report since its time (#703)", async () => {
  const old = ago(16 * MIN);
  const fresh = ago(14 * MIN);
  const { page, row } = await hostsPage([
    host("strawberry", { report: report(), receivedAt: old }),
    host("chocolate", { report: report(), receivedAt: fresh }),
  ]);
  expect(row("strawberry").querySelector("[data-stale]")?.textContent).toBe(
    `No report since ${formatted(old)}`,
  );
  expect(row("chocolate").querySelector("[data-stale]")).toBeNull();
  expect(row("chocolate").textContent).not.toContain("No report since");
  // An old report is not a failure.
  expect(page.querySelector('[role="alert"]')).toBeNull();
});

test("a failed host report shows a warning at the top of the page and the reason in its row (#703)", async () => {
  const at = ago(4 * MIN);
  const reason = "The update from aaaaaaaaaaaa to bbbbbbbbbbbb failed.";
  const { page, row } = await hostsPage([
    host("chocolate", { report: report(), receivedAt: ago(MIN) }),
    host("mint", {
      report: report({ on: false, failed: { at, reason } }),
      receivedAt: ago(MIN),
    }),
  ]);
  const alerts = page.querySelectorAll('[role="alert"]');
  expect(alerts).toHaveLength(1);
  const alert = alerts[0];
  expect(alert?.textContent).toContain("mint");
  expect(alert?.textContent).toContain(formatted(at));
  expect(alert?.textContent).toContain(reason);
  // The warning comes before the Hosts panel, at the top of the page.
  const hostsHeading = [...page.querySelectorAll("h2")].find(
    (h) => h.textContent === "Hosts",
  );
  expect(
    alert && hostsHeading ? alert.compareDocumentPosition(hostsHeading) & 4 : 0,
  ).toBe(4);
  expect(row("mint").querySelector("[data-failed]")?.textContent).toContain(
    reason,
  );
  expect(row("chocolate").querySelector("[data-failed]")).toBeNull();
});

test("a host with autoUpdate null, or with no field, shows no report yet (#703)", async () => {
  const { autoUpdate: _, ...noField } = host("vanilla", null, false);
  const { page, row } = await hostsPage([host("chocolate", null), noField]);
  for (const id of ["chocolate", "vanilla"]) {
    expect(row(id).textContent).toContain("No report yet");
    expect(row(id).textContent).not.toContain("No report since");
  }
  expect(page.querySelector('[role="alert"]')).toBeNull();
});

test("report text from a host renders as text, never as HTML (#703)", async () => {
  const reason = '<img src=x onerror="alert(1)"> hd-host does not start.';
  const lastResult = "failed: <b>bold</b> <script>bad()</script>";
  const { page, row } = await hostsPage([
    host("mint", {
      report: report({
        on: false,
        lastResult,
        failed: { at: null, reason },
      }),
      receivedAt: ago(MIN),
    }),
  ]);
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector("script")).toBeNull();
  expect(page.querySelector("td b")).toBeNull();
  expect(row("mint").textContent).toContain(lastResult);
  expect(row("mint").textContent).toContain(reason);
  expect(page.querySelector('[role="alert"]')?.textContent).toContain(reason);
});

describe("default thread visibility (#718)", () => {
  async function visibilityPanel(defaultVisibility: string) {
    net.answer("GET /api/admin/users", { status: 200, body: { users: [] } });
    net.answer("GET /api/admin/invites", {
      status: 200,
      body: { invites: [] },
    });
    net.answer("GET /api/admin/hosts", { status: 200, body: { hosts: [] } });
    net.answer("GET /api/admin/auto-update", {
      status: 200,
      body: { autoUpdate: null },
    });
    answerVisibility(defaultVisibility);
    const page = await render(<AdminPage currentUserId="u1" />);
    await settle();
    const section = page.querySelector(
      "[aria-label='Default thread visibility']",
    );
    const select = section?.querySelector("select");
    if (!section || !select) throw new Error("no visibility panel");
    return { page, section, select };
  }
  const warnings = (section: Element) =>
    [...section.querySelectorAll(".visibility-warning p")].map(
      (p) => p.textContent,
    );
  async function choose(select: HTMLSelectElement, value: string) {
    await step(() => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  test("shows the install default with the warnings of its level", async () => {
    const { section, select } = await visibilityPanel("public-read-write");
    expect(select.value).toBe("public-read-write");
    expect(warnings(section)).toEqual([
      PUBLIC_READ_WARNING,
      PUBLIC_WRITE_WARNING,
    ]);
  });

  test("Save sends PUT with the new level, and the warnings follow the choice", async () => {
    const { section, select } = await visibilityPanel("private");
    expect(warnings(section)).toEqual([]);
    await choose(select, "public-read");
    expect(warnings(section)).toEqual([PUBLIC_READ_WARNING]);
    net.answer("PUT /api/admin/thread-visibility", {
      status: 200,
      body: { defaultVisibility: "public-read" },
    });
    await step(() => button(section, "Save").click());
    await settle();
    expect(net.sent("PUT /api/admin/thread-visibility")).toEqual([
      {
        method: "PUT",
        path: "/api/admin/thread-visibility",
        body: { defaultVisibility: "public-read" },
      },
    ]);
    expect(section.querySelector("[role=status]")?.textContent).toBe("Saved");
    expect(select.value).toBe("public-read");
  });

  test("Save of the default asks for reauthentication first, and a refusal sends nothing", async () => {
    const { section, select } = await visibilityPanel("private");
    // The page load asked already. Save must ask again, since the session
    // has no recent authentication.
    let asked = 0;
    let allow = false;
    api.onReauthRequired = async () => {
      asked++;
      return allow;
    };
    await choose(select, "public-read-write");
    await step(() => button(section, "Save").click());
    await settle();
    expect(asked).toBe(1);
    expect(net.sent("PUT /api/admin/thread-visibility")).toHaveLength(0);
    allow = true;
    net.answer("PUT /api/admin/thread-visibility", {
      status: 200,
      body: { defaultVisibility: "public-read-write" },
    });
    await step(() => button(section, "Save").click());
    await settle();
    expect(asked).toBe(2);
    expect(net.sent("PUT /api/admin/thread-visibility")).toHaveLength(1);
  });

  test("a failed load shows an error in this panel only", async () => {
    net.answer("GET /api/admin/users", { status: 200, body: { users: [] } });
    net.answer("GET /api/admin/invites", {
      status: 200,
      body: { invites: [] },
    });
    net.answer("GET /api/admin/hosts", { status: 200, body: { hosts: [] } });
    net.answer("GET /api/admin/auto-update", {
      status: 200,
      body: { autoUpdate: null },
    });
    net.answer("GET /api/admin/thread-visibility", {
      status: 500,
      body: { error: { code: "internal", message: "Database down." } },
    });
    const page = await render(<AdminPage currentUserId="u1" />);
    await settle();
    const section = page.querySelector(
      "[aria-label='Default thread visibility']",
    );
    expect(section?.querySelector("[role=alert]")).not.toBeNull();
    expect(section?.querySelector("select")).toBeNull();
    expect(page.textContent).toContain("Invite links");
  });
});

describe("forget a host that is not connected (#1006)", () => {
  const forgetPath = "POST /api/admin/hosts/vanilla/forget";
  const dialog = (page: Element) => page.querySelector('[role="dialog"]');
  const hostRow = (page: Element, id: string) => {
    const found = [...page.querySelectorAll("tr")].find(
      (tr) => tr.querySelector("td")?.textContent === id,
    );
    if (!found) throw new Error(`no host row for ${id}`);
    return found;
  };
  // The page with a connected host and a host that is not connected.
  const open = () =>
    hostsPage([host("chocolate", null, true), host("vanilla", null, false)]);
  async function openDialog(page: Element) {
    await step(() => button(hostRow(page, "vanilla"), "Forget host").click());
    const found = dialog(page);
    if (!found) throw new Error("no dialog");
    return found;
  }
  // The answers for the reload of the page after a forget.
  function answerReload(hosts: unknown[]) {
    net.answer("GET /api/admin/users", { status: 200, body: { users: [] } });
    net.answer("GET /api/admin/invites", {
      status: 200,
      body: { invites: [] },
    });
    net.answer("GET /api/admin/hosts", { status: 200, body: { hosts } });
    net.answer("GET /api/admin/auto-update", {
      status: 200,
      body: { autoUpdate: null },
    });
  }

  test("only a host that is not connected has the button", async () => {
    const { page } = await open();
    expect(() => button(hostRow(page, "vanilla"), "Forget host")).not.toThrow();
    expect(() => button(hostRow(page, "chocolate"), "Forget host")).toThrow();
  });

  test("the dialog says that unpushed work is lost, and Cancel sends nothing", async () => {
    const { page } = await open();
    const confirm = await openDialog(page);
    expect(confirm.textContent).toContain("Forget host vanilla?");
    expect(confirm.textContent).toContain(FORGET_HOST_WARNING);
    expect(FORGET_HOST_WARNING).toContain(
      "Work in these husks that was not pushed to GitHub is lost.",
    );
    expect(FORGET_HOST_WARNING).toContain(
      "The next message to each of their threads starts a new husk on another host",
    );
    await step(() => button(confirm, "Cancel").click());
    expect(dialog(page)).toBeNull();
    expect(net.sent(forgetPath)).toHaveLength(0);
  });

  test("Forget host asks for reauthentication first, and a refusal sends nothing", async () => {
    const { page } = await open();
    let asked = 0;
    let allow = false;
    api.onReauthRequired = async () => {
      asked++;
      return allow;
    };
    const confirm = await openDialog(page);
    await step(() => button(confirm, "Forget host").click());
    await settle();
    expect(asked).toBe(1);
    expect(net.sent(forgetPath)).toHaveLength(0);
    expect(confirm.querySelector('[role="alert"]')).not.toBeNull();
    allow = true;
    net.answer(forgetPath, { status: 200, body: { husks: 0, turns: 0 } });
    answerReload([host("chocolate", null, true), host("vanilla", null, false)]);
    await step(() => button(confirm, "Forget host").click());
    await settle();
    // The forget asked, then the reload of the page asked again, since the
    // fake server sends no reauthUntil.
    expect(asked).toBe(3);
    expect(net.sent(forgetPath)).toEqual([
      { method: "POST", path: "/api/admin/hosts/vanilla/forget", body: {} },
    ]);
  });

  test("after the forget, the page shows the counts and loads the hosts again", async () => {
    const { page } = await open();
    const confirm = await openDialog(page);
    net.answer(forgetPath, { status: 200, body: { husks: 3, turns: 1 } });
    answerReload([host("chocolate", null, true), host("vanilla", null, false)]);
    const before = net.sent("GET /api/admin/hosts").length;
    await step(() => button(confirm, "Forget host").click());
    await settle();
    expect(dialog(page)).toBeNull();
    expect(page.querySelector('[role="status"]')?.textContent).toBe(
      "Forgot host vanilla: 3 husks deleted, 1 turn failed.",
    );
    expect(net.sent("GET /api/admin/hosts")).toHaveLength(before + 1);
    expect(forgotText("h", { husks: 1, turns: 0 })).toBe(
      "Forgot host h: 1 husk deleted, 0 turns failed.",
    );
  });

  test("a 409 host-connected shows the server's text, and the reload hides the button", async () => {
    const { page } = await open();
    const confirm = await openDialog(page);
    const text =
      "The host is connected now. Only a host that is not connected can be forgotten.";
    net.answer(forgetPath, {
      status: 409,
      body: { error: { code: "host-connected", message: text } },
    });
    answerReload([host("chocolate", null, true), host("vanilla", null, true)]);
    await step(() => button(confirm, "Forget host").click());
    await settle();
    expect(dialog(page)?.querySelector('[role="alert"]')?.textContent).toBe(
      text,
    );
    expect(page.querySelector('[role="status"]')).toBeNull();
    expect(() => button(hostRow(page, "vanilla"), "Forget host")).toThrow();
  });
});
