import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { App } from "./App.tsx";
import type { User } from "./api.ts";
import {
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "./test-dom.tsx";

setupDom();

const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const AUTHORIZE = "/api/portals/authorize?host=x&path=/";

let net: FakeFetch;
let replaced: string[];
beforeEach(() => {
  net = resetNetwork();
  replaced = [];
  spyOn(location, "replace").mockImplementation((url) => {
    replaced.push(String(url));
  });
});

/** Opens the web UI at `/?next=<next>`, as the server redirects a portal login. */
async function openWithNext(query: string) {
  history.replaceState(null, "", `/${query}`);
  net.answer("GET /api/session", { status: 401, body: {} });
  return render(<App />);
}

/** Logs in with a password and a code, and returns the page after the code. */
async function logIn(page: Element) {
  await settle();
  const [username, password] = [...page.querySelectorAll("input")];
  if (!username || !password) throw new Error("no login form");
  net.answer("POST /api/auth/login", {
    status: 200,
    body: { user: alice, stage: "second-factor", csrfToken: "t" },
  });
  await step(() => typeInto(username, "alice"));
  await step(() => typeInto(password, "test-password-not-real"));
  await step(() => page.querySelector("form")?.requestSubmit());
  await settle();

  // The second-factor screen keeps the address, and so keeps `next`.
  expect(page.textContent).toContain("Verify it is you");
  expect(replaced).toEqual([]);
  const code = page.querySelector("input");
  if (!code) throw new Error("no code field");
  net.answer("POST /api/auth/second-factor/totp", {
    status: 200,
    body: { user: alice, stage: "active", csrfToken: "t" },
  });
  net.answer("GET /api/session", {
    status: 200,
    body: { user: alice, stage: "active", csrfToken: "t" },
  });
  await step(() => typeInto(code, "123456"));
  await step(() => page.querySelector("form")?.requestSubmit());
  await settle();
}

describe("next after login", () => {
  test("goes to the portal authorize step with a full page load after the second factor", async () => {
    const page = await openWithNext(`?next=${encodeURIComponent(AUTHORIZE)}`);
    await logIn(page);
    expect(replaced).toEqual([AUTHORIZE]);
    // The thread list does not flash up while the browser leaves.
    expect(page.textContent).not.toContain("Log out");
  });

  test.each([
    ["//evil.example"],
    ["https://evil.example"],
    ["/\\evil.example"],
    ["%2F%2Fevil.example"],
    ["/api/portals/authorize"],
    ["/api/portals/authorize/../../evil"],
    [" /api/portals/authorize?host=x"],
    ["//evil.example/api/portals/authorize?host=x"],
  ])("ignores next=%s and shows the thread list", async (value) => {
    // `value` goes in the address as written, so `%2F%2F` is one decoding deep.
    const page = await openWithNext(`?next=${value}`);
    await logIn(page);
    expect(replaced).toEqual([]);
    expect(page.textContent).toContain("Log out");
  });

  test("ignores a next that is encoded twice", async () => {
    const page = await openWithNext(
      `?next=${encodeURIComponent(encodeURIComponent(AUTHORIZE))}`,
    );
    await logIn(page);
    expect(replaced).toEqual([]);
    expect(page.textContent).toContain("Log out");
  });

  test("stays on the thread list when next is missing", async () => {
    const page = await openWithNext("");
    await logIn(page);
    expect(replaced).toEqual([]);
    expect(page.textContent).toContain("Log out");
  });
});
