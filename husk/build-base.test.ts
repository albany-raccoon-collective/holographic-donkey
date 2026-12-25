import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// build-base.sh against a stub `incus` on PATH that logs its arguments and
// answers every command with exit code 0 (#56). The real build is in the
// test-incus CI job.

const dir = mkdtempSync(join(tmpdir(), "build-base-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const log = join(dir, "log");
writeFileSync(
  join(dir, "incus"),
  `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`,
);
chmodSync(join(dir, "incus"), 0o755);
const script = join(import.meta.dir, "build-base.sh");

function run(args: string[], env: Record<string, string> = {}) {
  writeFileSync(log, "");
  const r = Bun.spawnSync(["bash", script, ...args], {
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? dir,
      HD_MODEL_PROXY_URL: "http://192.0.2.1:9",
      ...env,
    },
  });
  const calls = readFileSync(log, "utf8").split("\n");
  return {
    exitCode: r.exitCode,
    stderr: r.stderr.toString(),
    launch: calls.find((l) => l.startsWith("launch ")),
    calls,
  };
}

test("build-base.sh reads --kind before or after the name, and only a vm gets --vm (#56)", () => {
  const cases: [string[], Record<string, string>, string, boolean][] = [
    [[], {}, "husk-base", true],
    [["base-a"], {}, "base-a", true],
    [["--kind", "container", "base-a"], {}, "base-a", false],
    [["base-a", "--kind", "container"], {}, "base-a", false],
    [["--kind=container"], {}, "husk-base", false],
    [["base-a"], { HD_INSTANCE_KIND: "container" }, "base-a", false],
    // The flag wins over the environment.
    [["--kind", "vm"], { HD_INSTANCE_KIND: "container" }, "husk-base", true],
  ];
  for (const [args, env, name, vm] of cases) {
    const r = run(args, env);
    expect([args, r.exitCode, r.stderr]).toEqual([args, 0, r.stderr]);
    const launch = r.launch?.split(" ") ?? [];
    expect([args, launch[2], launch.includes("--vm")]).toEqual([
      args,
      name,
      vm,
    ]);
    // Both kinds get the hardening drop-in (#56 D3).
    expect(
      r.calls.some((l) =>
        l.endsWith(
          `${name}/etc/systemd/system/agent-runner.service.d/zzzz-holographic-donkey.conf`,
        ),
      ),
    ).toBe(true);
    // Only a container waits for systemd after the launch.
    expect(r.calls.some((l) => l.includes("is-system-running --wait"))).toBe(
      !vm,
    );
  }
}, 60_000);

test("build-base.sh refuses a bad kind, an unknown option, a missing value, and two names, before it launches", () => {
  const cases: [string[], string][] = [
    [["--kind", "lxc"], "The kind must be vm or container, not 'lxc'."],
    [["base-a", "--kind"], "--kind needs a value: vm or container."],
    [["--vm"], "Unknown option --vm."],
    [["base-a", "base-b"], "Give at most one name, not 'base-a' and 'base-b'."],
  ];
  for (const [args, message] of cases) {
    const r = run(args);
    expect([args, r.exitCode]).toEqual([args, 2]);
    expect(r.stderr).toContain(message);
    expect(r.launch).toBeUndefined();
  }
  expect(run([], { HD_INSTANCE_KIND: "lxc" }).stderr).toContain(
    "The kind must be vm or container, not 'lxc'.",
  );
});
