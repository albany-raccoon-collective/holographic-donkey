// Tests the boot wait and the stop of build-husk-base.sh without Incus (#665):
// each test sources the file in bash and replaces incus with a stub.
import { expect, test } from "bun:test";
import { join } from "node:path";

const script = join(import.meta.dir, "build-husk-base.sh");

/**
 * Runs `body` in bash after it sources the script, with an `incus` stub that
 * logs each call to stderr as `incus <args>`, and answers with `answers`, a
 * bash `case` on the arguments. A case that is not given exits 0.
 */
function run(answers: string, body: string) {
  const r = Bun.spawnSync(
    [
      "bash",
      "-c",
      `. "$1"
project=(--project husks)
incus() {
  echo "incus $*" >&2
  case "$*" in
${answers}
  esac
}
${body}`,
      "bash",
      script,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return {
    code: r.exitCode,
    out: r.stdout.toString(),
    calls: r.stderr
      .toString()
      .split("\n")
      .filter((l) => l.startsWith("incus ")),
  };
}

const STOP = "incus --project husks stop --timeout 120 -- husk-base-next";
const STATUS =
  "incus --project husks list --format csv --columns s -- ^husk-base-next$";
const SYNC = "incus --project husks exec husk-base-next -- timeout 30 sync";
const FORCE = "incus --project husks stop --force -- husk-base-next";

test("a source of the script runs no step of the build", () => {
  const r = run("", "echo sourced");
  expect(r.code).toBe(0);
  expect(r.out).toBe("sourced\n");
  expect(r.calls).toEqual([]);
});

test("a graceful stop that passes is the only stop", () => {
  const r = run("", 'stop_next husk-base-next; echo "done $?"');
  expect(r.out).toBe("done 0\n");
  expect(r.calls).toEqual([STOP]);
});

test("a graceful stop that fails while the VM is stopped does not force the stop", () => {
  const r = run(
    `    *"stop --timeout"*) return 1 ;;
    *" list "*) echo STOPPED ;;`,
    'stop_next husk-base-next; echo "done $?"',
  );
  expect(r.out).toBe(
    "The graceful stop of husk-base-next failed, but husk-base-next is stopped.\ndone 0\n",
  );
  expect(r.calls).toEqual([STOP, STATUS]);
});

for (const sync of [0, 1]) {
  test(`a graceful stop that fails while the VM runs syncs${sync ? ", with a sync that fails," : ""} and then forces the stop`, () => {
    const r = run(
      `    *"stop --timeout"*) return 1 ;;
    *" list "*) echo RUNNING ;;
    *" sync") return ${sync} ;;`,
      'stop_next husk-base-next; echo "done $?"',
    );
    expect(r.calls).toEqual([STOP, STATUS, SYNC, FORCE]);
    expect(r.out).toBe(
      [
        "The graceful stop of husk-base-next failed. Syncing its disks, then forcing the stop.",
        ...(sync
          ? [
              "The sync in husk-base-next failed. Forcing the stop all the same.",
            ]
          : []),
        "Forced the stop of husk-base-next.",
        "done 0",
        "",
      ].join("\n"),
    );
  });
}

test("a forced stop that fails stops the script", () => {
  const r = run(
    `    *"stop --timeout"*) return 1 ;;
    *" list "*) echo RUNNING ;;
    *"stop --force"*) return 1 ;;`,
    'stop_next husk-base-next; echo "done $?"',
  );
  expect(r.code).toBe(1);
  expect(r.out).not.toContain("done");
  expect(r.calls).toEqual([STOP, STATUS, SYNC, FORCE]);
});

const WAIT =
  "incus --project husks exec husk-base-next -- timeout 300 systemctl is-system-running --wait";

test("the boot wait passes for running and degraded, and logs other ends", () => {
  const cases: [string, number, string][] = [
    ["running", 0, ""],
    // is-system-running exits 1 for degraded, and set -e must not stop.
    ["degraded", 1, ""],
    [
      "",
      124,
      "The boot of husk-base-next did not end in 300 s. Stopping it all the same.\n",
    ],
    [
      "maintenance",
      1,
      "The boot of husk-base-next ended as 'maintenance' (exit code 1). Stopping it all the same.\n",
    ],
  ];
  for (const [state, code, log] of cases) {
    const r = run(
      `    *"is-system-running"*) printf '%s\\n' "${state}"; return ${code} ;;`,
      'wait_for_boot husk-base-next; echo "done $?"',
    );
    expect(r.calls).toEqual([WAIT]);
    // The state goes to a variable, not to the output.
    expect(r.out).toBe(`${log}done 0\n`);
  }
});

test("main waits for the boot before the first stop, and has no stop without a time limit", async () => {
  const text = await Bun.file(script).text();
  const body = text.slice(text.indexOf("main() {"));
  expect(body.indexOf('wait_for_boot "$next"')).toBeGreaterThan(-1);
  expect(body.indexOf('wait_for_boot "$next"')).toBeLessThan(
    body.indexOf('stop_next "$next"'),
  );
  expect(body).not.toContain(" stop ");
  for (const line of text.split("\n").filter((l) => /incus .* stop /.test(l))) {
    expect(line).toMatch(/--timeout|--force/);
  }
});

test("a run of the script runs main", () => {
  // main reads host-agent.env first, which this machine does not have.
  const r = Bun.spawnSync(["bash", script], { stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).not.toBe(0);
  expect(r.stderr.toString()).toContain(
    "/etc/holographic-donkey/host-agent.env",
  );
});
