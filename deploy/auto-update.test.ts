// Tests the auto-update decisions in auto-update.sh without Incus, GitHub, or
// git: each test sources the file in bash and replaces those calls with stubs.
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const lib = join(import.meta.dir, "auto-update.sh");
const hdSetup = join(import.meta.dir, "hd-setup");
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const NEWER = "c".repeat(40);
const APPROVER_ID = 509475;
const WF_PATH = ".github/workflows/deploy-approval.yml";
const WF_ID = 111;

// Many tests start bash once for each case, and take up to 3 times longer on
// CI than on a fast machine. Give each test in this file 30 s, not 5 s.
setDefaultTimeout(30_000);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-auto-update-"));
  mkdirSync(join(dir, "src/deploy"), { recursive: true });
  mkdirSync(join(dir, "deploy"));
  writeFileSync(join(dir, "src/deploy/hd-setup"), "new\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Run = {
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug: string };
};
// Check runs from GitHub Actions, unless a run names another app.
const checkRuns = (runs: Run[]) =>
  JSON.stringify({
    check_runs: runs.map((r, i) => ({
      id: i + 1,
      app: { slug: "github-actions" },
      ...r,
    })),
  });
const ok = (name: string): Run => ({
  name,
  status: "completed",
  conclusion: "success",
});
// The runs of the workflow incus.yml for the head: none, or one.
const noIncusRun = JSON.stringify({ total_count: 0, workflow_runs: [] });
const incusRun = JSON.stringify({
  total_count: 1,
  workflow_runs: [{ path: ".github/workflows/incus.yml" }],
});

type GateRun = {
  id?: unknown;
  run_attempt?: unknown;
  workflow_id?: unknown;
  path?: unknown;
  event?: unknown;
  head_branch?: unknown;
  head_sha?: unknown;
  status?: unknown;
};
// Runs of the approval workflow, as GET .../actions/workflows/{id}/runs
// gives them. Each run is a valid run for NEW unless it says otherwise.
const gateRun = (r: GateRun = {}) => ({
  id: 900,
  run_attempt: 1,
  workflow_id: WF_ID,
  path: WF_PATH,
  event: "push",
  head_branch: "main",
  head_sha: NEW,
  status: "completed",
  ...r,
});
const gateRuns = (runs: GateRun[]) =>
  JSON.stringify({ total_count: runs.length, workflow_runs: runs });
// One entry of GET .../actions/runs/{id}/approvals.
const review = (
  r: { state?: unknown; userId?: unknown; env?: unknown } = {},
) => ({
  state: r.state ?? "approved",
  comment: "",
  environments: [{ id: 7, name: r.env ?? "chocolate" }],
  user: { login: "someone", id: r.userId ?? APPROVER_ID, type: "User" },
});
const approved = JSON.stringify([review()]);

// Runs `body` in bash after the stubs. Each stub records its call in `calls`,
// and in_ctl records its commands in `ctl`. FAIL_UPDATE and FAIL_HEALTH make
// the update or the health check fail. DUMP_MADE says that the failed update
// made its pre-update dump. OFF_BRANCH puts the head off the branch.
// github_api records each path in `api`. CANDIDATES are the commits after the
// deployed one, newest first. GATE_RUNS are the runs of the approval
// workflow, APPROVALS the review record of each run, and APPROVALS_<id> the
// review record of the run <id>. ENV_JSON and WF_JSON are the environment
// and the workflow that `auto-update on` reads.
//
// With `cli`, the body runs in all of hd-setup instead of only in
// auto-update.sh, with the install state in `dir`. Then the body can call
// `main <arguments>`, and the gate settings come from the install state.
function sh(body: string, env: Record<string, string> = {}, cli = false) {
  const vars = `state_dir=${dir} backups=/var/backups/holographic-donkey deploy=${dir}/deploy
state=${dir}/setup-state`;
  const source = cli
    ? `
. ${hdSetup}
${vars}
id() { echo 0; }
cmp() { true; }
put_unit() { say "unit $1"; }
`
    : `
${vars}
src=${dir}/src branch=main gh_repo=owner/repo
approval_env=chocolate approvers=${APPROVER_ID} approval_workflow=${WF_PATH} approval_workflow_id=\${WF_ID_SET-${WF_ID}}
say() { printf '%s\\n' "$*"; }
step() { say "== $*"; }
change() { say "+ $*"; }
die() { say "die: $*"; exit 1; }
. ${lib}
`;
  const prelude = `
set -euo pipefail
${source}
call() { printf '%s\\n' "$*" >>"$state_dir/calls"; }
# hd-setup checks the branch name with git check-ref-format --branch. The
# timer reads the head of the branch with git ls-remote.
git() {
  if [[ $1 == check-ref-format ]]; then printf '%s\\n' "$3"
  elif [[ $* == "-C \${src:-} ls-remote --exit-code origin refs/heads/main" ]]; then printf '%s\\trefs/heads/main\\n' "$HEAD"
  fi
}
in_ctl() {
  printf '%s\\n' "$*" >>"$state_dir/ctl"
  [[ $1 != test || ( $2 == -f && -n \${DUMP_MADE:-} ) ]]
}
commit_on_branch() { [[ -z \${OFF_BRANCH:-} ]]; }
commits_after() { printf '%s\\n' \${CANDIDATES:-$HEAD}; }
deployed_commit() { printf '%s\\n' "$DEPLOYED"; }
commit_is_newer() { [[ \${NEWER:-1} == 1 ]]; }
running_turns() { printf '%s\\n' "\${RUNNING:-0}"; }
github_api() {
  printf '%s\\n' "$1" >>"$state_dir/api"
  local v
  case $1 in
  commits/*/check-runs*) printf '%s' "$CHECKS" ;;
  actions/workflows/incus.yml/runs?head_sha=*) printf '%s' "$RUNS" ;;
  "actions/workflows/${WF_ID}/runs?event=push&branch=main&per_page=100") printf '%s' "$GATE_RUNS" ;;
  actions/runs/*/approvals)
    v=\${1#actions/runs/}
    v=APPROVALS_\${v%/approvals}
    printf '%s' "\${!v:-$APPROVALS}"
    ;;
  environments/chocolate) [[ -n \${ENV_JSON:-} ]] && printf '%s' "$ENV_JSON" ;;
  actions/workflows/deploy-approval.yml) printf '%s' "$WF_JSON" ;;
  # Records that the gate must not trust. The timer must not read them.
  *deployments* | *statuses*) printf '[{"state":"success"}]' ;;
  *) return 22 ;;
  esac
}
update_containers() {
  call "update $1"
  [[ -z \${FAIL_UPDATE:-} ]]
}
services_healthy() { [[ -z \${FAIL_HEALTH:-} ]]; }
rollback_containers() { call "rollback $1 $2"; }
rebuild_template() { call "rebuild $1 $2"; }
auto_update_off() { call "off $*"; }
# Records each status that the command pushes into hd-control, one JSON line.
push_status() { jq -c . "$1" >>"$state_dir/pushed"; }
`;
  const r = Bun.spawnSync(["bash", "-c", prelude + body], {
    env: {
      PATH: process.env.PATH ?? "",
      DEPLOYED: OLD,
      HEAD: NEW,
      CHECKS: checkRuns([ok("check")]),
      RUNS: noIncusRun,
      GATE_RUNS: gateRuns([gateRun()]),
      APPROVALS: approved,
      ...env,
    },
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString() + r.stderr.toString(),
  };
}

const read = (name: string) => {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch {
    return "";
  }
};
const value = (key: string) =>
  read("auto-update")
    .split("\n")
    .find((l) => l.startsWith(`${key}=`))
    ?.slice(key.length + 1);

function decide(env: Record<string, string>) {
  return sh(
    `decide_commit "$DEPLOYED" "$HEAD" "$CHECKS" "$RUNS"; printf '%s|%s' "$auto_target" "$auto_reason"`,
    env,
  ).out;
}

test("the update takes a newer head only when each check it needs passed", () => {
  // No test-incus run: the commit changes no path of incus.yml, so check
  // alone decides, as for 17f9ce9.
  expect(decide({})).toBe(`${NEW}|`);
  expect(
    decide({
      RUNS: incusRun,
      CHECKS: checkRuns([ok("check"), ok("test-incus")]),
    }),
  ).toBe(`${NEW}|`);
  const testIncus = (status: string, conclusion: string | null): Run[] => [
    ok("check"),
    { name: "test-incus", status, conclusion },
  ];
  const cases: [Run[], string, string][] = [
    // incus.yml has a run, but its job has no check run yet: pending, not
    // "no run".
    [[ok("check")], incusRun, "the check test-incus is pending"],
    [testIncus("queued", null), incusRun, "the check test-incus is pending"],
    [
      testIncus("in_progress", null),
      incusRun,
      "the check test-incus is pending",
    ],
    [
      testIncus("completed", "failure"),
      incusRun,
      "the check test-incus is failure",
    ],
    [
      testIncus("completed", "cancelled"),
      incusRun,
      "the check test-incus is cancelled",
    ],
    [[], noIncusRun, "the check check is missing"],
    [
      [{ name: "check", status: "queued", conclusion: null }],
      noIncusRun,
      "the check check is pending",
    ],
    [
      [{ name: "check", status: "completed", conclusion: "failure" }],
      noIncusRun,
      "the check check is failure",
    ],
    [
      [{ name: "check", status: "completed", conclusion: "cancelled" }],
      noIncusRun,
      "the check check is cancelled",
    ],
    // The newest run of a check counts: a failed rerun after a success.
    [
      [
        ok("check"),
        { name: "check", status: "completed", conclusion: "failure" },
      ],
      noIncusRun,
      "the check check is failure",
    ],
  ];
  for (const [runs, wf, reason] of cases) {
    expect(decide({ CHECKS: checkRuns(runs), RUNS: wf })).toBe(
      `|${NEW.slice(0, 12)}: ${reason}`,
    );
  }
  // A passed rerun after a failure counts too.
  expect(
    decide({
      CHECKS: checkRuns([
        { name: "check", status: "completed", conclusion: "failure" },
        ok("check"),
      ]),
    }),
  ).toBe(`${NEW}|`);
  expect(decide({ HEAD: OLD })).toBe(`|up to date at ${OLD.slice(0, 12)}`);
  expect(decide({ NEWER: "0" })).toContain("is not newer than the deployed");
});

test("the idle wait ends when no turn runs, or after the maximum wait", () => {
  const idle = (running: number, since: string, now: number) =>
    sh(`decide_idle ${running} "${since}" ${now}; printf %s "$auto_idle"`).out;
  expect(idle(0, "", 5000)).toBe("go");
  expect(idle(0, "1000", 99999)).toBe("go");
  expect(idle(2, "", 5000)).toBe("wait");
  expect(idle(2, "1000", 1000 + 3599)).toBe("wait");
  expect(idle(2, "1000", 1000 + 3600)).toBe("force");
});

test("a run waits while turns run, keeps the wait start, and forces after 1 hour", () => {
  const first = sh("auto_run", { RUNNING: "2" });
  expect(first.code).toBe(0);
  const since = value("WAIT_SINCE");
  expect(since).toMatch(/^\d+$/);
  expect(value("LAST_RESULT")).toStartWith("waiting: 2 turn(s) run.");
  expect(value("LAST_CHECK")).toMatch(/^\d+$/);
  expect(read("calls")).toBe("");

  // A later run, such as after a reboot, keeps the first wait start.
  sh("sleep 1; auto_run", { RUNNING: "2" });
  expect(value("WAIT_SINCE")).toBe(since);
  expect(read("calls")).toBe("");

  // One hour after the wait start, the update runs although turns run.
  sh(`aset WAIT_SINCE $(( $(date +%s) - 3600 )); auto_run`, { RUNNING: "2" });
  expect(read("calls")).toContain(`update ${NEW}`);
  expect(value("WAIT_SINCE")).toBeUndefined();
});

test("a run updates when no turn runs, and records the result", () => {
  const r = sh("auto_run");
  expect(r.code).toBe(0);
  expect(read("calls")).toBe(`update ${NEW}\nrebuild ${OLD} ${NEW}\n`);
  expect(value("LAST_RESULT")).toBe(
    `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  );
  // The next run uses the deploy/ files of the new commit.
  expect(read("deploy/hd-setup")).toBe("new\n");
  expect(read("auto-update.failed")).toBe("");
  expect(value("UPDATING")).toBeUndefined();
});

test("a run with a failing check, or with no new commit, changes nothing", () => {
  sh("auto_run", {
    CHECKS: checkRuns([
      { name: "check", status: "completed", conclusion: "failure" },
    ]),
  });
  expect(value("LAST_RESULT")).toBe(
    `no update: ${NEW.slice(0, 12)}: the check check is failure`,
  );
  sh("auto_run", { HEAD: OLD });
  expect(value("LAST_RESULT")).toBe(
    `no update: up to date at ${OLD.slice(0, 12)}`,
  );
  expect(read("calls")).toBe("");
});

const dump = `/var/backups/holographic-donkey/pre-update-${OLD.slice(0, 12)}-${NEW.slice(0, 12)}.dump`;

test("a failed update rolls back, restores only its own dump, and turns auto-update off", () => {
  for (const fail of ["FAIL_UPDATE", "FAIL_HEALTH"]) {
    for (const made of [true, false]) {
      for (const f of ["calls", "ctl", "auto-update"]) {
        rmSync(join(dir, f), { force: true });
      }
      const r = sh("auto_run", {
        [fail]: "1",
        ...(made ? { DUMP_MADE: "1" } : {}),
      });
      expect(r.code).toBe(1);
      const calls = read("calls").split("\n");
      expect(calls).toContain(`rollback ${OLD} ${made ? dump : ""}`);
      // The check cannot wait for itself, so it keeps the service file.
      expect(calls).toContain("off keep");
      expect(calls.some((c) => c.startsWith("rebuild"))).toBe(false);
      const why =
        fail === "FAIL_UPDATE"
          ? `the install of ${NEW.slice(0, 12)} failed`
          : "the services do not answer after the restart";
      const failed = read("auto-update.failed");
      expect(failed).toContain(
        `The update from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)} failed: ${why}.`,
      );
      if (made) {
        expect(failed).toContain(`It restored the pre-update dump ${dump}`);
      } else {
        expect(failed).toContain("did not restore the database");
        expect(failed).not.toContain("restored the");
      }
      expect(value("LAST_RESULT")).toStartWith("failed: ");
      expect(value("LAST_RESULT")).toEndWith("Auto-update is off.");
      expect(value("UPDATING")).toBeUndefined();
      // The deploy/ files of the failed commit are not used again.
      expect(read("deploy/hd-setup")).toBe("");
    }
  }
});

test("a failed rollback says so, and names the dump only if this run made it", () => {
  const body = `rollback_containers() { call "rollback $1 $2"; false; }; auto_run`;
  sh(body, { FAIL_HEALTH: "1", DUMP_MADE: "1" });
  expect(read("auto-update.failed")).toContain("The rollback to");
  expect(read("auto-update.failed")).toContain(
    `dump of the database before the update is ${dump}`,
  );
  sh(body, { FAIL_HEALTH: "1" });
  expect(read("auto-update.failed")).toContain("The rollback to");
  expect(read("auto-update.failed")).not.toContain("dump");
});

test("a run after an update that stopped in the middle does not update again, and names its dump", () => {
  // A reboot stops the run in the install.
  sh(`update_containers() { exit 9; }; auto_run`);
  rmSync(join(dir, "calls"), { force: true });
  const r = sh("auto_run");
  expect(r.code).toBe(1);
  expect(read("calls")).toBe("off keep\n");
  expect(read("auto-update.failed")).toContain(
    `An update stopped before it ended, for example because of a reboot: from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}, with the pre-update dump ${dump} in hd-control. If that dump exists,`,
  );
  expect(value("UPDATING")).toBeUndefined();
});

test("a new try keeps the dump of an earlier try with another name, restores only its own dump, and starts with no earlier dump", () => {
  // in_ctl runs on this machine, in a backups directory in the test dir.
  const backups = join(dir, "backups");
  const own = join(
    backups,
    `pre-update-${OLD.slice(0, 12)}-${NEW.slice(0, 12)}.dump`,
  );
  for (const made of [true, false]) {
    rmSync(backups, { recursive: true, force: true });
    mkdirSync(backups);
    rmSync(join(dir, "calls"), { force: true });
    writeFileSync(own, "earlier try\n");
    // The install makes its dump, as install.sh does, and then fails.
    const install = made ? `printf 'this try\\n' >${own};` : "";
    const r = sh(`backups=${backups}
in_ctl() { "$@"; }
update_containers() { call "update $1"; ${install} false; }
auto_run`);
    expect(r.code).toBe(1);
    const kept = readdirSync(backups).filter((f) =>
      /^pre-update-a{12}-b{12}-\d+\.dump$/.test(f),
    );
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(backups, kept[0] ?? ""), "utf8")).toBe(
      "earlier try\n",
    );
    expect(r.out).toContain(
      `Kept the dump of an earlier try as ${join(backups, kept[0] ?? "")}`,
    );
    expect(read("calls")).toContain(`rollback ${OLD} ${made ? own : ""}\n`);
  }
  // With no earlier dump, the update starts and no file gets a new name.
  rmSync(backups, { recursive: true, force: true });
  mkdirSync(backups);
  rmSync(join(dir, "calls"), { force: true });
  const r = sh(`backups=${backups}
in_ctl() { "$@"; }
auto_run`);
  expect(r.code).toBe(0);
  expect(read("calls")).toContain(`update ${NEW}\n`);
  expect(readdirSync(backups)).toEqual([]);
  expect(r.out).not.toContain("Kept the dump");
});

test("a failed check for an earlier dump stops the update", () => {
  const r = sh(`in_ctl() { [[ $1 != sh ]]; }; auto_run`);
  expect(r.code).toBe(1);
  expect(value("LAST_RESULT")).toBe(
    `error: cannot check or rename the old dump ${dump} in hd-control`,
  );
  expect(read("calls")).toBe("");
  expect(value("UPDATING")).toBeUndefined();
});

test("a run refuses data from GitHub or hd-control that is not in the expected form", () => {
  const pwned = join(dir, "pwned");
  const bad: [Record<string, string>, string][] = [
    [{ DEPLOYED: "../../../tmp/x" }, "cannot read the deployed commit"],
    [{ DEPLOYED: "-x" }, "cannot read the deployed commit"],
    [{ HEAD: "--output=/tmp/x" }, "cannot read the head of main"],
    [{ HEAD: NEW.toUpperCase() }, "cannot read the head of main"],
    // git ls-remote must give one line for exactly the branch.
    [{ HEAD: `${NEW}\trefs/heads/evil` }, "cannot read the head of main"],
    [
      { HEAD: `${NEW}\trefs/heads/main\n${NEWER}` },
      "cannot read the head of main",
    ],
    // Bash arithmetic would run the command in the subscript.
    [{ RUNNING: `a[$(touch ${pwned})]` }, "cannot count the running turns"],
  ];
  for (const [env, reason] of bad) {
    rmSync(join(dir, "calls"), { force: true });
    const r = sh("auto_run", env);
    expect(r.code).toBe(1);
    expect(value("LAST_RESULT")).toStartWith(`error: ${reason}`);
    expect(read("calls")).toBe("");
  }
  // A wait start that is not a number counts as no wait start.
  sh(`aset WAIT_SINCE 'a[$(touch ${pwned})]'; auto_run`, { RUNNING: "2" });
  expect(value("WAIT_SINCE")).toMatch(/^\d+$/);
  expect(read("calls")).toBe("");
  expect(existsSync(pwned)).toBe(false);
});

test("only known conclusions from GitHub Actions count, and the head must be on the branch", () => {
  // A conclusion with a newline cannot add a line to the state file.
  sh("auto_run", {
    CHECKS: checkRuns([
      { name: "check", status: "completed", conclusion: "x\nWAIT_SINCE=0" },
    ]),
  });
  expect(value("LAST_RESULT")).toBe(
    `no update: ${NEW.slice(0, 12)}: the check check is unknown`,
  );
  expect(value("WAIT_SINCE")).toBeUndefined();
  // A check run with the right name from another app does not count.
  expect(
    decide({
      CHECKS: checkRuns([{ ...ok("check"), app: { slug: "some-app" } }]),
    }),
  ).toBe(`|${NEW.slice(0, 12)}: the check check is missing`);
  expect(decide({ CHECKS: '{"check_runs":{}}' })).toBe(
    `|${NEW.slice(0, 12)}: the check check is unknown`,
  );
  // Runs of incus.yml that are not a list do not mean "no run".
  expect(decide({ RUNS: '{"workflow_runs":{}}' })).toBe(
    `|${NEW.slice(0, 12)}: the runs of incus.yml from the GitHub API are not a list`,
  );
  expect(decide({ OFF_BRANCH: "1" })).toBe(
    `|${NEW.slice(0, 12)} is not on origin/main`,
  );
});

test("a run with no target clears the wait start", () => {
  sh("aset WAIT_SINCE 1000; auto_run", {
    CHECKS: checkRuns([{ name: "check", status: "queued", conclusion: null }]),
  });
  expect(value("WAIT_SINCE")).toBeUndefined();
});

test("the update stops at its first failed step", () => {
  // The real update_containers, with an incus that fails to push to hd-host.
  const r = sh(
    `unset -f update_containers; . ${lib}
incus() { call "incus $*"; [[ $* != *"file push"*hd-host/* ]]; }
if update_containers "$HEAD" "$src/deploy"; then echo passed; else echo failed; fi`,
  );
  expect(r.out).toEndWith("failed\n");
  const calls = read("calls").trim().split("\n");
  expect(calls).toHaveLength(3);
  expect(calls[1]).toContain(`hd-control -- env HD_BRANCH=main`);
  expect(calls[1]).toEndWith(`install.sh control ${NEW}`);
  expect(calls[2]).toContain("file push");
});

test("the update writes HD_BASE_VM in hd-host before install.sh, and fails without install.sh if the write fails", () => {
  const update = (base: string) =>
    sh(
      `unset -f update_containers; . ${lib}
incus() { call "incus $*"; }
ensure_base_vm() { call "ensure_base_vm"; ${base}; }
if update_containers "$HEAD" "$src/deploy"; then echo passed; else echo failed; fi`,
    );
  expect(update(":").out).toEndWith("passed\n");
  let calls = read("calls").trim().split("\n");
  expect(calls).toHaveLength(5);
  expect(calls[2]).toContain("hd-host/");
  expect(calls[3]).toBe("ensure_base_vm");
  expect(calls[4]).toEndWith(`install.sh host ${NEW}`);

  rmSync(join(dir, "calls"));
  // die exits; the run goes on to the rollback.
  const r = update("die 'bad template'");
  expect(r.out).toEndWith("failed\n");
  calls = read("calls").trim().split("\n");
  expect(calls).toHaveLength(4);
  expect(calls[3]).toBe("ensure_base_vm");
});

test("a run does nothing while another update holds the lock", () => {
  const r = sh(`exec 8>"$state_dir/update.lock"; flock 8; auto_run`);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Another update runs.");
  expect(read("calls")).toBe("");
  expect(value("LAST_CHECK")).toBeUndefined();
});

test("the repo to follow comes from the clone URL", () => {
  const repo = (url: string) =>
    sh(`github_repo '${url}' || echo none`).out.trim();
  expect(repo("https://github.com/ceceradio/holographic-donkey.git")).toBe(
    "ceceradio/holographic-donkey",
  );
  expect(repo("https://github.com/someone/fork")).toBe("someone/fork");
  expect(repo("git@github.com:someone/fork.git")).toBe("someone/fork");
  expect(repo("https://gitlab.com/someone/fork.git")).toBe("none");
});

// One auto_run with the files of earlier runs removed. Returns the result,
// the update calls, and the GitHub API paths that the run read.
function runOnce(env: Record<string, string>) {
  for (const f of ["calls", "api", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  const r = sh("auto_run", env);
  return {
    code: r.code,
    out: r.out,
    result: value("LAST_RESULT") ?? "",
    calls: read("calls"),
    api: read("api"),
  };
}

test("the timer deploys only a commit with an approval in the review record of a valid run", () => {
  // The control: a valid run and an approval by a listed user ID deploys.
  expect(runOnce({}).calls).toContain(`update ${NEW}`);
  const noReview = `no update: no commit after ${OLD.slice(0, 12)} has an approval in the environment chocolate`;
  const refused: [string, Record<string, string>][] = [
    // A deployment object or a commit status with no review: GitHub has
    // them, but the review record is empty, and the check runs pass.
    ["no review", { APPROVALS: "[]" }],
    ["no run", { GATE_RUNS: gateRuns([]) }],
    [
      "another workflow file",
      { GATE_RUNS: gateRuns([gateRun({ path: ".github/workflows/ci.yml" })]) },
    ],
    [
      "another workflow ID",
      { GATE_RUNS: gateRuns([gateRun({ workflow_id: 222 })]) },
    ],
    [
      "workflow_dispatch",
      { GATE_RUNS: gateRuns([gateRun({ event: "workflow_dispatch" })]) },
    ],
    [
      "pull_request",
      { GATE_RUNS: gateRuns([gateRun({ event: "pull_request" })]) },
    ],
    [
      "another branch",
      { GATE_RUNS: gateRuns([gateRun({ head_branch: "evil" })]) },
    ],
    [
      "another head_sha",
      { GATE_RUNS: gateRuns([gateRun({ head_sha: "d".repeat(40) })]) },
    ],
    [
      "a user ID not in the list",
      { APPROVALS: JSON.stringify([review({ userId: 1 })]) },
    ],
    [
      "a rejected review",
      { APPROVALS: JSON.stringify([review({ state: "rejected" })]) },
    ],
    [
      "a pending review",
      { APPROVALS: JSON.stringify([review({ state: "pending" })]) },
    ],
    [
      "another environment",
      { APPROVALS: JSON.stringify([review({ env: "staging" })]) },
    ],
    // Answers that are not arrays, or that have unexpected types.
    ["approvals not a list", { APPROVALS: JSON.stringify(review()) }],
    ["approvals not JSON", { APPROVALS: "<html>" }],
    [
      "user ID as a string",
      { APPROVALS: JSON.stringify([review({ userId: String(APPROVER_ID) })]) },
    ],
    [
      "state in capitals",
      { APPROVALS: JSON.stringify([review({ state: "APPROVED" })]) },
    ],
    [
      "environments not a list",
      {
        APPROVALS: JSON.stringify([
          { ...review(), environments: { name: "chocolate" } },
        ]),
      },
    ],
    // One malformed entry makes the whole record unknown.
    [
      "a malformed entry next to an approval",
      {
        APPROVALS: JSON.stringify([
          review(),
          { state: "approved", user: null, environments: [] },
        ]),
      },
    ],
    ["run ID as a string", { GATE_RUNS: gateRuns([gateRun({ id: "900" })]) }],
    ["run ID not an integer", { GATE_RUNS: gateRuns([gateRun({ id: 9.5 })]) }],
    [
      "attempt as a string",
      { GATE_RUNS: gateRuns([gateRun({ run_attempt: "1" })]) },
    ],
    [
      "head_sha in capitals",
      { GATE_RUNS: gateRuns([gateRun({ head_sha: NEW.toUpperCase() })]) },
    ],
    [
      "an unknown status",
      { GATE_RUNS: gateRuns([gateRun({ status: "approved" })]) },
    ],
    [
      "a run that is not an object",
      { GATE_RUNS: JSON.stringify({ workflow_runs: [[gateRun()]] }) },
    ],
  ];
  for (const [name, env] of refused) {
    const r = runOnce(env);
    expect([name, r.code, r.calls]).toEqual([name, 0, ""]);
    expect([name, r.result]).toEqual([name, noReview]);
    // The gate never reads deployments or statuses.
    expect(r.api).not.toMatch(/deployments|statuses/);
  }
  // Runs that are not a list are an error, not "no run".
  const r = runOnce({ GATE_RUNS: '{"workflow_runs":{}}' });
  expect(r.code).toBe(1);
  expect(r.result).toBe(
    `error: the runs of ${WF_PATH} from the GitHub API are not a list`,
  );
  expect(r.calls).toBe("");
  // A run of the stored workflow ID with a gate that is not set refuses.
  const unset = runOnce({ WF_ID_SET: "" });
  expect(unset.result).toStartWith("error: the approval gate is not set");
  expect(unset.api).toBe("");
});

test("an approval of a newer commit deploys it, and the timer never goes back", () => {
  const runs = gateRuns([
    gateRun({ id: 902, head_sha: NEWER, status: "in_progress" }),
    gateRun({ id: 901, head_sha: NEW, status: "waiting" }),
  ]);
  // NEW waits for approval, NEWER has one: NEWER deploys, NEW with it.
  const r = runOnce({ CANDIDATES: `${NEWER} ${NEW}`, GATE_RUNS: runs });
  expect(r.calls).toBe(`update ${NEWER}\nrebuild ${OLD} ${NEWER}\n`);
  expect(r.api).toContain("actions/runs/902/approvals");
  expect(r.api).not.toContain("actions/runs/901/approvals");

  // NEW has an approval, NEWER waits: NEW deploys, and status names NEWER.
  const older = gateRuns([
    gateRun({ id: 902, head_sha: NEWER, status: "waiting" }),
    gateRun({ id: 901, head_sha: NEW, status: "completed" }),
  ]);
  const s = runOnce({ CANDIDATES: `${NEWER} ${NEW}`, GATE_RUNS: older });
  expect(s.calls).toContain(`update ${NEW}\n`);
  expect(value("PENDING")).toBe(NEWER);
  expect(value("PENDING_RUN")).toBe("902");
  expect(value("APPROVED")).toBe(NEW);

  // An approved commit that is not after the deployed commit (git does not
  // list it) does not deploy.
  const back = runOnce({
    CANDIDATES: NEWER,
    GATE_RUNS: gateRuns([gateRun({ head_sha: NEW })]),
  });
  expect(back.calls).toBe("");
  // Nor does one that is not newer than the deployed commit.
  const notNewer = runOnce({ NEWER: "0" });
  expect(notNewer.calls).toBe("");
  expect(notNewer.result).toContain("is not newer than the deployed commit");
  // An approval before CI passes waits for CI, and a failed CI deploys nothing.
  for (const conclusion of ["failure", "in_progress"]) {
    const ci = runOnce({
      CHECKS: checkRuns([
        {
          name: "check",
          status: conclusion === "failure" ? "completed" : "in_progress",
          conclusion: conclusion === "failure" ? "failure" : null,
        },
      ]),
    });
    expect(ci.calls).toBe("");
    expect(ci.result).toStartWith(
      `no update: ${NEW.slice(0, 12)}: the check check is`,
    );
  }
});

test("the timer reads a review record only for a new candidate, and makes at most 30 API calls each hour", () => {
  // A completed run without an approval is read once. A later check with
  // the same runs does not read it again.
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run; auto_run", { APPROVALS: "[]" });
  expect(read("api").match(/approvals/g)).toHaveLength(1);

  // An approval that the timer found is kept, so it is not read again.
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run; auto_run", { RUNNING: "2" });
  expect(read("api").match(/approvals/g)).toHaveLength(1);

  // A run that waits for approval has no review yet, so it is not read.
  // Forty checks in one hour, each with one call, stop at 30 calls.
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("for i in $(seq 40); do auto_run; done", {
    GATE_RUNS: gateRuns([gateRun({ status: "waiting" })]),
  });
  const api = read("api").trim().split("\n");
  expect(api).toHaveLength(30);
  expect(api.some((p) => p.includes("approvals"))).toBe(false);
  expect(value("LAST_RESULT")).toBe(
    "no update: the timer used its 30 GitHub API calls of the last hour. A later check goes on.",
  );
  // Calls older than one hour do not count.
  sh(
    `aset API_CALLS "$(( $(date +%s) - 3600 )) $(date +%s)"; api_spent && echo spent || echo free`,
  );
  expect(value("API_CALLS")?.split(" ")).toHaveLength(2);
  expect(
    sh(
      `aset API_CALLS "$(( $(date +%s) - 3600 ))"; api_spent && echo spent || echo free`,
    ).out,
  ).toBe("free\n");
});

const T0 = 1_800_000_000;
// Runs `count` checks of the timer, 5 minutes apart on a fake clock that
// starts at `start`. Returns the number of GitHub API calls and the result
// of each check.
function timer(count: number, env: Record<string, string>, start = T0) {
  const r = sh(
    `date() { if [[ $# == 1 && $1 == +%s ]]; then printf '%s\\n' "$fake_now"; else command date "$@"; fi; }
fake_now=${start}
touch "$state_dir/api"
for i in $(seq ${count}); do
  before=$(wc -l <"$state_dir/api")
  auto_run >/dev/null
  printf '%s\\t%s\\n' "$(($(wc -l <"$state_dir/api") - before))" "$(aget LAST_RESULT)"
  fake_now=$((fake_now + 300))
done`,
    env,
  );
  expect(r.code).toBe(0);
  return r.out
    .trim()
    .split("\n")
    .map((l) => {
      const [calls, result] = l.split("\t");
      return { calls: Number(calls), result };
    });
}
const pendingCheck = checkRuns([
  { name: "check", status: "in_progress", conclusion: null },
]);

test("a check where the head is the deployed commit makes no API call", () => {
  const r = runOnce({ HEAD: OLD });
  expect(r.result).toBe(`no update: up to date at ${OLD.slice(0, 12)}`);
  expect(r.api).toBe("");
});

test("an approved commit whose checks stay pending for 2 hours never reaches the budget", () => {
  const checks = timer(24, { CHECKS: pendingCheck });
  // The first check finds the approval: the runs, the review record, and
  // the checks. Each later check reads only the checks.
  expect(checks.map((c) => c.calls)).toEqual([4, ...Array(23).fill(2)]);
  for (const c of checks) {
    expect(c.result).toBe(
      `no update: ${NEW.slice(0, 12)}: the check check is pending`,
    );
  }
  // A pending or failed result is not kept, and neither is a passed result
  // of another commit: each check reads the checks again.
  expect(value("CHECKED")).toBeUndefined();
  const failed = checkRuns([
    { name: "check", status: "completed", conclusion: "failure" },
  ]);
  expect(
    timer(2, { CHECKS: failed }, T0 + 24 * 300).map((c) => c.calls),
  ).toEqual([2, 2]);
  expect(value("CHECKED")).toBeUndefined();
  sh(`aset CHECKED ${NEWER}`);
  expect(
    timer(1, { CHECKS: pendingCheck }, T0 + 26 * 300).map((c) => c.calls),
  ).toEqual([2]);
});

test("an approved commit that passed its checks and waits for turns makes no API call", () => {
  // CI is pending for 3 checks, then passes while turns run for 55 minutes.
  const ci = timer(3, { CHECKS: pendingCheck, RUNNING: "2" });
  expect(ci.map((c) => c.calls)).toEqual([4, 2, 2]);
  const turns = timer(12, { RUNNING: "2" }, T0 + 3 * 300);
  expect(turns.map((c) => c.calls)).toEqual([2, ...Array(11).fill(0)]);
  for (const c of turns)
    expect(c.result).toStartWith("waiting: 2 turn(s) run.");
  expect(value("CHECKED")).toBe(NEW);
  expect(read("calls")).toBe("");
  // When no turn runs, it updates, still without a call.
  const go = timer(1, {}, T0 + 15 * 300);
  expect(go.map((c) => c.calls)).toEqual([0]);
  expect(read("calls")).toContain(`update ${NEW}`);
});

test("a kept approval skips the runs only while it is the newest commit, and a newer commit reads them again", () => {
  runOnce({ RUNNING: "2" });
  expect(value("APPROVED")).toBe(NEW);
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run", { RUNNING: "2" });
  expect(read("api")).toBe("");

  // NEWER waits for approval: the timer reads the runs, does not read the
  // record of the waiting run, and still takes NEW with its kept checks.
  const waits = gateRuns([
    gateRun({ id: 902, head_sha: NEWER, status: "waiting" }),
    gateRun({ id: 901, head_sha: NEW }),
  ]);
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run", {
    HEAD: NEWER,
    CANDIDATES: `${NEWER} ${NEW}`,
    GATE_RUNS: waits,
  });
  expect(read("api")).toBe(
    `actions/workflows/${WF_ID}/runs?event=push&branch=main&per_page=100\n`,
  );
  expect(value("PENDING")).toBe(NEWER);
  expect(read("calls")).toContain(`update ${NEW}`);
  // If CI of NEW is pending, each check makes 3 calls: the runs again, and
  // the checks of NEW.
  sh(`aunset CHECKED`);
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run", {
    HEAD: NEWER,
    CANDIDATES: `${NEWER} ${NEW}`,
    GATE_RUNS: waits,
    CHECKS: pendingCheck,
  });
  expect(read("api").trim().split("\n")).toEqual([
    `actions/workflows/${WF_ID}/runs?event=push&branch=main&per_page=100`,
    `commits/${NEW}/check-runs?per_page=100`,
    `actions/workflows/incus.yml/runs?head_sha=${NEW}&per_page=100`,
  ]);

  // NEWER has an approval: the timer reads the runs, the record of its run,
  // and its checks.
  rmSync(join(dir, "calls"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run", {
    HEAD: NEWER,
    CANDIDATES: `${NEWER} ${NEW}`,
    GATE_RUNS: gateRuns([
      gateRun({ id: 903, head_sha: NEWER }),
      gateRun({ id: 901, head_sha: NEW }),
    ]),
  });
  expect(read("api").trim().split("\n")).toEqual([
    `actions/workflows/${WF_ID}/runs?event=push&branch=main&per_page=100`,
    "actions/runs/903/approvals",
    `commits/${NEWER}/check-runs?per_page=100`,
    `actions/workflows/incus.yml/runs?head_sha=${NEWER}&per_page=100`,
  ]);
  expect(value("APPROVED")).toBe(NEWER);
  expect(read("calls")).toContain(`update ${NEWER}`);
});

test("auto-update on stops if the environment, its reviewers, its branch rule, or the approver IDs are missing", () => {
  const env = (
    rules: unknown[],
    policy: unknown = {
      protected_branches: false,
      custom_branch_policies: true,
    },
  ) =>
    JSON.stringify({
      name: "chocolate",
      protection_rules: rules,
      deployment_branch_policy: policy,
    });
  const reviewers = {
    type: "required_reviewers",
    reviewers: [{ type: "User", reviewer: { id: APPROVER_ID } }],
  };
  const wf = JSON.stringify({ id: 4242, path: WF_PATH, state: "active" });
  const check = (vars: string, envJson: string | null, wfJson = wf) =>
    sh(
      `${vars}
gate_check; echo "id=$approval_workflow_id"`,
      { ENV_JSON: envJson ?? "", WF_JSON: wfJson },
    ).out;
  expect(check("", env([reviewers]))).toBe("id=4242\n");
  expect(check("", null)).toStartWith(
    "die: the environment chocolate does not exist",
  );
  expect(check("", env([]))).toStartWith(
    "die: the environment chocolate has no required reviewers",
  );
  expect(
    check("", env([{ type: "required_reviewers", reviewers: [] }])),
  ).toStartWith("die: the environment chocolate has no required reviewers");
  expect(check("", env([reviewers], null))).toStartWith(
    "die: the environment chocolate allows deployments from all branches",
  );
  expect(check("approvers=''", env([reviewers]))).toStartWith(
    "die: no approver IDs are set",
  );
  expect(check("approvers=ceceradio", env([reviewers]))).toStartWith(
    "die: the approver IDs must be numeric",
  );
  expect(check("approval_env='../x'", env([reviewers]))).toStartWith(
    "die: the environment name must",
  );
  expect(
    check("approval_workflow=.github/workflows/../x.yml", env([reviewers])),
  ).toStartWith("die: the approval workflow must");
  expect(
    check(
      "",
      env([reviewers]),
      JSON.stringify({
        id: 4242,
        path: ".github/workflows/ci.yml",
        state: "active",
      }),
    ),
  ).toStartWith("die: the workflow");
  expect(
    check(
      "",
      env([reviewers]),
      JSON.stringify({ id: 4242, path: WF_PATH, state: "disabled_manually" }),
    ),
  ).toStartWith("die: the workflow");
  expect(
    check(
      "",
      env([reviewers]),
      JSON.stringify({ id: "4242", path: WF_PATH, state: "active" }),
    ),
  ).toStartWith("die: the workflow");
});

test("status shows the newest approved commit, and the run to approve", () => {
  const out = sh(`exists() { false; }
aset APPROVED ${NEW}
aset PENDING ${NEWER}
aset PENDING_RUN 902
auto_status`).out;
  expect(out).toContain(`newest approved commit: ${NEW}`);
  expect(out).toContain(
    `waits for approval: ${NEWER}. Approve it at https://github.com/owner/repo/actions/runs/902`,
  );
  expect(out).toContain(
    "approval gate: environment chocolate, approver IDs 509475",
  );
});

test("a pending entry is a known state: it does not count, and a completed run is not read again", () => {
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run; auto_run", {
    APPROVALS: JSON.stringify([review({ state: "pending" })]),
  });
  expect(read("api").match(/approvals/g)).toHaveLength(1);
  expect(read("calls")).toBe("");
  // A pending entry next to an approval does not hide the approval.
  const both = runOnce({
    APPROVALS: JSON.stringify([review({ state: "pending" }), review()]),
  });
  expect(both.calls).toContain(`update ${NEW}`);
});

// The environment and the workflow of a complete gate, for `auto-update on`.
const gateEnv = {
  ENV_JSON: JSON.stringify({
    name: "chocolate",
    protection_rules: [
      {
        type: "required_reviewers",
        reviewers: [{ type: "User", reviewer: { id: APPROVER_ID } }],
      },
    ],
    deployment_branch_policy: {
      protected_branches: false,
      custom_branch_policies: true,
    },
  }),
  WF_JSON: JSON.stringify({ id: WF_ID, path: WF_PATH, state: "active" }),
};
const setting = (key: string) =>
  read("setup-state")
    .split("\n")
    .filter((l) => l.startsWith(`set ${key}=`))
    .pop()
    ?.slice(`set ${key}=`.length);

test("auto-update on with other approvers clears the approvals found before, so they do not deploy", () => {
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`,
  );
  mkdirSync(join(dir, "src/.git"), { recursive: true });
  // Approver 509475 approved NEW, and the timer stored it.
  writeFileSync(
    join(dir, "auto-update"),
    `APPROVED=${NEW}\nREVIEWED=900.1 \nPENDING=${NEWER}\nPENDING_RUN=902\nCHECKED=${NEW}\n`,
  );
  const on = sh(
    `systemctl() { :; }; install() { :; }; main auto-update on --approvers 42,43`,
    gateEnv,
    true,
  );
  expect(on.out).toContain("Auto-update is on.");
  expect(setting("APPROVERS")).toBe("42,43");
  expect(setting("APPROVAL_ENV")).toBe("chocolate");
  expect(setting("APPROVAL_WORKFLOW")).toBe(WF_PATH);
  expect(setting("APPROVAL_WORKFLOW_ID")).toBe(String(WF_ID));
  for (const key of [
    "APPROVED",
    "REVIEWED",
    "PENDING",
    "PENDING_RUN",
    "CHECKED",
  ]) {
    expect([key, value(key)]).toEqual([key, undefined]);
  }
  // The timer reads the approval of 509475 again, and it no longer counts.
  rmSync(join(dir, "api"), { force: true });
  const run = sh("main auto-update run", {}, true);
  expect(read("calls")).toBe("");
  expect(read("api")).toContain("actions/runs/900/approvals");
  expect(run.out).toContain("has an approval in the environment chocolate");
  expect(value("APPROVED")).toBeUndefined();
  // A new approval of the same commit reads its checks again.
  rmSync(join(dir, "api"), { force: true });
  sh(
    "main auto-update run",
    {
      GATE_RUNS: gateRuns([gateRun({ id: 901 })]),
      APPROVALS: JSON.stringify([review({ userId: 42 })]),
      CHECKS: pendingCheck,
    },
    true,
  );
  expect(read("api")).toContain(`commits/${NEW}/check-runs`);
  expect(read("calls")).toBe("");
});

test("auto-update on reads the gate flags, and stops for bad values before it changes anything", () => {
  const on = (args: string) => {
    writeFileSync(join(dir, "setup-state"), "set ROLE=control\n");
    mkdirSync(join(dir, "src/.git"), { recursive: true });
    const r = sh(
      `systemctl() { :; }; install() { :; }; main auto-update on ${args}`,
      gateEnv,
      true,
    );
    return { code: r.code, out: r.out, approvers: setting("APPROVERS") };
  };
  const good = on(
    `--approvers 1,22 --approval-env chocolate --approval-workflow ${WF_PATH}`,
  );
  expect([good.code, good.approvers]).toEqual([0, "1,22"]);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join();
  expect(on(`--approvers ${ids(20)}`).approvers).toBe(ids(20));
  const bad: [string, string][] = [
    ["", "no approver IDs are set"],
    ["--approvers ceceradio", "the approver IDs must be numeric"],
    ["--approvers 1,,2", "the approver IDs must be numeric"],
    ["--approvers 0", "the approver IDs must be numeric"],
    ["--approvers '1 2'", "the approver IDs must be numeric"],
    // At most 20 IDs.
    [`--approvers ${ids(21)}`, "at most 20 IDs"],
    ["--approvers 1 --approval-env ../x", "the environment name must"],
    ["--approvers 1 --approval-env 'a b'", "the environment name must"],
    [
      "--approvers 1 --approval-workflow .github/workflows/../x.yml",
      "the approval workflow must",
    ],
    ["--approvers 1 --approval-workflow ci.yml", "the approval workflow must"],
    // The environment does not exist with another name.
    [
      "--approvers 1 --approval-env staging",
      "the environment staging does not exist",
    ],
  ];
  for (const [args, message] of bad) {
    const r = on(args);
    expect([args, r.code]).toEqual([args, 1]);
    expect(r.out).toContain(message);
    expect([args, r.approvers]).toEqual([args, undefined]);
  }
  // A flag without a value is a usage error.
  expect(on("--approvers").code).not.toBe(0);
});

test("auto-update on does nothing while another update holds the lock", () => {
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\n`,
  );
  mkdirSync(join(dir, "src/.git"), { recursive: true });
  const r = sh(
    `exec 8>"$state_dir/update.lock"; flock 8
git() { if [[ $1 == check-ref-format ]]; then printf '%s\\n' "$3"; else call "git $*"; fi; }
systemctl() { :; }; install() { :; }; main auto-update on --approvers 42`,
    gateEnv,
    true,
  );
  expect(r.code).toBe(1);
  expect(r.out).toContain("another hd-setup command or an auto-update runs");
  expect(read("calls")).toBe("");
  expect(read("api")).toBe("");
  expect(setting("APPROVERS")).toBe(String(APPROVER_ID));
  // A busy lock is not a failure of on.
  expect(read("auto-update.failed")).toBe("");
});

test("auto-update off stops the timer first, and waits for a check that runs, up to a limit", () => {
  // The real auto_update_off, with the units in the test dir. The check
  // runs for ACTIVE polls of its state.
  const off = (args: string, active: number) => {
    const units = join(dir, "units");
    rmSync(units, { recursive: true, force: true });
    mkdirSync(units);
    for (const f of ["hd-auto-update.timer", "hd-auto-update.service"]) {
      writeFileSync(join(units, f), "");
    }
    writeFileSync(
      join(dir, "setup-state"),
      "set ROLE=control\nunit hd-auto-update.timer\nunit hd-auto-update.service\n",
    );
    for (const f of ["calls", "polls"]) rmSync(join(dir, f), { force: true });
    const r = sh(
      `. ${lib}
auto_unit_dir=${units} auto_off_wait=2
systemctl() {
  call "systemctl $*"
  if [[ $1 == show ]]; then
    local n=$(( $(cat "$state_dir/polls" 2>/dev/null || echo 0) + 1 ))
    echo "$n" >"$state_dir/polls"
    if ((n <= ${active})); then echo activating; else echo inactive; fi
  fi
}
sleep() { call "sleep $*"; command sleep 0.1; }
auto_update_off ${args}`,
      {},
      true,
    );
    return {
      code: r.code,
      out: r.out,
      calls: read("calls").trim().split("\n"),
      timer: existsSync(join(units, "hd-auto-update.timer")),
      service: existsSync(join(units, "hd-auto-update.service")),
      records: read("setup-state")
        .split("\n")
        .filter((l) => l.startsWith("unit ")),
    };
  };
  const never = 1_000_000;

  // auto_fail, inside the check: no wait, and the service file and its
  // record stay.
  const keep = off("keep", never);
  expect(keep.code).toBe(0);
  expect([keep.timer, keep.service]).toEqual([false, true]);
  expect(keep.records).toEqual(["unit hd-auto-update.service"]);
  expect(keep.calls.some((c) => c.startsWith("sleep"))).toBe(false);

  // A check that ends after 3 polls: the timer stops before the first
  // poll, and both units go after the check.
  const ends = off("", 3);
  expect(ends.code).toBe(0);
  expect(ends.calls[0]).toBe(
    "systemctl disable --now --quiet hd-auto-update.timer",
  );
  expect(ends.calls.filter((c) => c.startsWith("sleep")).length).toBe(2);
  expect([ends.timer, ends.service]).toEqual([false, false]);
  expect(ends.records).toEqual([]);
  expect(ends.out).toContain("Auto-update is off.");

  // A check that never ends: off stops at the limit and keeps the service.
  const hung = off("", never);
  expect(hung.code).toBe(1);
  expect([hung.timer, hung.service]).toEqual([false, true]);
  expect(hung.records).toEqual(["unit hd-auto-update.service"]);
  expect(hung.out).toContain(
    "When the check ends, run again: sudo deploy/hd-setup auto-update off",
  );
  expect(hung.out).not.toContain("Auto-update is off.");
});

// The status that the Admin page shows (#67), as auto_status_json makes it.
type Status = {
  on: boolean;
  lastCheck: string | null;
  lastResult: string | null;
  failed: { at: string | null; reason: string } | null;
};
const pushed = (): (Status | string)[] =>
  read("pushed")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => (l.startsWith("{") ? JSON.parse(l) : l));

test("the status holds on or off, the last check and result, and the failure with its time and reason", () => {
  const status = (body: string): Status =>
    JSON.parse(sh(`auto_unit_dir=${dir}/units\n${body}\nauto_status_json`).out);
  expect(status("")).toEqual({
    on: false,
    lastCheck: null,
    lastResult: null,
    failed: null,
  });
  mkdirSync(join(dir, "units"));
  writeFileSync(join(dir, "units/hd-auto-update.timer"), "");
  writeFileSync(
    join(dir, "auto-update.failed"),
    `2026-12-15 03:51:31 UTC The update failed: "x" broke. Auto-update is off.\n`,
  );
  expect(
    status(`aset LAST_CHECK 1765800000; aset LAST_RESULT 'failed: it broke'`),
  ).toEqual({
    on: true,
    lastCheck: "2025-12-15T12:00:00Z",
    lastResult: "failed: it broke",
    failed: {
      at: "2026-12-15T03:51:31Z",
      reason: `The update failed: "x" broke. Auto-update is off.`,
    },
  });
  // A failure without the time keeps all of its text as the reason.
  writeFileSync(join(dir, "auto-update.failed"), "something odd\n");
  expect(status("").failed).toEqual({ at: null, reason: "something odd" });
});

// The install state of a control plane with a complete gate, for main.
const controlState = () => {
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`,
  );
  mkdirSync(join(dir, "src/.git"), { recursive: true });
};

test("a failed run pushes the status after the rollback and its restore, with the failure", () => {
  controlState();
  const r = sh(
    `rollback_containers() { call "rollback $1 $2"; echo rollback >>"$state_dir/pushed"; }
# The timer is on until the failed run turns it off.
auto_unit_dir=${dir}/units
mkdir -p "$auto_unit_dir"; : >"$auto_unit_dir/hd-auto-update.timer"
auto_update_off() { call "off $*"; rm -f "$auto_unit_dir/hd-auto-update.timer"; }
main auto-update run`,
    { FAIL_HEALTH: "1", DUMP_MADE: "1" },
    true,
  );
  expect(r.code).toBe(1);
  const [first, status, ...rest] = pushed();
  expect([first, rest]).toEqual(["rollback", []]);
  expect(status).toMatchObject({ on: false, lastResult: expect.any(String) });
  const failed = (status as Status).failed;
  expect(failed?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  expect(failed?.reason).toContain(
    `failed: the services do not answer after the restart. It restored the pre-update dump ${dump}`,
  );
});

test("the failure goes away after a successful update, or after auto-update on", () => {
  controlState();
  mkdirSync(join(dir, "units"));
  writeFileSync(join(dir, "units/hd-auto-update.timer"), "");
  const failure = () =>
    writeFileSync(
      join(dir, "auto-update.failed"),
      "2026-12-15 03:51:31 UTC The update failed.\n",
    );
  const last = () => pushed().at(-1) as Status;

  failure();
  const run = sh(`auto_unit_dir=${dir}/units; main auto-update run`, {}, true);
  expect(run.code).toBe(0);
  expect(last()).toMatchObject({
    on: true,
    failed: null,
    lastResult: `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  });

  failure();
  rmSync(join(dir, "pushed"));
  const on = sh(
    `systemctl() { :; }; install() { :; }; auto_unit_dir=${dir}/units
main auto-update on --approvers 42`,
    gateEnv,
    true,
  );
  expect(on.code).toBe(0);
  expect(last()).toMatchObject({ on: true, failed: null });

  // off pushes too. On a second machine, nothing is pushed.
  // The real auto_update_off, with the units in the test dir.
  const count = pushed().length;
  const off = sh(
    `. ${lib}; auto_unit_dir=${dir}/units; systemctl() { :; }
push_status() { jq -c . "$1" >>"$state_dir/pushed"; }
main auto-update off`,
    {},
    true,
  );
  expect(off.code).toBe(0);
  expect(pushed()).toHaveLength(count + 1);
  expect(last()).toMatchObject({ on: false });
  writeFileSync(join(dir, "setup-state"), "set ROLE=host\n");
  sh("main auto-update off", {}, true);
  expect(pushed()).toHaveLength(count + 1);
});

test("a failed auto-update on records its error for the Admin page, and keeps an older failure", () => {
  const older = "2026-12-15 03:51:31 UTC The update failed.\n";
  const on = (args: string, body = "") => {
    controlState();
    rmSync(join(dir, "pushed"), { force: true });
    return sh(
      `systemctl() { :; }; install() { :; }; auto_unit_dir=${dir}/units
${body}
main auto-update on ${args}`,
      gateEnv,
      true,
    );
  };
  const failure = () => (pushed().at(-1) as Status).failed;
  const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

  // A bad setting: the message of die is the reason.
  let r = on("--approvers 1 --approval-env staging");
  expect(r.code).toBe(1);
  expect(failure()?.reason).toBe(
    "`auto-update on` failed: the environment staging does not exist in albany-raccoon-collective/holographic-donkey, or GitHub does not answer. Make the environment first; see deploy/README.md.",
  );
  expect(failure()?.at).toMatch(time);
  expect(read("auto-update.failed")).toMatch(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC `auto-update on` failed: the environment staging/,
  );

  // A failed step without die gives its exit status.
  rmSync(join(dir, "auto-update.failed"));
  r = on("--approvers 42", "put_unit() { return 3; }");
  expect(r.code).toBe(3);
  expect(failure()?.reason).toBe(
    "`auto-update on` failed: it stopped with status 3. Look at its output.",
  );

  // An older failure stays, also when on fails after the gate.
  for (const [args, body] of [
    ["--approvers 1 --approval-env staging", ""],
    ["--approvers 42", "put_unit() { return 3; }"],
  ]) {
    writeFileSync(join(dir, "auto-update.failed"), older);
    r = on(args, body);
    expect([args, r.code]).toEqual([args, args.includes("staging") ? 1 : 3]);
    expect(read("auto-update.failed")).toBe(older);
    expect(failure()).toEqual({
      at: "2026-12-15T03:51:31Z",
      reason: "The update failed.",
    });
  }

  // A second machine records nothing.
  rmSync(join(dir, "auto-update.failed"));
  writeFileSync(join(dir, "setup-state"), "set ROLE=host\n");
  rmSync(join(dir, "pushed"), { force: true });
  r = sh("main auto-update on --approvers 42", gateEnv, true);
  expect(r.code).toBe(1);
  expect(read("auto-update.failed")).toBe("");
  expect(read("pushed")).toBe("");
});

test("a successful manual update clears the failure and pushes the status, and a failed one does not", () => {
  const update = (role: string, fail = false) => {
    writeFileSync(join(dir, "setup-state"), `set ROLE=${role}\n`);
    writeFileSync(
      join(dir, "auto-update.failed"),
      "2026-12-15 03:51:31 UTC The update failed.\n",
    );
    rmSync(join(dir, "pushed"), { force: true });
    return sh(
      `ensure_base_vm() { :; }
incus() {
  if [[ $* == *installed-commit* ]]; then echo ${OLD}; fi
  if [[ $* == *install.sh* && -n "${fail ? "1" : ""}" ]]; then return 1; fi
  return 0
}
main update`,
      {},
      true,
    );
  };

  expect(update("control").code).toBe(0);
  expect(read("auto-update.failed")).toBe("");
  expect(pushed()).toEqual([
    expect.objectContaining({ on: false, failed: null }),
  ]);

  // A failed manual update keeps the failure and pushes nothing.
  expect(update("control", true).code).not.toBe(0);
  expect(read("auto-update.failed")).toContain("The update failed.");
  expect(pushed()).toEqual([]);

  // A second machine has no Admin page to tell.
  expect(update("host").code).toBe(0);
  expect(pushed()).toEqual([]);
});

test("the template rebuilds when husk/, the agent runner, the protocol, or bun.lock changed", () => {
  // Runs the real rebuild_template. The in_host stub answers `git diff --quiet`
  // like git: it fails if the changed file is under a path after `--`.
  const rebuilt = (changed: string) => {
    const r = sh(
      `
. ${lib}
in_host() {
  if [[ $1 == git ]]; then
    local a seen=0
    for a in "$@"; do
      if [[ $seen == 1 && ( $CHANGED == "$a" || $CHANGED == "$a"/* ) ]]; then return 1; fi
      if [[ $a == -- ]]; then seen=1; fi
    done
    return 0
  fi
  call "host $*"
}
rebuild_template ${OLD} ${NEW}
`,
      { CHANGED: changed },
    );
    expect(r.code).toBe(0);
    return (
      read("calls") ===
      "host runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh\n"
    );
  };
  expect(rebuilt("husk/build-base.sh")).toBe(true);
  rmSync(join(dir, "calls"), { force: true });
  expect(rebuilt("packages/agent-runner/src/run.ts")).toBe(true);
  rmSync(join(dir, "calls"), { force: true });
  expect(rebuilt("packages/protocol/src/turn.ts")).toBe(true);
  rmSync(join(dir, "calls"), { force: true });
  rmSync(join(dir, "calls"), { force: true });
  expect(rebuilt("bun.lock")).toBe(true);
  rmSync(join(dir, "calls"), { force: true });
  expect(rebuilt("apps/server/src/index.ts")).toBe(false);
});

test("install.sh makes a 0700 deploy/ 0755 with a root owner, and the files keep their modes (#531)", () => {
  // A push of a 0700 copy left /opt/holographic-donkey/deploy 0700.
  const to = join(dir, "base/deploy");
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, "build-husk-base.sh"), "build\n");
  chmodSync(join(to, "build-husk-base.sh"), 0o775);
  writeFileSync(join(to, "server.env.example"), "env\n");
  chmodSync(join(to, "server.env.example"), 0o644);
  chmodSync(to, 0o700);
  // Runs the mode lines at the start of install.sh. The test is not root,
  // so chown only records its arguments.
  const block = readFileSync(join(import.meta.dir, "install.sh"), "utf8").match(
    /^chown root:root "\$base\/deploy"\nchmod 0755 "\$base\/deploy"$/m,
  )?.[0];
  expect(block).toBeDefined();
  const r = sh(
    `chown() { call chown "$@"; }\nbase=${dir}/base\n${block}\necho set`,
  );
  expect(r.out).toBe("set\n");
  expect(r.code).toBe(0);
  expect(readFileSync(join(dir, "calls"), "utf8")).toBe(
    `chown root:root ${to}\n`,
  );
  expect(statSync(to).mode & 0o777).toBe(0o755);
  expect(statSync(join(to, "build-husk-base.sh")).mode & 0o777).toBe(0o775);
  expect(statSync(join(to, "server.env.example")).mode & 0o777).toBe(0o644);
});

test("install.sh and copy_deploy copy the top-level files of deploy/, skip a subfolder, and exit 0", () => {
  const from = join(dir, "src/deploy");
  writeFileSync(join(from, "lib.sh"), "lib\n");
  // Without --preserve=mode, the umask 022 makes the copy 0755.
  writeFileSync(join(from, "install.sh"), "install\n");
  chmodSync(join(from, "install.sh"), 0o775);
  mkdirSync(join(from, "testdata"));
  writeFileSync(join(from, "testdata/key.asc"), "key\n");
  // Runs the copy block at the end of install.sh, with the app checkout in
  // src/ and the installed deploy/ in base/deploy/.
  const block = readFileSync(join(import.meta.dir, "install.sh"), "utf8").match(
    /^if \[\[ -d \$app\/deploy \]\]; then\n[\s\S]*?^fi$/m,
  )?.[0];
  expect(block).toBeDefined();
  mkdirSync(join(dir, "base/deploy"), { recursive: true });
  const steps = {
    "base/deploy": `app=${dir}/src base=${dir}/base\n${block}`,
    deploy: `copy_deploy "$src/deploy"`,
  };
  for (const [to, body] of Object.entries(steps)) {
    writeFileSync(join(dir, to, "hd-setup"), "old\n");
    const r = sh(`umask 022\n${body}\necho copied`);
    expect(r.out).toBe("copied\n");
    expect(r.code).toBe(0);
    expect(readdirSync(join(dir, to)).sort()).toEqual([
      "hd-setup",
      "install.sh",
      "lib.sh",
    ]);
    expect(readFileSync(join(dir, to, "hd-setup"), "utf8")).toBe("new\n");
    expect(statSync(join(dir, to, "install.sh")).mode & 0o777).toBe(0o775);
  }
});
