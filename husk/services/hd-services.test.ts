import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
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
const root = mkdtempSync(join(tmpdir(), "hd-services-"));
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
const { apply, Monitor } = await import("./hd-services.ts");

afterAll(() => rmSync(root, { recursive: true, force: true }));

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
