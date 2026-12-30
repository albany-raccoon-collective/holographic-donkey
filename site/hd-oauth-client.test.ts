// Checks the OAuth client ID metadata document (#992) and the Pages
// workflow that publishes it. Runs in `bun run check`.
import { describe, expect, test } from "bun:test";
import { join, relative } from "node:path";
import { parse } from "yaml";

const PAGES_BASE =
  "https://albany-raccoon-collective.github.io/holographic-donkey/";
const WEB_ORIGIN_HOST = "hd-chocolate.local";
const DOC_PATH = join(import.meta.dir, "oauth/hd-oauth-client.json");
const WORKFLOW_PATH = join(import.meta.dir, "../.github/workflows/pages.yml");

// Each field the document may have. Any other field fails, so that no
// secret-like field (such as client_secret or a key) can go into it.
const ALLOWED_FIELDS = new Set([
  "client_id",
  "client_name",
  "client_uri",
  "redirect_uris",
  "grant_types",
  "response_types",
  "token_endpoint_auth_method",
  "application_type",
]);

export function expectedClientId(): string {
  const path = relative(import.meta.dir, DOC_PATH)
    .split("\\")
    .join("/");
  return new URL(path, PAGES_BASE).href;
}

// Gives the list of problems in the document text. An empty list means OK.
export function checkDocument(text: string): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return [`does not parse: ${(e as Error).message}`];
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return ["is not a JSON object"];
  }
  const d = doc as Record<string, unknown>;
  const problems: string[] = [];
  for (const k of Object.keys(d)) {
    if (!ALLOWED_FIELDS.has(k))
      problems.push(`has a field that is not permitted: ${k}`);
  }
  if (d.client_id !== expectedClientId()) {
    problems.push(`client_id is not ${expectedClientId()}`);
  }
  if (typeof d.client_name !== "string" || d.client_name === "") {
    problems.push("client_name is missing");
  }
  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) {
    problems.push("redirect_uris is not a list with entries");
  } else {
    for (const u of uris) {
      if (typeof u !== "string") {
        problems.push(
          `redirect_uris has a value that is not a string: ${JSON.stringify(u)}`,
        );
        continue;
      }
      let url: URL;
      try {
        url = new URL(u);
      } catch {
        problems.push(`redirect_uris has a value that is not a URL: ${u}`);
        continue;
      }
      if (
        url.protocol !== "https:" ||
        url.host !== WEB_ORIGIN_HOST ||
        url.username !== "" ||
        url.password !== "" ||
        url.search !== "" ||
        url.hash !== "" ||
        !/^\/api\/integrations\/[a-z0-9-]+\/callback$/.test(url.pathname) ||
        url.href !== u
      ) {
        problems.push(
          `redirect_uris value is not https://${WEB_ORIGIN_HOST}/api/integrations/<name>/callback: ${u}`,
        );
      }
    }
  }
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  if (d.token_endpoint_auth_method !== "none") {
    problems.push('token_endpoint_auth_method is not "none"');
  }
  if (!same(d.grant_types, ["authorization_code", "refresh_token"])) {
    problems.push('grant_types is not ["authorization_code","refresh_token"]');
  }
  if (!same(d.response_types, ["code"]))
    problems.push('response_types is not ["code"]');
  if (d.application_type !== "web")
    problems.push('application_type is not "web"');
  return problems;
}

describe("site/oauth/hd-oauth-client.json", () => {
  test("the document passes the check", async () => {
    expect(checkDocument(await Bun.file(DOC_PATH).text())).toEqual([]);
  });

  test("redirect_uris are the Amp and Notion callbacks", async () => {
    const doc = JSON.parse(await Bun.file(DOC_PATH).text());
    expect(doc.redirect_uris).toEqual([
      `https://${WEB_ORIGIN_HOST}/api/integrations/amp/callback`,
      `https://${WEB_ORIGIN_HOST}/api/integrations/notion/callback`,
    ]);
  });

  // Mutants of the document: the check must find each one.
  const good = {
    client_id: expectedClientId(),
    client_name: "x",
    redirect_uris: [`https://${WEB_ORIGIN_HOST}/api/integrations/amp/callback`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "web",
  };
  const mutants: Record<string, string> = {
    "not JSON": "{",
    "a list": "[]",
    "client_id with a different path": JSON.stringify({
      ...good,
      client_id: `${PAGES_BASE}oauth/other.json`,
    }),
    "client_id with a trailing slash": JSON.stringify({
      ...good,
      client_id: `${expectedClientId()}/`,
    }),
    "a client_secret field": JSON.stringify({
      ...good,
      client_secret: "test-secret-not-real",
    }),
    "a jwks field": JSON.stringify({ ...good, jwks: { keys: [] } }),
    "an http redirect": JSON.stringify({
      ...good,
      redirect_uris: [
        `http://${WEB_ORIGIN_HOST}/api/integrations/amp/callback`,
      ],
    }),
    "a redirect on another host": JSON.stringify({
      ...good,
      redirect_uris: ["https://example.com/api/integrations/amp/callback"],
    }),
    "a redirect with a port": JSON.stringify({
      ...good,
      redirect_uris: [
        `https://${WEB_ORIGIN_HOST}:8443/api/integrations/amp/callback`,
      ],
    }),
    "a redirect with another path": JSON.stringify({
      ...good,
      redirect_uris: [
        `https://${WEB_ORIGIN_HOST}/api/integrations/amp/callback/x`,
      ],
    }),
    "a redirect with a query": JSON.stringify({
      ...good,
      redirect_uris: [
        `https://${WEB_ORIGIN_HOST}/api/integrations/amp/callback?a=b`,
      ],
    }),
    "no redirects": JSON.stringify({ ...good, redirect_uris: [] }),
    "a client secret auth method": JSON.stringify({
      ...good,
      token_endpoint_auth_method: "client_secret_basic",
    }),
    "an extra grant type": JSON.stringify({
      ...good,
      grant_types: [
        "authorization_code",
        "refresh_token",
        "client_credentials",
      ],
    }),
    "a token response type": JSON.stringify({
      ...good,
      response_types: ["code", "token"],
    }),
    "a native application type": JSON.stringify({
      ...good,
      application_type: "native",
    }),
  };
  test("the good mutant base passes", () => {
    expect(checkDocument(JSON.stringify(good))).toEqual([]);
  });
  for (const [name, text] of Object.entries(mutants)) {
    test(`the check refuses a document with ${name}`, () => {
      expect(checkDocument(text).length).toBeGreaterThan(0);
    });
  }
});

describe(".github/workflows/pages.yml", () => {
  type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
  type Job = { permissions?: Record<string, string>; steps: Step[] };
  type Workflow = {
    on: Record<string, unknown>;
    permissions?: Record<string, string>;
    jobs: Record<string, Job>;
  };
  const load = async () =>
    parse(await Bun.file(WORKFLOW_PATH).text()) as Workflow;

  test("only a push to main and workflow_dispatch trigger it", async () => {
    const wf = await load();
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push).toEqual({ branches: ["main"], paths: ["site/**"] });
  });

  test("each action is pinned to a full commit SHA", async () => {
    const wf = await load();
    const uses = Object.values(wf.jobs).flatMap((j) =>
      j.steps.flatMap((s) => s.uses ?? []),
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  test("permissions are the least that deploy-pages needs", async () => {
    const wf = await load();
    expect(wf.permissions).toEqual({});
    expect(Object.keys(wf.jobs)).toEqual(["deploy"]);
    expect(wf.jobs.deploy?.permissions).toEqual({
      contents: "read",
      pages: "write",
      "id-token": "write",
    });
  });

  test("the artifact gets only the document", async () => {
    const steps = (await load()).jobs.deploy?.steps ?? [];
    const upload = steps.find((s) =>
      s.uses?.startsWith("actions/upload-pages-artifact@"),
    );
    expect(upload?.with?.path).toBe("_site");
    const build = steps.find((s) => s.run?.includes("_site"))?.run ?? "";
    const writes = build
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) =>
          l.includes("_site") &&
          !l.startsWith("find ") &&
          !l.startsWith("mkdir "),
      );
    expect(writes).toEqual([
      "cp site/oauth/hd-oauth-client.json _site/oauth/hd-oauth-client.json",
    ]);
    // The copy target maps to the client_id URL.
    expect(new URL("oauth/hd-oauth-client.json", PAGES_BASE).href).toBe(
      expectedClientId(),
    );
  });
});
