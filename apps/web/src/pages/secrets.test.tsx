import { beforeEach, describe, expect, test } from "bun:test";
import { isReservedEnvName } from "@holographic-donkey/protocol";
import { createFakeApi, FAKE_PASSWORD } from "../../dev/fake-api.ts";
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
import { SecretsEditor } from "./secrets.tsx";

setupDom();

// happy-dom's Request, Headers, and Response drop the Origin, Cookie, and Set-Cookie headers, which the fake API checks.
const NativeRequest = Request;
const NativeHeaders = Headers;
const NativeResponse = Response;

const path = "/api/projects/proj-1/secrets";
const at = "2026-12-10T00:00:00Z";
const list = (...names: string[]) => ({
  status: 200,
  body: {
    secrets: names.map((name) => ({
      name,
      updatedAt: at,
      reserved: isReservedEnvName(name),
    })),
  },
});

let net: FakeFetch;
let prompts = 0;
beforeEach(() => {
  net = resetNetwork();
  prompts = 0;
  api.onReauthRequired = async () => {
    prompts++;
    return true;
  };
});

function inputs(page: Element) {
  const name = page.querySelector<HTMLInputElement>("form input");
  const value = page.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    "form input[type=password], form textarea",
  );
  if (!name || !value) throw new Error("no secret form");
  return { name, value };
}

const multilineBox = (page: Element) => {
  const box = page.querySelector<HTMLInputElement>("form input[type=checkbox]");
  if (!box) throw new Error("no multi-line checkbox");
  return box;
};

/** The page's text and the value of each of its fields. */
function shown(page: Element) {
  const fields = [...page.querySelectorAll("input, textarea")].map(
    (input) => (input as HTMLInputElement).value,
  );
  return [page.textContent, ...fields].join("\n");
}

function row(page: Element, name: string) {
  const found = [...page.querySelectorAll("li")].find(
    (li) => li.querySelector("code")?.textContent === name,
  );
  if (!found) throw new Error(`no row ${name}`);
  return found;
}

describe("secrets editor", () => {
  test("adds, replaces, and deletes secrets, and never shows a value", async () => {
    net.answer(`GET ${path}`, list("NPM_TOKEN"));
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    expect(inputs(page).value.type).toBe("password");

    // Add.
    const added = "added-value-not-real";
    net.answer(`PUT ${path}/DEPLOY_KEY`, {
      status: 200,
      body: { secret: { name: "DEPLOY_KEY", updatedAt: at } },
    });
    net.answer(`GET ${path}`, list("DEPLOY_KEY", "NPM_TOKEN"));
    await step(() => {
      typeInto(inputs(page).name, "DEPLOY_KEY");
      typeInto(inputs(page).value, added);
    });
    await step(() => button(page, "Save").click());
    await settle();
    expect(net.sent(`PUT ${path}/DEPLOY_KEY`)[0]?.body).toEqual({
      value: added,
    });
    expect(prompts).toBe(1);
    expect(inputs(page).value.value).toBe("");
    expect(shown(page)).not.toContain(added);
    expect(page.querySelector('[role="status"]')?.textContent).toContain(
      "Saved DEPLOY_KEY",
    );
    expect(row(page, "DEPLOY_KEY")).toBeDefined();

    // Replace: the row's button picks the name, and the value starts empty.
    const replaced = "replaced-value-not-real";
    await step(() => button(row(page, "NPM_TOKEN"), "Replace").click());
    expect(inputs(page).name.value).toBe("NPM_TOKEN");
    expect(inputs(page).value.value).toBe("");
    net.answer(`PUT ${path}/NPM_TOKEN`, {
      status: 200,
      body: { secret: { name: "NPM_TOKEN", updatedAt: at } },
    });
    net.answer(`GET ${path}`, list("DEPLOY_KEY", "NPM_TOKEN"));
    await step(() => typeInto(inputs(page).value, replaced));
    await step(() => button(page, "Save").click());
    await settle();
    expect(net.sent(`PUT ${path}/NPM_TOKEN`)[0]?.body).toEqual({
      value: replaced,
    });
    expect(shown(page)).not.toContain(replaced);

    // Delete.
    net.answer(`DELETE ${path}/DEPLOY_KEY`, { status: 204 });
    net.answer(`GET ${path}`, list("NPM_TOKEN"));
    await step(() => button(row(page, "DEPLOY_KEY"), "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${path}/DEPLOY_KEY`)).toHaveLength(1);
    expect(page.textContent).not.toContain("DEPLOY_KEY");
  });

  test("marks a secret with a reserved name, and lets the user delete it", async () => {
    net.answer(`GET ${path}`, list("NPM_TOKEN", "PS1"));
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    const mark = "Not sent to husks: this name is reserved.";
    expect(row(page, "PS1").textContent).toContain(mark);
    // The mark is information, not a failure, so it is not red.
    expect(row(page, "PS1").querySelector(".notice")?.textContent).toContain(
      mark,
    );
    expect(row(page, "PS1").querySelector(".error")).toBeNull();
    expect(row(page, "NPM_TOKEN").textContent).not.toContain(mark);
    // The server refuses a new value for the name, so only Delete is offered.
    expect(() => button(row(page, "PS1"), "Replace")).toThrow();
    button(row(page, "NPM_TOKEN"), "Replace");

    net.answer(`DELETE ${path}/PS1`, { status: 204 });
    net.answer(`GET ${path}`, list("NPM_TOKEN"));
    await step(() => button(row(page, "PS1"), "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${path}/PS1`)).toHaveLength(1);
    expect(page.textContent).not.toContain(mark);
  });

  test("keeps the value and shows the reason when the server refuses it", async () => {
    net.answer(`GET ${path}`, list());
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    net.answer(`PUT ${path}/HD_TOKEN`, {
      status: 400,
      body: { error: { code: "reserved-name", message: "Reserved." } },
    });
    await step(() => {
      typeInto(inputs(page).name, "HD_TOKEN");
      typeInto(inputs(page).value, "kept-value-not-real");
    });
    await step(() => button(page, "Save").click());
    await settle();
    expect(page.querySelector('[role="alert"]')?.textContent).toContain(
      "That name is reserved.",
    );
    expect(inputs(page).value.value).toBe("kept-value-not-real");
    expect(page.querySelector('[role="status"]')).toBeNull();
  });

  test("warns that a short value, a common word, or a short line is not masked, and still saves it", async () => {
    net.answer(`GET ${path}`, list());
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    const warning = () => page.querySelector('[role="note"]')?.textContent;
    expect(warning()).toBeUndefined();

    for (const [value, warns] of [
      ["1234567", true], // 7 characters
      ["12345678", true], // a common word of 8
      ["PassWord", true], // a common word, in any case
      ["  x7k2  ", true], // end spaces do not count
      ["        ", true], // only spaces
      ["k7x2-q9z", false], // 8 characters
      ["🔑🔑🔑🔑", true], // 4 characters, but 8 UTF-16 units
    ] as const) {
      await step(() => typeInto(inputs(page).value, value));
      expect([value, Boolean(warning())]).toEqual([value, warns]);
    }

    await step(() => multilineBox(page).click());
    await step(() =>
      typeInto(
        inputs(page).value,
        "first-line-not-real\n\nthird-line-not-real\n",
      ),
    );
    expect(warning()).toBeUndefined();
    await step(() =>
      typeInto(
        inputs(page).value,
        "first-line-not-real\nab\nthird-line-not-real",
      ),
    );
    expect(warning()).toBe(
      "This value, or a line of it, is shorter than 8 characters or is a common word. It saves, but turn events do not hide it, so thread members can see it in the timeline.",
    );

    net.answer(`PUT ${path}/PIN`, {
      status: 200,
      body: { secret: { name: "PIN", updatedAt: at } },
    });
    await step(() => {
      typeInto(inputs(page).name, "PIN");
      typeInto(inputs(page).value, "1234");
    });
    expect(warning()).toBeTruthy();
    await step(() => button(page, "Save").click());
    await settle();
    expect(net.sent(`PUT ${path}/PIN`)).toHaveLength(1);
    expect(page.querySelector('[role="status"]')?.textContent).toContain(
      "Saved PIN.",
    );
    // The saved value leaves the page, and its warning with it.
    expect(warning()).toBeUndefined();
  });

  test("keeps a password field until the Multi-line value box is checked", async () => {
    net.answer(`GET ${path}`, list());
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    expect(multilineBox(page).checked).toBe(false);
    expect(page.querySelector("form textarea")).toBeNull();
    expect(inputs(page).value.tagName).toBe("INPUT");

    // The box swaps in a masked textarea that the browser does not store.
    await step(() => multilineBox(page).click());
    const area = inputs(page).value;
    expect(area.tagName).toBe("TEXTAREA");
    expect(area.classList.contains("masked")).toBe(true);
    expect(area.getAttribute("autocomplete")).toBe("off");
    expect(area.getAttribute("spellcheck")).toBe("false");

    // Unchecking it with a multi-line value drops that value: a password
    // field cannot hold it, and a half value would be saved by mistake.
    await step(() => typeInto(area, "line one\nline two"));
    await step(() => multilineBox(page).click());
    expect(inputs(page).value.tagName).toBe("INPUT");
    expect(inputs(page).value.value).toBe("");

    // A one-line value stays when the box changes.
    await step(() => typeInto(inputs(page).value, "one-line-not-real"));
    await step(() => multilineBox(page).click());
    expect(inputs(page).value.value).toBe("one-line-not-real");
  });

  test("saves a 3-line value to the fake API with its 2 newlines, then clears it", async () => {
    const origin = "http://localhost";
    const fake = createFakeApi({ webOrigin: origin, githubApp: true });
    const jar = new Map<string, string>();
    const bodies: string[] = [];
    // Sends every request of the page to the fake API, as a browser would.
    const toFake = async (url: string, init: RequestInit = {}) => {
      const headers = new NativeHeaders(init.headers);
      headers.set("Origin", origin);
      headers.set(
        "Cookie",
        [...jar].map(([key, val]) => `${key}=${val}`).join("; "),
      );
      if (init.method === "PUT" && typeof init.body === "string") {
        bodies.push(init.body);
      }
      const happyResponse = globalThis.Response;
      globalThis.Response = NativeResponse;
      const response = await fake
        .handle(
          new NativeRequest(origin + url, { ...init, headers }),
          {} as never,
        )
        .finally(() => {
          globalThis.Response = happyResponse;
        });
      if (!response) throw new Error("unexpected upgrade");
      for (const cookie of response.headers.getSetCookie()) {
        const [pair = ""] = cookie.split(";");
        const at = pair.indexOf("=");
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return response;
    };
    Object.assign(globalThis, { fetch: toFake });
    // The earlier tests left their CSRF token in the shared client.
    api.forgetSession();
    await api.post("/api/auth/login", {
      username: "alice",
      password: FAKE_PASSWORD,
    });
    await api.post("/api/auth/second-factor/totp", { code: "123456" });
    await api.get("/api/session");

    const page = await render(
      <SecretsEditor path="/api/me/secrets" about="About." />,
    );
    await settle();
    const key = [
      "-----BEGIN KEY-----",
      "not-a-real-key-body",
      "-----END KEY-----",
    ].join("\n");
    await step(() => multilineBox(page).click());
    await step(() => {
      typeInto(inputs(page).name, "DEPLOY_KEY");
      typeInto(inputs(page).value, key);
    });
    await step(() => button(page, "Save").click());
    await settle();

    expect(bodies).toHaveLength(1);
    const sent = JSON.parse(bodies[0] ?? "{}") as { value: string };
    expect(sent.value).toBe(key);
    expect(sent.value.split("\n").length - 1).toBe(2);
    expect(page.querySelector('[role="alert"]')).toBeNull();
    expect(page.querySelector('[role="status"]')?.textContent).toContain(
      "Saved DEPLOY_KEY",
    );
    // The value is gone from the textarea, and the page never shows it.
    expect(inputs(page).value.value).toBe("");
    expect(shown(page)).not.toContain("not-a-real-key-body");
  });
});
