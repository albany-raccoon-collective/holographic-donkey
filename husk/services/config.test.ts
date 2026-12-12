import { expect, test } from "bun:test";
import { ServicesReportSchema } from "../../packages/protocol/src/host-protocol.ts";
import { parseServices, type ServiceSpec } from "./config.ts";

function services(text: string): ServiceSpec[] {
  const config = parseServices(text);
  if (!config.ok) throw new Error(config.error);
  return config.services;
}

function error(text: string): string {
  const config = parseServices(text);
  if (config.ok) throw new Error("expected a config error");
  return config.error;
}

test("a missing file has no services", () => {
  expect(parseServices(null)).toEqual({ ok: true, services: [] });
});

test("each field of a service is read", () => {
  const [web] = services(`
services:
  web:
    command: pnpm dev --port "$PORT"
    cwd: app/../web
    port: 3000
    env:
      API_MODE: development
    health: /healthz
    review: false
    platforms: [linux, darwin]
    portal:
      url: /
      title: App
      description: Use the seeded account.
`);
  expect(web).toEqual({
    name: "web",
    command: 'pnpm dev --port "$PORT"',
    cwd: "/workspace/repo/web",
    port: 3000,
    env: { API_MODE: "development" },
    health: "/healthz",
    portal: { title: "App", description: "Use the seeded account." },
    needsPublicUrl: [],
    warnings: [],
  });
});

test("defaults: the repo root, no port, and portal: true titled with the name", () => {
  const [api] = services(
    "services:\n  api:\n    command: ./serve\n    portal: true\n",
  );
  expect(api).toMatchObject({
    cwd: "/workspace/repo",
    port: null,
    health: null,
    env: {},
    portal: { title: "api" },
  });
  const [bare] = services("services:\n  w:\n    command: x\n");
  expect(bare?.portal).toBeNull();
});

test("only the first portal is used, with a warning for the others", () => {
  const [web] = services(`
services:
  web:
    command: x
    portals:
      - url: /admin
        title: Admin
      - url: https://example.com/
        title: Other
`);
  expect(web?.portal).toEqual({ title: "Admin" });
  expect(web?.warnings).toEqual([
    "only the first portal is used; 1 more ignored",
  ]);
  // A portal with only a url takes the service name as title; no url leaks.
  const [one] = services(
    "services:\n  web:\n    command: x\n    portal:\n      url: https://evil.example/\n",
  );
  expect(one?.portal).toEqual({ title: "web" });
});

test("a service without linux in platforms is skipped", () => {
  expect(
    services(`
services:
  sim:
    command: x
    platforms: [darwin]
  web:
    command: y
`).map((s) => s.name),
  ).toEqual(["web"]);
  expect(
    error("services:\n  a:\n    command: x\n    platforms: []\n"),
  ).toContain("platforms");
});

test("env refuses Amp's names and every name isReservedEnvName refuses", () => {
  for (const name of [
    "PORT",
    "PUBLIC_URL",
    "AMP_THREAD_ID",
    "PATH",
    "HOME",
    "BASH_ENV",
    "PS1",
    "HD_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CONFIG_DIR",
  ]) {
    expect(
      error(`services:\n  a:\n    command: x\n    env:\n      ${name}: v\n`),
    ).toContain(`reserved name ${name}`);
  }
  expect(
    error("services:\n  a:\n    command: x\n    env:\n      N: 3\n"),
  ).toContain("must be a string");
});

test("a cwd outside the repo is a config error", () => {
  for (const cwd of ["..", "../etc", "/etc", "a/../../x"]) {
    expect(
      error(`services:\n  a:\n    command: x\n    cwd: "${cwd}"\n`),
    ).toContain("outside the repo");
  }
  // A sibling whose name starts with the repo's name is outside too.
  expect(
    error('services:\n  a:\n    command: x\n    cwd: "../repo2"\n'),
  ).toContain("outside the repo");
});

test("env references order the services and refuse a cycle", () => {
  const ordered = services(`
services:
  api:
    command: x
    env:
      FRONTEND_URL: \${services.web.publicURL}
  web:
    command: y
    portal: true
`);
  expect(ordered.map((s) => s.name)).toEqual(["web", "api"]);
  expect(ordered[1]?.needsPublicUrl).toEqual(["web"]);
  expect(
    error(`
services:
  a:
    command: x
    portal: true
    env:
      B: \${services.b.publicURL}
  b:
    command: y
    portal: true
    env:
      A: \${services.a.publicURL}
`),
  ).toContain("cycle: a -> b -> a");
  expect(
    error(
      `services:\n  a:\n    command: x\n    env:\n      B: \${services.nope.publicURL}\n`,
    ),
  ).toContain("nope, which is not declared");
  expect(
    error(
      `services:\n  a:\n    command: x\n    env:\n      B: \${services.b.publicURL}\n  b:\n    command: y\n`,
    ),
  ).toContain("has no portal");
});

test("a file over 64 KiB, 51 services, and an alias bomb are config errors", () => {
  expect(
    error(`services:\n  a:\n    command: "${"x".repeat(65536)}"\n`),
  ).toContain("larger than 65536 bytes");
  const many = Array.from(
    { length: 51 },
    (_, i) => `  s${i}:\n    command: x\n`,
  ).join("");
  expect(error(`services:\n${many}`)).toContain("more than 50 services");
  const bomb = [
    "a: &a [x, x, x, x, x, x, x, x, x, x]",
    ...Array.from(
      { length: 8 },
      (_, i) =>
        `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(
          10,
        )
          .fill(`*${String.fromCharCode(97 + i)}`)
          .join(", ")}]`,
    ),
    "services:\n  s:\n    command: x",
  ].join("\n");
  const started = Date.now();
  expect(error(bomb)).toContain("Excessive alias count");
  expect(Date.now() - started).toBeLessThan(1000);
});

test("unknown keys are ignored with a warning", () => {
  const [web] = services(`
version: 2
services:
  web:
    command: x
    access: private
`);
  expect(web?.warnings).toEqual([
    'unknown key "version" ignored',
    'unknown key "access" ignored',
  ]);
});

test("bad names, values, and shapes are config errors", () => {
  expect(error("services:\n  Web:\n    command: x\n")).toContain(
    "service name",
  );
  expect(error(`services:\n  ${"a".repeat(33)}:\n    command: x\n`)).toContain(
    "service name",
  );
  expect(error("services:\n  a:\n    cwd: x\n")).toContain("command");
  expect(error("services:\n  a:\n    command: x\n    port: 70000\n")).toContain(
    "port",
  );
  expect(
    error("services:\n  a:\n    command: x\n    health: healthz\n"),
  ).toContain("health");
  expect(error("services: {}\n")).toContain("at least one service");
  expect(
    error("services:\n  a:\n    command: x\n  a:\n    command: y\n"),
  ).toContain(".amp/services.yaml");
  expect(error("[1, 2]")).toContain("services key");
  expect(error("services:\n  a: [")).toContain(".amp/services.yaml");
});

test("an Amp portal folder is flattened to Folder / Title", () => {
  // Amp's folder example, as the only entry of portals.
  const [web] = services(`
services:
  web:
    command: x
    portals:
      - folder: Admin
        links:
          - url: /admin/users
            title: Users
            description: Every account.
          - url: /admin/settings
            title: Settings
`);
  expect(web?.portal).toEqual({
    title: "Admin / Users",
    description: "Every account.",
  });
  expect(web?.warnings).toEqual([
    "only the first portal is used; 1 more ignored",
  ]);
  // A long folder and title are cut to the schema's 200 characters.
  const [long] = services(
    `services:\n  web:\n    command: x\n    portals:\n      - folder: ${"f".repeat(150)}\n        links:\n          - url: /\n            title: ${"t".repeat(150)}\n`,
  );
  expect(long?.portal?.title.length).toBe(200);
  expect(
    ServicesReportSchema.safeParse({
      configError: null,
      services: [
        {
          name: "web",
          state: "stopped",
          port: null,
          restarts: 0,
          message: null,
          since: new Date().toISOString(),
          portal: long?.portal,
        },
      ],
    }).success,
  ).toBe(true);
  expect(
    error(
      "services:\n  web:\n    command: x\n    portals:\n      - folder: A\n",
    ),
  ).toContain("folder A needs a list of links");
});

test("a config error is cut to the 2000 characters the report schema allows", () => {
  for (const text of [
    `services:\n  a:\n    command: x\n    cwd: "../${"x".repeat(3000)}"\n`,
    `services:\n  a:\n    command: x\n    env:\n      B: \${services.${"n".repeat(3000)}.publicURL}\n`,
  ]) {
    const message = error(text);
    expect(message.length).toBe(2000);
    expect(message.endsWith("...")).toBe(true);
    expect(
      ServicesReportSchema.safeParse({ configError: message, services: [] })
        .success,
    ).toBe(true);
  }
});
