import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceSpec, ServicesConfig } from "./config.ts";

// hd-services keeps its files under $HOME, so the test sets HOME before it
// loads the module. A fake `systemctl` on PATH logs each call.
// --rerun-each runs this top level again, but the import of hd-services.ts
// stays cached with the HOME of the first run. So the root path stays the
// same for the whole process, and each run makes its folders again (#845).
process.env.HD_SERVICES_TEST_ROOT ||= mkdtempSync(
  join(tmpdir(), "hd-services-"),
);
const root = process.env.HD_SERVICES_TEST_ROOT;
const home = join(root, "home");
const bin = join(root, "bin");
const calls = join(root, "systemctl.log");
Bun.spawnSync(["mkdir", "-p", home, bin]);
writeFileSync(
  join(bin, "systemctl"),
  `#!/bin/sh
echo "$*" >> '${calls}'
if [ "$2" = is-enabled ]; then echo enabled; fi
exit 0
`,
);
chmodSync(join(bin, "systemctl"), 0o755);
process.env.HOME = home;
process.env.PATH = `${bin}:${process.env.PATH}`;
const { apply, applyOptions, Monitor } = await import("./hd-services.ts");

afterAll(() => rmSync(root, { recursive: true, force: true }));

// hd-services reads $HOME when it loads, so the path stays the same. Each
// test, and each rerun, starts with an empty $HOME (no units, scripts, or
// ports.json) and an empty systemctl call log (#845).
beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(calls, "");
});

function spec(fields: Partial<ServiceSpec> = {}): ServiceSpec {
  return {
    name: "web",
    command: "python3 -m http.server",
    cwd: "/workspace/repo",
    port: 20001,
    env: {},
    health: null,
    portal: null,
    needsPublicUrl: [],
    warnings: [],
    ...fields,
  };
}
const config = (...services: ServiceSpec[]): ServicesConfig => ({
  ok: true,
  services,
});

// A health endpoint the test turns on and off.
let healthy = true;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("", { status: healthy ? 200 : 503 }),
  });
});
afterAll(() => server.stop(true));

/** The properties of an active unit that became active `secondsAgo` ago. */
const active = (secondsAgo: number, invocation = "inv-1") => ({
  ActiveState: "active",
  SubState: "running",
  InvocationID: invocation,
  NRestarts: "0",
  ActiveEnterTimestamp: `@${Math.floor(Date.now() / 1000) - secondsAgo}`,
});

test("a ready service is unhealthy after three failed checks in a row, and ready again after one that passes", async () => {
  const web = spec({ port: server.port, health: "/healthz" });
  const monitor = new Monitor(
    () => config(web),
    () => new Map([["web", active(10)]]),
  );
  const state = async () => (await monitor.report()).services[0];
  healthy = true;
  expect((await state())?.state).toBe("ready");
  healthy = false;
  expect((await state())?.state).toBe("ready");
  expect((await state())?.state).toBe("ready");
  const third = await state();
  expect(third?.state).toBe("unhealthy");
  expect(third?.message).toBe("the health check failed three times in a row");
  healthy = true;
  expect((await state())?.state).toBe("ready");
});

test("a service that never passes its check is starting for 60 s, then unhealthy", async () => {
  healthy = false;
  const web = spec({ port: server.port, health: "/healthz" });
  const at = (seconds: number) =>
    new Monitor(
      () => config(web),
      () => new Map([["web", active(seconds)]]),
    ).report();
  expect((await at(50)).services[0]?.state).toBe("starting");
  const late = (await at(70)).services[0];
  expect(late?.state).toBe("unhealthy");
  expect(late?.message).toBe("the health check did not pass within 60 s");
  healthy = true;
});

test("a unit that systemd gave up on is failed with its exit code", async () => {
  const report = await new Monitor(
    () => config(spec()),
    () =>
      new Map([
        [
          "web",
          {
            ActiveState: "failed",
            ExecMainCode: "1",
            ExecMainStatus: "3",
            Result: "exit-code",
            NRestarts: "10",
          },
        ],
      ]),
  ).report();
  expect(report.services[0]).toMatchObject({
    state: "failed",
    restarts: 10,
    message: "exited with code 3 (exit-code)",
  });
});

test("ensure restarts a running service only when its spec changed, and the unit has no new privileges", async () => {
  const log = () =>
    readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.replace(/^--user /, ""));
  const ensure = async (web: ServiceSpec) => {
    writeFileSync(calls, "");
    expect(
      await apply(
        { names: [], restart: false, keepStopped: false },
        config(web),
      ),
    ).toBeNull();
    return log();
  };
  const unit = "hd-svc-web.service";

  // The first ensure writes the unit and starts it; nothing is restarted.
  const first = await ensure(spec());
  expect(first).toContain(`start --no-block -- ${unit}`);
  expect(first.some((c) => c.startsWith("try-restart"))).toBe(false);
  const unitText = readFileSync(
    join(home, ".config/systemd/user", unit),
    "utf8",
  );
  expect(unitText).toContain("NoNewPrivileges=yes");
  expect(unitText).not.toContain("EnvironmentFile");

  // The same spec again: no daemon-reload and no restart.
  const same = await ensure(spec());
  expect(same).toContain(`start --no-block -- ${unit}`);
  expect(same.some((c) => c.startsWith("try-restart"))).toBe(false);
  expect(same).not.toContain("daemon-reload");

  // A changed command restarts the service.
  const changed = await ensure(spec({ command: "python3 -m http.server 1" }));
  expect(changed).toContain(`try-restart --no-block -- ${unit}`);
  expect(changed).toContain("daemon-reload");
});

test("with a portal URL pattern, services get PUBLIC_URL, AMP_THREAD_ID, and their publicURL references; without it, a referencing service is failed", async () => {
  const threadId = "0f6e2b1c-1111-4222-8333-444455556666";
  const pattern = `https://${threadId}-p{port}.local/`;
  // Each service prints what it got, so the test runs its start script.
  const print =
    'printf "%s|" "${PUBLIC_URL-unset}" "${AMP_THREAD_ID-unset}" "${FRONTEND_URL-unset}"';
  // `site` has a portal and a port that hd-services picks.
  const site = spec({
    name: "site",
    port: null,
    portal: { title: "site" },
    command: print,
    cwd: root,
  });
  const api = spec({
    name: "api",
    port: 20002,
    command: print,
    cwd: root,
    env: { FRONTEND_URL: "x ${services.site.publicURL}api y" },
    needsPublicUrl: ["site"],
  });
  const worker = spec({
    name: "worker",
    port: 20003,
    command: print,
    cwd: root,
  });
  const all = config(site, api, worker);
  const stateDir = join(home, ".local/state/hd-services");
  const run = (name: string) =>
    Bun.spawnSync(["bash", join(stateDir, `hd-svc-${name}.sh`)], {
      env: { HOME: home, PATH: process.env.PATH },
    }).stdout.toString();
  const unitText = (name: string) =>
    readFileSync(
      join(home, ".config/systemd/user", `hd-svc-${name}.service`),
      "utf8",
    );
  const ensure = (identity: {
    portalUrl: string | null;
    threadId: string | null;
  }) => apply({ names: [], restart: false, keepStopped: false }, all, identity);

  expect(await ensure({ portalUrl: pattern, threadId })).toBeNull();
  const sitePort = JSON.parse(
    readFileSync(join(stateDir, "ports.json"), "utf8"),
  ).site;
  expect(sitePort).toBeGreaterThanOrEqual(20000);
  const siteUrl = `https://${threadId}-p${sitePort}.local/`;
  expect(run("site")).toBe(`${siteUrl}|${threadId}|unset|`);
  expect(run("api")).toBe(`unset|${threadId}|x ${siteUrl}api y|`);
  expect(run("worker")).toBe(`unset|${threadId}|unset|`);
  const report = await new Monitor(
    () => all,
    () => new Map(),
    () => ({ portalUrl: pattern, threadId }),
  ).report();
  expect(report.services.find((s) => s.name === "api")?.state).toBe("stopped");

  // A new pattern changes the unit's hash, so ensure restarts the service.
  const before = unitText("site");
  writeFileSync(calls, "");
  await ensure({ portalUrl: "https://other-p{port}.example.lan/", threadId });
  expect(unitText("site")).not.toBe(before);
  expect(readFileSync(calls, "utf8")).toContain(
    "try-restart --no-block -- hd-svc-site.service hd-svc-api.service",
  );
  expect(run("site")).toBe(
    `https://other-p${sitePort}.example.lan/|${threadId}|unset|`,
  );

  // Without the files: no PUBLIC_URL or AMP_THREAD_ID, and api is failed
  // with no unit.
  const none = { portalUrl: null, threadId: null };
  expect(await ensure(none)).toBeNull();
  expect(run("site")).toBe("unset|unset|unset|");
  expect(() => unitText("api")).toThrow();
  const failed = await new Monitor(
    () => all,
    () => new Map(),
    () => none,
  ).report();
  expect(failed.services.find((s) => s.name === "api")).toMatchObject({
    state: "failed",
    message:
      "env needs the public URL of site, but this husk has no portal URLs yet",
  });
});

test("ensure of one service gives a port to the service that its env refers to, also when that service never ran", async () => {
  const threadId = "0f6e2b1c-1111-4222-8333-444455556666";
  const stateDir = join(home, ".local/state/hd-services");
  rmSync(stateDir, { recursive: true, force: true });
  const site = spec({ name: "site", port: null, portal: { title: "site" } });
  const api = spec({
    name: "api",
    port: 20002,
    env: { FRONTEND_URL: "${services.site.publicURL}api" },
    needsPublicUrl: ["site"],
  });
  expect(
    await apply(
      { names: ["api"], restart: false, keepStopped: false },
      config(site, api),
      { portalUrl: `https://${threadId}-p{port}.local/`, threadId },
    ),
  ).toBeNull();
  const sitePort = JSON.parse(
    readFileSync(join(stateDir, "ports.json"), "utf8"),
  ).site;
  expect(sitePort).toBeGreaterThanOrEqual(20000);
  expect(readFileSync(join(stateDir, "hd-svc-api.sh"), "utf8")).toContain(
    `export FRONTEND_URL='https://${threadId}-p${sitePort}.local/api'`,
  );
});

// systemctl --no-block returns before systemd runs the job (#684). These
// stubs give the unit's properties one poll after the other, and keep the
// last one. For a restart, the first entry is the snapshot before the
// command; for ensure, it is the first poll.
function steps(...props: Record<string, string>[]) {
  let at = 0;
  const show = (names: string[]) => {
    const value = props[Math.min(at, props.length - 1)] ?? {};
    at++;
    return new Map(names.map((name) => [name, value]));
  };
  return { show, done: () => at >= props.length };
}
const fast = { names: ["web"], keepStopped: false, waitMs: 5_000 };
const applySteps = (
  options: Parameters<typeof apply>[0],
  show: ReturnType<typeof steps>["show"],
  services: ServicesConfig = config(spec()),
) => apply(options, services, { portalUrl: null, threadId: null }, show);

test("restart waits while the unit stops, so its report does not say stopped", async () => {
  const unit = steps(
    active(10, "inv-1"),
    { ...active(10, "inv-1"), ActiveState: "deactivating", Job: "7" },
    // The start part of the job has begun: a new InvocationID, and the
    // job is still queued. Only the Job check holds the wait here.
    { ActiveState: "activating", InvocationID: "inv-2", Job: "7" },
    active(0, "inv-2"),
  );
  // Without the wait, the first poll gives this report.
  const deactivating = await new Monitor(
    () => config(spec()),
    () => new Map([["web", { ActiveState: "deactivating", Job: "7" }]]),
  ).report();
  expect(deactivating.services[0]?.state).toBe("stopped");
  expect(await applySteps({ ...fast, restart: true }, unit.show)).toBeNull();
  expect(unit.done()).toBe(true);
});

test("restart waits for a new InvocationID, so its report is not of the old process", async () => {
  const unit = steps(
    active(10, "inv-1"),
    active(10, "inv-1"),
    active(10, "inv-1"),
    active(0, "inv-2"),
  );
  expect(await applySteps({ ...fast, restart: true }, unit.show)).toBeNull();
  expect(unit.done()).toBe(true);
});

test("ensure of a stopped service waits until its start job ran", async () => {
  const unit = steps(
    { ActiveState: "inactive", InvocationID: "", Job: "5" },
    { ActiveState: "inactive", InvocationID: "", Job: "5" },
    active(0, "inv-1"),
  );
  expect(await applySteps({ ...fast, restart: false }, unit.show)).toBeNull();
  expect(unit.done()).toBe(true);
});

test("restart gives an error, not a hang, when the unit gets no new InvocationID", async () => {
  const unit = steps(active(10, "inv-1"));
  const started = Date.now();
  expect(
    await applySteps({ ...fast, restart: true, waitMs: 300 }, unit.show),
  ).toBe(
    "systemd job wait time-out: systemd did not restart web within 0.3 s (not an error in .amp/services.yaml)",
  );
  expect(Date.now() - started).toBeLessThan(2_000);
});

test("restart and ensure wait for their jobs, and ensure --boot does not wait", () => {
  expect(applyOptions("restart", ["web"], false)).toEqual({
    names: ["web"],
    restart: true,
    keepStopped: false,
    waitMs: 30_000,
  });
  expect(applyOptions("ensure", [], false)).toEqual({
    names: [],
    restart: false,
    keepStopped: false,
    waitMs: 30_000,
  });
  expect(applyOptions("ensure", [], true)).toEqual({
    names: [],
    restart: false,
    keepStopped: true,
    waitMs: undefined,
  });
});
