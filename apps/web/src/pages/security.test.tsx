import { beforeEach, expect, mock, test } from "bun:test";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
} from "../test-dom.tsx";

// happy-dom has no WebAuthn, so the test plays the browser's part.
mock.module("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => true,
  startRegistration: async () => ({ id: "credential-1" }),
  startAuthentication: async () => ({ id: "credential-1" }),
}));
const { SecondFactorSetup } = await import("./security.tsx");

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
});

test("a refused passkey shows a passkey message, not the password one (#625)", async () => {
  net.answer("POST /api/me/passkeys/options", {
    status: 200,
    body: { options: { challenge: "test-challenge" } },
  });
  net.answer("POST /api/me/passkeys", {
    status: 401,
    body: {
      error: {
        code: "invalid-credentials",
        message: "The passkey was not accepted.",
      },
    },
  });
  const page = await render(
    <SecondFactorSetup enrolling hasTotp onAdded={() => {}} />,
  );
  await step(() => button(page, "Add a passkey").click());
  await settle();
  expect(net.sent("POST /api/me/passkeys")).toHaveLength(1);
  expect(page.textContent).toContain(
    "The passkey was not accepted. Try again, or use another passkey.",
  );
  expect(page.textContent).not.toContain("username, password, or code");
});
