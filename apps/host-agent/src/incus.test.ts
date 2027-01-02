import { afterAll, afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutput,
  AgentRunnerOutputSchema,
  createTransportPair,
  decodeStreamFrame,
  type EnvEntry,
  encodeLine,
  FakeControlPlane,
  type Frame,
  HUSK_ENV_PATH,
  type Job,
  type JobResult,
  LineDecoder,
  PORTAL_URL_PATH,
  STREAM_INITIAL_WINDOW,
  type StreamChannel,
  THREAD_ID_PATH,
  type TokenRequest,
  type TokenResponse,
  turnTranscript,
} from "@holographic-donkey/protocol";
import { AGENT_PATH_FILE } from "../../../packages/agent-runner/src/agent-path.ts";
import { AWAKE_LIMIT_MESSAGE, HostAgent } from "./agent.ts";
import { HUSK_FILES, installHuskFiles } from "./husk-files.ts";
import {
  BASE_UUID_KEY,
  IncusDriver,
  SIZE_KEY,
  TEMPLATE_PROJECT_KEY,
  vmName,
} from "./incus.ts";
import { instanceKind } from "./index.ts";
import { backupFile, RESUME_LOG } from "./lifecycle.ts";
import {
  buildProjectTemplate,
  RUNNER_HARDENING_PATH,
  WRITE_AGENT_PATH_SCRIPT,
} from "./template.ts";

// Runs the host agent against a real Incus host, with FakeControlPlane in
// place of the control plane. Opt in with `bun run test:incus` in
// apps/host-agent. It needs:
//   HD_INCUS_TEMPLATE      a stopped base VM from husk/build-base.sh (default husk-base)
//   HD_INCUS_PROJECT       the Incus project (default orb-vms; ci-vms on the CI runner)
//   HD_TEST_GITHUB_TOKEN   a GitHub token that can read REPO, which plays the
//                          control plane's short-lived token
//   HD_INCUS_GROUP         optional: a or b runs only that group of tests (#433)
//   HD_INCUS_KIND          vm (default) or container: the kind of HD_INCUS_TEMPLATE
//                          and of every husk the tests make (#56). Build a
//                          container base with husk/build-base.sh --kind container.
// Each test deletes its husks and templates at its end, also when it fails.
//
// The tests are in two groups with about the same time. The groups share no
// state, so test-incus.sh runs them at the same time, each in its own project.
// Two groups in one project break the asserts on the project's whole memory.

const enabled = process.env.HD_INCUS_TEST === "1";

/**
 * The `status` of an `hd_status` line of a probe. The runner sends the line
 * in the `events` shape as one `raw` event (#1147), because `fromClaudeCode()`
 * gives no event for a `system/status` line.
 */
const statusOf = (m: AgentRunnerOutput): string | undefined => {
  if (m.type !== "turn.event") return undefined;
  const [event] = turnTranscript(m);
  return event?.kind === "raw"
    ? (event.value as { status?: string }).status
    : undefined;
};
const group = process.env.HD_INCUS_GROUP ?? "";
if (enabled && !["", "a", "b"].includes(group)) {
  throw new Error(`HD_INCUS_GROUP must be a, b, or unset, not ${group}`);
}
/** If the Incus test is on and runs this group (or every group). */
const inGroup = (name: "a" | "b") =>
  enabled && (group === "" || group === name);
const project = process.env.HD_INCUS_PROJECT ?? "orb-vms";
const kind = instanceKind(process.env.HD_INCUS_KIND);
/**
 * Tests that only a VM host can run: the reclaim of a guest's page cache
 * (#156), which a container does not have, and nested Incus (#417), which
 * needs container nesting, which a container host forbids (#56 D4).
 */
const vmOnly = kind === "vm";
const template = process.env.HD_INCUS_TEMPLATE ?? "husk-base";
const githubToken = process.env.HD_TEST_GITHUB_TOKEN ?? "";
const REPO = "ceceradio/holographic-donkey";
const huskId = `incus-test-${Date.now()}`;
// The stop, backup, and restore test spawns two husks of one thread.
const stopId = `${huskId}-stop`;
const restoreId = `${huskId}-restore`;
// The test of a pushed head whose branch is gone (#716, #1008) spawns two
// husks of one thread.
const shaStopId = `${huskId}-sha-stop`;
const shaRestoreId = `${huskId}-sha-restore`;
// The memory test (#156) spawns its own 4 GiB husk.
const memoryId = `${huskId}-memory`;
const terminalId = `${huskId}-term`;
const restartId = `${huskId}-restart`;
// The turn window test (#508) spawns its own husk.
const windowId = `${huskId}-window`;
// The running count test (#408) has a running husk, a husk that only its
// driver lists as running, a paused husk, and one that it never spawns.
const limitIds = ["a", "b", "c", "d"].map((n) => `${huskId}-limit-${n}`);
// The nested Incus test (#417) spawns a husk with Incus in it.
const nestedId = `${huskId}-nested`;
// The /workspace test (#653) makes a husk with no spawn job.
const workspaceId = `${huskId}-workspace`;
// The runner hardening test (#56 D3) spawns two husks.
const hardeningIds = [`${huskId}-hard-a`, `${huskId}-hard-b`];
const testHusks = new Set([
  huskId,
  stopId,
  restoreId,
  shaStopId,
  shaRestoreId,
  memoryId,
  terminalId,
  restartId,
  windowId,
  ...limitIds,
  nestedId,
  workspaceId,
  ...hardeningIds,
]);

const driver = new IncusDriver({ project, base: template, kind });
const backupDir = mkdtempSync(join(tmpdir(), "hd-backups-"));
/** Templates and husks the tests made, deleted after each test. */
const made = { templates: new Set<string>(), husks: new Set<string>() };
const cleanUp = async () => {
  for (const id of testHusks) await driver.remove(id).catch(() => {});
  for (const id of made.husks) await driver.remove(id).catch(() => {});
  for (const name of made.templates) {
    await driver.deleteTemplate(name).catch(() => {});
  }
  made.husks.clear();
  made.templates.clear();
  await driver.removeBuilds().catch(() => {});
};
// A test that fails or times out leaves its VMs. The project's disk limit
// would then fail the next tests of the group on limits.disk (#462), so each
// test starts with only the base VM. No test uses a husk or a template of an
// earlier test. A running VM can take a while to delete.
afterEach(async () => {
  if (enabled) await cleanUp();
}, 300_000);
// The last net, and the only place for the backup folder.
afterAll(async () => {
  rmSync(backupDir, { recursive: true, force: true });
  if (enabled) await cleanUp();
}, 300_000);

const asked: TokenRequest[] = [];

// Values that a shell or systemd could misread (#80 D3). Dummy values only.
const SECRETS: EnvEntry[] = [
  { name: "PROBE_QUOTE", value: "a'b x\"y" },
  { name: "PROBE_DOLLAR", value: "$HOME and ${PATH}" },
  { name: "PROBE_CMD", value: "`id` $(id)" },
  { name: "PROBE_NEWLINE", value: "line1\nline2" },
  { name: "PROBE_BACKSLASH", value: "a\\b\\\\c" },
  { name: "PROBE_HASH", value: "#not a comment" },
  { name: "PROBE_SPACES", value: "  spaces at both ends  " },
];
let secrets = SECRETS;
const NAMES = SECRETS.map((e) => e.name);
// Prints each name's value, then a NUL byte. A script, so systemd does not
// expand the variables in its command line.
const PRINT_ENV = `for n in ${NAMES.join(" ")}; do printf '%s\\0' "$(printenv "$n")"; done`;

function tokens(request: TokenRequest): TokenResponse["response"] {
  asked.push(request);
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  if (!testHusks.has(request.huskId)) {
    return { ok: false, error: { code: "unavailable", message: "wrong husk" } };
  }
  if (request.request.kind === "turn") {
    return {
      ok: true,
      kind: "turn",
      token: `hdt_${"t".repeat(43)}`,
      expiresAt,
    };
  }
  if (request.request.repo !== REPO) {
    return {
      ok: false,
      error: {
        code: "repo-not-allowed",
        message: `${request.request.repo} is not this project's repo`,
      },
    };
  }
  return {
    ok: true,
    kind: "github",
    token: githubToken,
    expiresAt,
    identity: { kind: "creator", login: "ceceradio" },
  };
}

function output(result: JobResult) {
  if (!result.ok)
    throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.output;
}

test.if(inGroup("a"))(
  "a real husk spawns from a template, runs exec, keeps a process across pause and wake, and is deleted",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({
      tokens,
      heartbeatIntervalMs: 60_000,
      // tools/list through hd-mcp (#369) gets one tool. Another request
      // gets "method not found", and a notification is accepted.
      mcp: ({ message }) => {
        if (!("id" in message)) return { ok: true, accepted: true };
        return {
          ok: true,
          answer:
            message.method === "tools/list"
              ? {
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { tools: [{ name: "fake_tool" }] },
                }
              : {
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32601, message: "no method" },
                },
        };
      },
      env: (request) =>
        request.huskId === huskId
          ? { ok: true, entries: secrets, portalUrl: null, threadId: null }
          : {
              ok: false,
              error: { code: "husk-not-found", message: "wrong husk" },
            },
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const exec = async (command: string[]) => {
      const out = output(
        await cp.sendJob("incus-test", {
          kind: "exec",
          huskId,
          command,
        } as Job),
      );
      if (out.kind !== "exec") throw new Error("not an exec result");
      return out;
    };

    try {
      const started = Date.now();
      output(
        await cp.sendJob("incus-test", {
          kind: "spawn",
          huskId,
          project: {
            id: "project-1",
            repo: REPO,
            baseBranch: "main",
            huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
            githubIdentity: "creator",
            nestedIncus: false,
          },
          template,
          size: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
          gpus: 0,
        }),
      );
      console.error(`spawn took ${Date.now() - started} ms`);

      // exec runs as the husk user in the clone.
      const whoami = await exec([
        "sh",
        "-c",
        "id -un; pwd; git log -1 --format=%H",
      ]);
      expect(whoami.exitCode).toBe(0);
      const [user, cwd, head] = whoami.stdout.trim().split("\n");
      expect(user).toBe("husk");
      expect(cwd).toBe("/workspace/repo");
      expect(head).toMatch(/^[0-9a-f]{40}$/);
      // The env file belongs to husk, mode 0600, and hd-runner cannot read it.
      const root = (command: string[]) =>
        driver.exec(huskId, command, { user: "root" });
      // /workspace is root's, so husk cannot replace the repo or the
      // worktrees directory with a symlink (#653).
      expect(
        (
          await root([
            "stat",
            "-c",
            "%U:%G %a %F",
            "/workspace",
            "/workspace/repo",
            "/workspace/worktrees",
          ])
        ).stdout,
      ).toBe(
        "root:root 755 directory\nhusk:husk 755 directory\nhusk:husk 755 directory\n",
      );
      for (const command of [
        "mv /workspace/repo /workspace/x",
        "rm -rf /workspace/worktrees",
        "ln -s /etc /workspace/y",
      ]) {
        const refused = await exec(["sh", "-c", command]);
        expect([command, refused.exitCode]).toEqual([command, 1]);
        expect(refused.stderr).toContain("Permission denied");
      }
      expect(
        (await root(["ls", "-A", "/workspace"])).stdout.split("\n").sort(),
      ).toEqual(["", "repo", "worktrees"]);
      expect(
        (await root(["stat", "-c", "%U:%G %a", HUSK_ENV_PATH])).stdout,
      ).toBe("husk:husk 600\n");
      const runner = await root([
        "setpriv",
        "--reuid=hd-runner",
        "--regid=hd-runner",
        "--init-groups",
        "cat",
        HUSK_ENV_PATH,
      ]);
      expect(runner.exitCode).not.toBe(0);
      expect(runner.stderr).toContain("Permission denied");
      // Login and interactive bash shells of husk, and a systemd unit with
      // EnvironmentFile=, read each value back exactly.
      const expected = `${SECRETS.map((e) => `${e.value}\0`).join("")}`;
      const login = await root([
        "sudo",
        "-u",
        "husk",
        "bash",
        "-lc",
        PRINT_ENV,
      ]);
      expect(login.stdout).toBe(expected);
      const interactive = await exec(["bash", "-ic", PRINT_ENV]);
      expect(interactive.stdout).toBe(expected);
      await root([
        "sh",
        "-c",
        `printf '%s\\n' "$1" > /usr/local/bin/print-env && chmod 755 /usr/local/bin/print-env`,
        "sh",
        PRINT_ENV,
      ]);
      const unit = await root([
        "systemd-run",
        "--quiet",
        "--wait",
        "--pipe",
        "--uid=husk",
        `--property=EnvironmentFile=-${HUSK_ENV_PATH}`,
        "/bin/bash",
        "/usr/local/bin/print-env",
      ]);
      expect(unit.stdout).toBe(expected);

      // The clone token is not saved anywhere in the repo's config.
      const config = await exec(["git", "config", "--list", "--local"]);
      expect(config.stdout.includes(githubToken)).toBe(false);

      asked.length = 0;
      // The git credential helper gets a token through the relay for the
      // project's repo, and is refused for another repo.
      const allowed = await exec([
        "sh",
        "-c",
        `printf 'protocol=https\\nhost=github.com\\npath=${REPO}.git\\n\\n' | git credential fill`,
      ]);
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout.includes("username=x-access-token")).toBe(true);
      expect(allowed.stdout.includes(`password=${githubToken}`)).toBe(true);
      // Only a push asks for write. The repo is public, so a fetch needs no
      // token at all; the `credential fill` above asked for read. The push is
      // a dry run, so nothing reaches GitHub.
      const permissions = () =>
        asked.flatMap((r) =>
          r.request.kind === "github" ? [r.request.permission] : [],
        );
      expect(permissions()).toEqual(["read"]);
      expect((await exec(["git", "fetch", "--quiet", "origin"])).exitCode).toBe(
        0,
      );
      expect(permissions()).toEqual(["read"]);
      const push = await exec([
        "git",
        "push",
        "--dry-run",
        "origin",
        "HEAD:refs/heads/hd-incus-test-dry-run",
      ]);
      expect(push.exitCode).toBe(0);
      expect(permissions()).toEqual(["read", "write"]);
      // husk has no sudo.
      expect((await exec(["sudo", "-n", "true"])).exitCode).not.toBe(0);
      const refused = await exec([
        "sh",
        "-c",
        "printf 'protocol=https\\nhost=github.com\\npath=octocat/Hello-World.git\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill",
      ]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain("is not this project's repo");

      // Both sockets are 0600: the relay's owned by husk, the runner's by hd-runner.
      const sockets = await exec([
        "stat",
        "-c",
        "%a %U",
        "/run/holographic-donkey/relay.sock",
        "/run/holographic-donkey/agent-runner.sock",
      ]);
      expect(sockets.stdout).toBe("600 husk\n600 hd-runner\n");

      // An agent-events channel reaches the agent runner in the husk.
      const channel = cp.openStream("incus-test", {
        kind: "agent-events",
        huskId,
      });
      const lines = new LineDecoder();
      const fromRunner: string[] = [];
      channel.onData = (data) => fromRunner.push(...lines.push(data));
      channel.write(
        encodeLine({
          type: "turn.start",
          threadId: "thread-1",
          turnId: "turn-1",
          senderUserId: "user-1",
          text: "hello",
          resumeSessionId: null,
          model: null,
          ghToken: null,
        }),
      );
      for (let i = 0; i < 100 && fromRunner.length === 0; i++)
        await Bun.sleep(100);
      expect(JSON.parse(fromRunner[0] ?? "{}")).toMatchObject({
        type: "turn.started",
        turnId: "turn-1",
      });

      // #369: while turn-1 runs, hd-mcp, as husk, sends tools/list through
      // the relay, and the host agent adds the husk's ID and the turn's ID.
      const listed = await exec([
        "sh",
        "-c",
        `printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | hd-mcp`,
      ]);
      expect(listed.exitCode).toBe(0);
      expect(JSON.parse(listed.stdout)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [{ name: "fake_tool" }] },
      });
      expect(
        cp.mcpRequests.map((r) =>
          JSON.stringify([r.huskId, r.turnId, r.message]),
        ),
      ).toContain(
        JSON.stringify([
          huskId,
          "turn-1",
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
        ]),
      );

      // #238: the image has the Claude Code that build-base.sh pins at
      // /usr/bin/claude, and the runner starts it by that path.
      const pinned = /@anthropic-ai\/claude-code@(\S+)/.exec(
        await Bun.file(
          new URL("../../../husk/build-base.sh", import.meta.url),
        ).text(),
      )?.[1];
      expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
      const version = await root(["/usr/bin/claude", "--version"]);
      expect(version.stdout).toStartWith(`${pinned} `);
      // #1065: opencode and pi at their pins run as husk, in the husk's
      // network, and the opencode plugin is at the opencode version.
      const buildBase = await Bun.file(
        new URL("../../../husk/build-base.sh", import.meta.url),
      ).text();
      const pinOf = (name: string) =>
        new RegExp(
          `\\s${name.replace(/[/.]/g, "\\$&")}@(\\d+\\.\\d+\\.\\d+)`,
        ).exec(buildBase)?.[1];
      const opencodePin = pinOf("opencode-ai") ?? "";
      const piPin = pinOf("@mariozechner/pi-coding-agent") ?? "";
      expect(opencodePin).toMatch(/^\d+\.\d+\.\d+$/);
      expect(piPin).toMatch(/^\d+\.\d+\.\d+$/);
      const opencodeVersion = await exec(["opencode", "--version"]);
      expect([opencodeVersion.exitCode, opencodeVersion.stdout.trim()]).toEqual(
        [0, opencodePin],
      );
      // pi 0.73.1 prints its version on stderr.
      const piVersion = await exec(["pi", "--version"]);
      expect([
        piVersion.exitCode,
        `${piVersion.stdout}${piVersion.stderr}`.trim(),
      ]).toEqual([0, piPin]);
      const plugin = await exec([
        "node",
        "-p",
        'require("/home/husk/.config/opencode/node_modules/@opencode-ai/plugin/package.json").version + " " + require("/home/husk/.config/opencode/package-lock.json").packages[""].dependencies["@opencode-ai/plugin"]',
      ]);
      expect(plugin.stdout.trim()).toBe(`${opencodePin} ${opencodePin}`);
      // The catalog is root's, mode 0644, and parses as JSON for husk.
      const catalog = "/usr/share/holographic-donkey/opencode-models.json";
      expect((await root(["stat", "-c", "%U:%G %a", catalog])).stdout).toBe(
        "root:root 644\n",
      );
      const parsed = await exec([
        "node",
        "-e",
        `const c = JSON.parse(require("fs").readFileSync(${JSON.stringify(catalog)}, "utf8")); process.exit(Object.keys(c.anthropic.models).length > 0 ? 0 : 1)`,
      ]);
      expect(parsed.exitCode).toBe(0);
      // The managed config and instructions are root's, mode 0644, and husk
      // cannot change them.
      const managed = [
        HUSK_FILES.managedOpencodeConfig,
        HUSK_FILES.managedOpencodeAgentsMd,
        HUSK_FILES.managedPiAgentsMd,
      ];
      expect((await root(["stat", "-c", "%U:%G %a", ...managed])).stdout).toBe(
        "root:root 644\n".repeat(3),
      );
      for (const path of managed) {
        for (const command of [
          ["sh", "-c", 'echo x >> "$1"', "sh", path],
          ["rm", "-f", path],
        ]) {
          const refused = await exec(command);
          expect([command, refused.exitCode === 0]).toEqual([command, false]);
          expect(refused.stderr).toContain("Permission denied");
        }
      }
      expect(
        JSON.parse(
          (await exec(["cat", HUSK_FILES.managedOpencodeConfig])).stdout,
        ),
      ).toMatchObject({ autoupdate: false, share: "disabled" });
      expect((await exec(["cat", HUSK_FILES.managedPiAgentsMd])).stdout).toBe(
        (await exec(["cat", "/etc/claude-code/CLAUDE.md"])).stdout,
      );
      // The size that #1065 adds to the base image, for the pull request.
      console.error(
        (
          await root([
            "du",
            "-sm",
            "/usr/lib/node_modules/opencode-ai",
            "/usr/lib/node_modules/@mariozechner",
            "/home/husk/.config/opencode",
            "/usr/share/holographic-donkey",
            "/root/.npm",
          ])
        ).stdout,
      );
      const runnerEnv = await root([
        "sh",
        "-c",
        'tr "\\0" "\\n" < /proc/$(systemctl show -p MainPID --value agent-runner.service)/environ',
      ]);
      expect(runnerEnv.stdout.split("\n")).toContain(
        "HD_CLAUDE_PATH=/usr/bin/claude",
      );

      // The runner started Claude Code as husk, with no capabilities.
      let claude: string[] = [];
      for (let i = 0; i < 50 && claude.length === 0; i++) {
        const procs = await exec([
          "sh",
          "-c",
          'for d in /proc/[0-9]*; do [ "${d#/proc/}" = $$ ] && continue; [ "$(stat -c %U "$d" 2>/dev/null)" = husk ] || continue; c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null); case "$c" in *claude*) echo "$(grep -E "^Cap(Prm|Eff|Amb)" "$d/status" | awk "{print \\$2}" | tr "\\n" " ")$c";; esac; done',
        ]);
        claude = procs.stdout.split("\n").filter(Boolean);
        if (claude.length === 0) await Bun.sleep(200);
      }
      expect(claude.length).toBeGreaterThan(0);
      for (const line of claude) {
        expect(
          line.startsWith(
            "0000000000000000 0000000000000000 0000000000000000 ",
          ),
        ).toBe(true);
      }
      // Stop the turn, so one whole turn goes through the runner: it ends as
      // cancelled, and the ack lets the runner forget it.
      channel.write(
        encodeLine({
          type: "turn.stop",
          turnId: "turn-1",
          outcome: { status: "cancelled" },
        }),
      );
      const ended = () =>
        fromRunner
          .map((line) => JSON.parse(line))
          .find((m) => m.type === "turn.ended" && m.turnId === "turn-1");
      for (let i = 0; i < 100 && !ended(); i++) await Bun.sleep(100);
      expect(ended()).toEqual({
        type: "turn.ended",
        turnId: "turn-1",
        outcome: { status: "cancelled" },
      });
      channel.write(encodeLine({ type: "turn.ack", turnId: "turn-1" }));
      await Bun.sleep(200);
      channel.close();

      // husk cannot open the runner's socket.
      const probe = await exec([
        "node",
        "-e",
        "require('net').connect('/run/holographic-donkey/agent-runner.sock').on('connect',()=>{console.log('connected');process.exit(0)}).on('error',(e)=>{console.log(e.code);process.exit(1)})",
      ]);
      expect(probe.stdout.trim()).toBe("EACCES");

      // Portal channels reach servers that husk runs on 127.0.0.1 and ::1.
      const serve = (host: string, port: number, body: string) =>
        exec([
          "tmux",
          "new-session",
          "-d",
          "-s",
          `portal-${port}`,
          `node -e 'require("http").createServer((q,s)=>s.end(${JSON.stringify(body)}+" "+q.headers.host)).listen(${port},${JSON.stringify(host)})'`,
        ]);
      await serve("127.0.0.1", 4101, "v4");
      await serve("::1", 4102, "v6");
      for (const [port, body] of [
        [4101, "v4"],
        [4102, "v6"],
      ] as const) {
        let response = "";
        let reason: string | undefined;
        for (let attempt = 0; attempt < 50; attempt++) {
          const portal = cp.openStream("incus-test", {
            kind: "portal",
            huskId,
            port,
          });
          response = "";
          portal.onData = (data) => {
            response += new TextDecoder().decode(data);
          };
          const closed = new Promise<string | undefined>((resolve) => {
            portal.onClose = resolve;
          });
          if (attempt === 0) {
            // connect.mjs runs as husk while the channel is open. In a
            // container, `ps` can show the new process as nobody for a short
            // time, before incus exec gives it its UID in the container. So
            // wait for husk, and fail only if it is not husk after 5 s (#1115).
            // Match only the node process. Before it, the Incus attach child
            // has the same argv, but it still has host UID 0 (nobody).
            let users = "";
            let seen = "";
            for (let i = 0; i < 50 && users !== "husk"; i++) {
              seen = (
                await root([
                  "sh",
                  "-c",
                  "ps -eo pid,uid,user:20,comm,args | grep '[c]onnect.mjs --tcp' | awk '$4 == \"node\" {print $1, $2, $3}' | sort -u",
                ])
              ).stdout.trim();
              // Each line is "<pid> <uid> <user>".
              users = [
                ...new Set(seen.split("\n").map((line) => line.split(" ")[2])),
              ]
                .filter(Boolean)
                .join("\n");
              if (users !== "husk") await Bun.sleep(100);
            }
            expect(
              users,
              `node connect.mjs processes as "<pid> <uid> <user>": ${JSON.stringify(seen)}`,
            ).toBe("husk");
          }
          portal.write(
            new TextEncoder().encode(
              `GET / HTTP/1.1\r\nHost: portal.local\r\nConnection: close\r\n\r\n`,
            ),
          );
          reason = await closed;
          if (!reason?.startsWith("Nothing listens")) break;
          // The server in tmux can still be starting.
          await Bun.sleep(200);
        }
        expect(response).toStartWith("HTTP/1.1 200");
        expect(response).toEndWith(`${body} portal.local`);
        expect(reason).toBe(
          `The server on port ${port} in husk ${huskId} closed the connection.`,
        );
      }
      const nothing = cp.openStream("incus-test", {
        kind: "portal",
        huskId,
        port: 4103,
      });
      expect(
        await new Promise<string | undefined>((resolve) => {
          nothing.onClose = resolve;
        }),
      ).toBe(`Nothing listens on port 4103 in husk ${huskId}.`);
      // Login shells of husk get the Vite setting for portal host names.
      const vite = await exec([
        "bash",
        "-lc",
        "printenv __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS",
      ]);
      expect(vite.stdout.trim()).toBe(
        process.env.HD_PORTAL_HOST_SUFFIX ?? ".local",
      );

      // A process keeps running across pause and wake.
      await exec(["tmux", "new-session", "-d", "-s", "keep", "sleep 100000"]);
      const pid = (
        await exec(["tmux", "display", "-p", "-t", "keep", "#{pane_pid}"])
      ).stdout.trim();
      expect(pid).toMatch(/^\d+$/);
      output(await cp.sendJob("incus-test", { kind: "pause", huskId }));
      // A secret removed while the husk is paused leaves it at the wake.
      secrets = SECRETS.slice(1);
      expect(
        (await driver.list()).find((h) => h.huskId === huskId)?.state,
      ).toBe("paused");
      await Bun.sleep(3000);
      output(await cp.sendJob("incus-test", { kind: "wake", huskId }));
      const after = await exec([
        "tmux",
        "display",
        "-p",
        "-t",
        "keep",
        "#{pane_pid}",
      ]);
      expect(after.stdout.trim()).toBe(pid);
      const file = await driver.exec(huskId, ["cat", HUSK_ENV_PATH], {
        user: "root",
      });
      expect(file.stdout.includes("PROBE_QUOTE")).toBe(false);
      expect(file.stdout.includes("PROBE_DOLLAR")).toBe(true);

      output(await cp.sendJob("incus-test", { kind: "delete", huskId }));
      expect((await driver.list()).some((h) => h.huskId === huskId)).toBe(
        false,
      );
      expect(cp.stateReports.map((r) => r.state)).toEqual([
        "creating",
        "running",
        "paused",
        "running",
        "deleted",
      ]);
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
    // Secret names may be in the log; values never are.
    for (const { value } of SECRETS) {
      expect(log.join("\n").includes(value)).toBe(false);
    }
  },
  300_000,
);

test.if(inGroup("a"))(
  "a real husk of an older base VM gets a root-owned /workspace, and a symlink in it fails the step",
  async () => {
    const size = {
      cpus: 1,
      memoryMiB: 1024,
      diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
    };
    const run = async (user: "root" | "husk", script: string) => {
      const out = await driver.exec(workspaceId, ["bash", "-c", script], {
        user,
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    const failure = () =>
      installHuskFiles(driver, workspaceId, { hasRepo: true }).then(
        () => "no error",
        (error: Error) => error.message,
      );
    await driver.spawn(workspaceId, template, size);
    // The base VM from this build-base.sh has the new layout.
    expect(
      await run(
        "root",
        "stat -c '%U:%G %a %F' /workspace /workspace/repo /workspace/worktrees",
      ),
    ).toBe(
      "root:root 755 directory\nhusk:husk 755 directory\nhusk:husk 755 directory\n",
    );
    // A base VM older than #649 and #653: /workspace is husk's, with no
    // worktrees directory.
    await run(
      "root",
      "chown husk:husk /workspace && rmdir /workspace/worktrees",
    );
    await installHuskFiles(driver, workspaceId, { hasRepo: true });
    expect(
      await run(
        "root",
        "stat -c '%U:%G %a %F' /workspace /workspace/repo /workspace/worktrees",
      ),
    ).toBe(
      "root:root 755 directory\nhusk:husk 755 directory\nhusk:husk 755 directory\n",
    );

    // Hostile code as husk in a husk whose /workspace is husk's replaces a
    // path with a link to /etc. The step fails, and /etc is not changed.
    const etc = await run("root", "stat -c '%U:%G %a' /etc");
    for (const [plant, error] of [
      [
        "rmdir /workspace/worktrees && ln -s /etc /workspace/worktrees",
        "/workspace/worktrees is a symlink",
      ],
      [
        "mv /workspace/repo /workspace/repo.old && ln -s /etc /workspace/repo",
        "/workspace/repo is a symlink",
      ],
    ] as const) {
      await run(
        "root",
        "chown husk:husk /workspace && rm -rf /workspace/worktrees /workspace/repo.old && if [ -L /workspace/repo ]; then rm /workspace/repo; fi && mkdir -p /workspace/repo /workspace/worktrees && chown husk:husk /workspace/repo /workspace/worktrees",
      );
      await run("husk", plant);
      expect(await failure()).toContain(error);
      expect(await run("root", "stat -c '%U:%G %a' /etc")).toBe(etc);
      // The step made /workspace root's before it found the link.
      expect(await run("root", "stat -c '%U:%G %a' /workspace")).toBe(
        "root:root 755\n",
      );
    }
    await driver.remove(workspaceId);
  },
  300_000,
);

test.if(inGroup("b"))(
  "a build-template job builds a project template, replaces it, and a spawn refuses one from an older base VM",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const buildTokens: TokenRequest[] = [];
    const cp = new FakeControlPlane({
      heartbeatIntervalMs: 60_000,
      tokens: (request) => {
        if (request.huskId.startsWith("build:")) buildTokens.push(request);
        return {
          ok: true,
          kind: "github",
          token: githubToken,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          identity: { kind: "creator", login: "ceceradio" },
        };
      },
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const stamp = Date.now();
    const testProject = {
      id: `template-test-${stamp}`,
      repo: REPO,
      baseBranch: "main",
      huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
      githubIdentity: "creator" as const,
      nestedIncus: false,
    };
    const buildAt = async (baseCommit: string, jobId: string) => {
      const out = output(
        await cp.sendJob(
          "incus-test",
          {
            kind: "build-template",
            project: testProject,
            baseCommit,
            secretsVersion: 0,
          },
          jobId,
        ),
      );
      if (out.kind !== "build-template") throw new Error("not a build result");
      made.templates.add(out.template);
      return out.template;
    };
    const spawnFrom = (id: string, tpl: string) => {
      made.husks.add(id);
      return cp.sendJob("incus-test", {
        kind: "spawn",
        huskId: id,
        project: testProject,
        template: tpl,
        size: testProject.huskSize,
        gpus: 0,
      });
    };

    try {
      // The repo's own .agents/setup installs Bun in husk's home.
      const heads = Bun.spawnSync([
        "git",
        "ls-remote",
        `https://github.com/${REPO}.git`,
        "refs/heads/main",
      ]);
      const head = heads.stdout.toString().split("\t")[0] ?? "";
      expect(head).toMatch(/^[0-9a-f]{40}$/);

      let started = Date.now();
      const first = await buildAt(head, `build:${stamp}:1`);
      console.error(`first build took ${Date.now() - started} ms`);
      // The build asked for a read token with its job ID, and only that.
      expect(buildTokens.map((r) => [r.huskId, r.request])).toEqual([
        [
          `build:${stamp}:1`,
          { kind: "github", repo: REPO, permission: "read" },
        ],
      ]);
      // The template holds 256 MiB and 1 CPU of the project's limits.
      const config = (
        await Bun.$`incus --project ${project} config show -- ${first}`.text()
      ).toString();
      expect(config).toContain('limits.cpu: "1"');
      expect(config).toContain("limits.memory: 256MiB");

      // A husk from the template has what setup wrote.
      const husk1 = `${huskId}-a`;
      output(await spawnFrom(husk1, first));
      const bun = await driver.exec(
        husk1,
        [
          "bash",
          "-lc",
          "test -x /home/husk/.bun/bin/bun && stat -c %U /home/husk/.bun/bin/bun",
        ],
        { user: "husk" },
      );
      expect(bun.stdout.trim()).toBe("husk");

      // #226: setup adds ~/.bun/bin to PATH only in ~/.bashrc. The build
      // recorded the login shell's PATH in a file that husk cannot change.
      const asRoot = (script: string) =>
        driver.exec(husk1, ["bash", "-c", script], { user: "root" });
      expect(
        (
          await asRoot(
            `stat -c '%U:%G %a' -- ${AGENT_PATH_FILE} "$(dirname ${AGENT_PATH_FILE})"`,
          )
        ).stdout,
      ).toBe("root:root 644\nroot:root 755\n");
      expect((await asRoot(`cat ${AGENT_PATH_FILE}`)).stdout).toContain(
        "/home/husk/.bun/bin:",
      );
      const change = await driver.exec(
        husk1,
        [
          "sh",
          "-c",
          `echo /tmp >> ${AGENT_PATH_FILE} || rm -f ${AGENT_PATH_FILE} || mv ${AGENT_PATH_FILE} /tmp/x`,
        ],
        { user: "husk" },
      );
      expect(change.exitCode).not.toBe(0);
      // #407: on the Ubuntu 26.04 base, setup installs Ubuntu's own
      // postgresql-18, with no PGDG apt source.
      const postgres = await asRoot(
        "/usr/lib/postgresql/18/bin/postgres --version && ls /etc/apt/sources.list.d",
      );
      expect(postgres.stdout).toMatch(
        /^postgres \(PostgreSQL\) 18\.\d+ \(Ubuntu 18\./,
      );
      expect(postgres.stdout).not.toContain("pgdg");
      // A stand-in for Claude Code runs a non-interactive shell, as the Bash
      // tool does, and finds bun by name. It also finds gh, which is the
      // wrapper (#269), and no GH_TOKEN, also when turn.start has a ghToken
      // (#1003). A bash that the runner starts can read husk-env.sh,
      // because its stdin is a socket, so sh (dash) checks that
      // agent-runner.env alone gives XDG_RUNTIME_DIR and
      // DBUS_SESSION_BUS_ADDRESS for systemctl --user (#265).
      // It also writes its own PATH (#238).
      const probe = `#!/bin/sh
printf %s "$PATH" > /tmp/claude-path
bash -c 'command -v bun && bun --version' > /tmp/path-probe 2>&1
bash -c 'command -v gh; gh --version 2>/dev/null | head -n 1; printf "%s\\n" "\${GH_TOKEN-<unset>}"' > /tmp/gh-probe 2>&1
sh -c 'systemctl --user is-system-running' > /tmp/systemd-probe 2>&1
IFS= read -r line
echo '{"type":"system","subtype":"init","session_id":"session-sh","model":"fake"}'
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"session-sh","result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
`;
      const install = await driver.exec(
        husk1,
        [
          "bash",
          "-c",
          "cat > /usr/local/bin/hd-path-probe && chmod 755 /usr/local/bin/hd-path-probe && echo HD_CLAUDE_PATH=/usr/local/bin/hd-path-probe >> /etc/holographic-donkey/agent-runner.env && systemctl restart agent-runner.service",
        ],
        { user: "root", stdin: probe },
      );
      expect(install.stderr).toBe("");
      const channel = cp.openStream("incus-test", {
        kind: "agent-events",
        huskId: husk1,
      });
      const lines = new LineDecoder();
      const fromRunner: string[] = [];
      channel.onData = (data) => fromRunner.push(...lines.push(data));
      channel.write(
        encodeLine({
          type: "turn.start",
          threadId: "thread-path",
          turnId: "turn-path",
          senderUserId: "user-1",
          text: "which bun",
          resumeSessionId: null,
          model: null,
          ghToken: "test-gh-token-not-real",
        }),
      );
      const ended = () =>
        fromRunner
          .map((line) => JSON.parse(line))
          .find((m) => m.type === "turn.ended");
      for (let i = 0; i < 100 && !ended(); i++) await Bun.sleep(100);
      expect(ended()?.outcome).toEqual({ status: "completed" });
      channel.close();
      expect((await asRoot("cat /tmp/path-probe")).stdout).toMatch(
        /^\/home\/husk\/\.bun\/bin\/bun\n\d+\.\d+\.\d+\n$/,
      );
      expect((await asRoot("cat /tmp/gh-probe")).stdout).toMatch(
        /^\/usr\/local\/bin\/gh\ngh version \d+\.\d+\.\d+ .*\n<unset>\n$/,
      );
      expect((await asRoot("cat /tmp/systemd-probe")).stdout).toBe("running\n");
      // The stand-in got the recorded PATH, not the fallback list (#238).
      const recorded = (await asRoot(`cat ${AGENT_PATH_FILE}`)).stdout;
      expect((await asRoot("cat /tmp/claude-path")).stdout).toBe(recorded);
      expect(
        (await asRoot("journalctl -u agent-runner.service --no-pager -o cat"))
          .stdout,
      ).not.toContain("fallback PATH");
      // #238: the build's write script replaces a file, a folder, or a link
      // that setup (root) left at the path, and leaves root:root 644. A link
      // stays a link: its target does not change. The file starts as
      // husk:husk 600, so the check shows that the script sets the owner and
      // the mode. The link at the temporary file `.new` points outside the
      // folder: the script must not write through it, and the final file must
      // be a regular file, not the link. The target is in husk's home, not in
      // /tmp: the sticky /tmp and protected_regular would make root's write
      // through the link fail, and a failed write hides a changed target.
      await asRoot(
        "printf target > /home/husk/hd-link-target && chown husk:husk /home/husk/hd-link-target && chmod 600 /home/husk/hd-link-target",
      );
      for (const plant of [
        `printf planted > ${AGENT_PATH_FILE} && chown husk:husk ${AGENT_PATH_FILE} && chmod 600 ${AGENT_PATH_FILE}`,
        `mkdir ${AGENT_PATH_FILE} && touch ${AGENT_PATH_FILE}/x`,
        `ln -s /home/husk/hd-link-target ${AGENT_PATH_FILE}`,
        `ln -s /home/husk/hd-link-target ${AGENT_PATH_FILE}.new`,
      ]) {
        expect(
          (
            await asRoot(
              `rm -rf -- ${AGENT_PATH_FILE} ${AGENT_PATH_FILE}.new && ${plant}`,
            )
          ).exitCode,
        ).toBe(0);
        const write = await driver.exec(
          husk1,
          ["bash", "-c", WRITE_AGENT_PATH_SCRIPT, "bash", AGENT_PATH_FILE],
          { user: "root", stdin: recorded },
        );
        expect(write.exitCode).toBe(0);
        expect(
          (
            await asRoot(
              `stat -c '%F %U:%G %a' -- ${AGENT_PATH_FILE}; cat ${AGENT_PATH_FILE}`,
            )
          ).stdout,
        ).toBe(`regular file root:root 644\n${recorded}`);
      }
      expect(
        (
          await asRoot(
            "stat -c '%U:%G %a' /home/husk/hd-link-target; cat /home/husk/hd-link-target",
          )
        ).stdout,
      ).toBe("husk:husk 600\ntarget");
      // A shell of husk outside the turn, such as the terminal's, has no token.
      const shell = await driver.exec(
        husk1,
        ["bash", "-lc", "printenv GH_TOKEN || echo unset"],
        { user: "husk" },
      );
      expect(shell.stdout).toBe("unset\n");

      const parent = (
        await driver.exec(husk1, ["git", "rev-parse", `${head}~1`], {
          user: "husk",
          cwd: "/workspace/repo",
        })
      ).stdout.trim();
      expect(parent).toMatch(/^[0-9a-f]{40}$/);
      await driver.remove(husk1);

      // A second build at another commit. While it runs, the first
      // template stays. After the save, the first template is gone. The
      // test keeps at most three VMs, for the project's disk limit, so a
      // spawn during the build is tested with a stub in incus-driver.test.ts.
      started = Date.now();
      let building = true;
      const second = buildAt(parent, `build:${stamp}:2`).finally(() => {
        building = false;
      });
      let sawBoth = false;
      while (building && !sawBoth) {
        const names =
          await Bun.$`incus --project ${project} list --format csv --columns n`.text();
        sawBoth =
          names.includes("husk-build-") &&
          (await driver.templateState(first)) === "current";
        await Bun.sleep(500);
      }
      expect(sawBoth).toBe(true);
      const secondName = await second;
      console.error(`second build took ${Date.now() - started} ms`);
      expect(secondName).not.toBe(first);
      expect(await driver.templateState(first)).toBe("missing");
      expect(await driver.templateState(secondName)).toBe("current");

      // After the base VM is rebuilt, a spawn from an older template fails
      // with no-template and deletes it. A copy of the second template with
      // a changed UUID plays the rebuild. The spawn copies nothing, so the
      // test still keeps at most three VMs with the base VM.
      const stale = `tpl-stale-${stamp}`;
      made.templates.add(stale);
      await Bun.$`incus --project ${project} copy --instance-only -c ${BASE_UUID_KEY}=00000000-0000-0000-0000-000000000000 -- ${secondName} ${stale}`;
      const husk3 = `${huskId}-c`;
      const refused = await spawnFrom(husk3, stale);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("no-template");
      expect(await driver.templateState(stale)).toBe("missing");
      expect(await driver.templateState(secondName)).toBe("current");

      // templates.prune (#212) deletes the templates of a deleted project.
      // A spawn that copies the template at the same time succeeds, because
      // the delete waits for the copy. The husk keeps the template's project
      // key, but it is not a template, so the prune does not delete it. A
      // new project ID on the second template plays the deleted project.
      const deletedProject = crypto.randomUUID();
      await Bun.$`incus --project ${project} config set -- ${secondName} ${TEMPLATE_PROJECT_KEY}=${deletedProject}`;
      const husk2 = `${huskId}-b`;
      const spawned = spawnFrom(husk2, secondName);
      cp.pruneTemplates("incus-test", [deletedProject]);
      output(await spawned);
      for (
        let i = 0;
        i < 120 && (await driver.templateState(secondName)) !== "missing";
        i++
      ) {
        await Bun.sleep(500);
      }
      expect(await driver.templateState(secondName)).toBe("missing");
      const alive = await driver.exec(husk2, ["true"], { user: "husk" });
      expect(alive.exitCode).toBe(0);
      await driver.remove(husk2);

      // No build VM is left.
      const left = (
        await Bun.$`incus --project ${project} list --format csv --columns n`.text()
      )
        .split("\n")
        .filter((n) => n.startsWith("husk-build-"));
      expect(left).toEqual([]);
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
    expect(log.join("\n").includes(githubToken)).toBe(false);
  },
  1_200_000,
);

/** The project's memory usage in MiB, as Incus counts it for its limits. */
async function memoryUsageMiB(): Promise<number> {
  return (await projectMemory()).usage / 1024 / 1024;
}

/** The project's memory limit in MiB, or -1 if it has none. */
async function memoryLimitMiB(): Promise<number> {
  const { limit } = await projectMemory();
  return limit < 0 ? -1 : limit / 1024 / 1024;
}

async function projectMemory(): Promise<{ usage: number; limit: number }> {
  const proc = Bun.spawnSync([
    "incus",
    "query",
    `/1.0/projects/${project}/state?project=${project}`,
  ]);
  const state = JSON.parse(proc.stdout.toString());
  return state.resources.memory;
}

test.if(inGroup("b"))(
  "a real husk stops with a backup and a shrunk quota, wakes, and its work comes back in the thread's next husk",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      backupDir,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({ tokens, heartbeatIntervalMs: 60_000 });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");
    const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
    const spawnJob = (id: string, restoreFrom?: string): Job => ({
      kind: "spawn",
      huskId: id,
      project: {
        id: "project-1",
        repo: REPO,
        baseBranch: "main",
        huskSize: size,
        githubIdentity: "creator",
        nestedIncus: false,
      },
      template,
      size,
      gpus: 0,
      ...(restoreFrom ? { restoreFrom } : {}),
    });
    const sh = async (id: string, script: string) => {
      const out = await driver.exec(id, ["bash", "-c", script], {
        user: "husk",
        cwd: "/workspace/repo",
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    try {
      output(await cp.sendJob("incus-test", spawnJob(stopId)));
      // The five kinds of work, a resume script that sleeps 60 s and then
      // logs its end, and a symlink out of the repo.
      await sh(
        stopId,
        `set -e
git config user.email t@t; git config user.name t
git checkout -qb hd-backup-test
echo unpushed > unpushed.txt; git add unpushed.txt; git commit -qm unpushed
echo changed >> README.md
echo untracked > untracked.txt
mkdir -p .amp/in/orb-backup .agents
echo orb > .amp/in/orb-backup/kept.txt
ln -s /etc/shadow .amp/in/orb-backup/shadow
ln -s /etc escape
printf '#!/bin/sh\\necho resume ran as $(id -un)\\nsleep 60\\necho resume ended\\n' > .agents/resume
chmod 755 .agents/resume
mkdir -p ~/.claude/projects/-workspace-repo
echo '{"turn":1}' > ~/.claude/projects/-workspace-repo/session.jsonl
git worktree add -qb hd-sub-test /workspace/worktrees/wt1
cd /workspace/worktrees/wt1
echo sub > sub.txt; git add sub.txt; git commit -qm sub-unpushed
echo sub-untracked > sub-untracked.txt`,
      );

      const before = await memoryUsageMiB();
      const stopped = output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: stopId }),
      );
      if (stopped.kind !== "stop") throw new Error("not a stop result");
      expect(stopped.backup?.dropped).toEqual([]);
      expect(existsSync(backupFile(backupDir, stopId))).toBe(true);
      // The project's memory usage counts 256 MiB for the stopped husk.
      expect(before - (await memoryUsageMiB())).toBe(1024 - 256);
      const configGet = (key: string) =>
        Bun.spawnSync([
          "incus",
          "--project",
          project,
          "config",
          "get",
          "--",
          vmName(stopId),
          key,
        ])
          .stdout.toString()
          .trim();
      const saved = configGet(SIZE_KEY);
      expect(JSON.parse(saved)).toEqual({ cpu: "1", memory: "1024MiB" });
      // A second stop of the stopped VM writes no backup, keeps the saved
      // size, and does not save the shrunk size over it.
      const again = output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: stopId }),
      );
      expect(again).toEqual({ kind: "stop", huskId: stopId, backup: null });
      expect(configGet(SIZE_KEY)).toBe(saved);
      expect(configGet("limits.memory")).toBe("256MiB");
      expect(configGet("limits.cpu")).toBe("1");

      // The wake sets the size back and runs .agents/resume, but waits for
      // it only RESUME_WAIT_SECONDS (#836). The script sleeps 60 s, so it
      // still runs when the wake returns: its log has the start line and not
      // the end line. This does not depend on how fast the host boots a VM.
      const started = Date.now();
      output(await cp.sendJob("incus-test", { kind: "wake", huskId: stopId }));
      const resumeLog = (
        await driver.exec(stopId, ["cat", RESUME_LOG], { user: "root" })
      ).stdout;
      const took = Date.now() - started;
      console.error(`wake took ${took} ms`);
      expect(resumeLog).toContain("resume ran as husk");
      expect(resumeLog).not.toContain("resume ended");
      // Only a guard against a hang, not a time check of the boot.
      expect(took).toBeLessThan(120_000);
      expect((await memoryUsageMiB()) - before).toBe(0);
      const owner = await driver.exec(
        stopId,
        ["stat", "-c", "%U", RESUME_LOG],
        { user: "root" },
      );
      expect(owner.stdout.trim()).toBe("husk");

      output(await cp.sendJob("incus-test", { kind: "stop", huskId: stopId }));
      output(
        await cp.sendJob("incus-test", {
          kind: "delete",
          huskId: stopId,
          keepBackup: true,
        }),
      );
      const restored = output(
        await cp.sendJob("incus-test", spawnJob(restoreId, stopId)),
      );
      expect(restored).toEqual({
        kind: "spawn",
        huskId: restoreId,
        restored: true,
      });
      expect(existsSync(backupFile(backupDir, stopId))).toBe(false);
      const state = await sh(
        restoreId,
        `git branch --show-current
git log -1 --format=%s
tail -1 README.md
cat untracked.txt .amp/in/orb-backup/kept.txt ~/.claude/projects/-workspace-repo/session.jsonl
readlink escape
test -e .amp/in/orb-backup/shadow && echo shadow || echo no-shadow`,
      );
      expect(state).toBe(
        'hd-backup-test\nunpushed\nchanged\nuntracked\norb\n{"turn":1}\n/etc\nno-shadow\n',
      );
      // The worktree comes back in the root-owned /workspace (#653).
      expect(
        await sh(
          restoreId,
          `cd /workspace/worktrees/wt1
git branch --show-current
git log -1 --format=%s
cat sub-untracked.txt
stat -c '%U:%G %a' /workspace`,
        ),
      ).toBe("hd-sub-test\nsub-unpushed\nsub-untracked\nroot:root 755\n");
      // The resume script came back with the repo, and ran after the spawn.
      expect(
        (await driver.exec(restoreId, ["cat", RESUME_LOG], { user: "root" }))
          .stdout,
      ).toContain("resume ran as husk");

      // A wake that Incus refuses for lack of quota fails with no-capacity,
      // and the husk stays stopped and shrunk. Only a project with a memory
      // limit refuses it. husk's restricted project in a nested husk (#417)
      // has none, and husk cannot set one, so the check is skipped there.
      if ((await memoryLimitMiB()) < 0) {
        console.error(
          `project ${project} has no memory limit; the no-capacity wake check is skipped`,
        );
        output(
          await cp.sendJob("incus-test", { kind: "delete", huskId: restoreId }),
        );
        return;
      }
      output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: restoreId }),
      );
      const incus = (...args: string[]) =>
        Bun.spawnSync(["incus", "--project", project, ...args])
          .stdout.toString()
          .trim();
      incus(
        "config",
        "set",
        "--",
        vmName(restoreId),
        `${SIZE_KEY}={"cpu":"1","memory":"1000GiB"}`,
      );
      const refused = await cp.sendJob("incus-test", {
        kind: "wake",
        huskId: restoreId,
      });
      expect(refused.ok ? undefined : refused.error.code).toBe("no-capacity");
      expect(agent.huskState(restoreId)).toBe("stopped");
      expect(
        incus("config", "get", "--", vmName(restoreId), "limits.memory"),
      ).toBe("256MiB");
      expect(
        (await driver.list()).find((h) => h.huskId === restoreId)?.state,
      ).toBe("stopped");

      output(
        await cp.sendJob("incus-test", { kind: "delete", huskId: restoreId }),
      );
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  600_000,
);

// Two commits of REPO that only a pull request ref has: the heads of the
// squash-merged pull requests #700 and #722, whose branches GitHub deleted.
// #716 failed on the head of #700. The test token can only read, so the
// test cannot push a branch and delete it; these commits are in the same
// state as a pushed head after a squash merge.
const SHA_ONLY_HEAD = "02ec6da9de163fecca47c7480b8095b420a9caf7";
const SHA_ONLY_WORKTREE_HEAD = "4fd82882ddb67f3df172e85e9faa1ddb2f6ec0e1";

test.if(inGroup("a"))(
  "a restore in a real husk fetches by its SHA a pushed head and a pushed worktree head whose branches are gone, and logs one line (#716, #1008)",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      backupDir,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({ tokens, heartbeatIntervalMs: 60_000 });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");
    const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
    const spawnJob = (id: string, restoreFrom?: string): Job => ({
      kind: "spawn",
      huskId: id,
      project: {
        id: "project-1",
        repo: REPO,
        baseBranch: "main",
        huskSize: size,
        githubIdentity: "creator",
        nestedIncus: false,
      },
      template,
      size,
      gpus: 0,
      ...(restoreFrom ? { restoreFrom } : {}),
    });
    const sh = async (id: string, script: string) => {
      const out = await driver.exec(id, ["bash", "-c", script], {
        user: "husk",
        cwd: "/workspace/repo",
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    const head = SHA_ONLY_HEAD;
    const worktreeHead = SHA_ONLY_WORKTREE_HEAD;
    // The commit, its subject, and the status of the tree, of the repo and
    // of the worktree.
    const stateScript = `set -e
git log -1 --format='%H %s'
git branch --show-current
git status --porcelain
cd /workspace/worktrees/wt716
git log -1 --format='%H %s'
git branch --show-current
git status --porcelain`;
    try {
      output(await cp.sendJob("incus-test", spawnJob(shaStopId)));
      // As a thread does: it fetches and checks out the commits, and has
      // pushed them, so its clone has a remote-tracking branch for each.
      // First, no branch of origin has them, so only a fetch by the SHA can
      // get them in the next husk.
      await sh(
        shaStopId,
        `set -e
git fetch --quiet origin '+refs/heads/*:refs/remotes/origin/*'
git fetch --quiet origin ${head} ${worktreeHead}
test -z "$(git branch -r --contains ${head})"
test -z "$(git branch -r --contains ${worktreeHead})"
git checkout -qB hd-716-test ${head}
git update-ref refs/remotes/origin/hd-716-test ${head}
git worktree add -qB hd-716-sub /workspace/worktrees/wt716 ${worktreeHead}
git update-ref refs/remotes/origin/hd-716-sub ${worktreeHead}`,
      );
      const before = await sh(shaStopId, stateScript);
      expect(before.split("\n")).toEqual([
        expect.stringMatching(new RegExp(`^${head} `)),
        "hd-716-test",
        expect.stringMatching(new RegExp(`^${worktreeHead} `)),
        "hd-716-sub",
        "",
      ]);

      output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: shaStopId }),
      );
      // The backup has no bundle: the commits were pushed.
      const file = readFileSync(backupFile(backupDir, shaStopId));
      const header = JSON.parse(file.subarray(0, file.indexOf(10)).toString());
      const parts = header.parts.map((part: { name: string }) => part.name);
      expect(parts).toContain("worktrees");
      expect(parts).not.toContain("git");
      output(
        await cp.sendJob("incus-test", {
          kind: "delete",
          huskId: shaStopId,
          keepBackup: true,
        }),
      );
      expect(restoreLines(log)).toEqual([]);

      expect(
        output(
          await cp.sendJob("incus-test", spawnJob(shaRestoreId, shaStopId)),
        ),
      ).toEqual({ kind: "spawn", huskId: shaRestoreId, restored: true });
      // The same commits and branches, and a clean tree.
      expect(await sh(shaRestoreId, stateScript)).toBe(before);
      expect(restoreLines(log)).toEqual([
        expect.stringMatching(
          new RegExp(
            `^restore of husk ${shaRestoreId} from husk ${shaStopId}: ok in \\d+ ms$`,
          ),
        ),
      ]);
      expect(log.join("\n").includes(githubToken)).toBe(false);

      output(
        await cp.sendJob("incus-test", {
          kind: "delete",
          huskId: shaRestoreId,
        }),
      );
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  600_000,
);

/** The host agent's log lines of restores (#1008). */
function restoreLines(log: string[]): string[] {
  return log.filter((line) => line.startsWith("restore of "));
}

test.if(inGroup("b"))(
  "a build gives .agents/setup the project's secrets, never in incus arguments, and the template has no env file",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    // A dummy value with characters that a shell could misread.
    const value = `setup-secret-not-real 'q' "d" $HOME \\ end`;
    // The test plays a repo whose .agents/setup writes the value to a file,
    // prints it, and copies the env to /home/husk/.env. It replaces the
    // clone's setup just before the setup wrapper runs.
    const setupScript = `#!/usr/bin/env bash
set -eu
printf %s "$PROBE_SETUP" > /home/husk/setup-saw
if [ -e /run/holographic-donkey/setup.env ]; then echo present; else echo gone; fi > /home/husk/setup-env-seen
env | grep '^PROBE_SETUP=' > /home/husk/.env
mkdir -p /home/husk/.config/systemd/user/default.target.wants
printf '[Service]\\nExecStart=/bin/sleep infinity\\n' > /home/husk/.config/systemd/user/hd-svc-planted.service
ln -sf ../hd-svc-planted.service /home/husk/.config/systemd/user/default.target.wants/hd-svc-planted.service
echo "setup sees $PROBE_SETUP"
sleep 5
`;
    class SetupDriver extends IncusDriver {
      override async exec(
        id: string,
        command: string[],
        options: Parameters<IncusDriver["exec"]>[2],
      ) {
        if (command[2]?.includes("exec ./.agents/setup")) {
          const write = await super.exec(
            id,
            [
              "bash",
              "-c",
              "mkdir -p .agents && cat > .agents/setup && chmod 755 .agents/setup",
            ],
            { user: "root", cwd: "/workspace/repo", stdin: setupScript },
          );
          if (write.exitCode !== 0) throw new Error(write.stderr);
        }
        return super.exec(id, command, options);
      }
    }
    const setupDriver = new SetupDriver({ project, base: template, kind });
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver: setupDriver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const envAsked: string[] = [];
    const cp = new FakeControlPlane({
      heartbeatIntervalMs: 60_000,
      tokens: () => ({
        ok: true,
        kind: "github",
        token: githubToken,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        identity: { kind: "creator", login: "ceceradio" },
      }),
      env: (request) => {
        envAsked.push(request.huskId);
        return {
          ok: true,
          entries: [{ name: "PROBE_SETUP", value }],
          portalUrl: null,
          threadId: null,
        };
      },
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const stamp = Date.now();
    const testProject = {
      id: `setup-secrets-test-${stamp}`,
      repo: REPO,
      baseBranch: "main",
      huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
      githubIdentity: "creator" as const,
      nestedIncus: false,
    };
    const heads = Bun.spawnSync([
      "git",
      "ls-remote",
      `https://github.com/${REPO}.git`,
      "refs/heads/main",
    ]);
    const head = heads.stdout.toString().split("\t")[0] ?? "";
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const buildAt = async (secretsVersion: number, jobId: string) => {
      const out = output(
        await cp.sendJob(
          "incus-test",
          {
            kind: "build-template",
            project: testProject,
            baseCommit: head,
            secretsVersion,
          },
          jobId,
        ),
      );
      if (out.kind !== "build-template") throw new Error("not a build result");
      made.templates.add(out.template);
      return out.template;
    };

    // Reads every process's arguments on this host while the build runs.
    // `incus exec` of the setup wrapper shows that setup runs.
    let building = true;
    let scans = 0;
    let scansInSetup = 0;
    const withValue: string[] = [];
    const scan = (async () => {
      while (building) {
        let inSetup = false;
        for (const pid of readdirSync("/proc")) {
          if (!/^\d+$/.test(pid)) continue;
          let args: string;
          try {
            args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
          } catch {
            continue;
          }
          if (args.includes("setup-secret-not-real")) withValue.push(pid);
          if (args.startsWith("incus\0") && args.includes("./.agents/setup")) {
            inSetup = true;
          }
        }
        scans++;
        if (inSetup) scansInSetup++;
        await Bun.sleep(100);
      }
    })();

    const husk = `${huskId}-setup`;
    try {
      const first = await buildAt(3, `build:${stamp}:s3`).finally(() => {
        building = false;
      });
      await scan;
      expect(first.endsWith("-s3")).toBe(true);
      expect(envAsked).toEqual([`build:${stamp}:s3`]);
      console.error(`${scans} scans, ${scansInSetup} while setup ran`);
      expect(scansInSetup).toBeGreaterThan(0);
      expect(withValue).toEqual([]);

      // A copy of the template, started without a spawn job, so no host
      // agent step writes ~/.env, shows what the template holds.
      made.husks.add(husk);
      await driver.spawn(husk, first, testProject.huskSize);
      const read = async (script: string) =>
        (await driver.exec(husk, ["bash", "-c", script], { user: "root" }))
          .stdout;
      expect(await read("cat /home/husk/setup-saw")).toBe(value);
      expect(await read("cat /home/husk/setup-env-seen")).toBe("gone\n");
      expect(
        await read(
          `for f in ${HUSK_ENV_PATH} /run/holographic-donkey/setup.env; do if [ -e "$f" ]; then echo "$f"; fi; done`,
        ),
      ).toBe("");
      // The hd-svc-* unit that setup wrote, and its link, are gone.
      expect(
        await read(
          "find /home/husk/.config/systemd/user -name 'hd-svc-*' 2>/dev/null",
        ),
      ).toBe("");
      await driver.remove(husk);

      // A rebuild after a secret change gets a new name, and the older
      // template is deleted after the save.
      const second = await buildAt(4, `build:${stamp}:s4`);
      expect(second.endsWith("-s4")).toBe(true);
      expect(await driver.templateState(second)).toBe("current");
      expect(await driver.templateState(first)).toBe("missing");
    } finally {
      building = false;
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
    const text = log.join("\n");
    expect(text.includes("setup-secret-not-real")).toBe(false);
    expect(text.includes(githubToken)).toBe(false);
    // Setup printed the value; the log has it masked.
    expect(text).toContain("setup sees [secret PROBE_SETUP]");
  },
  1_200_000,
);

test.if(inGroup("a") && vmOnly)(
  "a build with nested Incus on gives the husk Incus, and husk boots a test VM inside it as Claude Code would (#417)",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    // A fast stand-in for the repo's .agents/setup: it shows that Incus is
    // installed before setup runs.
    class NestedDriver extends IncusDriver {
      override async exec(
        id: string,
        command: string[],
        options: Parameters<IncusDriver["exec"]>[2],
      ) {
        if (command[2]?.includes("exec ./.agents/setup")) {
          const write = await super.exec(
            id,
            [
              "bash",
              "-c",
              "mkdir -p .agents && cat > .agents/setup && chmod 755 .agents/setup",
            ],
            {
              user: "root",
              cwd: "/workspace/repo",
              stdin: "#!/bin/sh\nincus version > /home/husk/setup-incus\n",
            },
          );
          if (write.exitCode !== 0) throw new Error(write.stderr);
        }
        return super.exec(id, command, options);
      }
    }
    const nestedDriver = new NestedDriver({ project, base: template, kind });
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver: nestedDriver,
      backupDir,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({
      heartbeatIntervalMs: 60_000,
      tokens: (request) =>
        request.huskId.startsWith("build:")
          ? tokens({ ...request, huskId })
          : tokens(request),
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const stamp = Date.now();
    // The husk holds its own Incus, about 0.5 GiB, and a 1 GiB test VM.
    const size = { cpus: 2, memoryMiB: 3072, diskGiB: 10 };
    const nestedProject = {
      id: `nested-incus-test-${stamp}`,
      repo: REPO,
      baseBranch: "main",
      huskSize: size,
      githubIdentity: "creator" as const,
      nestedIncus: true,
    };
    const heads = Bun.spawnSync([
      "git",
      "ls-remote",
      `https://github.com/${REPO}.git`,
      "refs/heads/main",
    ]);
    const head = heads.stdout.toString().split("\t")[0] ?? "";
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    // As Claude Code runs (see the services test): in a copy of the runner
    // unit's sandbox, as husk through setpriv with no supplementary groups.
    const asAgent = (script: string) =>
      nestedDriver.exec(
        nestedId,
        [
          "bash",
          "-c",
          `systemd-run --quiet --wait --pipe \\
  -p User=hd-runner -p Group=hd-runner \\
  -p AmbientCapabilities='CAP_SETUID CAP_SETGID CAP_SETPCAP' \\
  -p CapabilityBoundingSet='CAP_SETUID CAP_SETGID CAP_SETPCAP' \\
  -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=read-only \\
  -p ReadWritePaths='/workspace/repo -/workspace/worktrees /home/husk /tmp' -p PrivateDevices=yes \\
  -p ReadOnlyPaths='/sys/kernel /sys/devices /sys/module /sys/power /sys/firmware /sys/block /sys/bus /sys/class /sys/dev /sys/fs' \\
  -p ProtectKernelTunables=yes -p ProtectControlGroups=yes \\
  -p WorkingDirectory=/workspace/repo \\
  setpriv --reuid=husk --regid=husk --clear-groups --no-new-privs \\
    --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- \\
  env HOME=/home/husk bash -euc "$1"`,
          "bash",
          script,
        ],
        { user: "root", timeoutMs: 600_000 },
      );
    // The CI project has a 40 GiB disk limit. afterEach deletes the
    // templates and husks of earlier tests.
    let nestedTemplate = "";
    try {
      const out = output(
        await cp.sendJob(
          "incus-test",
          {
            kind: "build-template",
            project: nestedProject,
            baseCommit: head,
            secretsVersion: 0,
          },
          `build:${stamp}:nested`,
        ),
      );
      if (out.kind !== "build-template") throw new Error("not a build result");
      nestedTemplate = out.template;
      expect(nestedTemplate.endsWith("-s0-n")).toBe(true);

      output(
        await cp.sendJob("incus-test", {
          kind: "spawn",
          huskId: nestedId,
          project: nestedProject,
          template: nestedTemplate,
          size,
          gpus: 0,
        }),
      );
      const setupSaw = await nestedDriver.exec(
        nestedId,
        ["cat", "/home/husk/setup-incus"],
        { user: "root" },
      );
      expect(setupSaw.stdout).toContain("Server version:");

      const before = await memoryUsageMiB();
      const started = Date.now();
      const launched = await asAgent(`id -G
incus launch images:ubuntu/26.04 t1 --vm -c limits.cpu=1 -c limits.memory=1GiB -q
for i in $(seq 300); do incus exec t1 -- true 2>/dev/null && break; sleep 1; done
incus exec t1 -- cat /proc/sys/kernel/hostname
incus info | sed -n 's/^ *project: //p'
incus config get t1 limits.memory`);
      console.error(`nested VM ready in ${Date.now() - started} ms`);
      if (launched.exitCode !== 0) throw new Error(launched.stderr);
      // husk has only its own group, and its test VM runs in its restricted
      // project.
      expect(launched.stdout).toBe("1500\nt1\nuser-1500\n1GiB\n");
      // The test VM uses the husk's own memory: the host project counts the
      // husk's size and nothing more.
      expect(await memoryUsageMiB()).toBe(before);
      const deleted = await asAgent("incus delete -f t1");
      expect(deleted.exitCode).toBe(0);
    } finally {
      agent.stop();
      await driver.remove(nestedId).catch(() => {});
      if (nestedTemplate) {
        await driver.deleteTemplate(nestedTemplate).catch(() => {});
      }
      if (log.length > 0) console.error(log.join("\n"));
    }
    expect(log.join("\n").includes(githubToken)).toBe(false);
  },
  1_200_000,
);

/**
 * The memory of a husk's VM, in MiB, as Incus reports it. While the VM is
 * paused, the guest agent does not answer, so Incus reports the memory that
 * the QEMU process holds on the host.
 */
async function vmMemoryMiB(id: string): Promise<number> {
  const proc = Bun.spawnSync([
    "incus",
    "query",
    `/1.0/instances/${vmName(id)}/state?project=${project}`,
  ]);
  const state = JSON.parse(proc.stdout.toString());
  return Math.round(state.memory.usage / 1024 / 1024);
}

test.if(inGroup("a") && vmOnly)(
  "a real 4 GiB husk gives its file cache back to the host before a pause, and the first typecheck after the wake is measured",
  async () => {
    const root = async (script: string) => {
      const out = await driver.exec(memoryId, ["bash", "-c", script], {
        user: "root",
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    const husk = async (script: string) => {
      const out = await driver.exec(memoryId, ["bash", "-c", script], {
        user: "husk",
        cwd: "/home/husk/repo",
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    const memFreeMiB = async () =>
      Math.round(
        Number(
          (await root("awk '/^MemFree:/ {print $2}' /proc/meminfo")).trim(),
        ) / 1024,
      );
    const typecheck = async () => {
      const started = Date.now();
      await husk("bun run typecheck >/dev/null");
      return Date.now() - started;
    };
    // Fills the guest's page cache with a 3000 MiB file.
    const fill = () =>
      root(
        "test -f /var/tmp/fill || dd if=/dev/zero of=/var/tmp/fill bs=1M count=3000 status=none; sync; cat /var/tmp/fill >/dev/null",
      );
    const pausedMiB = async () => {
      await driver.pause(memoryId);
      await Bun.sleep(5000);
      return vmMemoryMiB(memoryId);
    };

    await driver.spawn(memoryId, template, {
      cpus: 2,
      memoryMiB: 4096,
      diskGiB: 10,
    });
    // Incus 7.6 and later give the guest free-page reporting: bit 5
    // (VIRTIO_BALLOON_F_REPORTING) of the balloon driver's features.
    const features = await root(
      "cat /sys/bus/virtio/drivers/virtio_balloon/virtio*/features",
    );
    expect(features[5]).toBe("1");

    // A real workload: this repo's typecheck, with the runner's own bun.
    await Bun.$`incus --project ${project} file push --mode 0755 -- ${process.execPath} ${vmName(memoryId)}/usr/local/bin/bun`.quiet();
    await driver.exec(
      memoryId,
      [
        "git",
        "clone",
        "--quiet",
        "--depth",
        "1",
        `https://github.com/${REPO}`,
        "/home/husk/repo",
      ],
      { user: "husk", cwd: "/home/husk" },
    );
    await husk("bun install --frozen-lockfile >/dev/null");
    await typecheck();
    const warm = await typecheck();

    // Before #156: a pause with a full cache.
    await fill();
    const fullCacheFreeMiB = await memFreeMiB();
    const pausedFull = await pausedMiB();
    await driver.wake(memoryId);
    const afterWakeWithCache = await typecheck();

    // After #156: the pause job reclaims, then pauses.
    await fill();
    const started = Date.now();
    await driver.reclaim(memoryId);
    const reclaimMs = Date.now() - started;
    const reclaimedFreeMiB = await memFreeMiB();
    const pausedReclaimed = await pausedMiB();
    await driver.wake(memoryId);
    const cold = await typecheck();
    const warmAgain = await typecheck();

    console.error(
      JSON.stringify({
        features,
        fullCacheFreeMiB,
        reclaimedFreeMiB,
        reclaimMs,
        pausedFullMiB: pausedFull,
        pausedReclaimedMiB: pausedReclaimed,
        typecheckMs: { warm, afterWakeWithCache, cold, warmAgain },
        coldOverWarm: Number((cold / warmAgain).toFixed(2)),
      }),
    );
    expect(reclaimedFreeMiB).toBeGreaterThan(3072);
    expect(pausedReclaimed).toBeLessThan(2048);
    expect(pausedReclaimed).toBeLessThan(pausedFull - 1024);
    await driver.remove(memoryId);
  },
  900_000,
);

// A repo's .amp/services.yaml (#79). `web` is ready once its port answers,
// `crash` exits at once, `idle` has nothing to check, and `probe` writes what
// it got from ~/.env and from its own env. Single quotes in YAML double ''.
const SERVICES_YAML = `services:
  web:
    command: python3 -m http.server "$PORT" --bind 127.0.0.1
    health: /
    portal: true
  crash:
    command: exit 3
  idle:
    command: sleep infinity
  probe:
    command: printf '%s' "$PROBE_SVC" > ~/svc-secret; printf '%s' "$FROM_FILE" > ~/svc-env; exec sleep infinity
    env:
      FROM_FILE: 'q"uo''te $HOME \\back slash'
`;
const FROM_FILE = `q"uo'te $HOME \\back slash`;
// The husk's thread ID and portal URL pattern in env.response (#162).
const SERVICE_THREAD_ID = "0f6e2b1c-1111-4222-8333-444455556666";
const SERVICE_PORTAL_URL = `https://${SERVICE_THREAD_ID}-p{port}.local/`;
// A dummy secret with quotes, $, a backslash, and spaces.
const SERVICE_SECRET = `a'b "c" $HOME \${PATH} \\ d  e `;

test.if(inGroup("b"))(
  "a husk starts its declared services with no command, keeps them across pause and stop, and a failed service fails no job",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const id = `${huskId}-svc`;
    testHusks.add(id);
    // The test plays a repo with .amp/services.yaml: the file is written
    // just before the host agent runs hd-services ensure after the spawn.
    class ServicesDriver extends IncusDriver {
      override async exec(
        husk: string,
        command: string[],
        options: Parameters<IncusDriver["exec"]>[2],
      ) {
        if (command.includes("--boot")) {
          const write = await super.exec(
            husk,
            ["sh", "-c", "mkdir -p .amp && cat > .amp/services.yaml"],
            { user: "husk", cwd: "/workspace/repo", stdin: SERVICES_YAML },
          );
          if (write.exitCode !== 0) throw new Error(write.stderr);
        }
        return super.exec(husk, command, options);
      }
    }
    const svcDriver = new ServicesDriver({ project, base: template, kind });
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver: svcDriver,
      backupDir,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({
      tokens,
      heartbeatIntervalMs: 60_000,
      env: () => ({
        ok: true,
        entries: [{ name: "PROBE_SVC", value: SERVICE_SECRET }],
        portalUrl: SERVICE_PORTAL_URL,
        threadId: SERVICE_THREAD_ID,
      }),
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");
    const size = {
      cpus: 1,
      memoryMiB: 1024,
      diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
    };
    const job = (kind: "pause" | "wake" | "stop"): Job => ({
      kind,
      huskId: id,
    });
    const exec = async (command: string[]) => {
      const out = output(
        await cp.sendJob("incus-test", { kind: "exec", huskId: id, command }),
      );
      if (out.kind !== "exec") throw new Error("not an exec result");
      return out;
    };
    const root = (script: string) =>
      svcDriver.exec(id, ["bash", "-c", script], { user: "root" });
    type Report = {
      name: string;
      state: string;
      port: number | null;
      message: string | null;
    }[];
    const status = async (): Promise<Report> =>
      JSON.parse((await exec(["hd-services", "status", "--json"])).stdout)
        .services;
    const states = async () =>
      Object.fromEntries((await status()).map((s) => [s.name, s.state]));
    const waitFor = async (want: Record<string, string>, seconds: number) => {
      let last: Record<string, string> = {};
      for (let i = 0; i < seconds; i++) {
        last = await states();
        if (Object.entries(want).every(([n, s]) => last[n] === s)) return last;
        await Bun.sleep(1000);
      }
      throw new Error(
        `expected ${JSON.stringify(want)}, got ${JSON.stringify(last)}`,
      );
    };

    try {
      // The spawn succeeds although `crash` fails at start.
      output(
        await cp.sendJob("incus-test", {
          kind: "spawn",
          huskId: id,
          project: {
            id: "project-1",
            repo: REPO,
            baseBranch: "main",
            huskSize: size,
            githubIdentity: "creator",
            nestedIncus: false,
          },
          template,
          size,
          gpus: 0,
        }),
      );
      // No command started them: the host agent's ensure did.
      await waitFor({ web: "ready", idle: "ready", crash: "failed" }, 90);
      const crash = (await status()).find((s) => s.name === "crash");
      expect(crash?.message).toContain("exited with code 3");
      // The watcher's reports reach the control plane.
      for (let i = 0; i < 20; i++) {
        const last = cp.servicesReports.at(-1);
        if (last?.services.some((s) => s.name === "web" && s.state === "ready"))
          break;
        await Bun.sleep(500);
      }
      expect(
        cp.servicesReports.at(-1)?.services.find((s) => s.name === "web"),
      ).toMatchObject({ state: "ready", portal: { title: "web" } });

      // The service runs in husk's user manager, outside the runner's cgroup.
      const cgroup = await exec([
        "bash",
        "-c",
        "XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user show -p ControlGroup --value hd-svc-web.service",
      ]);
      expect(cgroup.stdout).toContain("/user@1500.service/");
      // The secret and the env value reach the service unchanged.
      expect((await root("cat /home/husk/svc-secret")).stdout).toBe(
        SERVICE_SECRET,
      );
      expect((await root("cat /home/husk/svc-env")).stdout).toBe(FROM_FILE);

      // The pattern file is root's, mode 0644, and `web` (portal: true)
      // got PUBLIC_URL and AMP_THREAD_ID from it (#162).
      expect(
        (await root(`stat -c '%U:%G %a' ${PORTAL_URL_PATH} ${THREAD_ID_PATH}`))
          .stdout,
      ).toBe("root:root 644\nroot:root 644\n");
      const webPort = (await status()).find((s) => s.name === "web")?.port;
      const webEnv = await root(
        "tr '\\0' '\\n' < /proc/$(pgrep -u husk -f http.server | head -1)/environ | grep -E '^(PUBLIC_URL|AMP_THREAD_ID)=' | sort",
      );
      expect(webEnv.stdout).toBe(
        `AMP_THREAD_ID=${SERVICE_THREAD_ID}\nPUBLIC_URL=https://${SERVICE_THREAD_ID}-p${webPort}.local/\n`,
      );

      // The managed CLAUDE.md is root's and only readable by husk.
      expect(
        (await root("stat -c '%U:%G %a' /etc/claude-code/CLAUDE.md")).stdout,
      ).toBe("root:root 644\n");
      // The amp shim (#154) is root's and runs hd-services as husk, and
      // its stderr line says that it is not the Amp CLI.
      expect((await root("stat -c '%U:%G %a' /usr/local/bin/amp")).stdout).toBe(
        "root:root 755\n",
      );
      const shim = await exec(["amp", "orb", "services", "status", "--json"]);
      expect(shim.exitCode).toBe(0);
      expect(shim.stderr).toBe(
        "holographic-donkey: running hd-services status --json\n",
      );
      expect(
        JSON.parse(shim.stdout).services.find(
          (s: { name: string }) => s.name === "web",
        )?.state,
      ).toBe("ready");
      // As Claude Code runs: in a copy of the runner unit's sandbox, as husk
      // through setpriv with no capabilities and no XDG_RUNTIME_DIR.
      const sandboxed = await root(`systemd-run --quiet --wait --pipe \\
  -p User=hd-runner -p Group=hd-runner \\
  -p AmbientCapabilities='CAP_SETUID CAP_SETGID CAP_SETPCAP' \\
  -p CapabilityBoundingSet='CAP_SETUID CAP_SETGID CAP_SETPCAP' \\
  -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=read-only \\
  -p ReadWritePaths='/workspace/repo -/workspace/worktrees /home/husk /tmp' -p PrivateDevices=yes \\
  -p ReadOnlyPaths='/sys/kernel /sys/devices /sys/module /sys/power /sys/firmware /sys/block /sys/bus /sys/class /sys/dev /sys/fs' \\
  -p ProtectKernelTunables=yes -p ProtectControlGroups=yes \\
  -p WorkingDirectory=/workspace/repo \\
  setpriv --reuid=husk --regid=husk --clear-groups --no-new-privs \\
    --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- \\
  env -u XDG_RUNTIME_DIR HOME=/home/husk bash -c '
    grep -c hd-services /etc/claude-code/CLAUDE.md
    if echo x >> /etc/claude-code/CLAUDE.md; then echo writable; else echo read-only; fi
    grep CapEff /proc/self/status
    hd-services restart web --json'`);
      const lines = sandboxed.stdout.trim().split("\n");
      expect(Number(lines[0])).toBeGreaterThan(0);
      expect(lines[1]).toBe("read-only");
      expect(lines[2]).toMatch(/^CapEff:\s+0+$/);
      const restarted = JSON.parse(lines.at(-1) ?? "{}");
      expect(
        restarted.services.find((s: { name: string }) => s.name === "web"),
      ).toMatchObject({ state: "ready" });

      // Paused and woken, the services keep running.
      output(await cp.sendJob("incus-test", job("pause")));
      output(await cp.sendJob("incus-test", job("wake")));
      await waitFor({ web: "ready", idle: "ready", probe: "ready" }, 30);

      // `hd-services stop` keeps a service stopped across a stop and start;
      // the others are ready again.
      expect((await exec(["hd-services", "stop", "idle"])).exitCode).toBe(0);
      output(await cp.sendJob("incus-test", job("stop")));
      output(await cp.sendJob("incus-test", job("wake")));
      const after = await waitFor({ web: "ready", probe: "ready" }, 60);
      expect(after.idle).toBe("stopped");
    } finally {
      agent.stop();
      await driver.remove(id).catch(() => {});
      if (log.length > 0) console.error(log.join("\n"));
    }
    expect(log.join("\n").includes("PATH} \\\\ d")).toBe(false);
  },
  900_000,
);

test.if(inGroup("a"))(
  "a real husk serves terminal channels from the shared tmux session of hd-terminal.service",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({
      tokens,
      heartbeatIntervalMs: 60_000,
      env: () => ({ ok: true, entries: [], portalUrl: null, threadId: null }),
    });
    // A middle link that can hold back stream.credit, to make the host
    // agent wait for credit.
    const [hostEnd, toHost] = createTransportPair();
    const [toCp, cpEnd] = createTransportPair();
    const wire = { holdCredit: false, held: [] as Frame[] };
    /** Stream bytes the host agent sent, by channel ID. */
    const sent = new Map<number, number>();
    toHost.onFrame = (frame) => {
      if (frame instanceof Uint8Array) {
        const { channelId, payload } = decodeStreamFrame(frame);
        sent.set(channelId, (sent.get(channelId) ?? 0) + payload.length);
      }
      if (!toCp.closed) toCp.send(frame);
    };
    toCp.onFrame = (frame) => {
      if (
        wire.holdCredit &&
        typeof frame === "string" &&
        frame.includes('"stream.credit"')
      ) {
        wire.held.push(frame);
      } else if (!toHost.closed) toHost.send(frame);
    };
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const job = async (body: Job) =>
      output(await cp.sendJob("incus-test", body));
    const asHusk = async (script: string) =>
      (await driver.exec(terminalId, ["sh", "-c", script], { user: "husk" }))
        .stdout;
    const until = async (
      what: string,
      check: () => boolean | Promise<boolean>,
    ) => {
      for (let i = 0; i < 150; i++) {
        if (await check()) return;
        await Bun.sleep(100);
      }
      throw new Error(`timed out: ${what}`);
    };
    const open = (cols: number, rows: number) => {
      const channel = cp.openStream("incus-test", {
        kind: "terminal",
        huskId: terminalId,
        session: "main",
        cols,
        rows,
      });
      const got = { text: "", reason: undefined as string | undefined };
      const decoder = new TextDecoder();
      channel.onData = (data) => {
        got.text += decoder.decode(data, { stream: true });
      };
      channel.onClose = (reason) => {
        got.reason = reason;
      };
      return { channel, got };
    };
    const type = (channel: StreamChannel, text: string) =>
      channel.write(new TextEncoder().encode(text));
    const clients = () =>
      asHusk(
        "tmux -L hd-terminal list-clients -F '#{client_width}x#{client_height}'",
      );
    // Each pane's process: its cgroup and its user.
    const panes = () =>
      asHusk(
        `for p in $(tmux -L hd-terminal list-panes -a -F '#{pane_pid}'); do echo "$(stat -c %U /proc/$p) $(cat /proc/$p/cgroup)"; done`,
      );

    try {
      await job({
        kind: "spawn",
        huskId: terminalId,
        project: {
          id: "project-1",
          repo: REPO,
          baseBranch: "main",
          huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
          githubIdentity: "creator",
          nestedIncus: false,
        },
        template,
        size: {
          cpus: 1,
          memoryMiB: 1024,
          diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
        },
        gpus: 0,
      });

      // Typed input runs in the shell, and the output comes back.
      const a = open(100, 30);
      type(a.channel, "echo T$((40+2))\r");
      await until("the echo", () => a.got.text.includes("T42"));

      // The shell reaches husk's systemd user manager (#265). The typed line
      // has `$(`, so only the output has `SDrunningEND`.
      type(a.channel, "echo SD$(systemctl --user is-system-running)END\r");
      await until("systemctl --user", () =>
        a.got.text.includes("SDrunningEND"),
      );

      // The tmux client has the open's size, then the resize's size.
      expect((await clients()).trim()).toBe("100x30");
      cp.resizeTerminal("incus-test", a.channel, 140, 45);
      await until(
        "the resize",
        async () => (await clients()).trim() === "140x45",
      );

      // Each pane is husk's, in the unit's cgroup.
      const first = (await panes()).trim().split("\n");
      expect(first.length).toBeGreaterThan(0);
      for (const pane of first) {
        expect(pane).toBe("husk 0::/system.slice/hd-terminal.service");
      }

      // Two channels attach to the same session; input on one shows on both.
      const b = open(80, 24);
      await until(
        "two clients",
        async () => (await clients()).trim().split("\n").length === 2,
      );
      type(b.channel, "echo SHARED$((1+1))\r");
      await until(
        "input on both",
        () => a.got.text.includes("SHARED2") && b.got.text.includes("SHARED2"),
      );

      // Output past the credit window waits for credit, and then arrives
      // complete: the host agent pauses `incus exec` meanwhile.
      wire.holdCredit = true;
      const bytes = (channel: StreamChannel) =>
        sent.get(channel.channelId) ?? 0;
      const before = [bytes(a.channel), bytes(b.channel)];
      type(a.channel, "clear; seq 1 2000000; echo SEQ$((6*7))DONE\r");
      await Bun.sleep(5000);
      // tmux sends only screen updates, so the output must be large to fill
      // the window. Both channels show the session; each stops at its window.
      expect([
        bytes(a.channel) - (before[0] ?? 0),
        bytes(b.channel) - (before[1] ?? 0),
      ]).toEqual([STREAM_INITIAL_WINDOW, STREAM_INITIAL_WINDOW]);
      expect(a.got.text.includes("SEQ42DONE")).toBe(false);
      wire.holdCredit = false;
      for (const frame of wire.held.splice(0)) toHost.send(frame);
      await until("the output after the credit", () =>
        a.got.text.includes("SEQ42DONE"),
      );
      type(a.channel, "echo AFTER$((2+2))\r");
      await until("input after the pause", () => a.got.text.includes("AFTER4"));

      // After `exit` in the last window, both channels close, and a new
      // open gets a new main session in the unit's cgroup.
      const oldSession = await asHusk(
        "tmux -L hd-terminal display -p -t main '#{session_id}'",
      );
      type(a.channel, "exit\r");
      await until(
        "both channels close",
        () => a.channel.closed && b.channel.closed,
      );
      expect(a.got.reason).toBe("The terminal ended: tmux exited with code 0.");
      const c = open(90, 25);
      type(c.channel, "echo NEW$((3+3))\r");
      await until("the new session", () => c.got.text.includes("NEW6"));
      const newSession = await asHusk(
        "tmux -L hd-terminal display -p -t main '#{session_id}'",
      );
      expect(newSession).not.toBe(oldSession);
      for (const pane of (await panes()).trim().split("\n")) {
        expect(pane).toBe("husk 0::/system.slice/hd-terminal.service");
      }

      // A pause closes the channel. After the wake, a new open shows the
      // windows from before the pause.
      await asHusk("tmux -L hd-terminal new-window -d -t main -n keepme");
      await job({ kind: "pause", huskId: terminalId });
      expect(c.channel.closed).toBe(true);
      await until("the pause reason", () => c.got.reason !== undefined);
      expect(c.got.reason).toBe("The husk paused.");
      await job({ kind: "wake", huskId: terminalId });
      const d = open(100, 30);
      await until("the windows after the wake", () =>
        d.got.text.includes("keepme"),
      );

      await job({ kind: "delete", huskId: terminalId });
      await until("the delete reason", () => d.got.reason !== undefined);
      expect(d.got.reason).toBe("The husk was deleted.");
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  300_000,
);

test.if(inGroup("a"))(
  "a running turn in a real husk survives a dropped host connection and replays missed events on reconnect",
  async () => {
    const log: string[] = [];
    const cp = new FakeControlPlane({
      tokens,
      env: () => ({ ok: true, entries: [], portalUrl: null, threadId: null }),
    });
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "0.0.0-test",
      driver,
      backupDir,
      log: (line) => log.push(line),
    });
    await agent.init();
    let [toHost, toCp] = createTransportPair();
    cp.accept(toCp);
    expect((await agent.connect(toHost)).type).toBe("register.accepted");

    const job = async (spec: Job): Promise<JobResult> => {
      const result = await cp.sendJob("incus-test", spec);
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      return result;
    };
    const asRoot = async (command: string) => {
      const result = await driver.exec(restartId, ["sh", "-c", command], {
        user: "root",
      });
      if (result.exitCode !== 0) {
        throw new Error(
          `root ${command} exited ${result.exitCode}: ${result.stderr}`,
        );
      }
      return result.stdout;
    };
    const until = async (
      name: string,
      check: () => boolean | Promise<boolean>,
      ms = 30_000,
    ) => {
      const deadline = Date.now() + ms;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out: ${name}`);
        await Bun.sleep(100);
      }
    };
    const openEvents = () => {
      const channel = cp.openStream("incus-test", {
        kind: "agent-events",
        huskId: restartId,
      });
      const messages: AgentRunnerOutput[] = [];
      const lines = new LineDecoder();
      channel.onData = (data) => {
        for (const line of lines.push(data)) {
          messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
        }
      };
      return { channel, messages };
    };
    const dropAndWait = async (channel: StreamChannel) => {
      toHost.close();
      toCp.close();
      await until(
        "connection dropped",
        () =>
          !agent.connected && !cp.isConnected("incus-test") && channel.closed,
      );
    };
    const reconnect = async () => {
      [toHost, toCp] = createTransportPair();
      cp.accept(toCp);
      expect((await agent.connect(toHost)).type).toBe("register.accepted");
    };

    try {
      await job({
        kind: "spawn",
        huskId: restartId,
        project: {
          id: "project-restart",
          repo: REPO,
          baseBranch: "main",
          huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
          githubIdentity: "creator",
          nestedIncus: false,
        },
        template,
        size: {
          cpus: 1,
          memoryMiB: 1024,
          diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
        },
        gpus: 0,
      });

      const probe = `#!/bin/sh
IFS= read -r line
echo '{"type":"system","subtype":"init","session_id":"s-incus","model":"fake"}'
echo '{"type":"hd_status","status":"before-drop"}'
case "$line" in
  *turn-live*)
    while [ ! -f /tmp/hd-drop-step1 ]; do sleep 0.05; done
    echo '{"type":"hd_status","status":"while-away-1"}'
    echo '{"type":"hd_status","status":"while-away-2"}'
    touch /tmp/hd-drop-step1-done
    while [ ! -f /tmp/hd-drop-done ]; do sleep 0.05; done
    ;;
  *turn-away*)
    while [ ! -f /tmp/hd-away-go ]; do sleep 0.05; done
    echo '{"type":"hd_status","status":"away-finish"}'
    ;;
esac
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"s-incus","result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
`;
      const install = await driver.exec(
        restartId,
        [
          "bash",
          "-c",
          "cat > /usr/local/bin/hd-restart-probe && chmod 755 /usr/local/bin/hd-restart-probe && echo HD_CLAUDE_PATH=/usr/local/bin/hd-restart-probe >> /etc/holographic-donkey/agent-runner.env && systemctl restart agent-runner.service",
        ],
        { user: "root", stdin: probe },
      );
      expect(install.exitCode).toBe(0);

      // 1. A turn that keeps running while the host connection drops and finishes live after reconnect.
      const ch1 = openEvents();
      ch1.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
      ch1.channel.write(
        encodeLine({
          type: "turn.start",
          threadId: "thread-restart",
          turnId: "turn-live",
          senderUserId: "user-1",
          text: "turn-live",
          resumeSessionId: null,
          model: null,
          ghToken: null,
        }),
      );
      await until("initial events on ch1", () => ch1.messages.length === 3);
      expect(
        ch1.messages.map((m) =>
          m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
        ),
      ).toEqual(["turn.started", "turn.event:1", "turn.event:2"]);

      // Drop the host connection while the turn runs and emit two events while disconnected.
      await dropAndWait(ch1.channel);
      await asRoot("touch /tmp/hd-drop-step1");
      await until(
        "stand-in emitted away events",
        async () =>
          (
            await asRoot("test -f /tmp/hd-drop-step1-done && echo yes || true")
          ).trim() === "yes",
      );
      await until(
        "runner wrote 4 events to disk",
        async () =>
          Number(
            (
              await asRoot(
                "cat /var/lib/hd-runner/events/*.jsonl 2>/dev/null | wc -l",
              )
            ).trim(),
          ) === 4,
      );

      // Reconnect and resume from seq 2: missed events 3 and 4 replay in order.
      await reconnect();
      const ch2 = openEvents();
      ch2.channel.write(
        encodeLine({
          type: "turn.resume",
          turns: [{ turnId: "turn-live", afterSeq: 2 }],
        }),
      );
      await until("replayed events 3 and 4", () => ch2.messages.length === 2);
      expect(
        ch2.messages.map((m) =>
          m.type === "turn.event" ? [m.seq, statusOf(m)] : [m.type],
        ),
      ).toEqual([
        [3, "while-away-1"],
        [4, "while-away-2"],
      ]);

      // Finish the turn live and verify event 5 and turn.ended arrive, then ack cleans up disk.
      await asRoot("touch /tmp/hd-drop-done");
      await until("turn-live ended", () =>
        ch2.messages.some(
          (m) => m.type === "turn.ended" && m.turnId === "turn-live",
        ),
      );
      expect(
        ch2.messages.map((m) =>
          m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
        ),
      ).toEqual(["turn.event:3", "turn.event:4", "turn.event:5", "turn.ended"]);
      ch2.channel.write(encodeLine({ type: "turn.ack", turnId: "turn-live" }));
      await until(
        "events cleaned up after ack",
        async () =>
          (await asRoot("ls -A /var/lib/hd-runner/events")).trim() === "",
      );

      // 2. A turn that completes while the host connection is down replays missed events before turn.ended.
      ch2.channel.write(
        encodeLine({
          type: "turn.start",
          threadId: "thread-restart",
          turnId: "turn-away",
          senderUserId: "user-1",
          text: "turn-away",
          resumeSessionId: null,
          model: null,
          ghToken: null,
        }),
      );
      await until(
        "initial events for turn-away",
        () =>
          ch2.messages.filter(
            (m) => m.type === "turn.event" && m.turnId === "turn-away",
          ).length === 2,
      );
      await dropAndWait(ch2.channel);
      await asRoot("touch /tmp/hd-away-go");
      await until("turn-away ended on disk while away", async () =>
        (await asRoot("cat /var/lib/hd-runner/turns.jsonl")).includes(
          '"op":"ended","ended":{"type":"turn.ended","turnId":"turn-away"',
        ),
      );

      await reconnect();
      const ch3 = openEvents();
      ch3.channel.write(
        encodeLine({
          type: "turn.resume",
          turns: [{ turnId: "turn-away", afterSeq: 2 }],
        }),
      );
      await until("turn-away replayed and ended", () =>
        ch3.messages.some(
          (m) => m.type === "turn.ended" && m.turnId === "turn-away",
        ),
      );
      expect(
        ch3.messages.map((m) =>
          m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
        ),
      ).toEqual(["turn.event:3", "turn.event:4", "turn.ended"]);
      ch3.channel.write(encodeLine({ type: "turn.ack", turnId: "turn-away" }));
      await until(
        "events cleaned up after second ack",
        async () =>
          (await asRoot("ls -A /var/lib/hd-runner/events")).trim() === "",
      );

      await job({ kind: "delete", huskId: restartId });
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  300_000,
);

test.if(inGroup("a"))(
  "a window that a turn opens in the shared tmux session keeps running after the turn ends and after turn.stop (#508)",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const cp = new FakeControlPlane({
      tokens,
      heartbeatIntervalMs: 60_000,
      env: () => ({ ok: true, entries: [], portalUrl: null, threadId: null }),
    });
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      log: (line) => log.push(line),
    });
    await agent.init();
    const [toHost, toCp] = createTransportPair();
    cp.accept(toCp);
    expect((await agent.connect(toHost)).type).toBe("register.accepted");

    const asRoot = async (command: string) => {
      const result = await driver.exec(windowId, ["sh", "-c", command], {
        user: "root",
      });
      if (result.exitCode !== 0) {
        throw new Error(
          `root ${command} exited ${result.exitCode}: ${result.stderr}`,
        );
      }
      return result.stdout;
    };
    const until = async (
      name: string,
      check: () => boolean | Promise<boolean>,
      ms = 30_000,
    ) => {
      const deadline = Date.now() + ms;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out: ${name}`);
        await Bun.sleep(100);
      }
    };
    // The process of a window: its command and its cgroup. A process that
    // is gone or a zombie has no command.
    const windowProcess = (pid: string) =>
      asRoot(
        `printf '%s|' "$(ps -o args= -p ${pid})"; cat /proc/${pid}/cgroup 2>/dev/null || true`,
      );
    const ALIVE = "sleep 3600|0::/system.slice/hd-terminal.service\n";
    const PROBE_PATH = "/usr/local/bin/hd-window-probe";
    let installed = false;

    try {
      output(
        await cp.sendJob("incus-test", {
          kind: "spawn",
          huskId: windowId,
          project: {
            id: "project-window",
            repo: REPO,
            baseBranch: "main",
            huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
            githubIdentity: "creator",
            nestedIncus: false,
          },
          template,
          size: {
            cpus: 1,
            memoryMiB: 1024,
            diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
          },
          gpus: 0,
        }),
      );

      // The stand-in for Claude Code opens a window in main, as the note in
      // managed-claude.md tells Claude Code to do, and writes the window's
      // process ID. In turn-window-stop it then ignores SIGTERM, starts a
      // control process in the turn's cgroup that also ignores SIGTERM, and
      // waits for turn.stop. Only the runner's cgroup.kill ends the two.
      const probe = `#!/bin/sh
IFS= read -r line
echo '{"type":"system","subtype":"init","session_id":"s-window","model":"fake"}'
case "$line" in
  *turn-window-stop*) name=hd-turn-stop ;;
  *) name=hd-turn-end ;;
esac
tmux -L hd-terminal new-window -d -t main -n "$name" -P -F '#{pane_pid}' 'exec sleep 3600' > "/tmp/$name.pid"
if [ "$name" = hd-turn-stop ]; then
  trap '' TERM
  sleep 3600 </dev/null >/dev/null 2>&1 &
  echo $! > /tmp/hd-turn-stop.control
  echo '{"type":"hd_status","status":"window-open"}'
  while :; do sleep 1; done
fi
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"s-window","result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
`;
      const install = await driver.exec(
        windowId,
        [
          "bash",
          "-c",
          `cat > ${PROBE_PATH} && chmod 755 ${PROBE_PATH} && echo HD_CLAUDE_PATH=${PROBE_PATH} >> /etc/holographic-donkey/agent-runner.env && systemctl restart agent-runner.service`,
        ],
        { user: "root", stdin: probe },
      );
      installed = true;
      expect(install.exitCode).toBe(0);

      const channel = cp.openStream("incus-test", {
        kind: "agent-events",
        huskId: windowId,
      });
      const messages: AgentRunnerOutput[] = [];
      const lines = new LineDecoder();
      channel.onData = (data) => {
        for (const line of lines.push(data)) {
          messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
        }
      };
      const start = (turnId: string) =>
        channel.write(
          encodeLine({
            type: "turn.start",
            threadId: "thread-window",
            turnId,
            senderUserId: "user-1",
            text: turnId,
            resumeSessionId: null,
            model: null,
            ghToken: null,
          }),
        );
      const ended = (turnId: string) =>
        messages.find((m) => m.type === "turn.ended" && m.turnId === turnId);

      // 1. A turn opens a window and ends by itself.
      channel.write(encodeLine({ type: "turn.resume", turns: [] }));
      start("turn-window-end");
      await until("turn-window-end ended", () => !!ended("turn-window-end"));
      expect(ended("turn-window-end")).toMatchObject({
        outcome: { status: "completed" },
      });
      const endPid = (await asRoot("cat /tmp/hd-turn-end.pid")).trim();
      expect(endPid).toMatch(/^\d+$/);
      expect(await windowProcess(endPid)).toBe(ALIVE);

      // 2. A turn opens a window, and turn.stop ends the turn.
      start("turn-window-stop");
      await until("turn-window-stop opened its window", () =>
        messages.some(
          (m) =>
            m.type === "turn.event" &&
            m.turnId === "turn-window-stop" &&
            statusOf(m) === "window-open",
        ),
      );
      const stopPid = (await asRoot("cat /tmp/hd-turn-stop.pid")).trim();
      expect(stopPid).toMatch(/^\d+$/);
      expect(await windowProcess(stopPid)).toBe(ALIVE);
      // The control process is in the turn's own cgroup.
      const controlPid = (await asRoot("cat /tmp/hd-turn-stop.control")).trim();
      const turnCgroup = (
        await asRoot(`cat /proc/${controlPid}/cgroup`)
      ).trim();
      expect(turnCgroup).toMatch(
        /^0::\/system\.slice\/agent-runner\.service\/turn-[0-9a-f-]+$/,
      );
      channel.write(
        encodeLine({
          type: "turn.stop",
          turnId: "turn-window-stop",
          outcome: { status: "cancelled" },
        }),
      );
      await until("turn-window-stop ended", () => !!ended("turn-window-stop"));
      expect(ended("turn-window-stop")).toMatchObject({
        outcome: { status: "cancelled" },
      });
      // The stand-in and the control ignore SIGTERM, so the turn's cgroup
      // empties only after cgroup.kill (5 s after the stop). The runner then
      // removes it.
      const turnDir = `/sys/fs/cgroup${turnCgroup.slice(3)}`;
      await until(
        "the runner killed and removed the turn's cgroup",
        async () =>
          (await asRoot(`test -e ${turnDir} && echo yes || true`)).trim() ===
          "",
        20_000,
      );
      expect(
        (await asRoot(`ps -o args= -p ${controlPid} || true`)).trim(),
      ).toBe("");

      // Both windows and their processes still run, in hd-terminal.service.
      expect(await windowProcess(stopPid)).toBe(ALIVE);
      expect(await windowProcess(endPid)).toBe(ALIVE);
      const windows = (
        await driver.exec(
          windowId,
          [
            "tmux",
            "-L",
            "hd-terminal",
            "list-windows",
            "-t",
            "main",
            "-F",
            "#{window_name} #{pane_pid}",
          ],
          { user: "husk" },
        )
      ).stdout;
      expect(windows).toContain(`hd-turn-end ${endPid}\n`);
      expect(windows).toContain(`hd-turn-stop ${stopPid}\n`);
      channel.close();
    } finally {
      // Give the runner its own env file back, as before the test.
      if (installed) {
        await asRoot(
          `sed -i '\\|^HD_CLAUDE_PATH=${PROBE_PATH}$|d' /etc/holographic-donkey/agent-runner.env && systemctl restart agent-runner.service`,
        ).catch((error) => log.push(`restore failed: ${error}`));
      }
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  300_000,
);

test.if(inGroup("b"))(
  "with a running count, a real host refuses a wake and a spawn above it, and a pause frees a slot",
  async () => {
    const [a, b, c, d] = limitIds as [string, string, string, string];
    const size = {
      cpus: 1,
      memoryMiB: 1024,
      diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
    };
    // The project's disk limit holds the base VM and two copies. afterEach
    // deleted the templates and husks of earlier tests.
    // Husks made without spawn jobs, so the test needs no clone. The host
    // agent finds them at init: a runs, and c is paused. b has no VM, but
    // the driver lists it as running, so the guard counts it as awake.
    for (const id of [a, c]) {
      await driver.spawn(id, template, size);
      await installHuskFiles(driver, id, { hasRepo: true });
    }
    await driver.pause(c);
    class ListedDriver extends IncusDriver {
      override async list() {
        return [
          ...(await super.list()),
          { huskId: b, state: "running" as const },
        ];
      }
    }
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver: new ListedDriver({ project, base: template, kind }),
      runningHusks: 1,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({
      tokens,
      heartbeatIntervalMs: 60_000,
      env: () => ({ ok: true, entries: [], portalUrl: null, threadId: null }),
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");
    const status = (id: string) => {
      const proc = Bun.spawnSync([
        "incus",
        "query",
        `/1.0/instances/${vmName(id)}?project=${project}`,
      ]);
      return JSON.parse(proc.stdout.toString()).status as string;
    };
    const refused = (result: JobResult) =>
      result.ok
        ? "ok"
        : `${result.error.code} [${result.error.reason}]: ${result.error.message}`;
    const full = `no-capacity [awake-limit]: ${AWAKE_LIMIT_MESSAGE} (2). Another husk must pause first.`;
    try {
      // a and b count as awake: the count, and the room of a template build.
      expect(
        refused(await cp.sendJob("incus-test", { kind: "wake", huskId: c })),
      ).toBe(full);
      expect(status(c)).toBe("Frozen");
      const huskSize = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
      const spawned = await cp.sendJob("incus-test", {
        kind: "spawn",
        huskId: d,
        project: {
          id: "project-1",
          repo: REPO,
          baseBranch: "main",
          huskSize,
          githubIdentity: "creator",
          nestedIncus: false,
        },
        template,
        size: huskSize,
        gpus: 0,
      });
      expect(refused(spawned)).toBe(full);
      // The refused spawn made no VM.
      expect((await driver.list()).map((h) => h.huskId)).not.toContain(d);

      // A pause frees a slot, and c wakes.
      output(await cp.sendJob("incus-test", { kind: "pause", huskId: a }));
      expect(status(a)).toBe("Frozen");
      output(await cp.sendJob("incus-test", { kind: "wake", huskId: c }));
      expect(status(c)).toBe("Running");
    } finally {
      agent.stop();
      for (const id of limitIds) await driver.remove(id).catch(() => {});
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  600_000,
);

// Runs as uid 0 in the real runner unit, through the unit's CAP_SETUID, as
// the #56 investigation did. Each line is "<what> blocked" or "<what> allowed".
const PROBE_SCRIPT = `try() { if sh -c "$2" >/dev/null 2>&1; then echo "$1 allowed"; else echo "$1 blocked"; fi; }
{
  echo "uid $(id -u)"
  grep '^NoNewPrivs:' /proc/self/status
  try mknod 'mknod /tmp/hd-probe-sda b 8 0'
  try block-devices '[ -n "$(find /dev -type b 2>/dev/null)" ]'
  try swappiness 'v=$(cat /proc/sys/vm/swappiness) && echo "$v" > /proc/sys/vm/swappiness'
  try power-state ': >> /sys/power/state'
  try system-slice 'mkdir /sys/fs/cgroup/system.slice/hd-probe && rmdir /sys/fs/cgroup/system.slice/hd-probe'
  try etc ': > /etc/hd-probe'
} > /tmp/hd-probe.out 2>&1
rm -f /tmp/hd-probe-sda /etc/hd-probe
exit 0`;
const PROBE_DROP_IN =
  "/run/systemd/system/agent-runner.service.d/zzzzz-hd-probe.conf";

test.if(inGroup("b"))(
  `in a real ${kind} husk, the runner unit keeps its hardening, the runner has NoNewPrivs 1, and uid 0 in the unit cannot write a device, a sysctl, sysfs, or system.slice (#56 D3)`,
  async () => {
    const size = {
      cpus: 1,
      memoryMiB: 1024,
      diskGiB: Number(process.env.HD_INCUS_DISK_GIB ?? 10),
    };
    const [id, other] = hardeningIds as [string, string];
    const root = async (script: string, stdin?: string) => {
      const out = await driver.exec(id, ["bash", "-c", script], {
        user: "root",
        stdin,
        timeoutMs: 60_000,
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    const runnerActive = async () => {
      for (let i = 0; i < 100; i++) {
        const state = await driver.exec(
          id,
          ["systemctl", "is-active", "agent-runner.service"],
          { user: "root" },
        );
        if (state.stdout.trim() === "active") return;
        await Bun.sleep(200);
      }
      throw new Error("agent-runner.service is not active");
    };
    await driver.spawn(id, template, size);
    await runnerActive();

    const show = await root(
      "systemctl show agent-runner.service -p NoNewPrivileges,ProtectKernelTunables,ProtectControlGroups,DropInPaths",
    );
    const properties = Object.fromEntries(
      show
        .trim()
        .split("\n")
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );
    const dropIns = (properties.DropInPaths ?? "").split(" ");
    expect(properties).toMatchObject({
      NoNewPrivileges: "yes",
      ProtectKernelTunables: "yes",
      ProtectControlGroups: "yes",
    });
    expect(dropIns.at(-1)).toBe(RUNNER_HARDENING_PATH);
    // In a container, the LXC drop-in is there and the hardening one wins.
    if (kind === "container") {
      expect(dropIns).toContain(
        "/run/systemd/system/service.d/zzz-lxc-service.conf",
      );
    }
    expect(
      await root(
        "grep '^NoNewPrivs:' /proc/$(systemctl show -p MainPID --value agent-runner.service)/status",
      ),
    ).toMatch(/^NoNewPrivs:\s+1\n$/);

    // A probe drop-in after the hardening one, which adds only ExecStartPre.
    await root(
      `install -d /run/systemd/system/agent-runner.service.d && cat > /run/hd-probe.sh && chmod 0755 /run/hd-probe.sh && printf '[Service]\\nExecStartPre=/usr/bin/setpriv --reuid=0 --regid=0 --clear-groups /bin/sh /run/hd-probe.sh\\n' > ${PROBE_DROP_IN} && rm -f /tmp/hd-probe.out && systemctl daemon-reload && systemctl restart agent-runner.service`,
      PROBE_SCRIPT,
    );
    await runnerActive();
    const lines = (await root("cat /tmp/hd-probe.out")).trim().split("\n");
    expect(lines[0]).toBe("uid 0");
    expect(lines[1]).toMatch(/^NoNewPrivs:\s+1$/);
    expect(lines.slice(2)).toEqual([
      "mknod blocked",
      "block-devices blocked",
      "swappiness blocked",
      "power-state blocked",
      "system-slice blocked",
      "etc blocked",
    ]);
    await root(
      `rm -f ${PROBE_DROP_IN} /run/hd-probe.sh && systemctl daemon-reload && systemctl restart agent-runner.service`,
    );

    // Each container husk has its own UID range (#56 D4).
    if (kind === "container") {
      await driver.spawn(other, template, size);
      const config = async (huskId: string, key: string) =>
        (
          await Bun.$`incus --project ${project} config get -- ${vmName(huskId)} ${key}`.text()
        ).trim();
      for (const huskId of hardeningIds) {
        expect(await config(huskId, "security.idmap.isolated")).toBe("true");
      }
      const maps = await Promise.all(
        hardeningIds.map((huskId) => config(huskId, "volatile.idmap.current")),
      );
      expect(maps[0]).not.toBe("");
      expect(maps[0]).not.toBe(maps[1]);
    }
    for (const huskId of hardeningIds) await driver.remove(huskId);
  },
  300_000,
);

test.if(inGroup("a"))(
  `in a real ${kind} build, a setup that deletes the runner's hardening drop-in, or adds a drop-in with NoNewPrivileges=no, fails the build and names the property (#56 D3)`,
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const dir = "/etc/systemd/system/agent-runner.service.d";
    const cases: [string, string][] = [
      [
        `rm -f ${RUNNER_HARDENING_PATH}`,
        kind === "container"
          ? '.agents/setup changed agent-runner.service: NoNewPrivileges is "no", not "yes"'
          : `.agents/setup changed agent-runner.service: DropInPaths is "", and its last entry is not ${RUNNER_HARDENING_PATH}. A base VM from before #56 has no such drop-in: build it again with husk/build-base.sh`,
      ],
      [
        `printf '[Service]\\nNoNewPrivileges=no\\n' > ${dir}/zzzzz-setup.conf`,
        '.agents/setup changed agent-runner.service: NoNewPrivileges is "no", not "yes"',
      ],
    ];
    const heads = Bun.spawnSync([
      "git",
      "ls-remote",
      `https://github.com/${REPO}.git`,
      "refs/heads/main",
    ]);
    const head = heads.stdout.toString().split("\t")[0] ?? "";
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    for (const [i, [change, message]] of cases.entries()) {
      const setupScript = `#!/usr/bin/env bash\nset -eu\n${change}\n`;
      class SetupDriver extends IncusDriver {
        override async exec(
          id: string,
          command: string[],
          options: Parameters<IncusDriver["exec"]>[2],
        ) {
          if (command[2]?.includes("exec ./.agents/setup")) {
            const write = await super.exec(
              id,
              [
                "bash",
                "-c",
                "mkdir -p .agents && cat > .agents/setup && chmod 755 .agents/setup",
              ],
              { user: "root", cwd: "/workspace/repo", stdin: setupScript },
            );
            if (write.exitCode !== 0) throw new Error(write.stderr);
          }
          return super.exec(id, command, options);
        }
      }
      const setupDriver = new SetupDriver({ project, base: template, kind });
      const jobId = `hardening-${Date.now()}-${i}`;
      const error = await buildProjectTemplate(setupDriver, {
        jobId,
        job: {
          kind: "build-template",
          project: {
            id: `hardening-test-${Date.now()}`,
            repo: REPO,
            baseBranch: "main",
            huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
            githubIdentity: "creator",
            nestedIncus: false,
          },
          baseCommit: head,
          secretsVersion: 0,
        },
        cloneToken: async () => githubToken,
        secrets: async () => [],
        log: () => {},
      }).then(
        () => undefined,
        (e: Error) => e.message,
      );
      expect([change, error]).toEqual([change, message]);
      // The failed build deleted its instance.
      expect(
        (await driver.list()).some((h) => h.huskId === `build-${jobId}`),
      ).toBe(false);
    }
  },
  600_000,
);
