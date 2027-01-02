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
import {
  AUTO_UPDATE_REPORT_TEXT_MAX,
  HostAutoUpdateReportSchema,
} from "../packages/protocol/src/host-release.ts";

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

// The versioning.ts file of a commit with the host protocol version n.
const proto = (n: string) =>
  `/** The host protocol's version. */\nexport const PROTOCOL_VERSION = ${n};\n\nexport type VersionCheck = { ok: true };\n`;

// Runs `body` in bash after the stubs. Each stub records its call in `calls`,
// and in_ctl records its commands in `ctl`. FAIL_UPDATE and FAIL_HEALTH make
// the update or the health check fail. DUMP_MADE says that the failed update
// made its pre-update dump. OFF_BRANCH puts the head off the branch.
// github_api records each path in `api`. CANDIDATES are the commits after the
// deployed one, newest first. GATE_RUNS are the runs of the approval
// workflow, APPROVALS the review record of each run, and APPROVALS_<id> the
// review record of the run <id>. PROTO_a, PROTO_b, and PROTO_c are the
// versioning.ts files of OLD, NEW, and NEWER; without one, git show fails.
// ENV_JSON and WF_JSON are the environment
// and the workflow that `auto-update on` reads.
//
// With `cli`, the body runs in all of hd-setup instead of only in
// auto-update.sh, with the install state in `dir`. Then the body can call
// `main <arguments>`, and the gate settings come from the install state.
function sh(body: string, env: Record<string, string> = {}, cli = false) {
  const vars = `state_dir=${dir} backups=/var/backups/holographic-donkey deploy=${dir}/deploy
state=${dir}/setup-state`;
  // No real needrestart: its config and its binary are in the test directory.
  // No real /proc either: running_ci_jobs reads ${dir}/proc, which a test
  // fills with fakeProc (#862).
  const noNeedrestart = `needrestart_conf=${dir}/no-needrestart/50.conf needrestart_bin=${dir}/no-needrestart/needrestart proc_root=${dir}/proc ci_drain_file=${dir}/hd-ci-drain`;
  const source = cli
    ? `
. ${hdSetup}
${vars}
${noNeedrestart}
id() { echo 0; }
cmp() { true; }
put_unit() { say "unit $1"; }
`
    : `
${vars}
src=${dir}/src branch=main gh_repo=owner/repo control_address=192.168.1.20
approval_env=chocolate approvers=${APPROVER_ID} approval_workflow=${WF_PATH} approval_workflow_id=\${WF_ID_SET-${WF_ID}}
say() { printf '%s\\n' "$*"; }
step() { say "== $*"; }
change() { say "+ $*"; }
die() { say "die: $*"; exit 1; }
. ${lib}
${noNeedrestart}
`;
  const prelude = `
set -euo pipefail
${source}
call() { printf '%s\\n' "$*" >>"$state_dir/calls"; }
# No test runs the real incus client (#898). A test that needs incus, such as
# the free-space tests with \`pools\`, defines its own incus in its body.
incus() { return 1; }
# hd-setup checks the branch name with git check-ref-format --branch. The
# timer reads the head of the branch with git ls-remote.
git() {
  if [[ $1 == check-ref-format ]]; then printf '%s\\n' "$3"
  elif [[ $* == "-C \${src:-} ls-remote --exit-code origin refs/heads/main" ]]; then printf '%s\\trefs/heads/main\\n' "$HEAD"
  # git show <sha>:<file> gives PROTO_<first letter of the sha>, or fails.
  elif [[ $1 == -C && $3 == show ]]; then
    local v=PROTO_\${4:0:1}
    [[ -n \${!v:-} ]] || return 128
    printf '%s\\n' "\${!v}"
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
# BUILT_COMMIT is the commit that husk-base was built from.
built_template_commit() { printf '%s\\n' "\${BUILT_COMMIT:-}"; }
auto_update_off() { call "off $*"; }
# Records each status that the command pushes into hd-control, one JSON line.
push_status() { jq -c . "$1" >>"$state_dir/pushed"; }
# Records each release that the control plane publishes for its hosts.
push_release() { jq -c . "$1" >>"$state_dir/released"; }
# A second machine (#674). RELEASE is the answer of GET /hosts/release, and
# RELEASE_DOWN makes the route not answer. HOST_DEPLOYED is the commit in
# hd-host. FAIL_HOST_HEALTH fails the health check after the install, and
# FAIL_ROLLBACK fails the rollback.
host_release() {
  printf '%s\n' release >>"$state_dir/route"
  [[ -z \${RELEASE_DOWN:-} ]] || return 22
  if [[ -f $state_dir/release-next ]]; then cat "$state_dir/release-next"; else printf '%s' "\${RELEASE:-}"; fi
}
host_deployed_commit() { printf '%s\n' "\${HOST_DEPLOYED:-$DEPLOYED}"; }
host_healthy() { [[ -z \${FAIL_HOST_HEALTH:-} ]]; }
rollback_host() { call "rollback-host $1"; [[ -z \${FAIL_ROLLBACK:-} ]]; }
# Records each auto-update report that a second machine sends (#704), one
# JSON line. FAIL_REPORT makes the send fail.
host_report() {
  printf '%s\n' "$1" >>"$state_dir/reported"
  [[ -z \${FAIL_REPORT:-} ]] || return 22
}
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

// A clock 60 s after the real one, for a later check, in place of a sleep.
// Each call adds a line to the file "later", so a test can check that the
// script took its time from this clock.
const later = `date() { if [[ $# == 1 && $1 == +%s ]]; then printf 'x\\n' >>"$state_dir/later"; printf '%s\\n' "$(( $(command date +%s) + 60 ))"; else command date "$@"; fi; }`;
// True when the check took its time from the clock of `later`: the stub
// ran, and LAST_CHECK is at least 60 s after the wait start.
const tookLater = (since: string | undefined) =>
  read("later") !== "" && Number(value("LAST_CHECK")) - Number(since) >= 60;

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
      CHECKS: checkRuns([
        ok("check"),
        ok("test-incus"),
        ok("test-incus-container"),
      ]),
    }),
  ).toBe(`${NEW}|`);
  // The container job of incus.yml counts too (#56).
  expect(
    decide({
      RUNS: incusRun,
      CHECKS: checkRuns([ok("check"), ok("test-incus")]),
    }),
  ).toBe(`|${NEW.slice(0, 12)}: the check test-incus-container is pending`);
  expect(
    decide({
      RUNS: incusRun,
      CHECKS: checkRuns([
        ok("check"),
        ok("test-incus"),
        {
          name: "test-incus-container",
          status: "completed",
          conclusion: "failure",
        },
      ]),
    }),
  ).toBe(`|${NEW.slice(0, 12)}: the check test-incus-container is failure`);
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
  sh(
    `${later}
auto_run`,
    { RUNNING: "2" },
  );
  expect(tookLater(since)).toBe(true);
  expect(value("WAIT_SINCE")).toBe(since);
  expect(read("calls")).toBe("");

  // One hour after the wait start, the update runs although turns run.
  sh(`aset WAIT_SINCE $(( $(date +%s) - 3600 )); auto_run`, { RUNNING: "2" });
  expect(read("calls")).toContain(`update ${NEW}`);
  expect(value("WAIT_SINCE")).toBeUndefined();
});

// A fake needrestart that says incus.service uses an old library, and stubs
// that record the restart and the wait for incusd in `calls` (#797).
// FAIL_READY makes the wait fail.
// The config goes to conf.d in the test directory, with the real made,
// put_file, and put_text of hd-setup (the run without the cli has only
// auto-update.sh).
const heldIncus = `needrestart_bin=$state_dir/needrestart
needrestart_conf=$state_dir/conf.d/50-holographic-donkey.conf
mkdir -p "$state_dir/conf.d"
eval "$(sed -n -e '/^made() /p' -e '/^put_file() {/,/^}/p' -e '/^put_text() {/,/^}/p' ${hdSetup})"
printf '#!/bin/sh\\necho "NEEDRESTART-SVC: incus.service"\\n' >"$needrestart_bin"
chmod +x "$needrestart_bin"
systemctl() { call "systemctl $*"; }
# No storage pool on a file (#864): the check of the host free space adds no
# call.
# No CI runner container (#914): the list of each runner project is empty and
# adds no call.
incus() {
  [[ $* != "storage list -f csv -c n" ]] || return 0
  [[ $1 != list ]] || return 0
  call "incus $*"; [[ -z \${FAIL_READY:-} ]]
}
`;

test("a run restarts the held units that use an old library only after the wait for idle, and before the update", () => {
  sh(`${heldIncus}auto_run`, { RUNNING: "2" });
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) and 0 CI job(s) run.",
  );
  expect(read("calls")).toBe("");
  expect(read("conf.d/50-holographic-donkey.conf")).toBe("");

  const r = sh(`${heldIncus}auto_run`);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "Restart incus.service: needrestart says that it uses an old library.",
  );
  expect(read("calls")).toBe(
    `systemctl restart incus.service\nincus admin waitready --timeout=60\nupdate ${NEW}\nrebuild ${OLD} ${NEW}\n`,
  );
  expect(read("conf.d/50-holographic-donkey.conf")).toContain(
    "$nrconf{override_rc}->{qr(^incus\\.service\\z)} = 0;\n",
  );
  expect(read("setup-state")).toContain(
    `file ${dir}/conf.d/50-holographic-donkey.conf\n`,
  );
});

// heldIncus with CI runner containers (#914). `incus list --project <p>`
// prints the names in LIST_BEFORE_<p> before `incus admin waitready`, and the
// names in LIST_AFTER_<p> after it (with - in <p> as _). FAIL_LIST_BEFORE and
// FAIL_LIST_AFTER make the list fail, and FAIL_DELETE names the containers
// whose delete fails. A failed call prints text that no log line may hold.
const runnerIncus = `${heldIncus}
incus() {
  [[ $* != "storage list -f csv -c n" ]] || return 0
  call "incus $*"
  local phase=BEFORE v
  [[ ! -e $state_dir/restarted ]] || phase=AFTER
  case $1 in
  admin) touch "$state_dir/restarted"; [[ -z \${FAIL_READY:-} ]] ;;
  list)
    v=FAIL_LIST_$phase
    if [[ -n \${!v:-} ]]; then echo "stdout-leak TOKEN=env-leak"; echo "stderr-leak" >&2; return 1; fi
    v=LIST_\${phase}_\${3//-/_}
    if [[ -n \${!v:-} ]]; then printf '%s\\n' \${!v}; fi
    ;;
  delete)
    if [[ " \${FAIL_DELETE:-} " == *" \${*: -1} "* ]]; then echo "stdout-leak TOKEN=env-leak"; echo "stderr-leak" >&2; return 1; fi
    ;;
  esac
}
`;
const listCall = (p: string) => `incus list --project ${p} --format csv -c n`;
const deleteCall = (p: string, n: string) =>
  `incus delete -f --project ${p} ${n}`;
const deletedLine = (p: string, n: string) =>
  `Deleted the CI runner container ${n} in the Incus project ${p}: it ran before the restart of incusd.`;
const runners = {
  HD_CI_RUNNER_PROJECTS: "ci-runners other-ci",
  LIST_BEFORE_ci_runners: "ghr1-old ghr2-old ghr3-gone husk-base",
  LIST_AFTER_ci_runners: "ghr1-old ghr2-old ghr1-new husk-base",
  LIST_BEFORE_other_ci: "ghr9-old web",
  LIST_AFTER_other_ci: "ghr9-old web",
};

test("after a restart of incusd, a run deletes only the runner containers that it recorded before the restart and that still exist", () => {
  for (const [name, run] of [
    ["control", () => sh(`${runnerIncus}auto_run`, runners)],
    ["host", () => hostRun(runners, runnerIncus)],
  ] as const) {
    for (const f of ["calls", "auto-update", "restarted"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = run();
    expect([name, r.code]).toEqual([name, 0]);
    const update = name === "host" ? `update ${NEW} hd-host` : `update ${NEW}`;
    expect(read("calls")).toBe(
      [
        listCall("ci-runners"),
        listCall("other-ci"),
        "systemctl restart incus.service",
        "incus admin waitready --timeout=60",
        listCall("ci-runners"),
        listCall("other-ci"),
        deleteCall("ci-runners", "ghr1-old"),
        deleteCall("ci-runners", "ghr2-old"),
        deleteCall("other-ci", "ghr9-old"),
        update,
        `rebuild ${OLD} ${NEW}`,
        "",
      ].join("\n"),
    );
    for (const [p, n] of [
      ["ci-runners", "ghr1-old"],
      ["ci-runners", "ghr2-old"],
      ["other-ci", "ghr9-old"],
    ]) {
      expect(r.out).toContain(deletedLine(p, n));
    }
    expect(r.out).not.toContain("ghr1-new");
    expect(r.out).not.toContain("ghr3-gone");
  }
});

test("a failed list or delete of a runner container writes one log line, holds no incus output, and does not fail the update", () => {
  const cases: [Record<string, string>, string[], string[]][] = [
    [
      { FAIL_DELETE: "ghr1-old ghr9-old" },
      [
        "Warning: cannot delete the CI runner container ghr1-old in the Incus project ci-runners.",
        deletedLine("ci-runners", "ghr2-old"),
        "Warning: cannot delete the CI runner container ghr9-old in the Incus project other-ci.",
      ],
      [
        deleteCall("ci-runners", "ghr1-old"),
        deleteCall("ci-runners", "ghr2-old"),
        deleteCall("other-ci", "ghr9-old"),
      ],
    ],
    [
      { FAIL_LIST_BEFORE: "1" },
      [
        "Warning: cannot list the CI runner containers of the Incus project ci-runners.",
        "Warning: cannot list the CI runner containers of the Incus project other-ci.",
      ],
      [],
    ],
    [
      { FAIL_LIST_AFTER: "1" },
      [
        "Warning: cannot list the CI runner containers of the Incus project ci-runners.",
        "Warning: cannot list the CI runner containers of the Incus project other-ci.",
      ],
      [],
    ],
  ];
  for (const [env, lines, deletes] of cases) {
    for (const f of ["calls", "auto-update", "restarted"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = sh(`${runnerIncus}auto_run 2>&1`, { ...runners, ...env });
    expect([env, r.code]).toEqual([env, 0]);
    for (const line of lines) {
      expect(r.out.split("\n").filter((l) => l === line)).toEqual([line]);
    }
    expect(r.out).not.toContain("leak");
    expect(r.out).not.toContain("Deleted the CI runner container ghr1-old");
    const calls = read("calls");
    expect(
      calls.split("\n").filter((l) => l.startsWith("incus delete")),
    ).toEqual(deletes);
    expect(calls).toContain(`update ${NEW}\n`);
    expect(value("LAST_RESULT")).toBe(
      `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
    );
  }
});

test("a run that does not restart incusd lists and deletes no runner container", () => {
  const noIncus = runnerIncus.replace(
    "NEEDRESTART-SVC: incus.service",
    "NEEDRESTART-SVC: hd-mdns.service",
  );
  for (const [body, env] of [
    // No needrestart.
    [`${runnerIncus}needrestart_bin=$state_dir/none\n`, {}],
    // needrestart lists only an hd-* unit.
    [noIncus, {}],
    // An empty HD_CI_RUNNER_PROJECTS.
    [runnerIncus, { HD_CI_RUNNER_PROJECTS: "" }],
  ] as const) {
    for (const f of ["calls", "auto-update", "restarted"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = sh(`${body}auto_run`, { ...runners, ...env });
    expect(r.code).toBe(0);
    expect(read("calls")).not.toContain("incus list");
    expect(read("calls")).not.toContain("incus delete");
    expect(read("calls")).toContain(`update ${NEW}\n`);
  }
  // incusd restarts but does not answer: the update stops, and deletes
  // nothing.
  rmSync(join(dir, "calls"), { force: true });
  rmSync(join(dir, "restarted"), { force: true });
  expect(
    sh(`${runnerIncus}auto_run`, { ...runners, FAIL_READY: "1" }).code,
  ).toBe(1);
  expect(read("calls")).not.toContain("incus delete");
});

test("a run that restarts incusd for a new library and gets no answer does not update, and the next check tries again", () => {
  const r = sh(`${heldIncus}auto_run`, { FAIL_READY: "1" });
  expect(r.code).toBe(1);
  expect(read("calls")).toBe(
    "systemctl restart incus.service\nincus admin waitready --timeout=60\n",
  );
  expect(value("LAST_RESULT")).toBe(
    "error: incusd does not answer after its restart for a new library. The update did not start. The next check tries again.",
  );
  expect(value("UPDATING")).toBeUndefined();
  expect(read("auto-update.failed")).toBe("");
  expect(read("ctl")).not.toContain("mv");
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

// The timer deploys only a commit with an approval in the review record of a
// valid run. Each test runs the control (a valid run with an approval by a
// listed user ID deploys), then its refused cases, each with one auto_run.
// The cases are in 4 tests, so that each test has its own timeout under load
// (#1102).
const noReview = `no update: no commit after ${OLD.slice(0, 12)} has an approval in the environment chocolate`;
function expectRefused(refused: [string, Record<string, string>][]) {
  expect(runOnce({}).calls).toContain(`update ${NEW}`);
  for (const [name, env] of refused) {
    const r = runOnce(env);
    expect([name, r.code, r.calls]).toEqual([name, 0, ""]);
    expect([name, r.result]).toEqual([name, noReview]);
    // The gate never reads deployments or statuses.
    expect(r.api).not.toMatch(/deployments|statuses/);
  }
}

test("the timer deploys only a commit with an approval: no run, or a run of another workflow, event, branch, or commit, does not count", () => {
  expectRefused([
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
  ]);
});

test("the timer deploys only a commit with an approval: a review record with no approval by a listed user in the environment does not count", () => {
  expectRefused([
    // A deployment object or a commit status with no review: GitHub has
    // them, but the review record is empty, and the check runs pass.
    ["no review", { APPROVALS: "[]" }],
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
  ]);
});

test("the timer deploys only a commit with an approval: a review record that is not in the expected form does not count", () => {
  expectRefused([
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
  ]);
});

test("the timer deploys only a commit with an approval: runs that are not in the expected form do not count, and a gate that is not set refuses", () => {
  expectRefused([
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
  ]);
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
  // The state has 27 calls of the last hour. Five more checks, each with one
  // call, stop at 30 calls. Each check starts about 20 processes, so the
  // test does not make the first 27 calls with 27 checks (#960).
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh(
    `now=$(date +%s); aset API_CALLS "$(for i in $(seq 27); do printf '%s ' "$now"; done)"
for i in $(seq 5); do auto_run; done`,
    { GATE_RUNS: gateRuns([gateRun({ status: "waiting" })]) },
  );
  const api = read("api").trim().split("\n");
  expect(api).toHaveLength(3);
  expect(value("API_CALLS")?.split(" ")).toHaveLength(30);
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
  // The state has the calls of the past hour of a timer that waits for
  // pending checks: 2 calls at each check, 5 minutes apart. The check at
  // T0 - 3600 is out of the window. Then 12 checks run, so the seeded hour
  // goes out of the window, one check at a time. The first check finds the
  // approval: the runs, the review record, and the checks. Each later check
  // reads only the checks. After each check, the window has 26 calls, which
  // is below the budget of 30. This proves the same as 24
  // checks from an empty state, with half of the auto_run calls (#1102).
  const seeded = Array.from({ length: 11 }, (_, j) => T0 - 3300 + 300 * j);
  sh(`aset API_CALLS "${seeded.flatMap((t) => [t, t]).join(" ")}"`);
  const checks = timer(12, { CHECKS: pendingCheck });
  expect(checks.map((c) => c.calls)).toEqual([4, ...Array(11).fill(2)]);
  for (const c of checks) {
    expect(c.result).toBe(
      `no update: ${NEW.slice(0, 12)}: the check check is pending`,
    );
  }
  // The seeded calls left the window, and the 26 calls of the timer stay.
  expect(value("API_CALLS")?.split(" ")).toHaveLength(26);
  // A pending or failed result is not kept, and neither is a passed result
  // of another commit: each check reads the checks again.
  expect(value("CHECKED")).toBeUndefined();
  const failed = checkRuns([
    { name: "check", status: "completed", conclusion: "failure" },
  ]);
  expect(
    timer(2, { CHECKS: failed }, T0 + 12 * 300).map((c) => c.calls),
  ).toEqual([2, 2]);
  expect(value("CHECKED")).toBeUndefined();
  sh(`aset CHECKED ${NEWER}`);
  expect(
    timer(1, { CHECKS: pendingCheck }, T0 + 14 * 300).map((c) => c.calls),
  ).toEqual([2]);
  // The control: on the same clock, a check with 29 calls in the window
  // makes 1 call and stops at the budget. So the checks above stayed below
  // a budget that applies.
  const start = T0 + 15 * 300;
  sh(
    `aset API_CALLS "${Array(29)
      .fill(start - 60)
      .join(" ")}"`,
  );
  const spent = timer(1, { CHECKS: pendingCheck }, start);
  expect(spent).toEqual([
    {
      calls: 1,
      result:
        "no update: the timer used its 30 GitHub API calls of the last hour. A later check goes on.",
    },
  ]);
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

test("the state keeps the last value of a key, and aunset removes each line of the key and the empty lines", () => {
  const file = join(dir, "auto-update");
  // No file: no value, and aset makes the file.
  expect(sh(`aget A; printf '[%s]' "$(aget A)"`).out).toBe("[]");
  expect(sh("aunset A; echo $?").out).toBe("0\n");
  expect(read("auto-update")).toBe("");
  // The last line of a key counts, also an empty value and a last line
  // without a newline. A key is a full name: A is not AB.
  writeFileSync(file, "A=1\nAB=x\n\nA=two words\nE=\nZ=end");
  const get = (k: string) => sh(`printf '[%s]' "$(aget ${k})"`).out;
  expect([get("A"), get("AB"), get("E"), get("Z"), get("B")]).toEqual([
    "[two words]",
    "[x]",
    "[]",
    "[end]",
    "[]",
  ]);
  expect(sh("aget E | wc -l").out.trim()).toBe("1");
  expect(sh("aget B | wc -l").out.trim()).toBe("0");
  sh("aunset A");
  expect(read("auto-update")).toBe("AB=x\nE=\nZ=end\n");
  sh("aset E 'a\nb'; aset AB y");
  expect(read("auto-update")).toBe("Z=end\nE=a b\nAB=y\n");
  // An aunset that changes nothing does not write the file: the mv of a
  // write gives it a new inode.
  const ino = statSync(file).ino;
  sh("aunset B");
  expect(statSync(file).ino).toBe(ino);
  sh("aunset Z");
  expect(statSync(file).ino).not.toBe(ino);
  // A last line without a newline gets one, so aset does not join two keys.
  writeFileSync(file, "Z=end");
  sh("aset B 1");
  expect(read("auto-update")).toBe("Z=end\nB=1\n");
});

test("the timer keeps the newest 50 reviewed runs", () => {
  const old = Array.from({ length: 55 }, (_, i) => `${i + 1}.1`);
  writeFileSync(join(dir, "auto-update"), `REVIEWED=${old.join(" ")} \n`);
  sh("auto_run", { APPROVALS: "[]" });
  expect(value("REVIEWED")).toBe(`${[...old.slice(6), "900.1"].join(" ")} `);
  // With no reviewed run, the value is empty.
  rmSync(join(dir, "auto-update"));
  sh("auto_run", { GATE_RUNS: gateRuns([gateRun({ status: "waiting" })]) });
  expect(value("REVIEWED")).toBe("");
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
auto_unit_dir=${units} auto_off_wait=20
systemctl() {
  call "systemctl $*"
  if [[ $1 == show ]]; then
    local n=$(( $(cat "$state_dir/polls" 2>/dev/null || echo 0) + 1 ))
    echo "$n" >"$state_dir/polls"
    if ((n <= ${active})); then echo activating; else echo inactive; fi
  fi
}
# A fake clock: each sleep moves the time of the wait limit.
sleep() { call "sleep $*"; SECONDS=$((SECONDS + $1)); }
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
  // It polls every 5 s until the 20 s limit on the fake clock. Real seconds
  // that go by in a slow run also count, so they can take polls off.
  const sleeps = hung.calls.filter((c) => c.startsWith("sleep"));
  expect(new Set(sleeps)).toEqual(new Set(["sleep 5"]));
  expect(sleeps.length).toBeGreaterThanOrEqual(1);
  expect(sleeps.length).toBeLessThanOrEqual(4);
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

  // A second machine pushes nothing into hd-control: it sends its report.
  rmSync(join(dir, "reported"), { force: true });
  expect(update("host").code).toBe(0);
  expect(pushed()).toEqual([]);
  expect(reported()).toEqual([
    {
      on: false,
      lastCheck: null,
      lastResult: null,
      failed: null,
      deployedCommit: OLD,
    },
  ]);
  // On the control plane, it sends no report.
  rmSync(join(dir, "reported"), { force: true });
  expect(update("control").code).toBe(0);
  expect(reported()).toEqual([]);
});

test("the template rebuilds when husk/, the agent runner, the protocol, or bun.lock changed", () => {
  // Runs the real rebuild_template. The in_host stub answers `git diff --quiet`
  // like git: it fails if the changed file is under a path after `--`.
  const rebuilt = (changed: string) => {
    const r = sh(
      `
. ${lib}
in_host() {
  if [[ $* == *" --built-commit" ]]; then return 0; fi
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

// The real rebuild_template (#769), with an in_host stub. BUILT is the
// commit that husk-base was built from, or nothing. CHANGED_FROM lists the
// commits from which a path of auto_rebuild_paths changed to the target.
// BUILD_OUT is the output of the build, and BUILD_FAIL makes it fail.
const realRebuild = `
. ${lib}
in_host() {
  if [[ $* == *" --built-commit" ]]; then call "built"; printf '%s\\n' "\${BUILT:-}"; return 0; fi
  if [[ $1 == git && $4 == cat-file ]]; then [[ -z \${UNKNOWN_BUILT:-} ]]; return; fi
  if [[ $1 == git && $4 == diff ]]; then [[ " \${CHANGED_FROM:-} " != *" $6 "* ]]; return; fi
  call "host $*"
  printf '%s\\n' "\${BUILD_OUT-Built husk-base in husks}"
  [[ -z \${BUILD_FAIL:-} ]]
}`;

test("the template rebuilds from the commit that husk-base was built from, not only from the diff of the update", () => {
  const BUILD =
    "host runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh";
  const rebuild = (env: Record<string, string>) => {
    rmSync(join(dir, "calls"), { force: true });
    const r = sh(
      `${realRebuild}
rebuild_template ${OLD} ${NEW}; echo "code $?"`,
      env,
    );
    return { out: r.out, calls: read("calls") };
  };
  // husk-base was built from OLDER, and a path changed after it. The update
  // from OLD to NEW changes no such path, and the template still rebuilds.
  const OLDER = "d".repeat(40);
  let r = rebuild({ BUILT: OLDER, CHANGED_FROM: OLDER });
  expect(r.calls).toBe(`built\n${BUILD}\n`);
  expect(r.out).toContain(`changed since ${OLDER.slice(0, 12)}`);
  // husk-base was built from NEW: no rebuild, although OLD..NEW changed.
  r = rebuild({ BUILT: NEW, CHANGED_FROM: OLD });
  expect(r.calls).toBe("built\n");
  // husk-base was built from OLD: the same as the diff of the update.
  expect(rebuild({ BUILT: OLD }).calls).toBe("built\n");
  expect(rebuild({ BUILT: OLD, CHANGED_FROM: OLD }).calls).toBe(
    `built\n${BUILD}\n`,
  );
  // No commit in husk-base, or one that the checkout does not have: the diff
  // of the update decides.
  expect(rebuild({ CHANGED_FROM: OLD }).calls).toBe(`built\n${BUILD}\n`);
  expect(rebuild({ CHANGED_FROM: OLDER }).calls).toBe("built\n");
  expect(
    rebuild({ BUILT: OLDER, UNKNOWN_BUILT: "1", CHANGED_FROM: OLDER }).calls,
  ).toBe("built\n");
  // A failed build gives its last line as the reason.
  const failed = sh(
    `${realRebuild}
if rebuild_template ${OLD} ${NEW}; then echo passed; else echo "reason: $rebuild_reason"; fi`,
    {
      CHANGED_FROM: OLD,
      BUILD_FAIL: "1",
      BUILD_OUT: "Launching\nThe project husks has 4.0 GiB of free disk\n\n",
    },
  );
  expect(failed.out).toContain(
    "reason: The project husks has 4.0 GiB of free disk\n",
  );
  expect(read("build-husk-base.log")).toContain("Launching");
  const silent = sh(
    `${realRebuild}
if rebuild_template ${OLD} ${NEW}; then echo passed; else echo "reason: $rebuild_reason"; fi`,
    { CHANGED_FROM: OLD, BUILD_FAIL: "1", BUILD_OUT: "" },
  );
  expect(silent.out).toContain(
    "reason: build-husk-base.sh stopped with the status 1\n",
  );
});

test("a failed build under set -e, as in hd-setup update, still writes the build log and fails", () => {
  const r = sh(
    `${realRebuild}
rebuild_template ${OLD} ${NEW}
echo after`,
    { CHANGED_FROM: OLD, BUILD_FAIL: "1", BUILD_OUT: "No disk" },
  );
  expect(r.code).toBe(1);
  expect(r.out).not.toContain("after");
  expect(read("build-husk-base.log")).toBe("No disk\n");
  expect(existsSync(join(dir, "build-husk-base.log.new"))).toBe(false);
});

// A rebuild_template stub that fails while the file rebuild-fails exists, with
// the reason "no disk".
const failingRebuild = `rebuild_template() {
  call "rebuild $1 $2"
  if [[ -f $state_dir/rebuild-fails ]]; then rebuild_reason="no disk"; return 1; fi
}`;
const pending = (n: number) =>
  `husk-base rebuild pending: no disk (try ${n} of 6)`;

test("a failed rebuild after an update keeps auto-update on, waits, and tries again each hour until it passes", () => {
  writeFileSync(join(dir, "rebuild-fails"), "");
  const r = sh(`${failingRebuild}\nauto_run`);
  expect(r.code).toBe(0);
  expect(read("calls")).toBe(`update ${NEW}\nrebuild ${OLD} ${NEW}\n`);
  // No rollback, and auto-update stays on.
  expect(read("calls")).not.toContain("off");
  expect(read("auto-update.failed")).toBe("");
  expect(value("UPDATING")).toBeUndefined();
  expect(value("REBUILD_PENDING")).toBe(NEW);
  expect(value("REBUILD_FROM")).toBe(OLD);
  expect(value("REBUILD_TRIES")).toBe("1");
  expect(value("LAST_RESULT")).toBe(
    `${pending(1)}. updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  );
  // The status JSON and hd-setup status show it.
  const status = JSON.parse(sh("auto_status_json").out);
  expect(status.lastResult).toStartWith(pending(1));
  expect(status.failed).toBeNull();
  const shown = sh("exists() { false; }\nauto_status").out;
  expect(shown).toContain(`${pending(1)}, for the commit ${NEW}`);
  expect(shown).toContain("The next try is after");

  // Within the hour, a run does not try again, and still shows it.
  rmSync(join(dir, "calls"));
  sh(`${failingRebuild}\nauto_run`, { DEPLOYED: NEW });
  expect(read("calls")).toBe("");
  expect(value("REBUILD_TRIES")).toBe("1");
  expect(value("LAST_RESULT")).toBe(
    `${pending(1)}. no update: up to date at ${NEW.slice(0, 12)}`,
  );

  // One hour later, the run tries again before it looks for a new commit,
  // from the commit before the update.
  const hourAgo = `aset REBUILD_AT $(( $(date +%s) - 3600 ))`;
  const again = sh(`${failingRebuild}\n${hourAgo}\nauto_run`, {
    DEPLOYED: NEW,
  });
  expect(again.code).toBe(0);
  expect(read("calls")).toBe(`rebuild ${OLD} ${NEW}\n`);
  expect(value("REBUILD_TRIES")).toBe("2");
  expect(value("LAST_RESULT")).toBe(
    `${pending(2)}. no update: the husk-base rebuild for ${NEW.slice(0, 12)} failed again`,
  );
  // That run does not read the head of the branch.
  expect(read("ctl")).not.toContain("ls-remote");

  // A try that passes clears it, and the run goes on.
  rmSync(join(dir, "rebuild-fails"));
  rmSync(join(dir, "calls"));
  sh(`${failingRebuild}\n${hourAgo}\nauto_run`, { DEPLOYED: NEW });
  expect(read("calls")).toBe(`rebuild ${OLD} ${NEW}\n`);
  for (const key of [
    "REBUILD_PENDING",
    "REBUILD_FROM",
    "REBUILD_TRIES",
    "REBUILD_AT",
    "REBUILD_REASON",
  ]) {
    expect(value(key)).toBeUndefined();
  }
  expect(value("LAST_RESULT")).toBe(
    `no update: up to date at ${NEW.slice(0, 12)}`,
  );
  expect(read("auto-update.failed")).toBe("");
});

test("an update while a rebuild waits tries it from the first commit before the failed rebuild", () => {
  writeFileSync(join(dir, "rebuild-fails"), "");
  sh(`${failingRebuild}\nauto_run`);
  rmSync(join(dir, "calls"));
  // Within the hour, a new commit NEWER updates, and its rebuild compares
  // with OLD, not with NEW.
  sh(`${failingRebuild}\nauto_run`, {
    DEPLOYED: NEW,
    HEAD: NEWER,
    GATE_RUNS: gateRuns([gateRun({ head_sha: NEWER })]),
  });
  expect(read("calls")).toBe(`update ${NEWER}\nrebuild ${OLD} ${NEWER}\n`);
  expect(value("REBUILD_PENDING")).toBe(NEWER);
  expect(value("REBUILD_FROM")).toBe(OLD);
  // The tries are for each commit: the try at the update to NEWER is try 1.
  expect(value("REBUILD_TRIES")).toBe("1");
  expect(value("LAST_RESULT")).toStartWith(pending(1));
});

test("a rebuild by hand that works clears the wait at the next check, before the hour", () => {
  writeFileSync(join(dir, "rebuild-fails"), "");
  sh(`${failingRebuild}\nauto_run`);
  expect(value("REBUILD_PENDING")).toBe(NEW);
  // hd-setup status already says that husk-base has the commit.
  const shown = sh("exists() { false; }\nauto_status", {
    BUILT_COMMIT: NEW,
  }).out;
  expect(shown).toContain(
    `husk-base was built from ${NEW}, for example by hand.`,
  );
  expect(shown).not.toContain("The next try is after");
  // Within the hour, the next check clears it without a try.
  rmSync(join(dir, "calls"));
  sh(`${failingRebuild}\nauto_run`, { DEPLOYED: NEW, BUILT_COMMIT: NEW });
  expect(read("calls")).toBe("");
  expect(value("REBUILD_PENDING")).toBeUndefined();
  expect(value("REBUILD_FROM")).toBeUndefined();
  expect(value("LAST_RESULT")).toBe(
    `no update: up to date at ${NEW.slice(0, 12)}`,
  );
  // A husk-base from another commit does not clear it.
  sh(`${failingRebuild}\nauto_run`);
  sh(`${failingRebuild}\nauto_run`, { DEPLOYED: NEW, BUILT_COMMIT: OLD });
  expect(value("REBUILD_PENDING")).toBe(NEW);
});

test("after 6 failed tries of a rebuild, the run turns auto-update off and writes the failure", () => {
  writeFileSync(join(dir, "rebuild-fails"), "");
  sh(`${failingRebuild}\nauto_run`);
  const hourAgo = `aset REBUILD_AT $(( $(date +%s) - 3600 ))`;
  for (let n = 2; n <= 5; n++) {
    sh(`${failingRebuild}\n${hourAgo}\nauto_run`, { DEPLOYED: NEW });
    expect(value("REBUILD_TRIES")).toBe(String(n));
    expect(read("calls")).not.toContain("off");
  }
  const r = sh(`${failingRebuild}\n${hourAgo}\nauto_run`, { DEPLOYED: NEW });
  expect(r.code).toBe(1);
  expect(read("calls")).toContain("off keep");
  const failed = read("auto-update.failed");
  expect(failed).toContain(
    `The update to ${NEW.slice(0, 12)} worked, but the rebuild of husk-base failed 6 times. The last reason: no disk.`,
  );
  expect(value("LAST_RESULT")).toStartWith("failed: ");
  expect(value("LAST_RESULT")).toEndWith("Auto-update is off.");
  expect(value("REBUILD_PENDING")).toBeUndefined();
  // The commit before the update stays, so a later update still rebuilds.
  expect(value("REBUILD_FROM")).toBe(OLD);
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

// --- The release of the control plane, and a second machine (#674) --------

const released = () =>
  read("released")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test("the control plane publishes its release only after the services check passed, and a failed update or its rollback publishes none", () => {
  // install.sh writes installed-commit, so deployed_commit then reads NEW.
  const body = `update_containers() { call "update $1"; DEPLOYED=$1; [[ -z \${FAIL_UPDATE:-} ]]; }
services_healthy() { call health; [[ -z \${FAIL_HEALTH:-} ]]; }
push_release() { call publish; jq -c . "$1" >>"$state_dir/released"; }
auto_run`;
  const r = sh(body);
  expect(r.code).toBe(0);
  expect(read("calls")).toBe(
    `update ${NEW}\nhealth\npublish\nrebuild ${OLD} ${NEW}\n`,
  );
  expect(released()).toEqual([
    {
      commit: NEW,
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    },
  ]);

  for (const fail of ["FAIL_UPDATE", "FAIL_HEALTH"]) {
    for (const f of ["calls", "released", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    expect(sh(body, { [fail]: "1" }).code).toBe(1);
    expect(read("calls")).toContain(`rollback ${OLD}`);
    expect(read("calls")).not.toContain("publish");
    expect(released()).toEqual([]);
  }
});

test("publish_release writes the installed commit of hd-control, and only a commit ID", () => {
  const ok = sh("publish_release");
  expect(ok.code).toBe(0);
  expect(released()).toEqual([{ commit: OLD, at: expect.any(String) }]);
  for (const bad of ["abc", "", `${OLD}\n${NEW}`, OLD.toUpperCase()]) {
    rmSync(join(dir, "released"), { force: true });
    const r = sh("publish_release", { DEPLOYED: bad });
    expect(r.code).toBe(0);
    expect(r.out).toContain("cannot read the installed commit in hd-control");
    expect(released()).toEqual([]);
  }
  // A failed push warns and does not fail the caller.
  const failed = sh("push_release() { false; }; publish_release");
  expect(failed.code).toBe(0);
  expect(failed.out).toContain(
    "cannot write the release to /etc/holographic-donkey/release.json",
  );
});

const release = (
  r: { commit?: unknown; runningTurns?: unknown; registration?: unknown } = {},
) =>
  JSON.stringify({
    commit: NEW,
    runningTurns: 0,
    registration: "accepted",
    ...r,
  });
// The order of the commits on the branch: OLD, then NEW, then NEWER.
const order = `commit_is_newer() {
  local o=" ${OLD} ${NEW} ${NEWER} " a b
  a=\${o%% $1 *} b=\${o%% $2 *}
  ((\${#a} <= \${#b}))
}
update_containers() { call "update $1 \${*:3}"; [[ -z \${FAIL_UPDATE:-} ]]; }`;
const hostRun = (env: Record<string, string> = {}, body = "") =>
  sh(`${order}\n${body}\nauto_run_host`, { RELEASE: release(), ...env });

test("on a second machine, a check installs the control plane's commit in hd-host only, and never publishes a release", () => {
  const r = hostRun();
  expect(r.code).toBe(0);
  expect(read("calls")).toBe(`update ${NEW} hd-host\nrebuild ${OLD} ${NEW}\n`);
  expect(value("LAST_RESULT")).toBe(
    `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  );
  expect(value("SEEN_COMMIT")).toBe(NEW);
  expect(value("SEEN_REGISTRATION")).toBe("accepted");
  expect(value("UPDATING")).toBeUndefined();
  expect(read("deploy/hd-setup")).toBe("new\n");
  expect(released()).toEqual([]);
  // It never reads the head of the branch: it follows the control plane.
  expect(read("ctl")).toBe("");
});

test("on a second machine, a check restarts the held units that use an old library before it installs, and does not install if incusd does not answer", () => {
  expect(hostRun({}, heldIncus).code).toBe(0);
  expect(read("calls")).toBe(
    `systemctl restart incus.service\nincus admin waitready --timeout=60\nupdate ${NEW} hd-host\nrebuild ${OLD} ${NEW}\n`,
  );
  expect(read("conf.d/50-holographic-donkey.conf")).toContain(
    "$nrconf{override_rc}->{qr(^incus\\.service\\z)} = 0;\n",
  );
  expect(read("setup-state")).toContain(
    `file ${dir}/conf.d/50-holographic-donkey.conf\n`,
  );
  rmSync(join(dir, "calls"));
  expect(hostRun({ FAIL_READY: "1" }, heldIncus).code).toBe(1);
  expect(read("calls")).toBe(
    "systemctl restart incus.service\nincus admin waitready --timeout=60\n",
  );
  expect(value("UPDATING")).toBeUndefined();
});

test("on a second machine, a commit that is null, deployed, not on the branch, older, or without an approval does not update, and the check says why", () => {
  const cases: [Record<string, string>, string][] = [
    [
      { RELEASE: release({ commit: null }) },
      "no update: the control plane publishes no release",
    ],
    [
      { HOST_DEPLOYED: NEW },
      `no update: up to date at ${NEW.slice(0, 12)}, the commit of the control plane`,
    ],
    [
      { OFF_BRANCH: "1" },
      `no update: ${NEW.slice(0, 12)} is not on origin/main`,
    ],
    [
      { HOST_DEPLOYED: NEWER },
      `no update: ${NEW.slice(0, 12)} is not newer than the deployed commit ${NEWER.slice(0, 12)}`,
    ],
    [
      { APPROVALS: JSON.stringify([]) },
      `no update: ${NEW.slice(0, 12)} has no approval in chocolate`,
    ],
    [
      {
        APPROVALS: JSON.stringify([]),
        GATE_RUNS: gateRuns([gateRun({ id: 905, status: "waiting" })]),
      },
      `no update: ${NEW.slice(0, 12)} has no approval in chocolate. ${NEW.slice(0, 12)} waits for approval: https://github.com/owner/repo/actions/runs/905`,
    ],
    // A person approved NEW, but the control plane runs NEWER.
    [
      {
        RELEASE: release({ commit: NEWER }),
        CANDIDATES: `${NEWER} ${NEW}`,
      },
      `no update: ${NEWER.slice(0, 12)} has no approval in chocolate`,
    ],
  ];
  for (const [env, result] of cases) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = hostRun(env);
    expect([env, r.code]).toEqual([env, 0]);
    expect([env, value("LAST_RESULT")]).toEqual([env, result]);
    expect([env, read("calls")]).toEqual([env, ""]);
  }

  // An approval of NEWER also approves NEW, the commit before it.
  rmSync(join(dir, "auto-update"), { force: true });
  hostRun({
    CANDIDATES: `${NEWER} ${NEW}`,
    GATE_RUNS: gateRuns([gateRun({ id: 906, head_sha: NEWER })]),
  });
  expect(read("calls")).toContain(`update ${NEW} hd-host`);
});

test("on a second machine, a bad answer of the route is an error result and no update", () => {
  const bad: Record<string, string>[] = [
    { RELEASE_DOWN: "1" },
    { RELEASE: "not json" },
    { RELEASE: "" },
    { RELEASE: "[]" },
    { RELEASE: `${release()} ${release()}` },
    { RELEASE: release({ commit: "abc123" }) },
    { RELEASE: release({ commit: NEW.toUpperCase() }) },
    { RELEASE: release({ commit: `${NEW} x` }) },
    { RELEASE: release({ commit: 7 }) },
    { RELEASE: release({ runningTurns: -1 }) },
    { RELEASE: release({ runningTurns: "2" }) },
    { RELEASE: release({ runningTurns: 1.5 }) },
    { RELEASE: release({ runningTurns: null }) },
    { RELEASE: release({ registration: "yes" }) },
    { RELEASE: release({ registration: "accepted extra" }) },
    { RELEASE: release({ registration: 1 }) },
    { RELEASE: JSON.stringify({ commit: NEW, runningTurns: 0 }) },
  ];
  for (const env of bad) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = hostRun(env);
    expect([env, r.code]).toEqual([env, 1]);
    expect([env, value("LAST_RESULT")?.slice(0, 6)]).toEqual([env, "error:"]);
    expect([env, read("calls")]).toEqual([env, ""]);
  }
  // A good answer with more fields is accepted: the shape only grows.
  rmSync(join(dir, "auto-update"), { force: true });
  expect(
    hostRun({
      RELEASE: JSON.stringify({ ...JSON.parse(release()), later: 1 }),
    }).code,
  ).toBe(0);
});

test("on a second machine, a check waits while turns run on the host, forces after 1 hour, and a new target starts a new wait", () => {
  const busy = { RELEASE: release({ runningTurns: 2 }) };
  expect(hostRun(busy).code).toBe(0);
  const since = value("WAIT_SINCE");
  expect(since).toMatch(/^\d+$/);
  expect(value("WAIT_TARGET")).toBe(NEW);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) run on this host.",
  );
  expect(read("calls")).toBe("");

  // A later check keeps the wait start.
  hostRun(busy, later);
  expect(tookLater(since)).toBe(true);
  expect(value("WAIT_SINCE")).toBe(since);
  expect(read("calls")).toBe("");

  // A new target starts a new wait, also after an hour of the old one.
  const newer = {
    RELEASE: release({ commit: NEWER, runningTurns: 2 }),
    CANDIDATES: `${NEWER} ${NEW}`,
    GATE_RUNS: gateRuns([gateRun({ id: 907, head_sha: NEWER })]),
  };
  hostRun(newer, "aset WAIT_SINCE $(( $(date +%s) - 4000 ))");
  expect(read("calls")).toBe("");
  expect(value("WAIT_TARGET")).toBe(NEWER);
  expect(Number(value("WAIT_SINCE"))).toBeGreaterThan(Date.now() / 1000 - 60);

  // One hour after the wait start of this target, it updates.
  hostRun(newer, "aset WAIT_SINCE $(( $(date +%s) - 3600 ))");
  expect(read("calls")).toContain(`update ${NEWER} hd-host`);
  expect(value("WAIT_SINCE")).toBeUndefined();
  expect(value("WAIT_TARGET")).toBeUndefined();
});

test("on a second machine that the control plane refuses for its protocol, a check does not wait for idle", () => {
  const r = hostRun({
    RELEASE: release({ runningTurns: 3, registration: "refused-protocol" }),
  });
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    `The control plane refuses the host agent of ${OLD.slice(0, 12)}.`,
  );
  expect(r.out).toContain("The update does not wait for idle.");
  expect(read("calls")).toContain(`update ${NEW} hd-host`);
  expect(value("WAIT_SINCE")).toBeUndefined();
});

test("on a second machine, a failed install or health check rolls back hd-host, writes the failure, and turns auto-update off", () => {
  const refused = `The control plane refuses the host agent of ${OLD.slice(0, 12)}. This host takes no work until a person installs a working commit: sudo deploy/hd-setup update.`;
  const cases: {
    env: Record<string, string>;
    body?: string;
    why: string;
    outcome: string;
    refused: boolean;
  }[] = [
    {
      env: { FAIL_UPDATE: "1" },
      why: `the install of ${NEW.slice(0, 12)} failed`,
      outcome: `It runs ${OLD.slice(0, 12)} again.`,
      refused: false,
    },
    {
      env: { FAIL_HOST_HEALTH: "1" },
      why: "the host agent did not run, or the control plane did not accept its connection, after the restart",
      outcome: `It runs ${OLD.slice(0, 12)} again.`,
      refused: false,
    },
    {
      env: { FAIL_HOST_HEALTH: "1", FAIL_ROLLBACK: "1" },
      why: "the host agent did not run",
      outcome: `The rollback to ${OLD.slice(0, 12)} failed too.`,
      refused: false,
    },
    // Refused before the update.
    {
      env: {
        FAIL_HOST_HEALTH: "1",
        RELEASE: release({ registration: "refused-protocol" }),
      },
      why: "the host agent did not run",
      outcome: `It runs ${OLD.slice(0, 12)} again.`,
      refused: true,
    },
    // Refused after the rollback.
    {
      env: { FAIL_HOST_HEALTH: "1" },
      body: `rollback_host() { call "rollback-host $1"; printf '%s' '${release({ registration: "refused-protocol" })}' >"$state_dir/release-next"; }`,
      why: "the host agent did not run",
      outcome: `It runs ${OLD.slice(0, 12)} again.`,
      refused: true,
    },
  ];
  for (const c of cases) {
    for (const f of [
      "calls",
      "auto-update",
      "release-next",
      "deploy/hd-setup",
    ]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = hostRun(c.env, c.body);
    expect(r.code).toBe(1);
    const calls = read("calls").split("\n");
    expect(calls).toContain(`rollback-host ${OLD}`);
    expect(calls).toContain("off keep");
    expect(calls.some((l) => l.startsWith("rebuild"))).toBe(false);
    const failed = read("auto-update.failed");
    expect(failed).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC /);
    expect(failed).toContain(
      `The update of hd-host from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)} failed: ${c.why}`,
    );
    expect(failed).toContain(c.outcome);
    expect([c.env, failed.includes(refused)]).toEqual([c.env, c.refused]);
    expect(value("LAST_RESULT")).toEndWith("Auto-update is off.");
    expect(value("UPDATING")).toBeUndefined();
    expect(read("deploy/hd-setup")).toBe("");
    expect(released()).toEqual([]);
  }
});

test("on a second machine, a failed rebuild after an update keeps auto-update on and waits", () => {
  writeFileSync(join(dir, "rebuild-fails"), "");
  const r = hostRun({}, failingRebuild);
  expect(r.code).toBe(0);
  expect(read("calls")).toBe(`update ${NEW} hd-host\nrebuild ${OLD} ${NEW}\n`);
  expect(read("auto-update.failed")).toBe("");
  expect(value("REBUILD_PENDING")).toBe(NEW);
  expect(value("LAST_RESULT")).toBe(
    `${pending(1)}. updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  );
  // One hour later, the next check tries again before it reads the release.
  rmSync(join(dir, "calls"));
  rmSync(join(dir, "route"), { force: true });
  hostRun(
    { HOST_DEPLOYED: NEW },
    `${failingRebuild}\naset REBUILD_AT $(( $(date +%s) - 3600 ))`,
  );
  expect(read("calls")).toBe(`rebuild ${OLD} ${NEW}\n`);
  expect(read("route")).toBe("");
  expect(value("REBUILD_TRIES")).toBe("2");
});

test("on a second machine, a check after an update that stopped in the middle turns auto-update off", () => {
  hostRun({}, "update_containers() { exit 9; }");
  rmSync(join(dir, "calls"), { force: true });
  const r = hostRun();
  expect(r.code).toBe(1);
  expect(read("calls")).toBe("off keep\n");
  expect(read("auto-update.failed")).toContain(
    `An update stopped before it ended, for example because of a reboot: hd-host from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}.`,
  );
});

test("the host token goes to curl on stdin, never in an argument, the journal, or the status", () => {
  const TOKEN = "hdh_test-token-not-real";
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "host-token"), `${TOKEN}\n`);
  // A fake curl: it records its arguments and its stdin, and answers.
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
printf '%s\\n' "$@" >"${dir}/curl-args"
cat >"${dir}/curl-stdin"
printf '%s' '${release()}'
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  const r = sh(
    `# Only the real host_curl and host_release, so every other stub stays.
eval "$(sed -n '/^host_curl() {/,/^}/p;/^host_release() {/,/^}/p' ${lib})"
${order}
host_token_file=${dir}/host-token host_ca_file=${dir}/ca.crt
# in_host runs the command here, and records its arguments as incus would get them.
in_host() { printf '%s\\n' "$*" >>"$state_dir/in-host"; PATH=${bin}:$PATH "$@"; }
auto_run_host
auto_unit_dir=${dir}/units
auto_status host`,
    { RELEASE: "" },
  );
  expect(r.code).toBe(0);
  expect(read("calls")).toContain(`update ${NEW} hd-host`);
  expect(read("curl-stdin")).toBe(`Authorization: Bearer ${TOKEN}\n`);
  const args = read("curl-args").split("\n");
  expect(args).toEqual(
    expect.arrayContaining([
      "--max-time",
      "30",
      "--cacert",
      `${dir}/ca.crt`,
      "-H",
      "@-",
      "https://hd-control.internal:8443/hosts/release",
    ]),
  );
  for (const text of [
    read("curl-args"),
    read("in-host"),
    r.out,
    read("auto-update"),
  ]) {
    expect(text).not.toContain(TOKEN);
  }
});

test("auto-update on a second machine checks the route once before any change, and stops if it does not answer", () => {
  const state = `set ROLE=host\nset CONTROL_ADDRESS=192.168.1.20\nset APPROVERS=${APPROVER_ID}\n`;
  const on = (
    env: Record<string, string>,
    host = "exists() { true; }; in_host() { [[ $1 == test ]]; }",
  ) => {
    writeFileSync(join(dir, "setup-state"), state);
    rmSync(join(dir, "route"), { force: true });
    return sh(
      `${host}
systemctl() { :; }; install() { :; }; main auto-update on --approvers 42`,
      { ...gateEnv, RELEASE: release(), ...env },
      true,
    );
  };
  const down = on({ RELEASE_DOWN: "1" });
  expect(down.code).toBe(1);
  expect(down.out).toContain(
    "the control plane at 192.168.1.20 does not serve /hosts/release, or its answer is not in the expected form. Update the control plane first.",
  );
  expect(read("route")).toBe("release\n");
  expect(setting("APPROVERS")).toBe(String(APPROVER_ID));
  expect(setting("APPROVAL_WORKFLOW_ID")).toBeUndefined();
  expect(down.out).not.toContain("unit hd-auto-update.timer");

  expect(on({ RELEASE: "{}" }).code).toBe(1);

  const up = on({});
  expect(up.code).toBe(0);
  expect(read("route")).toBe("release\n");
  expect(up.out).toContain("unit hd-auto-update.timer");
  expect(up.out).toContain(
    "Auto-update is on. It follows the control plane at 192.168.1.20",
  );
  expect(setting("APPROVERS")).toBe("42");
  expect(setting("APPROVAL_WORKFLOW_ID")).toBe(String(WF_ID));

  // Without hd-host, its token, or the control plane's address, on stops.
  expect(on({}, "exists() { false; }").out).toContain("hd-host does not exist");
  expect(on({}, "exists() { true; }; in_host() { false; }").out).toContain(
    "hd-host has no host token",
  );
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=host\nset APPROVERS=${APPROVER_ID}\n`,
  );
  const noAddress = sh(
    "exists() { true; }; in_host() { true; }; main auto-update on --approvers 42",
    { ...gateEnv, RELEASE: release() },
    true,
  );
  expect(noAddress.code).toBe(1);
  expect(noAddress.out).toContain("no CONTROL_ADDRESS");
});

test("the timer on a second machine runs the host check, with a budget of 10 GitHub API calls each hour", () => {
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=host\nset CONTROL_ADDRESS=192.168.1.20\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`,
  );
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(
    join(dir, "auto-update"),
    `API_CALLS=${Array.from({ length: 10 }, (_, i) => now - i).join(" ")}\n`,
  );
  const r = sh(`${order}\nmain auto-update run`, { RELEASE: release() }, true);
  expect(r.code).toBe(0);
  expect(read("route")).toBe("release\n");
  expect(value("LAST_RESULT")).toBe(
    "no update: the timer used its 10 GitHub API calls of the last hour. A later check goes on.",
  );
  expect(read("api")).toBe("");
  // On the control plane, 10 calls leave room.
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`,
  );
  rmSync(join(dir, "route"), { force: true });
  sh(`${order}\nmain auto-update run`, {}, true);
  expect(read("route")).toBe("");
  expect(read("api")).not.toBe("");
});

test("status on a second machine shows the control plane, the deployed commit in hd-host, the last answer, and the failure", () => {
  mkdirSync(join(dir, "units"));
  writeFileSync(join(dir, "units/hd-auto-update.timer"), "");
  writeFileSync(
    join(dir, "auto-update.failed"),
    "2026-12-23 03:51:31 UTC The update of hd-host failed.\n",
  );
  const out = sh(`auto_unit_dir=${dir}/units
exists() { true; }
aset SEEN_COMMIT ${NEW}
aset SEEN_REGISTRATION refused-protocol
aset APPROVED ${NEW}
aset LAST_CHECK 1766460000
aset LAST_RESULT 'failed: it broke'
aset WAIT_SINCE 1766460000
auto_status host`).out;
  expect(out).toContain("on: follows the control plane at 192.168.1.20");
  expect(out).toContain(`deployed commit in hd-host: ${OLD}`);
  expect(out).toContain(
    `last answer of the control plane: commit ${NEW}, registration refused-protocol`,
  );
  expect(out).toContain(
    "approval gate: environment chocolate, approver IDs 509475",
  );
  expect(out).toContain(`newest approved commit: ${NEW}`);
  expect(out).toContain("last check: 2025-12-23");
  expect(out).toContain("last result: failed: it broke");
  expect(out).toContain("waiting for idle since");
  expect(out).toContain(
    "FAILED: 2026-12-23 03:51:31 UTC The update of hd-host failed.",
  );
  expect(out).toContain(
    "Fix the cause, then turn it on again: sudo deploy/hd-setup auto-update on",
  );
  expect(out).not.toContain("follows main");
});

test("the health check on a second machine needs an active host agent and an accepted connection, still 10 seconds later; the rollback needs only an active agent", () => {
  // The real host_healthy and rollback_host. wait_for tries 3 times here,
  // and sleep 10 flips the state to AFTER, as a crash loop would.
  const run = (fn: string, env: Record<string, string>) =>
    sh(
      `eval "$(sed -n '/^host_healthy() {/,/^}/p;/^rollback_host() {/,/^}/p;/^host_accepted() {/,/^}/p' ${lib})"
wait_for() { local n=$1; shift; for _ in 1 2 3; do "$@" >/dev/null 2>&1 && return 0; done; return 1; }
sleep() { if [[ $1 == 10 ]]; then touch "$state_dir/slept"; fi; }
# $1 before the sleep, $2 after it.
now() { if [[ -f $state_dir/slept ]]; then printf '%s' "\${2:-$1}"; else printf '%s' "$1"; fi; }
in_host() {
  if [[ $* == "systemctl is-active --quiet hd-host-agent" ]]; then [[ $(now "$ACTIVE" "\${ACTIVE_AFTER:-}") == 1 ]]; fi
}
host_release() { printf '{"commit":null,"runningTurns":0,"registration":"%s"}' "$(now "$REG" "\${REG_AFTER:-}")"; }
incus() { call "incus $*"; }
${fn} >/dev/null && echo ok || echo failed`,
      env,
    ).out.trim();
  const ok = { ACTIVE: "1", REG: "accepted" };
  expect(run("host_healthy", ok)).toBe("ok");
  expect(run("host_healthy", { ...ok, ACTIVE: "0" })).toBe("failed");
  expect(run("host_healthy", { ...ok, REG: "none" })).toBe("failed");
  expect(run("host_healthy", { ...ok, REG: "refused-protocol" })).toBe(
    "failed",
  );
  // Both must still be true 10 seconds later.
  for (const after of [{ ACTIVE_AFTER: "0" }, { REG_AFTER: "none" }]) {
    rmSync(join(dir, "slept"), { force: true });
    expect([after, run("host_healthy", { ...ok, ...after })]).toEqual([
      after,
      "failed",
    ]);
  }
  // A connection that is accepted only after the wait does not count.
  rmSync(join(dir, "slept"), { force: true });
  expect(
    run("host_healthy", { ...ok, REG: "none", REG_AFTER: "accepted" }),
  ).toBe("failed");
  rmSync(join(dir, "slept"), { force: true });

  // The old host agent can be refused: the rollback needs only an active agent.
  expect(
    run(`rollback_host ${OLD}`, { ACTIVE: "1", REG: "refused-protocol" }),
  ).toBe("ok");
  expect(read("calls")).toContain(
    `incus exec --project hd hd-host -- env HD_BRANCH=main HD_ROLLBACK=1 /opt/holographic-donkey/deploy/install.sh host ${OLD}`,
  );
  expect(read("calls")).not.toContain("hd-control");
  expect(read("calls")).not.toContain("HD_RESTORE_DUMP");
  rmSync(join(dir, "slept"), { force: true });
  expect(run(`rollback_host ${OLD}`, { ACTIVE: "0", REG: "accepted" })).toBe(
    "failed",
  );
});

// A storage pool on a sparse file (#864), and a pool on a block device. The
// stub of df gives the host file system of the file $HOST_FREE_GIB GiB free.
const pools = `
mkdir -p "$state_dir/disks"; : >"$state_dir/disks/incus-pool.img"
incus() {
  case "$*" in
  "storage list -f csv -c n") printf '%s\\n' incus-pool block ;;
  "storage get incus-pool source") echo "$state_dir/disks/incus-pool.img" ;;
  "storage get block source") echo /dev/sdb ;;
  *) call "incus $*" ;;
  esac
}
df() {
  [[ $* == "--output=avail -B1 -- $state_dir/disks" ]] || return 1
  printf '      Avail\\n%s\\n' "$((HOST_FREE_GIB * 1073741824))"
}
`;
const lowFree = (gib: number, limit: number) =>
  `Warning: the host file system of ${dir}/disks, which holds the storage pool incus-pool, has only ${gib.toFixed(1)} GiB free, less than ${limit} GiB.`;

test.each([
  ["the control plane", "auto_run", `update ${NEW}\n`],
  ["a second machine", `${order}\nauto_run_host`, `update ${NEW} hd-host\n`],
])(
  "on %s, a check writes one journal line when the host free space under a pool on a file is below 50 GiB, and still updates",
  (_, run, update) => {
    const low = sh(`${pools}\n${run}`, {
      HOST_FREE_GIB: "49",
      RELEASE: release(),
    });
    expect(low.code).toBe(0);
    expect(low.out.split(lowFree(49, 50)).length).toBe(2);
    expect(low.out).not.toContain("pool block");
    expect(read("calls")).toStartWith(update);
    // The update result stays the last result.
    expect(value("LAST_RESULT")).toBe(
      `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
    );

    rmSync(join(dir, "auto-update"));
    rmSync(join(dir, "calls"));
    const ok = sh(`${pools}\n${run}`, {
      HOST_FREE_GIB: "50",
      RELEASE: release(),
    });
    expect(ok.code).toBe(0);
    expect(ok.out).not.toContain("host file system");
    expect(read("calls")).toStartWith(update);
  },
);

test("HD_HOST_FREE_WARN_GIB sets the limit of the journal line", () => {
  const run = (free: string, limit: string) =>
    sh(`${pools}\nhost_free_check`, {
      HOST_FREE_GIB: free,
      HD_HOST_FREE_WARN_GIB: limit,
    });
  expect(run("99", "100").out).toBe(
    `${lowFree(99, 100)} If it fills, writes into the pool fail. See "Host free space" in deploy/README.md.\n`,
  );
  expect(run("100", "100").out).toBe("");
  expect(run("9", "10").out).toContain(lowFree(9, 10));
  expect(run("10", "10").out).toBe("");
  // A value that is not a number does not stop the check: it uses 50.
  const bad = run("49", "lots");
  expect(bad.code).toBe(0);
  expect(bad.out).toContain(
    "Warning: HD_HOST_FREE_WARN_GIB=lots is not a whole number of GiB with at most 6 digits. The check uses 50.",
  );
  expect(bad.out).toContain(lowFree(49, 50));
  // 08 is 8 in decimal. Bash arithmetic would read it as a bad octal number.
  const eight = run("7", "08");
  expect(eight.code).toBe(0);
  expect(eight.out).toContain(lowFree(7, 8));
  expect(eight.out).not.toContain("is not a whole number");
  expect(run("8", "08").out).toBe("");
  // 6 digits is the largest limit.
  expect(run("999998", "999999").out).toContain(lowFree(999998, 999999));
  // More than 6 digits could overflow the limit in bytes: it uses 50.
  for (const big of ["1000000", "99999999999999999999"]) {
    const r = run("49", big);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `Warning: HD_HOST_FREE_WARN_GIB=${big} is not a whole number of GiB with at most 6 digits. The check uses 50.`,
    );
    expect(r.out).toContain(lowFree(49, 50));
  }
  expect(run("50", "1000000").out).not.toContain("host file system");
});

test("protocol_version reads the one PROTOCOL_VERSION line of a commit, and fails on any other file", () => {
  const version = (file: string | undefined) =>
    sh(`protocol_version ${OLD}`, file === undefined ? {} : { PROTO_a: file });
  expect(version(proto("19"))).toEqual({ code: 0, out: "19\n" });
  // The real file of this commit.
  const real = readFileSync(
    join(import.meta.dir, "../packages/protocol/src/versioning.ts"),
    "utf8",
  );
  expect(version(real).out).toMatch(/^\d+\n$/);
  for (const bad of [
    undefined,
    "",
    proto("x"),
    proto("19 "),
    proto("1.5"),
    `${proto("19")}${proto("20")}`,
    "const PROTOCOL_VERSION = 19;\n",
  ]) {
    expect([bad, version(bad).code]).toEqual([bad, 1]);
  }
});

test("an update that keeps the host protocol version does not wait for running turns", () => {
  const same = { RUNNING: "2", PROTO_a: proto("19"), PROTO_b: proto("19") };
  // An older wait for the same update ends.
  const r = sh(`aset WAIT_SINCE $(date +%s); auto_run`, same);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "No wait: the update keeps host protocol version 19.",
  );
  expect(read("calls")).toBe(`update ${NEW}\nrebuild ${OLD} ${NEW}\n`);
  expect(value("LAST_RESULT")).toBe(
    `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  );
  expect(value("WAIT_SINCE")).toBeUndefined();
});

test("an update waits for running turns as before if the protocol version changes, cannot be read, or HD_AUTO_RIDE_THROUGH is 0", () => {
  const cases: [Record<string, string>, string][] = [
    [
      { PROTO_a: proto("19"), PROTO_b: proto("20") },
      "The update changes the host protocol version from 19 to 20. It waits for idle.",
    ],
    [
      { PROTO_a: proto("19") },
      `Cannot read the host protocol version of ${OLD.slice(0, 12)} or ${NEW.slice(0, 12)}. The update waits for idle.`,
    ],
    [
      { PROTO_b: proto("19") },
      `Cannot read the host protocol version of ${OLD.slice(0, 12)} or ${NEW.slice(0, 12)}. The update waits for idle.`,
    ],
    [
      { PROTO_a: proto("19"), PROTO_b: "not a versioning file\n" },
      `Cannot read the host protocol version of ${OLD.slice(0, 12)} or ${NEW.slice(0, 12)}. The update waits for idle.`,
    ],
    [
      { PROTO_a: proto("19"), PROTO_b: proto("19"), HD_AUTO_RIDE_THROUGH: "0" },
      "",
    ],
  ];
  for (const [env, line] of cases) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = sh("auto_run", { RUNNING: "2", ...env });
    expect([env, r.code]).toEqual([env, 0]);
    expect([env, r.out.includes(line)]).toEqual([env, true]);
    expect([env, r.out.includes("No wait")]).toEqual([env, false]);
    expect([env, value("LAST_RESULT")?.slice(0, 24)]).toEqual([
      env,
      "waiting: 2 turn(s) run. ",
    ]);
    expect([env, value("WAIT_SINCE")]).toEqual([
      env,
      expect.stringMatching(/^\d+$/),
    ]);
    expect([env, read("calls")]).toEqual([env, ""]);
    // With no turn running, the update still runs at once.
    const idle = sh("auto_run", { RUNNING: "0", ...env });
    expect([env, idle.out.includes("No turn runs.")]).toEqual([env, true]);
    expect([env, read("calls")]).toEqual([
      env,
      `update ${NEW}\nrebuild ${OLD} ${NEW}\n`,
    ]);
  }
});

test("on a second machine, an update that keeps the host protocol version does not wait for the turns of the host, and else it waits", () => {
  const busy = { RELEASE: release({ runningTurns: 2 }), PROTO_a: proto("19") };
  const r = hostRun({ ...busy, PROTO_b: proto("19") });
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "No wait: the update keeps host protocol version 19.",
  );
  expect(read("calls")).toBe(`update ${NEW} hd-host\nrebuild ${OLD} ${NEW}\n`);
  expect(value("WAIT_SINCE")).toBeUndefined();

  for (const env of [
    { PROTO_b: proto("20") },
    {},
    { PROTO_b: proto("19"), HD_AUTO_RIDE_THROUGH: "0" },
  ]) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const w = hostRun({ ...busy, ...env });
    expect([env, w.code]).toEqual([env, 0]);
    expect([env, w.out.includes("No wait")]).toEqual([env, false]);
    expect([env, value("LAST_RESULT")?.slice(0, 37)]).toEqual([
      env,
      "waiting: 2 turn(s) run on this host. ",
    ]);
    expect([env, read("calls")]).toEqual([env, ""]);
  }
});

// --- The report of a second machine (#704) ---------------------------------

// Each report that the second machine sent, parsed with the schema of the
// server, so a report that the server refuses fails the test.
const reported = () =>
  read("reported")
    .split("\n")
    .filter(Boolean)
    .map((l) => HostAutoUpdateReportSchema.parse(JSON.parse(l)));
const hostState = `set ROLE=host\nset CONTROL_ADDRESS=192.168.1.20\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`;

test("the timer on a second machine sends its report after each check, and the control plane keeps push_status", () => {
  writeFileSync(join(dir, "setup-state"), hostState);
  mkdirSync(join(dir, "units"));
  writeFileSync(join(dir, "units/hd-auto-update.timer"), "");
  const run = (env: Record<string, string> = {}) =>
    sh(
      `${order}\nauto_unit_dir=${dir}/units\nmain auto-update run`,
      { RELEASE: release(), ...env },
      true,
    );

  const r = run();
  expect(r.code).toBe(0);
  expect(read("calls")).toContain(`update ${NEW} hd-host`);
  expect(pushed()).toEqual([]);
  const [first] = reported();
  expect(first).toMatchObject({
    on: true,
    lastResult: `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
    failed: null,
    deployedCommit: OLD,
  });
  expect(first?.lastCheck).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

  // A failed check sends its failure and reason, with the deployed commit.
  const failed = run({ FAIL_UPDATE: "1" });
  expect(failed.out).toContain("Auto-update is off.");
  const second = reported()[1];
  expect(second?.deployedCommit).toBe(OLD);
  expect(second?.failed?.reason).toContain(
    `The update of hd-host from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)} failed`,
  );
  expect(second?.failed?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  expect(reported()).toHaveLength(2);

  // A check that the route does not answer sends a report too.
  expect(run({ RELEASE_DOWN: "1" }).code).not.toBe(0);
  expect(reported()).toHaveLength(3);

  // A deployed commit that is not a commit ID is null.
  rmSync(join(dir, "auto-update.failed"));
  run({ HOST_DEPLOYED: "not-a-commit" });
  expect(reported().at(-1)?.deployedCommit).toBeNull();

  // On and off send a report too.
  const count = reported().length;
  sh(
    `exists() { true; }; in_host() { [[ $1 == test ]]; }
systemctl() { :; }; install() { :; }; auto_unit_dir=${dir}/units
main auto-update on --approvers 42`,
    { ...gateEnv, RELEASE: release() },
    true,
  );
  expect(reported()).toHaveLength(count + 1);
  expect(reported().at(-1)?.on).toBe(true);
  sh("main auto-update off", {}, true);
  expect(reported()).toHaveLength(count + 2);

  // The control plane pushes its status into hd-control, and sends no report.
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`,
  );
  rmSync(join(dir, "reported"));
  rmSync(join(dir, "pushed"), { force: true });
  sh(`${order}\nmain auto-update run`, {}, true);
  sh("main auto-update off", {}, true);
  expect(read("reported")).toBe("");
  expect(pushed()).toHaveLength(2);
});

test("on a second machine, a failed report does not fail the check, and is logged", () => {
  writeFileSync(join(dir, "setup-state"), hostState);
  const ok = sh(`${order}\nmain auto-update run`, { RELEASE: release() }, true);
  const r = sh(
    `${order}\nmain auto-update run`,
    { RELEASE: release({ commit: OLD }), FAIL_REPORT: "1" },
    true,
  );
  expect(ok.code).toBe(0);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "Warning: cannot send the auto-update status to the control plane at 192.168.1.20.",
  );
  expect(ok.out).not.toContain("Warning: cannot send");
  expect(reported()).toHaveLength(2);
  // The status of the check stays.
  expect(value("LAST_RESULT")).toStartWith("no update");
  // A status that does not build also only warns.
  const bad = sh(
    `${order}\nauto_status_json() { return 1; }\nmain auto-update run`,
    { RELEASE: release({ commit: OLD }) },
    true,
  );
  expect(bad.code).toBe(0);
  expect(bad.out).toContain("Warning: cannot send the auto-update status");
  expect(reported()).toHaveLength(2);
});

test("a report keeps each text under the server's limit, also with characters outside the BMP", () => {
  expect(AUTO_UPDATE_REPORT_TEXT_MAX).toBe(1000);
  const body = (result: string, failure: string) => {
    writeFileSync(join(dir, "auto-update"), `LAST_RESULT=${result}\n`);
    writeFileSync(
      join(dir, "auto-update.failed"),
      `2026-12-23 03:51:31 UTC ${failure}\n`,
    );
    const r = sh(`host_deployed_commit() { echo ${OLD}; }; host_report_json`);
    expect(r.code).toBe(0);
    return HostAutoUpdateReportSchema.parse(JSON.parse(r.out));
  };
  const exact = "x".repeat(1000);
  const short = body(exact, "short");
  expect(short.lastResult).toBe(exact);
  expect(short.failed).toEqual({ at: "2026-12-23T03:51:31Z", reason: "short" });

  const long = body("y".repeat(1500), "z".repeat(1001));
  expect(long.lastResult).toBe(`${"y".repeat(999)}…`);
  expect(long.failed?.reason).toBe(`${"z".repeat(999)}…`);

  // 🚀 is 2 UTF-16 code units, as the server counts with zod.
  const wide = body("🚀".repeat(600), `a${"🚀".repeat(600)}`);
  expect(wide.lastResult?.length).toBeLessThanOrEqual(1000);
  expect(wide.lastResult).toBe(`${"🚀".repeat(499)}…`);
  expect(wide.failed?.reason).toBe(`a${"🚀".repeat(499)}…`);
  expect(wide.deployedCommit).toBe(OLD);
});

test("the report sends the host token to curl on stdin, never in an argument, the journal, or the status", () => {
  const TOKEN = "hdh_test-token-not-real";
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "host-token"), `${TOKEN}\n`);
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
printf '%s\\n' "$@" >"${dir}/curl-args"
cat >"${dir}/curl-stdin"
exit \${CURL_EXIT:-0}
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  const run = (env: Record<string, string> = {}) =>
    sh(
      `# Only the real host_curl and host_report, so every other stub stays.
eval "$(sed -n '/^host_curl() {/,/^}/p;/^host_report() {/,/^}/p' ${lib})"
host_token_file=${dir}/host-token host_ca_file=${dir}/ca.crt
in_host() { printf '%s\\n' "$*" >>"$state_dir/in-host"; PATH=${bin}:$PATH "$@"; }
aset LAST_RESULT 'no update: it is deployed'
auto_report
echo "done $?"`,
      env,
    );
  const r = run();
  expect(r.code).toBe(0);
  expect(r.out).toBe("done 0\n");
  expect(read("curl-stdin")).toBe(`Authorization: Bearer ${TOKEN}\n`);
  const args = read("curl-args").split("\n");
  expect(args).toEqual(
    expect.arrayContaining([
      "-fsS",
      "--max-time",
      "30",
      "--cacert",
      `${dir}/ca.crt`,
      "-H",
      "@-",
      "-X",
      "PUT",
      "Content-Type: application/json",
      "--data-binary",
      "https://hd-control.internal:8443/hosts/auto-update",
    ]),
  );
  const sent = HostAutoUpdateReportSchema.parse(
    JSON.parse(args[args.indexOf("--data-binary") + 1] ?? ""),
  );
  expect(sent).toMatchObject({
    lastResult: "no update: it is deployed",
    deployedCommit: OLD,
  });

  // A status that is not 2xx: curl -f fails, and the report only warns.
  const failed = run({ CURL_EXIT: "22" });
  expect(failed.code).toBe(0);
  expect(failed.out).toContain("Warning: cannot send the auto-update status");
  expect(failed.out).toContain("done 0");
  for (const text of [
    read("curl-args"),
    read("in-host"),
    r.out,
    failed.out,
    read("auto-update"),
  ]) {
    expect(text).not.toContain(TOKEN);
  }
});

// heldIncus with another output of the fake needrestart.
const heldUnits = (lines: string) =>
  heldIncus.replace(
    `printf '#!/bin/sh\\necho "NEEDRESTART-SVC: incus.service"\\n'`,
    `printf '%s\\n' '#!/bin/sh' ${lines}`,
  );

test("an update that keeps the host protocol version deploys at once if needrestart lists an incus unit, and defers the restart of incusd", () => {
  const same = { RUNNING: "2", PROTO_a: proto("19"), PROTO_b: proto("19") };
  for (const unit of ["incus.service", "incus.socket"]) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const held = heldUnits(
      `'echo "NEEDRESTART-SVC: hd-host-agent.service"' 'echo "NEEDRESTART-SVC: ${unit}"'`,
    );
    const r = sh(`${held}auto_run`, same);
    expect([unit, r.code]).toEqual([unit, 0]);
    expect(r.out).toContain(
      "No wait: the update keeps host protocol version 19.",
    );
    expect(r.out).toMatch(
      new RegExp(
        `Restart due since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d UTC: needrestart says that ${unit.replace(".", "\\.")} uses an old library\\. The update does not wait for it\\.`,
      ),
    );
    // The other held unit restarts, incusd does not, and the update runs.
    expect([unit, read("calls")]).toEqual([
      unit,
      `systemctl restart hd-host-agent.service\nupdate ${NEW}\nrebuild ${OLD} ${NEW}\n`,
    ]);
    expect(value("RESTART_DUE")).toMatch(/^\d+$/);
    expect(value("WAIT_SINCE")).toBeUndefined();
    // A ride through does not drain.
    expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
    expect(r.out).not.toContain("Drain");
  }
  // Also with no turn and no CI job, the check that deploys does not
  // restart incusd: a later check does.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  sh(`${heldIncus}auto_run`, { ...same, RUNNING: "0" });
  expect(read("calls")).toBe(`update ${NEW}\nrebuild ${OLD} ${NEW}\n`);
  expect(value("RESTART_DUE")).toMatch(/^\d+$/);

  // Other held units, a failed needrestart, or none record no due restart.
  for (const lines of [
    `'echo "NEEDRESTART-SVC: hd-host-agent.service"'`,
    `'exit 1'`,
    `'echo "NEEDRESTART-SVC: incus-user.service"'`,
  ]) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const r = sh(`${heldUnits(lines)}auto_run`, same);
    expect([lines, r.out.includes("No wait")]).toEqual([lines, true]);
    expect([lines, read("calls")]).toEqual([
      lines,
      expect.stringContaining(`update ${NEW}\n`),
    ]);
    expect([lines, value("RESTART_DUE")]).toEqual([lines, undefined]);
  }
});

test("on a second machine, an update that keeps the host protocol version deploys at once if needrestart lists an incus unit, and defers the restart of incusd", () => {
  const busy = {
    RELEASE: release({ runningTurns: 2 }),
    PROTO_a: proto("19"),
    PROTO_b: proto("19"),
  };
  for (const unit of ["incus.service", "incus.socket"]) {
    for (const f of ["calls", "auto-update"]) {
      rmSync(join(dir, f), { force: true });
    }
    const w = hostRun(busy, heldUnits(`'echo "NEEDRESTART-SVC: ${unit}"'`));
    expect([unit, w.code]).toEqual([unit, 0]);
    expect(w.out).toContain(
      "No wait: the update keeps host protocol version 19.",
    );
    expect(w.out).toContain(
      `needrestart says that ${unit} uses an old library. The update does not wait for it.`,
    );
    expect([unit, read("calls")]).toEqual([
      unit,
      `update ${NEW} hd-host\nrebuild ${OLD} ${NEW}\n`,
    ]);
    expect(value("RESTART_DUE")).toMatch(/^\d+$/);
    expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
  }
  // A held hd-* unit only: the ride through, with no due restart.
  rmSync(join(dir, "auto-update"), { force: true });
  const r = hostRun(
    busy,
    heldUnits(`'echo "NEEDRESTART-SVC: hd-host-agent.service"'`),
  );
  expect(r.out).toContain(
    "No wait: the update keeps host protocol version 19.",
  );
  expect(read("calls")).toContain(`update ${NEW} hd-host`);
  expect(value("RESTART_DUE")).toBeUndefined();
});

// A fake /proc for running_ci_jobs (#862): one folder for each PID, with
// its comm and cgroup files. A null cgroup gives no cgroup file, as for a
// PID that exits while the function reads it. The cgroup form is the one
// that the host checks on #862 show for a runner container on chocolate.
const runnerCgroup = (container: string, project = "ci-runners") =>
  `0::/lxc.payload.${project}_${container}/.lxc\n`;
const fakeProc = (pids: Record<string, [string | null, string | null]>) => {
  rmSync(join(dir, "proc"), { recursive: true, force: true });
  mkdirSync(join(dir, "proc"));
  for (const [pid, [comm, cgroup]] of Object.entries(pids)) {
    mkdirSync(join(dir, "proc", pid));
    if (comm !== null) writeFileSync(join(dir, "proc", pid, "comm"), comm);
    if (cgroup !== null) {
      writeFileSync(join(dir, "proc", pid, "cgroup"), cgroup);
    }
  }
};
// One CI job in slot 1, and its listener in the same container cgroup.
const oneJob = {
  "1026765": ["Runner.Worker\n", runnerCgroup("ghr-20261227-055918")],
  "1026001": ["Runner.Listener\n", runnerCgroup("ghr-20261227-055918")],
} as const;

test("running_ci_jobs counts only the Runner.Worker processes in the cgroup of a runner project", () => {
  const count = (body = "") => sh(`${body}\nrunning_ci_jobs`).out;
  // No proc folder, or no PID: no job.
  expect(count()).toBe("0\n");
  fakeProc({
    // Counts: a worker in a ci-runners container, also in the v1 form.
    "1026765": ["Runner.Worker\n", runnerCgroup("ghr-20261227-055918")],
    "2001": [
      "Runner.Worker\n",
      "12:pids:/lxc.payload.ci-runners_ghr2-x/.lxc\n",
    ],
    // Does not count: the listeners of the slots.
    "1026001": ["Runner.Listener\n", runnerCgroup("ghr-20261227-055918")],
    "1026002": ["Runner.Listener\n", runnerCgroup("ghr2-x")],
    // Does not count: a worker in a husk, in another project with a longer
    // name, in a container of the default project, and on the host.
    "3001": ["Runner.Worker\n", runnerCgroup("hd-abc", "husks")],
    "3002": ["Runner.Worker\n", runnerCgroup("ghr", "ci-runners2")],
    "3003": ["Runner.Worker\n", "0::/lxc.payload.ci-runners/.lxc\n"],
    "3004": ["Runner.Worker\n", "0::/system.slice/ci-runners_x.service\n"],
    // Does not count: a worker that exits while the function reads it, and
    // a PID with no comm.
    "4001": ["Runner.Worker\n", null],
    "4002": [null, runnerCgroup("ghr3-y")],
    // Not a PID.
    self: ["Runner.Worker\n", runnerCgroup("ghr3-y")],
  });
  expect(count()).toBe("2\n");
  expect(count("ci_runner_projects='husks  ci-runners'")).toBe("3\n");
  // Each worker gets its own project and container. An Incus instance name
  // has no _, so a project with _ is not confused with a shorter one.
  const workers = (projects: string, pids: Parameters<typeof fakeProc>[0]) => {
    fakeProc(pids);
    return sh(
      `ci_runner_projects='${projects}'; ci_workers; printf '%s|' "\${ci_worker_list[@]}"`,
    ).out;
  };
  expect(
    workers("a a_b", {
      "6001": ["Runner.Worker\n", runnerCgroup("ghr1", "a_b")],
      "6002": ["Runner.Worker\n", runnerCgroup("ghr2", "a")],
      "6003": ["Runner.Worker\n", runnerCgroup("ghr3", "a_c")],
    })
      .split("|")
      .filter(Boolean)
      .sort(),
  ).toEqual(["a ghr2", "a_b ghr1"]);
  expect(
    workers("a", { "6001": ["Runner.Worker\n", runnerCgroup("ghr1", "a_b")] }),
  ).toBe("|");
  // An empty list turns off the count.
  expect(count("ci_runner_projects=''")).toBe("0\n");
  expect(count("ci_runner_projects=' '")).toBe("0\n");
  // HD_CI_RUNNER_PROJECTS sets the list. The default is ci-runners.
  const projects = (env: Record<string, string>) =>
    sh('printf "%s|" "$ci_runner_projects"', env).out;
  expect(projects({})).toBe("ci-runners|");
  expect(projects({ HD_CI_RUNNER_PROJECTS: "" })).toBe("|");
  expect(projects({ HD_CI_RUNNER_PROJECTS: "a b" })).toBe("a b|");
});

test("a run that restarts incusd waits for the CI jobs, a run that does not restart it does not, and the wait forces after 1 hour", () => {
  fakeProc(oneJob);
  // A held incus unit and one CI job: the update waits, also with no turn.
  const w = sh(`${heldIncus}auto_run`, { RUNNING: "0" });
  expect(w.code).toBe(0);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 0 turn(s) and 1 CI job(s) run. The update to bbbbbbbbbbbb starts when no turn and no CI job run, at the latest at ",
  );
  expect(read("calls")).toBe("");
  const since = value("WAIT_SINCE");
  expect(since).toMatch(/^\d+$/);
  // A later check keeps the wait start, and counts turns and jobs together.
  sh(`${later}\n${heldIncus}auto_run`, { RUNNING: "2" });
  expect(tookLater(since)).toBe(true);
  expect(value("WAIT_SINCE")).toBe(since);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) and 1 CI job(s) run.",
  );
  expect(read("calls")).toBe("");

  // After auto_max_wait from the same wait start: the update starts, and
  // the journal gives the number of jobs that the restart can cut.
  const f = sh(
    `${heldIncus}aset WAIT_SINCE $(( $(date +%s) - 3600 )); auto_run`,
    { RUNNING: "0" },
  );
  expect(f.code).toBe(0);
  expect(f.out).toContain(
    "0 turn(s) and 1 CI job(s) still run after the maximum wait. The update starts now. The restart of incusd can cut 1 CI job(s).",
  );
  expect(read("calls")).toStartWith("systemctl restart incus.service\n");
  expect(read("calls")).toContain(`update ${NEW}\n`);
  expect(value("WAIT_SINCE")).toBeUndefined();

  // The job ends: the update starts at once.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  fakeProc({ "1026001": oneJob["1026001"] });
  const g = sh(`${heldIncus}auto_run`, { RUNNING: "0" });
  expect(g.out).toContain("No turn runs and no CI job runs.");
  expect(read("calls")).toContain(`update ${NEW}\n`);

  // No held incus unit and one CI job: the update does not wait for the
  // job, and the wait for turns stays as before.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  fakeProc(oneJob);
  const n = sh("auto_run", { RUNNING: "0" });
  expect(n.out).toContain("No turn runs.");
  expect(read("calls")).toContain(`update ${NEW}\n`);
  rmSync(join(dir, "auto-update"), { force: true });
  sh("auto_run", { RUNNING: "2" });
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) run. The update to bbbbbbbbbbbb starts when no turn runs, at ",
  );
  // An empty HD_CI_RUNNER_PROJECTS turns off the count.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  sh(`${heldIncus}auto_run`, { RUNNING: "0", HD_CI_RUNNER_PROJECTS: "" });
  expect(read("calls")).toContain(`update ${NEW}\n`);
});

test("on a second machine, a run that restarts incusd waits for the CI jobs of the host, a run that does not restart it does not, and the wait forces after 1 hour", () => {
  fakeProc(oneJob);
  const w = hostRun({}, heldIncus);
  expect(w.code).toBe(0);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 0 turn(s) and 1 CI job(s) run on this host. The update to bbbbbbbbbbbb starts when no turn and no CI job run, at the latest at ",
  );
  expect(value("WAIT_TARGET")).toBe(NEW);
  expect(read("calls")).toBe("");
  const since = value("WAIT_SINCE");
  expect(since).toMatch(/^\d+$/);
  hostRun({ RELEASE: release({ runningTurns: 2 }) }, `${later}\n${heldIncus}`);
  expect(tookLater(since)).toBe(true);
  expect(value("WAIT_SINCE")).toBe(since);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) and 1 CI job(s) run on this host.",
  );
  expect(read("calls")).toBe("");

  const f = hostRun(
    {},
    `${heldIncus}aset WAIT_SINCE $(( $(date +%s) - 3600 ))`,
  );
  expect(f.code).toBe(0);
  expect(f.out).toContain(
    "0 turn(s) and 1 CI job(s) still run after the maximum wait. The update starts now. The restart of incusd can cut 1 CI job(s).",
  );
  expect(read("calls")).toStartWith("systemctl restart incus.service\n");
  expect(read("calls")).toContain(`update ${NEW} hd-host\n`);
  expect(value("WAIT_SINCE")).toBeUndefined();

  // The job ends: the update starts at once, and the journal says that no
  // turn and no CI job runs.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  fakeProc({ "1026001": oneJob["1026001"] });
  const g = hostRun({}, heldIncus);
  expect(g.code).toBe(0);
  expect(g.out).toContain("No turn runs on this host and no CI job runs.");
  expect(read("calls")).toStartWith("systemctl restart incus.service\n");
  expect(read("calls")).toContain(`update ${NEW} hd-host\n`);

  // No held incus unit and one CI job: no wait for the job.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  fakeProc(oneJob);
  const n = hostRun();
  expect(n.out).toContain("No turn runs on this host.");
  expect(n.out).not.toContain("CI job");
  expect(read("calls")).toContain(`update ${NEW} hd-host\n`);
  rmSync(join(dir, "auto-update"), { force: true });
  hostRun({ RELEASE: release({ runningTurns: 2 }) });
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) run on this host. The update to bbbbbbbbbbbb starts when no turn runs, at ",
  );
});

test("on a second machine that the control plane refuses for its protocol, a check waits for the turns and the CI jobs if it restarts incusd, and forces after 1 hour", () => {
  const refusedRelease = (runningTurns = 0) =>
    release({ runningTurns, registration: "refused-protocol" });
  const refusedText = `The control plane refuses the host agent of ${OLD.slice(0, 12)}. This host takes no work until a person installs a working commit: sudo deploy/hd-setup update.`;
  fakeProc(oneJob);
  // A held incus unit and one CI job: the update waits, also with no turn.
  const w = hostRun({ RELEASE: refusedRelease() }, heldIncus);
  expect(w.code).toBe(0);
  expect(w.out).toContain(
    `${refusedText} needrestart says that incus.service uses an old library, so the update restarts incusd. It waits for idle.`,
  );
  expect(w.out).not.toContain("The update does not wait for idle.");
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 0 turn(s) and 1 CI job(s) run on this host. The update to bbbbbbbbbbbb starts when no turn and no CI job run, at the latest at ",
  );
  expect(value("WAIT_TARGET")).toBe(NEW);
  expect(read("calls")).toBe("");
  const since = value("WAIT_SINCE");
  expect(since).toMatch(/^\d+$/);
  // A later check keeps the wait start, and counts turns and jobs together.
  hostRun({ RELEASE: refusedRelease(2) }, `${later}\n${heldIncus}`);
  expect(tookLater(since)).toBe(true);
  expect(value("WAIT_SINCE")).toBe(since);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 2 turn(s) and 1 CI job(s) run on this host.",
  );
  expect(read("calls")).toBe("");

  // After auto_max_wait from the same wait start: the update starts, and
  // the journal gives the number of jobs that the restart can cut.
  const f = hostRun(
    { RELEASE: refusedRelease() },
    `${heldIncus}aset WAIT_SINCE $(( $(date +%s) - 3600 ))`,
  );
  expect(f.code).toBe(0);
  expect(f.out).toContain(
    "0 turn(s) and 1 CI job(s) still run after the maximum wait. The update starts now. The restart of incusd can cut 1 CI job(s).",
  );
  expect(read("calls")).toStartWith("systemctl restart incus.service\n");
  expect(read("calls")).toContain(`update ${NEW} hd-host\n`);
  expect(value("WAIT_SINCE")).toBeUndefined();

  // No held incus unit: no wait for the turns or the job, as before.
  for (const f of ["calls", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  const n = hostRun({ RELEASE: refusedRelease(3) });
  expect(n.code).toBe(0);
  expect(n.out).toContain(`${refusedText} The update does not wait for idle.`);
  expect(n.out).not.toContain("CI job");
  expect(read("calls")).toContain(`update ${NEW} hd-host\n`);
  expect(value("WAIT_SINCE")).toBeUndefined();
});

// --- The drain and the deferred restart of incusd (#1071) ------------------

// A fake runner slot loop: one step of the loop for the slot $1. While the
// drain file exists, it makes no new runner container, so no new job starts.
const loop = `loop_slot() {
  if [[ -e $ci_drain_file ]]; then call "loop $1 waits"; else call "loop $1 makes a container"; fi
}
`;
// One CI job in the runner container ghr1-old.
const jobIn = (container: string) =>
  ({
    "5001": ["Runner.Worker\n", runnerCgroup(container)],
    "5002": ["Runner.Listener\n", runnerCgroup(container)],
  }) as const;
const drainRunners = {
  HD_CI_RUNNER_PROJECTS: "ci-runners",
  LIST_BEFORE_ci_runners: "ghr1-old ghr2-old husk-base",
  LIST_AFTER_ci_runners: "ghr1-old",
};
const upToDate = { HEAD: OLD };
const reset = () => {
  for (const f of ["calls", "auto-update", "restarted", "hd-ci-drain"]) {
    rmSync(join(dir, f), { force: true });
  }
};
const calls = () => read("calls").split("\n").filter(Boolean);

test("a due restart of incusd waits for a check with no turn and no CI job, and then drains, restarts, and ends the drain", () => {
  const due = `aset RESTART_DUE $(( $(date +%s) - 600 ))\n`;
  // A CI job runs: no restart and no drain before 24 h.
  fakeProc(jobIn("ghr1-old"));
  let r = sh(`${runnerIncus}${due}auto_run`, { ...drainRunners, ...upToDate });
  expect(r.code).toBe(0);
  expect(r.out).toContain("no update: up to date");
  expect(r.out).toMatch(
    /The restart of incusd is due since .* UTC: 0 turn\(s\) and 1 CI job\(s\) run\. It starts at the first check with no turn and no CI job, or after a drain from /,
  );
  expect(read("calls")).toBe("");
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
  expect(value("RESTART_DUE")).toMatch(/^\d+$/);

  // A turn runs: no restart.
  fakeProc({});
  r = sh(`${runnerIncus}auto_run`, {
    ...drainRunners,
    ...upToDate,
    RUNNING: "1",
  });
  expect(r.out).toContain("1 turn(s) and 0 CI job(s) run.");
  expect(read("calls")).toBe("");

  // Quiet: the drain starts, incusd restarts, the old runners go, and the
  // drain ends.
  r = sh(`${runnerIncus}auto_run`, { ...drainRunners, ...upToDate });
  expect(r.code).toBe(0);
  const out = r.out.split("\n");
  const at = (text: string) => out.findIndex((l) => l.startsWith(text));
  expect(
    at("No turn and no CI job runs. The restart of incusd"),
  ).toBeGreaterThan(-1);
  expect(at("Drain start:")).toBeGreaterThan(at("No turn and no CI job runs."));
  expect(at("Restart incus.service:")).toBeGreaterThan(at("Drain start:"));
  expect(at("Restart done:")).toBeGreaterThan(at("Restart incus.service:"));
  expect(at("Drain end:")).toBeGreaterThan(at("Restart done:"));
  expect(calls()).toEqual([
    listCall("ci-runners"),
    "systemctl restart incus.service",
    "incus admin waitready --timeout=60",
    listCall("ci-runners"),
    deleteCall("ci-runners", "ghr1-old"),
  ]);
  expect(value("LAST_RESULT")).toStartWith(
    "restarted incusd for a new library, due since ",
  );
  expect(value("RESTART_DUE")).toBeUndefined();
  expect(value("DRAIN_SINCE")).toBeUndefined();
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
});

test("after 24 h, a due restart drains the runners: a running job finishes, no new job starts, and the loops take jobs after the restart", () => {
  const due = `aset RESTART_DUE $(( $(date +%s) - 86400 ))\n`;
  const env = { ...drainRunners, ...upToDate };
  fakeProc(jobIn("ghr1-old"));
  let r = sh(`${runnerIncus}${loop}${due}auto_run; loop_slot 2`, env);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "Drain start: the runner slot loops make no new CI runner container while",
  );
  // The idle runner goes, so it takes no next job. The busy one stays.
  expect(calls()).toEqual([
    listCall("ci-runners"),
    deleteCall("ci-runners", "ghr2-old"),
    "loop 2 waits",
  ]);
  expect(r.out).toContain(
    "Drain: deleted the CI runner container ghr2-old in the Incus project ci-runners: it runs no CI job, so it takes no next job.",
  );
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(true);
  expect(value("DRAIN_SINCE")).toMatch(/^\d+$/);
  const wait = value("RESTART_WAIT");
  expect(wait).toMatch(/^\d+$/);
  expect(value("LAST_RESULT")).toMatch(
    /^waiting: 0 turn\(s\) and 1 CI job\(s\) run\. The restart of incusd for a new library, due since .* UTC, starts when no turn and no CI job run, at the latest at /,
  );

  // A later check: the job still runs. The drain stays on, and the wait
  // keeps its start.
  rmSync(join(dir, "calls"), { force: true });
  r = sh(`${later}\n${runnerIncus}${loop}auto_run; loop_slot 2`, {
    ...env,
    LIST_BEFORE_ci_runners: "ghr1-old husk-base",
  });
  expect(r.out).not.toContain("Drain start");
  expect(value("RESTART_WAIT")).toBe(wait);
  expect(calls()).toEqual([listCall("ci-runners"), "loop 2 waits"]);

  // The job ends: incusd restarts, the drain ends, and the loops make
  // containers again.
  rmSync(join(dir, "calls"), { force: true });
  fakeProc({});
  r = sh(`${runnerIncus}${loop}auto_run; loop_slot 2`, env);
  expect(r.code).toBe(0);
  expect(calls()).toContain("systemctl restart incus.service");
  expect(calls().at(-1)).toBe("loop 2 makes a container");
  expect(r.out).toContain("Drain end:");
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
  expect(value("RESTART_WAIT")).toBeUndefined();
  expect(value("RESTART_DUE")).toBeUndefined();

  // The job does not end: the restart starts after the maximum wait, and
  // says how many jobs it can cut.
  reset();
  fakeProc(jobIn("ghr1-old"));
  r = sh(
    `${runnerIncus}${due}aset RESTART_WAIT $(( $(date +%s) - 3600 ))\nauto_run`,
    env,
  );
  expect(r.out).toContain(
    "0 turn(s) and 1 CI job(s) still run after the maximum wait. The due restart of incusd starts now. It can cut 1 CI job(s).",
  );
  expect(calls()).toContain("systemctl restart incus.service");
  expect(value("RESTART_DUE")).toBeUndefined();
});

test("an update that waits for idle and restarts incusd drains the runners in its wait, and does the due restart in the same window", () => {
  // No PROTO files: the update waits for idle for its own reason.
  fakeProc(jobIn("ghr1-old"));
  const due = `aset RESTART_DUE $(( $(date +%s) - 600 ))\n`;
  let r = sh(`${runnerIncus}${loop}${due}auto_run; loop_slot 1`, drainRunners);
  expect(r.code).toBe(0);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 0 turn(s) and 1 CI job(s) run. The update to bbbbbbbbbbbb",
  );
  expect(r.out).toContain("Drain start:");
  expect(calls()).toEqual([
    listCall("ci-runners"),
    deleteCall("ci-runners", "ghr2-old"),
    "loop 1 waits",
  ]);
  // The job ends: one window restarts incusd and updates.
  rmSync(join(dir, "calls"), { force: true });
  fakeProc({});
  r = sh(`${runnerIncus}${loop}auto_run; loop_slot 1`, drainRunners);
  expect(r.code).toBe(0);
  expect(calls()).toEqual([
    listCall("ci-runners"),
    "systemctl restart incus.service",
    "incus admin waitready --timeout=60",
    listCall("ci-runners"),
    deleteCall("ci-runners", "ghr1-old"),
    `update ${NEW}`,
    `rebuild ${OLD} ${NEW}`,
    "loop 1 makes a container",
  ]);
  expect(r.out).toContain("Restart done:");
  expect(r.out).toContain("Drain end:");
  expect(value("RESTART_DUE")).toBeUndefined();

  // The same on a second machine.
  reset();
  fakeProc(jobIn("ghr1-old"));
  r = hostRun(drainRunners, `${runnerIncus}${loop}${due}`);
  expect(value("LAST_RESULT")).toStartWith(
    "waiting: 0 turn(s) and 1 CI job(s) run on this host.",
  );
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(true);
  expect(calls()).toEqual([
    listCall("ci-runners"),
    deleteCall("ci-runners", "ghr2-old"),
  ]);
  fakeProc({});
  r = hostRun(drainRunners, `${runnerIncus}`);
  expect(calls()).toContain("systemctl restart incus.service");
  expect(calls()).toContain(`update ${NEW} hd-host`);
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
  expect(value("RESTART_DUE")).toBeUndefined();
});

test("an update or a check that does not restart incusd does not drain, and ends a drain that is not needed", () => {
  fakeProc(jobIn("ghr1-old"));
  const noIncus = runnerIncus.replace(
    "NEEDRESTART-SVC: incus.service",
    "NEEDRESTART-SVC: hd-mdns.service",
  );
  const cases: [string, Record<string, string>][] = [
    // An update that waits for turns, with no held incus unit.
    [noIncus, { RUNNING: "2" }],
    // A ride through with a held incus unit: the restart is deferred.
    [runnerIncus, { RUNNING: "2", PROTO_a: proto("19"), PROTO_b: proto("19") }],
    // Up to date, with no due restart.
    [runnerIncus, upToDate],
    // Up to date and a restart was due, but needrestart lists no incus
    // unit now, for example after a reboot.
    [`${noIncus}aset RESTART_DUE 1000\n`, upToDate],
  ];
  for (const [body, env] of cases) {
    reset();
    const r = sh(`${body}auto_run`, { ...drainRunners, ...env });
    expect([env, r.code]).toEqual([env, 0]);
    expect([env, r.out.includes("Drain")]).toEqual([env, false]);
    expect([env, read("calls").includes("incus delete")]).toEqual([env, false]);
    expect([env, existsSync(join(dir, "hd-ci-drain"))]).toEqual([env, false]);
  }
  expect(value("RESTART_DUE")).toBeUndefined();

  // A drain from an earlier check ends when no restart of incusd waits.
  for (const [body, env] of cases.slice(0, 1).concat(cases.slice(2))) {
    reset();
    writeFileSync(join(dir, "hd-ci-drain"), "1000\n");
    const r = sh(`${body}aset DRAIN_SINCE 1000\nauto_run`, {
      ...drainRunners,
      ...env,
    });
    expect([env, r.out.includes("Drain end:")]).toEqual([env, true]);
    expect([env, existsSync(join(dir, "hd-ci-drain"))]).toEqual([env, false]);
    expect([env, value("DRAIN_SINCE")]).toEqual([env, undefined]);
  }
  // An empty HD_CI_RUNNER_PROJECTS turns off the drain.
  reset();
  const r = sh(`${runnerIncus}aset RESTART_DUE 1000\nauto_run`, {
    ...upToDate,
    HD_CI_RUNNER_PROJECTS: "",
    RUNNING: "1",
  });
  expect(r.out).not.toContain("Drain");
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
});

test("the wait deadline resets on a new target, and the cap of 3 h from the first wait holds across target changes", () => {
  const busy = { RUNNING: "2" };
  const newer = {
    ...busy,
    HEAD: NEWER,
    CANDIDATES: NEWER,
    GATE_RUNS: gateRuns([gateRun({ head_sha: NEWER })]),
  };
  sh("auto_run", busy);
  expect(value("WAIT_TARGET")).toBe(NEW);
  const first = Number(value("WAIT_FIRST"));
  expect(Number(value("WAIT_SINCE"))).toBe(first);

  // 50 min later, a newer commit gets an approval: a new wait of 1 h starts,
  // and the first wait start stays.
  sh(
    `aset WAIT_SINCE $(( $(date +%s) - 3000 )); aset WAIT_FIRST $(( $(date +%s) - 3000 )); auto_run`,
    newer,
  );
  expect(value("WAIT_TARGET")).toBe(NEWER);
  const since = Number(value("WAIT_SINCE"));
  const now = Math.floor(Date.now() / 1000);
  expect(Math.abs(since - now)).toBeLessThan(30);
  expect(Number(value("WAIT_FIRST"))).toBeLessThanOrEqual(now - 3000);
  expect(read("calls")).toBe("");
  const deadline = new Date((since + 3600) * 1000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  expect(value("LAST_RESULT")).toContain(`at the latest at ${deadline} UTC`);

  // Near the cap, the deadline is the cap, not 1 h after the new wait start.
  sh(
    `aset WAIT_FIRST $(( $(date +%s) - 9000 )); aset WAIT_TARGET ${NEW}; auto_run`,
    newer,
  );
  const cap = Number(value("WAIT_FIRST")) + 10800;
  expect(value("LAST_RESULT")).toContain(
    `at the latest at ${new Date(cap * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`,
  );
  expect(read("calls")).toBe("");

  // At the cap, a new target does not wait: the update starts now.
  sh(
    `aset WAIT_FIRST $(( $(date +%s) - 10800 )); aset WAIT_TARGET ${NEW}; auto_run`,
    newer,
  );
  expect(read("calls")).toContain(`update ${NEWER}\n`);
  expect(value("WAIT_FIRST")).toBeUndefined();
  expect(value("WAIT_SINCE")).toBeUndefined();

  // A check with no target, such as while the checks of a new target run,
  // keeps the first wait start, and drops it only after the cap.
  const pause = (age: number) => {
    reset();
    sh(
      `aset WAIT_SINCE 1; aset WAIT_TARGET ${NEW}; aset WAIT_FIRST $(( $(date +%s) - ${age} )); wait_pause $(date +%s)`,
    );
    return [value("WAIT_SINCE"), value("WAIT_TARGET"), value("WAIT_FIRST")];
  };
  expect(pause(600)).toEqual([
    undefined,
    undefined,
    expect.stringMatching(/^\d+$/),
  ]);
  expect(pause(10800)).toEqual([undefined, undefined, undefined]);
  // HD_AUTO_WAIT_CAP sets the cap.
  expect(
    sh(`decide_idle 2 "" 5000 1000; printf %s "$auto_idle"`, {
      HD_AUTO_WAIT_CAP: "4000",
    }).out,
  ).toBe("force");
  expect(
    sh(`decide_idle 2 "" 5000 2000; printf %s "$auto_idle"`, {
      HD_AUTO_WAIT_CAP: "4000",
    }).out,
  ).toBe("wait");
  expect(sh(`decide_idle 2 4000 5000 1000; printf %s "$auto_idle"`).out).toBe(
    "wait",
  );
  expect(sh(`decide_idle 2 4000 7600 1000; printf %s "$auto_idle"`).out).toBe(
    "force",
  );
  expect(sh(`decide_idle 2 4000 5000 -6000; printf %s "$auto_idle"`).out).toBe(
    "force",
  );
});

test("on a second machine, the wait deadline resets on a new target, and the cap of 3 h holds", () => {
  const busy = (commit: string) => ({
    RELEASE: release({ commit, runningTurns: 2 }),
    CANDIDATES: `${NEWER} ${NEW}`,
    GATE_RUNS: gateRuns([gateRun({ head_sha: NEWER })]),
  });
  hostRun(busy(NEW));
  expect(value("WAIT_TARGET")).toBe(NEW);
  expect(value("WAIT_FIRST")).toMatch(/^\d+$/);
  hostRun(
    busy(NEWER),
    `aset WAIT_SINCE $(( $(date +%s) - 3000 )); aset WAIT_FIRST $(( $(date +%s) - 3000 ))`,
  );
  expect(value("WAIT_TARGET")).toBe(NEWER);
  const now = Math.floor(Date.now() / 1000);
  expect(Math.abs(Number(value("WAIT_SINCE")) - now)).toBeLessThan(30);
  expect(read("calls")).toBe("");
  hostRun(
    busy(NEWER),
    `aset WAIT_FIRST $(( $(date +%s) - 10800 )); aset WAIT_TARGET ${NEW}`,
  );
  expect(read("calls")).toContain(`update ${NEWER} hd-host\n`);
  expect(value("WAIT_FIRST")).toBeUndefined();
});

test("status shows the due restart and the drain, and auto-update off ends the drain", () => {
  const r = sh(
    `aset RESTART_DUE 1000; aset DRAIN_SINCE 2000; aset WAIT_SINCE 9000; aset WAIT_FIRST 1000
touch "$ci_drain_file"
exists() { return 1; }
auto_status; wait_deadline 9000 1000; printf '%s\\n' "$auto_deadline"`,
  );
  expect(r.out).toContain(
    "restart of incusd for a new library due since 1970-01-01 00:16:40 UTC; it waits for a check with no turn and no CI job, and drains the CI runners from 1970-01-02 00:16:40 UTC",
  );
  expect(r.out).toContain(
    "drain of the CI runners since 1970-01-01 00:33:20 UTC",
  );
  // The cap: 1000 + 3 h, not 9000 + 1 h.
  expect(r.out).toContain("updates at the latest at 1970-01-01 03:16:40 UTC");
  expect(r.out).toContain("\n11800\n");

  // auto-update off ends the drain (the real function, not the stub).
  reset();
  writeFileSync(join(dir, "hd-ci-drain"), "1000\n");
  const off = sh(
    `eval "$(sed -n '/^auto_update_off() {/,/^}/p' ${lib})"
auto_unit_dir=$state_dir/units; mkdir -p "$auto_unit_dir"
systemctl() { :; }; unmade() { :; }
aset DRAIN_SINCE 1000; auto_update_off`,
  );
  expect(off.out).toContain("Drain end:");
  expect(off.out).toContain("Auto-update is off.");
  expect(existsSync(join(dir, "hd-ci-drain"))).toBe(false);
});
