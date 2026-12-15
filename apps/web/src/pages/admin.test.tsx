import { beforeEach, expect, test } from "bun:test";
import { api } from "../api.ts";
import {
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
} from "../test-dom.tsx";
import { AdminPage } from "./admin.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
  // Every admin route needs recent authentication. Here it is always given.
  api.onReauthRequired = async () => true;
});

// Renders the Admin page with this answer to GET /api/admin/auto-update, and
// returns the Auto-update panel.
async function panel(autoUpdate: unknown) {
  net.answer("GET /api/admin/users", { status: 200, body: { users: [] } });
  net.answer("GET /api/admin/invites", { status: 200, body: { invites: [] } });
  net.answer("GET /api/admin/hosts", { status: 200, body: { hosts: [] } });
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
