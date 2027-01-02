// Tests seed-contract.sh, the script of the job `seed-contract` in
// workflows/ci.yml (#1144). Fake `npm` and `bun` commands on PATH stand in
// for the install and the test run. `bun run test` does not run files in
// hidden folders, so CI runs this file with `bun test ./.github`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
import { parse } from "yaml";

const SCRIPT = join(import.meta.dir, "seed-contract.sh");
const PIN_LINE = "  npm install -g @anthropic-ai/claude-code@2.1.337";
const PASS = "bun test v1.4.4\n\n 1 pass\n 0 fail\nRan 1 test across 1 file.";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seed-contract-"));
  mkdirSync(join(dir, "repo/husk"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "runner"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function exe(path: string, body: string) {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

type Fake = {
  buildBase?: string;
  claudeVersion?: string;
  testOutput?: string;
  testExit?: number;
};

function run(fake: Fake = {}) {
  writeFileSync(
    join(dir, "repo/husk/build-base.sh"),
    fake.buildBase ?? `apt-get install -yq gh\n${PIN_LINE}\napt-get clean\n`,
  );
  // The fake npm records its arguments and installs a fake claude into
  // the --prefix directory.
  exe(
    join(dir, "bin/npm"),
    `echo "$*" > "${dir}/npm.args"
while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix=$2; shift; done
mkdir -p "$prefix/bin"
printf '#!/usr/bin/env bash\\necho "${fake.claudeVersion ?? "2.1.337 (Claude Code)"}"\\n' > "$prefix/bin/claude"
chmod +x "$prefix/bin/claude"`,
  );
  writeFileSync(join(dir, "test.out"), fake.testOutput ?? PASS);
  exe(
    join(dir, "bin/bun"),
    `echo "$HD_CLAUDE_PATH $*" > "${dir}/bun.args"
cat "${dir}/test.out" >&2
exit ${fake.testExit ?? 0}`,
  );
  const result = spawnSync("bash", [SCRIPT], {
    cwd: join(dir, "repo"),
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      RUNNER_TEMP: join(dir, "runner"),
    },
  });
  return { ...result, out: result.stdout + result.stderr };
}

const read = (name: string) => readFileSync(join(dir, name), "utf8").trim();

test("installs the pin of husk/build-base.sh and runs the test with it", () => {
  const r = run();
  expect(r.out).toContain("ran and passed with Claude Code 2.1.337");
  expect(r.status).toBe(0);
  const claude = join(dir, "runner/claude-code/bin/claude");
  expect(read("npm.args")).toBe(
    `install -g --prefix ${join(dir, "runner/claude-code")} @anthropic-ai/claude-code@2.1.337`,
  );
  expect(read("bun.args")).toBe(
    `${claude} test packages/agent-runner/src/claude-code-seed-contract.test.ts`,
  );
});

test("fails when husk/build-base.sh has no pin", () => {
  const r = run({ buildBase: "npm install -g @anthropic-ai/claude-code\n" });
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("no 'npm install -g @anthropic-ai/claude-code");
});

test("fails when husk/build-base.sh has two pins", () => {
  const r = run({
    buildBase: `${PIN_LINE}\nnpm install -g @anthropic-ai/claude-code@2.1.338\n`,
  });
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("more than one Claude Code pin");
});

test("fails when claude --version is not the pin", () => {
  const r = run({ claudeVersion: "2.1.338 (Claude Code)" });
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("not the pin 2.1.337");
});

test("fails when the test fails", () => {
  const r = run({ testOutput: " 0 pass\n 1 fail", testExit: 1 });
  expect(r.status).toBe(1);
  expect(r.out).toContain("the seed contract test failed");
});

test("fails when the test prints that it is skipped", () => {
  const r = run({
    testOutput: `skipped: the seed contract test needs Claude Code 2.1.337\n${PASS}`,
  });
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("the seed contract test was skipped");
});

test("fails when the bun summary shows a skip", () => {
  const r = run({ testOutput: " 0 pass\n 1 skip\n 0 fail" });
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("the seed contract test was skipped");
});

test("fails when the output shows no passed test", () => {
  const r = run({ testOutput: " 0 pass\n 0 fail" });
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("shows no passed test");
});

test("the seed-contract job runs the script with no secrets and read-only contents", () => {
  type Job = {
    permissions?: Record<string, string>;
    steps: { run?: string }[];
  };
  const text = readFileSync(join(import.meta.dir, "workflows/ci.yml"), "utf8");
  const job = (parse(text) as { jobs: Record<string, Job> }).jobs[
    "seed-contract"
  ];
  expect(job?.permissions).toEqual({ contents: "read" });
  expect(
    job?.steps.some((s) => s.run === "bash .github/seed-contract.sh"),
  ).toBe(true);
  expect(text).not.toContain("secrets.");
});
