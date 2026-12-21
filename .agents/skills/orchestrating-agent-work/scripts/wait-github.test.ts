// Tests wait-github.sh with a fake gh command. The fake gh prints the JSON
// files in a fixture folder, and fails when a "fail-<name>" file exists.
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
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "wait-github.sh");
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const URL = "https://github.com/o/r";
const SECRET = "SECRET-AUTHOR-TEXT";

setDefaultTimeout(30_000);

const fakeGh = `#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
[[ -e $FAKE/fail ]] && exit 1
case "$1 $2" in
"pr view") f=pr-$3 ;;
"issue view") f=issue-$3 ;;
"issue list") f=issues ;;
*) exit 64 ;;
esac
[[ -e $FAKE/fail-$f ]] && { echo "gh: HTTP 502" >&2; exit 1; }
cat "$FAKE/$f.json"
`;

let dir: string;
let fake: string;
let snapshot: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-wait-github-"));
  fake = join(dir, "fake");
  mkdirSync(join(dir, "bin"));
  mkdirSync(fake);
  writeFileSync(join(dir, "bin/gh"), fakeGh);
  chmodSync(join(dir, "bin/gh"), 0o755);
  snapshot = join(dir, "snapshot");
  setPr({});
  setIssue({});
  setOpenIssues([40]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Pr = {
  head?: string;
  state?: string;
  comments?: number;
  reviews?: number;
  check?: { status: string; conclusion: string };
};
function setPr(p: Pr) {
  const n = 12;
  writeFileSync(
    join(fake, `pr-${n}.json`),
    JSON.stringify({
      headRefOid: p.head ?? OLD,
      state: p.state ?? "OPEN",
      title: SECRET,
      body: SECRET,
      reviews: Array.from({ length: p.reviews ?? 0 }, () => ({
        state: "COMMENTED",
        body: SECRET,
        author: { login: SECRET },
      })),
      comments: Array.from({ length: p.comments ?? 1 }, (_, i) => ({
        body: SECRET,
        author: { login: SECRET },
        url: `${URL}/pull/${n}#issuecomment-${i + 1}`,
      })),
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: `check ${SECRET}`,
          workflowName: "CI",
          status: p.check?.status ?? "IN_PROGRESS",
          conclusion: p.check?.conclusion ?? "",
          detailsUrl: `${URL}/actions/runs/1/job/2`,
        },
        {
          __typename: "StatusContext",
          context: "review/agent",
          state: "PENDING",
          targetUrl: `${URL}/pull/${n}`,
          description: SECRET,
        },
      ],
    }),
  );
}
function setIssue(i: { state?: string; comments?: number }) {
  writeFileSync(
    join(fake, "issue-40.json"),
    JSON.stringify({
      state: i.state ?? "OPEN",
      title: SECRET,
      comments: Array.from({ length: i.comments ?? 0 }, (_, k) => ({
        body: SECRET,
        url: `${URL}/issues/40#issuecomment-${k + 100}`,
      })),
    }),
  );
}
function setOpenIssues(ns: number[]) {
  writeFileSync(
    join(fake, "issues.json"),
    JSON.stringify(
      ns.map((n) => ({ number: n, url: `${URL}/issues/${n}`, title: SECRET })),
    ),
  );
}
const fail = (name = "fail") => writeFileSync(join(fake, name), "");
const unfail = (name = "fail") => rmSync(join(fake, name));
const calls = () =>
  existsSync(join(fake, "calls"))
    ? readFileSync(join(fake, "calls"), "utf8").trim().split("\n").length
    : 0;

function start(timeout: number) {
  return Bun.spawn(
    [
      "bash",
      script,
      "--timeout",
      String(timeout),
      "--interval",
      "0.05",
      snapshot,
      "--pr",
      "12",
      "--issue",
      "40",
    ],
    {
      env: {
        ...process.env,
        FAKE: fake,
        PATH: `${dir}/bin:${process.env.PATH}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}
async function finish(p: ReturnType<typeof start>) {
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  expect(out + err).not.toContain(SECRET);
  return { out, err, code };
}
// Waits until the script has made `n` more gh calls than now.
async function waitCalls(n: number) {
  const target = calls() + n;
  while (calls() < target) await Bun.sleep(10);
}
// Writes the first snapshot with one read.
async function baseline() {
  const r = await finish(start(0));
  expect(r.code).toBe(0);
  expect(existsSync(snapshot)).toBe(true);
}
// Starts a run, waits for one full read, makes a change, and returns the result.
async function changeDuringRun(change: () => void) {
  await baseline();
  const p = start(20);
  await waitCalls(6);
  change();
  return finish(p);
}

test("with no snapshot, it writes one and waits", async () => {
  const p = start(20);
  while (!existsSync(snapshot)) await Bun.sleep(10);
  const before = calls();
  await waitCalls(6);
  expect(p.exitCode).toBeNull();
  expect(calls()).toBeGreaterThan(before);
  const snap = readFileSync(snapshot, "utf8");
  expect(snap).toContain(`pr 12 head\t${OLD}`);
  expect(snap).toContain("issue 40 state\tOPEN");
  expect(snap).not.toContain(SECRET);
  setPr({ comments: 2 });
  const r = await finish(p);
  expect(r.code).toBe(0);
  expect(r.out.trim().split("\n")).toHaveLength(1);
});

test("a new comment ends the run with one line", async () => {
  const r = await changeDuringRun(() => setPr({ comments: 2 }));
  expect(r.code).toBe(0);
  expect(r.out).toBe(
    `pr 12 comments: 1 ${URL}/pull/12#issuecomment-1 -> 2 ${URL}/pull/12#issuecomment-2\n`,
  );
});

test("a new head ends the run with one line", async () => {
  const r = await changeDuringRun(() => setPr({ head: NEW }));
  expect(r.code).toBe(0);
  expect(r.out).toBe(`pr 12 head: ${OLD} -> ${NEW}\n`);
});

test("a finished check ends the run with one line", async () => {
  const r = await changeDuringRun(() =>
    setPr({ check: { status: "COMPLETED", conclusion: "SUCCESS" } }),
  );
  expect(r.code).toBe(0);
  expect(r.out).toMatch(
    /^pr 12 check c\d+: IN_PROGRESS (\S+) -> SUCCESS \1\n$/,
  );
});

test("a merge ends the run with one line", async () => {
  const r = await changeDuringRun(() => setPr({ state: "MERGED" }));
  expect(r.code).toBe(0);
  expect(r.out).toBe("pr 12 state: OPEN -> MERGED\n");
});

test("a new review, issue comment, closed issue, and new issue each show", async () => {
  // Make all changes before the run, so that no read sees only some of them.
  await baseline();
  setPr({ reviews: 1 });
  setIssue({ state: "CLOSED", comments: 1 });
  setOpenIssues([41]);
  const r = await finish(start(20));
  expect(r.code).toBe(0);
  expect(r.out.trim().split("\n").sort()).toEqual([
    `issue 40 comments: 0 none -> 1 ${URL}/issues/40#issuecomment-100`,
    "issue 40 state: OPEN -> CLOSED",
    `new open-issue 41: ${URL}/issues/41`,
    "pr 12 reviews: 0 NONE -> 1 COMMENTED",
  ]);
});

test("a change between two runs ends the second run at its first read", async () => {
  await baseline();
  setPr({ head: NEW });
  const before = calls();
  const r = await finish(start(20));
  expect(r.out).toBe(`pr 12 head: ${OLD} -> ${NEW}\n`);
  expect(calls() - before).toBe(3);
  // The run wrote the new snapshot, so the next run sees no change.
  const again = await finish(start(0));
  expect(again.out).toStartWith("No change in 0 s.");
});

test("a failed gh call is not a change and keeps the snapshot", async () => {
  await baseline();
  const snap = readFileSync(snapshot, "utf8");
  for (const name of ["fail", "fail-pr-12", "fail-issue-40", "fail-issues"]) {
    fail(name);
    const p = start(20);
    await waitCalls(6);
    expect(p.exitCode).toBeNull();
    expect(readFileSync(snapshot, "utf8")).toBe(snap);
    unfail(name);
    setPr({ comments: 2 });
    const r = await finish(p);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("pr 12 comments: 1 ");
    expect(r.err).toContain("a gh call failed");
    setPr({});
    await baseline();
  }
});

test("bad JSON from gh is a failed call", async () => {
  await baseline();
  const snap = readFileSync(snapshot, "utf8");
  writeFileSync(join(fake, "pr-12.json"), "not json");
  const r = await finish(start(1));
  expect(r.code).toBe(1);
  expect(readFileSync(snapshot, "utf8")).toBe(snap);
});

test("with no change until the time limit, it says to check the turns", async () => {
  await baseline();
  const r = await finish(start(1));
  expect(r.code).toBe(0);
  expect(r.out).toBe(
    "No change in 1 s. Check the turns with get_thread, then run wait-github.sh again.\n",
  );
});

test("if every gh call fails until the time limit, it exits with an error", async () => {
  fail();
  const r = await finish(start(1));
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err).toContain("every gh call failed");
  expect(existsSync(snapshot)).toBe(false);
});

test("a newly watched pull request is not a change", async () => {
  await baseline();
  writeFileSync(
    join(fake, "pr-13.json"),
    readFileSync(join(fake, "pr-12.json")),
  );
  const p = Bun.spawn(
    [
      "bash",
      script,
      "--timeout",
      "0",
      snapshot,
      "--pr",
      "12",
      "--pr",
      "13",
      "--issue",
      "40",
    ],
    {
      env: {
        ...process.env,
        FAKE: fake,
        PATH: `${dir}/bin:${process.env.PATH}`,
      },
      stdout: "pipe",
    },
  );
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(out).toStartWith("No change");
  expect(readFileSync(snapshot, "utf8")).toContain("pr 13 head");
});

test("author text in a value is replaced", async () => {
  await baseline();
  setPr({ head: SECRET });
  const r = await finish(start(20));
  expect(r.out).toBe(`pr 12 head: ${OLD} -> invalid\n`);
});
