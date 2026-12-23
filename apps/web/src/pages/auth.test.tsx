import { beforeEach, expect, test } from "bun:test";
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
import { InvitePage } from "./auth.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
});

const accept = "POST /api/invites/invite-1/accept";

async function signUp(password: string) {
  net.answer("GET /api/invites/invite-1", {
    status: 200,
    body: { expiresAt: "2026-12-30T00:00:00Z" },
  });
  const page = await render(
    <InvitePage token="invite-1" onSession={() => {}} />,
  );
  await settle();
  const inputs = [...page.querySelectorAll("input")];
  const [username, displayName, first, again] = inputs;
  if (!username || !displayName || !first || !again) {
    throw new Error("no invite form");
  }
  // The browser counts UTF-16 units, so the input must not limit length.
  expect(first.minLength).toBe(-1);
  expect(first.maxLength).toBe(-1);
  await step(() => typeInto(username, "dana"));
  await step(() => typeInto(displayName, "Dana"));
  await step(() => typeInto(first, password));
  await step(() => typeInto(again, password));
  await step(() => button(page, "Create account").click());
  await settle();
  return page;
}

test("an invite with a password of 11 emoji shows the length message and sends nothing (#625)", async () => {
  const page = await signUp("😀".repeat(11));
  expect(page.textContent).toContain("Use at least 12 characters.");
  expect(net.sent(accept)).toEqual([]);
});

test("an invite with a password of 128 emoji goes to the server (#625)", async () => {
  net.answer(accept, {
    status: 400,
    body: {
      error: {
        code: "weak-password",
        message: "This password is too common. Choose another one.",
      },
    },
  });
  const page = await signUp("😀".repeat(128));
  expect(net.sent(accept)).toHaveLength(1);
  expect(page.textContent).toContain(
    "This password is too common. Choose another one.",
  );
});
