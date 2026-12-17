import { beforeEach, expect, test } from "bun:test";
import {
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
} from "../test-dom.tsx";
import { AccountPage } from "./account.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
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
