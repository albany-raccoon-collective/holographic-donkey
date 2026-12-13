import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fake hd-services that writes its arguments, one on each line, to
// $FAKE_LOG and exits with $FAKE_EXIT. The shim finds it on PATH.
let dir: string;
let log: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "amp-shim-"));
  log = join(dir, "args");
  const fake = join(dir, "hd-services");
  await Bun.write(
    fake,
    `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_LOG"
exit "$FAKE_EXIT"
`,
  );
  await Bun.$`chmod +x ${fake}`;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the shim, and returns what it printed and the arguments that hd-services got. */
async function amp(args: string[], fakeExit = 0) {
  rmSync(log, { force: true });
  const run = Bun.spawn(
    [process.execPath, join(import.meta.dir, "amp.mjs"), ...args],
    {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_LOG: log,
        FAKE_EXIT: String(fakeExit),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const called = existsSync(log)
    ? readFileSync(log, "utf8").trimEnd().split("\n")
    : undefined;
  return { stdout, stderr, exitCode, called };
}

test("the service commands run hd-services with the same arguments, for service and services", async () => {
  const cases: [string[], string[]][] = [
    [["orb", "services", "ensure"], ["ensure"]],
    [
      ["orb", "services", "list", "--json"],
      ["list", "--json"],
    ],
    [["orb", "services", "status"], ["status"]],
    [
      ["orb", "service", "status", "web"],
      ["status", "web"],
    ],
    [
      ["orb", "service", "logs", "web", "-f"],
      ["logs", "web", "-f"],
    ],
    [
      ["orb", "service", "stop", "web"],
      ["stop", "web"],
    ],
    [
      ["orb", "service", "restart", "web"],
      ["restart", "web"],
    ],
    [["orb", "service", "ensure"], ["ensure"]],
    [
      ["orb", "services", "restart", "web"],
      ["restart", "web"],
    ],
  ];
  for (const [input, expected] of cases) {
    const result = await amp(input);
    expect(result.called).toEqual(expected);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      `holographic-donkey: running hd-services ${expected.join(" ")}\n`,
    );
  }
});

test("the shim exits with the exit code of hd-services", async () => {
  const result = await amp(["orb", "services", "status"], 3);
  expect(result.exitCode).toBe(3);
});

test("every other command prints one line, runs nothing, and exits 2", async () => {
  const commands = [
    [],
    ["--help"],
    ["threads", "list"],
    ["orb", "service", "start", "preview", "--command", "bun dev"],
    ["orb", "service"],
    ["orb", "services", "watch"],
    ["orb", "portal", "3000"],
    ["orb", "provider", "create"],
  ];
  for (const command of commands) {
    const result = await amp(command);
    expect(result.exitCode).toBe(2);
    expect(result.called).toBeUndefined();
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^holographic-donkey: [^\n]+\n$/);
  }
});

test("a command that has no hd-services command names the nearest one", async () => {
  const start = await amp(["orb", "service", "start", "preview"]);
  expect(start.stderr).toContain("hd-services ensure");
  expect(start.stderr).toContain(".amp/services.yaml");
  const portal = await amp(["orb", "portal", "3000"]);
  expect(portal.stderr).toContain("hd-services list");
  const other = await amp(["threads", "list"]);
  expect(other.stderr).toContain("hd-services --help");
});

test("--version says that this is the Holographic Donkey shim", async () => {
  for (const flag of ["--version", "-V", "-v"]) {
    const result = await amp([flag]);
    expect(result.exitCode).toBe(0);
    expect(result.called).toBeUndefined();
    expect(result.stdout).toContain("Holographic Donkey");
    expect(result.stdout).toContain("not the Amp CLI");
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(result.stderr).toStartWith("holographic-donkey:");
  }
});
