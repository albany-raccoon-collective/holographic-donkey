// Tests the script of the review gate step in workflows/review-gate.yml.
// `bun run test` does not run files in hidden folders, so CI runs this file
// with `bun test ./.github` (workflows/ci.yml).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

type Step = { name?: string; run?: string };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

const workflow = parse(
  await Bun.file(join(import.meta.dir, "workflows/review-gate.yml")).text(),
) as Workflow;
const step = workflow.jobs["review-agent"]?.steps.find((s) =>
  s.name?.startsWith("Require review/agent"),
);
if (!step?.run) throw new Error("review gate step not found");
const script = step.run;

const HEAD = "a".repeat(40);
const QUEUE_REF = `refs/heads/gh-readonly-queue/main/pr-42-${"b".repeat(40)}`;
const BOT = "holographic-donkey-chocolate[bot]";
const ALLOWED = `${BOT},ceceradio`;

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "review-gate-"));
  // A fake gh: the pull request gives HEAD, and /statuses gives the pages in
  // FAKE_STATUSES, as `gh api --paginate --slurp` does.
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$FAKE_GH_LOG"
case "$*" in
  "api repos/o/r/pulls/42 --jq .head.sha") echo ${HEAD} ;;
  "api --paginate --slurp repos/o/r/commits/${HEAD}/statuses?per_page=100") printf '%s' "$FAKE_STATUSES" ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`,
  );
  chmodSync(gh, 0o755);
  writeFileSync(join(dir, "gate.sh"), script);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Status = { context: string; state: string; login: string | null };

function status(state: string, login: string | null, context = "review/agent") {
  return { context, state, login };
}

function pages(...p: Status[][]): string {
  return JSON.stringify(
    p.map((page) =>
      page.map((s) => ({
        context: s.context,
        state: s.state,
        creator: s.login === null ? null : { login: s.login },
      })),
    ),
  );
}

async function gate(
  statuses: string,
  creators: string | undefined,
  queueRef = QUEUE_REF,
) {
  const log = join(dir, `gh-${crypto.randomUUID()}.log`);
  writeFileSync(log, "");
  const env: Record<string, string> = {
    PATH: `${dir}:${process.env.PATH}`,
    GH_TOKEN: "test-token-not-real",
    REPO: "o/r",
    QUEUE_REF: queueRef,
    FAKE_STATUSES: statuses,
    FAKE_GH_LOG: log,
  };
  if (creators !== undefined) env.REVIEW_STATUS_CREATORS = creators;
  // GitHub runs `run:` with `bash --noprofile --norc -eo pipefail {0}`.
  const proc = Bun.spawn(
    ["bash", "--noprofile", "--norc", "-eo", "pipefail", join(dir, "gate.sh")],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const calls = (await Bun.file(log).text()).split("\n").filter(Boolean);
  return { code, out: out + err, calls };
}

describe("review gate", () => {
  test("passes a success from an allowed creator", async () => {
    const r = await gate(pages([status("success", BOT)]), ALLOWED);
    expect(r.out).toContain(`set by ${BOT}`);
    expect(r.code).toBe(0);
  });

  test("passes the fallback login of the orchestrator", async () => {
    const r = await gate(pages([status("success", "ceceradio")]), ALLOWED);
    expect(r.code).toBe(0);
  });

  test("compares logins without case and ignores spaces in the list", async () => {
    const r = await gate(
      pages([status("success", "CeceRadio")]),
      ` ${BOT} , ceceradio `,
    );
    expect(r.code).toBe(0);
  });

  test("fails a success from a creator that is not in the list", async () => {
    const r = await gate(pages([status("success", "hd-orch")]), ALLOWED);
    expect(r.out).toContain("hd-orch is not in REVIEW_STATUS_CREATORS");
    expect(r.code).toBe(1);
  });

  test("does not match a part of a login", async () => {
    const r = await gate(pages([status("success", "cece")]), ALLOWED);
    expect(r.code).toBe(1);
  });

  test("does not match a login that only ends with an allowed login", async () => {
    const r = await gate(pages([status("success", "xceceradio")]), "ceceradio");
    expect(r.out).toContain("xceceradio is not in REVIEW_STATUS_CREATORS");
    expect(r.code).toBe(1);
  });

  for (const [name, login] of [
    ["no creator", null],
    ["an empty login", ""],
  ] as const) {
    test(`an empty entry in the list does not match ${name}`, async () => {
      const r = await gate(
        pages([status("success", login)]),
        `${BOT},,ceceradio`,
      );
      expect(r.out).toContain("set by nobody");
      expect(r.code).toBe(1);
    });
  }

  test("fails a success that has no creator", async () => {
    const r = await gate(pages([status("success", null)]), ALLOWED);
    expect(r.code).toBe(1);
  });

  test("fails a failure from an allowed creator", async () => {
    const r = await gate(pages([status("failure", BOT)]), ALLOWED);
    expect(r.out).toContain("review/agent is failure");
    expect(r.code).toBe(1);
  });

  test("the newest status wins: a newer failure beats an older success", async () => {
    const r = await gate(
      pages([status("failure", BOT), status("success", BOT)]),
      ALLOWED,
    );
    expect(r.code).toBe(1);
  });

  test("the newest status wins: a newer success from another creator fails", async () => {
    const r = await gate(
      pages([status("success", "intruder"), status("success", BOT)]),
      ALLOWED,
    );
    expect(r.out).toContain("intruder is not in REVIEW_STATUS_CREATORS");
    expect(r.code).toBe(1);
  });

  test("the newest status wins: a newer allowed success passes", async () => {
    const r = await gate(
      pages([status("success", BOT), status("success", "intruder")]),
      ALLOWED,
    );
    expect(r.code).toBe(0);
  });

  test("skips other contexts and reads later pages", async () => {
    const r = await gate(
      pages(
        [status("success", "intruder", "check")],
        [status("success", BOT), status("failure", BOT)],
      ),
      ALLOWED,
    );
    expect(r.code).toBe(0);
  });

  test("fails when the head has no review/agent", async () => {
    const r = await gate(pages([status("success", BOT, "check")]), ALLOWED);
    expect(r.out).toContain("review/agent is missing");
    expect(r.code).toBe(1);
  });

  test("reads /statuses with the creator, not the combined /status", async () => {
    const r = await gate(pages([status("success", BOT)]), ALLOWED);
    expect(r.calls).toContain(
      `api --paginate --slurp repos/o/r/commits/${HEAD}/statuses?per_page=100`,
    );
    expect(r.calls.some((c) => c.includes("/status "))).toBe(false);
  });

  for (const [name, creators] of [
    ["not set", undefined],
    ["empty", ""],
    ["only commas and spaces", " , "],
  ] as const) {
    test(`fails closed when REVIEW_STATUS_CREATORS is ${name}`, async () => {
      const r = await gate(pages([status("success", BOT)]), creators);
      expect(r.out).toContain(
        "The repo variable REVIEW_STATUS_CREATORS is empty or not set.",
      );
      expect(r.code).toBe(1);
      expect(r.calls).toEqual([]);
    });
  }

  test("fails on a ref that is not a merge queue ref", async () => {
    const r = await gate(
      pages([status("success", BOT)]),
      ALLOWED,
      "refs/heads/main",
    );
    expect(r.out).toContain("Unexpected merge queue ref");
    expect(r.code).toBe(1);
    expect(r.calls).toEqual([]);
  });
});
