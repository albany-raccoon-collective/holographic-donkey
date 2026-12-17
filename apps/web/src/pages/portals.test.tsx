import { beforeEach, describe, expect, test } from "bun:test";
import { servicesReportExamples } from "@holographic-donkey/protocol";
import type { Portal, ServicesView, User } from "../api.ts";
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
import { PortalsPanel } from "./portals.tsx";

setupDom();

const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const bob: User = {
  id: "user-bob",
  username: "bob",
  displayName: "Bob",
  isAdmin: false,
};
const base = "/api/threads/thread-1/portals";
const portal = (
  port: number,
  createdBy: string | null = alice.id,
  title: string | null = null,
): Portal => ({
  port,
  url: `https://thread-1-p${port}.local/`,
  title,
  createdBy,
  createdAt: "2026-12-10T00:00:00Z",
});

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
});

const view = (report: Omit<ServicesView, "updatedAt">): ServicesView => ({
  ...report,
  updatedAt: "2026-12-12T15:05:00.000Z",
});

async function openPanel(
  first: Portal[],
  services: ServicesView | null = null,
) {
  net.answer(`GET ${base}`, { status: 200, body: { portals: first } });
  const page = await render(
    <PortalsPanel
      threadId="thread-1"
      members={[alice, bob]}
      me={alice}
      services={services}
    />,
  );
  await settle();
  return page;
}

/** The Delete button of one portal row. */
function deleteButton(page: Element, port: number): HTMLButtonElement {
  const row = [...page.querySelectorAll("li")].find((li) =>
    li.textContent?.includes(`Port ${port} `),
  );
  if (!row) throw new Error(`no row for port ${port}`);
  return button(row, "Delete");
}

async function addPort(page: Element, value: string) {
  const input = page.querySelector('input[aria-label="Port"]');
  if (!input) throw new Error("no port field");
  await step(() => typeInto(input, value));
  await step(() =>
    page
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  await settle();
}

describe("Portals panel", () => {
  test("adds a port, shows a link that opens in a new tab, and deletes it", async () => {
    const page = await openPanel([]);
    expect(page.textContent).toContain("Portals (0)");
    expect(page.textContent).toContain("No portals yet");

    net.answer(`POST ${base}`, { status: 201, body: { portal: portal(5173) } });
    net.answer(`GET ${base}`, {
      status: 200,
      body: { portals: [portal(5173), portal(8080, bob.id)] },
    });
    await addPort(page, "5173");
    // The port goes as a number, not as the text of the field.
    expect(net.sent(`POST ${base}`).map((c) => c.body)).toEqual([
      { port: 5173 },
    ]);
    expect(page.textContent).toContain("Portals (2)");
    expect(page.textContent).toContain("added by you");
    expect(page.textContent).toContain("added by Bob");
    const links = [...page.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://thread-1-p5173.local/",
      "https://thread-1-p8080.local/",
    ]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(
      page.querySelector<HTMLInputElement>('input[aria-label="Port"]')?.value,
    ).toBe("");

    net.answer(`DELETE ${base}/8080`, { status: 204 });
    net.answer(`GET ${base}`, {
      status: 200,
      body: { portals: [portal(5173)] },
    });
    await step(() => deleteButton(page, 8080).click());
    await settle();
    expect(net.sent(`DELETE ${base}/8080`)).toHaveLength(1);
    expect(page.querySelectorAll("a")).toHaveLength(1);
  });

  test("shows a service title as text, cuts a long title, and names no member", async () => {
    const html = '<img src="x" onerror="alert(1)"><b>App</b>';
    // 85 characters with an emoji (two UTF-16 units) where the cut falls.
    const long = `${"a".repeat(78)}😀😀${"b".repeat(5)}`;
    const page = await openPanel([
      portal(3000, null, html),
      portal(4000, null, long),
      portal(5000, "user-gone"),
    ]);
    const titles = [...page.querySelectorAll(".portal-title")].map(
      (t) => t.textContent,
    );
    expect(titles).toEqual([html, `${"a".repeat(78)}😀…`]);
    expect(page.querySelector("img, b")).toBeNull();
    const rows = [...page.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows[0]).toContain("added by a service");
    expect(rows[1]).toContain("added by a service");
    // A user who left the thread is still "a former member".
    expect(rows[2]).toContain("added by a former member");
    expect(rows[2]).not.toContain("…");
  });

  test("loads the list again when a person opens the panel", async () => {
    const page = await openPanel([portal(3000)]);
    expect(net.sent(`GET ${base}`)).toHaveLength(1);
    // Another member added a portal while the panel was closed.
    net.answer(`GET ${base}`, {
      status: 200,
      body: { portals: [portal(3000), portal(4000, bob.id)] },
    });
    const details = page.querySelector("details");
    if (!details) throw new Error("no panel");
    // Closing it loads nothing. Opening it does.
    await step(() => {
      details.open = false;
      details.dispatchEvent(new Event("toggle"));
    });
    await settle();
    expect(net.sent(`GET ${base}`)).toHaveLength(1);
    await step(() => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    await settle();
    expect(net.sent(`GET ${base}`)).toHaveLength(2);
    expect(page.textContent).toContain("Portals (2)");
    expect(page.textContent).toContain("added by Bob");
  });

  test("shows an alert when the list does not load, and no form to add", async () => {
    net.answer(`GET ${base}`, {
      status: 500,
      body: { error: { code: "internal", message: "Server error." } },
    });
    const page = await render(
      <PortalsPanel
        threadId="thread-1"
        members={[alice, bob]}
        me={alice}
        services={null}
      />,
    );
    await settle();
    expect(page.querySelector("[role=alert]")?.textContent).toBeTruthy();
    expect(page.textContent).toContain("Portals (…)");
    expect(page.textContent).not.toContain("No portals yet");
    expect(button(page, "Add portal").disabled).toBe(true);
  });

  test("shows the limit error, and hides the form at 16 portals", async () => {
    const page = await openPanel([portal(3000)]);
    net.answer(`POST ${base}`, {
      status: 409,
      body: { error: { code: "portal-limit", message: "Too many portals." } },
    });
    net.answer(`GET ${base}`, {
      status: 200,
      body: { portals: [portal(3000)] },
    });
    await addPort(page, "4000");
    expect(page.querySelector("[role=alert]")?.textContent).toContain(
      "16 portals, the maximum",
    );

    const full = await openPanel(
      Array.from({ length: 16 }, (_, i) => portal(3000 + i)),
    );
    expect(full.querySelector('input[aria-label="Port"]')).toBeNull();
    expect(full.textContent).toContain("Delete one to add another");
    expect(button(full, "Delete").disabled).toBe(false);
  });

  test("shows no Delete on a portal that a live service declares, and keeps it on the rest", async () => {
    // everyState: `web` (5173) and `docs` (20417) declare a portal. `api`
    // (3000) and `db-admin` (8080) have a port but no portal.
    const live = view(servicesReportExamples.everyState);
    const rows = [
      // A member's portal on a service port comes back too, so it has no Delete.
      portal(5173, alice.id, "App"),
      portal(20417, null, "Docs"),
      // A member's portal on a service port that declares no portal.
      portal(3000, bob.id),
      // A service portal whose service is gone from the report.
      portal(4321, null, "Retired preview"),
    ];
    const page = await openPanel(rows, live);
    const row = (port: number) => {
      const found = [...page.querySelectorAll("li")].find((li) =>
        li.textContent?.includes(`Port ${port} `),
      );
      if (!found) throw new Error(`no row for port ${port}`);
      return found;
    };
    for (const [port, name] of [
      [5173, "web"],
      [20417, "docs"],
    ] as const) {
      expect(row(port).querySelector("button")).toBeNull();
      expect(row(port).textContent).toContain(
        `Comes from the service ${name}. It comes back while the service declares a portal.`,
      );
    }
    for (const port of [3000, 4321]) {
      expect(button(row(port), "Delete").disabled).toBe(false);
      expect(row(port).textContent).not.toContain("Comes from the service");
    }

    // A stale portal still deletes.
    net.answer(`DELETE ${base}/4321`, { status: 204 });
    net.answer(`GET ${base}`, {
      status: 200,
      body: { portals: rows.slice(0, 3) },
    });
    await step(() => button(row(4321), "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${base}/4321`)).toHaveLength(1);
  });

  test("keeps Delete on every row before the first report and when the file has an error", async () => {
    const rows = [portal(5173, alice.id), portal(20417, null)];
    for (const services of [
      null,
      view(servicesReportExamples.configError),
      view(servicesReportExamples.none),
    ]) {
      const page = await openPanel(rows, services);
      expect(page.querySelectorAll("li button")).toHaveLength(2);
      expect(page.textContent).not.toContain("Comes from the service");
    }
  });
});
