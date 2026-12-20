// The opt-in test with a real Claude Code client on /mcp (#514):
// `bun run test:mcp-claude` in apps/server. It starts the server with the test
// harness and a fake host, makes a `send` token, and adds the server to a
// Claude Code config in its own HOME. A TLS front with a test CA plays Caddy
// with `tls internal`, and Claude Code trusts the CA through
// NODE_EXTRA_CA_CERTS, as the README steps say.
//
// Step 1 needs HD_CLAUDE_PATH (the claude executable, 2.1.353 or newer).
// Step 2 also needs HD_TEST_CLAUDE_OAUTH_TOKEN (a Claude subscription OAuth
// token) for the client's own model calls; without it, step 2 prints
// "skipped". Set HD_TEST_CLAUDE_MODEL to change the model (default: haiku).
// The test never prints a token value. The HD turns run on a fake runner.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeCodeEvent } from "@holographic-donkey/protocol";
import {
  activeUser,
  connectHost,
  reauth,
  startServer,
  WEB_ORIGIN,
} from "./harness.ts";

const claudePath = process.env.HD_CLAUDE_PATH;
if (!claudePath) {
  console.log("skipped: HD_CLAUDE_PATH is not set");
  process.exit(0);
}
const credential = process.env.HD_TEST_CLAUDE_OAUTH_TOKEN;
const model = process.env.HD_TEST_CLAUDE_MODEL ?? "haiku";

const MIN_VERSION = [2, 1, 353];
const versionText =
  spawnSync(claudePath, ["--version"], { encoding: "utf8" }).stdout ?? "";
const version = /(\d+)\.(\d+)\.(\d+)/.exec(versionText)?.slice(1).map(Number);
const newEnough =
  version !== undefined &&
  MIN_VERSION.reduce<number>(
    (order, part, i) => order || Math.sign((version[i] ?? 0) - part),
    0,
  ) >= 0;
if (!newEnough) {
  console.error(
    `Claude Code ${MIN_VERSION.join(".")} or newer is required at HD_CLAUDE_PATH (${claudePath}); found: ${versionText.trim() || "nothing"}`,
  );
  process.exit(1);
}
console.log(`Claude Code ${versionText.trim()}`);

const results: { check: string; ok: boolean }[] = [];
/** Every secret value, so that no output line shows one. */
const secrets: string[] = credential ? [credential] : [];
const hide = (text: string) =>
  secrets.reduce((out, secret) => out.replaceAll(secret, "<hidden>"), text);
function check(name: string, ok: boolean, detail?: unknown): void {
  results.push({ check: name, ok });
  const shown = detail === undefined ? "" : ` ${hide(JSON.stringify(detail))}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${shown}`);
}

const dir = mkdtempSync(join(tmpdir(), "hd-mcp-claude-"));
const home = join(dir, "home");
mkdirSync(home);

// A test CA and a certificate for localhost, as Caddy's `tls internal` makes.
function openssl(...args: string[]) {
  const run = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`openssl ${args[0]}: ${run.stderr}`);
}
openssl(
  "req",
  "-x509",
  "-newkey",
  "ec",
  "-pkeyopt",
  "ec_paramgen_curve:prime256v1",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=HD test root",
  "-keyout",
  "ca.key",
  "-out",
  "ca.crt",
);
openssl(
  "req",
  "-newkey",
  "ec",
  "-pkeyopt",
  "ec_paramgen_curve:prime256v1",
  "-nodes",
  "-subj",
  "/CN=localhost",
  "-keyout",
  "web.key",
  "-out",
  "web.csr",
);
writeFileSync(
  join(dir, "web.ext"),
  "subjectAltName=DNS:localhost,IP:127.0.0.1\n",
);
openssl(
  "x509",
  "-req",
  "-in",
  "web.csr",
  "-CA",
  "ca.crt",
  "-CAkey",
  "ca.key",
  "-CAcreateserial",
  "-days",
  "1",
  "-extfile",
  "web.ext",
  "-out",
  "web.crt",
);

const assistant = (text: string): ClaudeCodeEvent =>
  ({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude",
      role: "assistant",
      content: [{ type: "text", text }],
    },
    parent_tool_use_id: null,
    session_id: "session-1",
  }) as unknown as ClaudeCodeEvent;

const h = await startServer();
// The TLS front. The test cannot make the harness's web host resolve, so the
// front gives the server the web host in `Host`, as Caddy passes it through.
const webHost = new URL(WEB_ORIGIN).host;
const front = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  tls: {
    cert: readFileSync(join(dir, "web.crt"), "utf8"),
    key: readFileSync(join(dir, "web.key"), "utf8"),
  },
  fetch: (req) => {
    const url = new URL(req.url);
    const headers = new Headers(req.headers);
    headers.set("host", webHost);
    return fetch(`${h.base}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.body,
      redirect: "manual",
    });
  },
});
const mcpUrl = `https://localhost:${front.port}/mcp`;

const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: home,
  // Its own config directory, as the README's separate session has.
  CLAUDE_CONFIG_DIR: join(home, ".claude-hd"),
  NODE_EXTRA_CA_CERTS: join(dir, "ca.crt"),
  DISABLE_AUTOUPDATER: "1",
};
for (const name of [
  "HD_TEST_CLAUDE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
]) {
  delete env[name];
}
/** Runs claude without blocking, because the server runs in this process. */
async function claude(
  args: string[],
  extra: Record<string, string | undefined> = {},
) {
  const run = Bun.spawn([claudePath as string, ...args], {
    cwd: home,
    env: Object.fromEntries(
      Object.entries({ ...env, ...extra }).filter(([, v]) => v !== undefined),
    ) as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 300_000,
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  return { status, out: `${stdout}${stderr}` };
}

try {
  const alice = await activeUser(h, "alice");
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: "scratch-org/scratch-repo",
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const connect = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(connect.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: "scratch-org/scratch-repo",
  });
  const projectId = project.body.project.id as string;
  await connectHost(h, "host-1", {
    runner: { events: (start) => [assistant(`Reply to ${start.text}`)] },
  });

  await reauth(h, alice);
  const made = await alice.client.req("POST", "/api/me/mcp-tokens", {
    name: "claude-code-test",
    scope: "send",
  });
  const token = made.body.value as string;
  secrets.push(token);
  check("a send token is made", made.status === 201);

  // Step 1: claude mcp list, with the README's commands.
  const add = (name: string, header: string) =>
    claude([
      "mcp",
      "add",
      "--scope",
      "user",
      "--transport",
      "http",
      name,
      mcpUrl,
      "--header",
      header,
    ]);
  const added = await add("hd", `Authorization: Bearer ${token}`);
  check("claude mcp add adds hd", added.status === 0, added.out.trim());
  const listed = await claude(["mcp", "list"]);
  check(
    "claude mcp list reports hd as Connected",
    /^hd: .*Connected/m.test(listed.out),
    listed.out.trim(),
  );
  const untrusted = await claude(["mcp", "list"], {
    NODE_EXTRA_CA_CERTS: undefined,
  });
  check(
    "without NODE_EXTRA_CA_CERTS, hd does not connect",
    /^hd: /m.test(untrusted.out) && !/^hd: .*Connected/m.test(untrusted.out),
    untrusted.out.trim(),
  );

  await add("hd-wrong", "Authorization: Bearer hdm_test-token-not-real");
  // `${VAR}` in a header entry: Claude Code expands it when it connects,
  // so the config file holds no token.
  await add("hd-env", `Authorization: Bearer \${HD_MCP_TOKEN}`);
  const configFile = join(home, ".claude-hd", ".claude.json");
  check(
    "the config file is private (mode 600)",
    (statSync(configFile).mode & 0o777) === 0o600,
  );
  const config = readFileSync(configFile, "utf8");
  check(
    `the hd-env entry keeps \${HD_MCP_TOKEN} as text`,
    config.includes(`Bearer \${HD_MCP_TOKEN}`),
  );
  const both = await claude(["mcp", "list"], { HD_MCP_TOKEN: token });
  check(
    "a wrong token gets the server's 401 text, not Connected",
    /^hd-wrong: .*HTTP 401.*"code":"unauthenticated"/m.test(both.out),
    both.out.trim(),
  );
  check(
    `a \${HD_MCP_TOKEN} header connects with the value from the environment`,
    /^hd-env: .*Connected/m.test(both.out),
  );
  const noEnv = await claude(["mcp", "list"]);
  check(
    "without HD_MCP_TOKEN in the environment, hd-env does not connect",
    /^hd-env: /m.test(noEnv.out) && !/^hd-env: .*Connected/m.test(noEnv.out),
    noEnv.out.match(/^hd-env: .*$/m)?.[0],
  );
  await claude(["mcp", "remove", "--scope", "user", "hd-wrong"]);
  await claude(["mcp", "remove", "--scope", "user", "hd-env"]);

  // Step 2: claude -p starts a thread, reads it to turn.ended, and replies.
  if (!credential) {
    console.log("skipped step 2: HD_TEST_CLAUDE_OAUTH_TOKEN is not set");
  } else {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const prompt = [
      "Use only the tools of the MCP server hd. Do these steps in order:",
      `1. Call start_thread with projectId "${projectId}", title "From Claude Code", text "first message", and turnId "${first}".`,
      "2. Call read_events for the new thread, with afterSeq 0, then again with afterSeq set to nextAfterSeq, until you see an event with type turn.ended for that turn.",
      `3. Call send_message on the same thread with text "second message" and turnId "${second}".`,
      "4. Call read_events again until you see turn.ended for that second turn.",
      "Then reply with the thread ID only.",
    ].join("\n");
    const run = await claude(
      [
        "-p",
        prompt,
        "--model",
        model,
        "--allowedTools",
        "mcp__hd",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
      { CLAUDE_CODE_OAUTH_TOKEN: credential },
    );
    const events = run.out.split("\n").flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    }) as {
      type: string;
      message?: { content?: { type: string; name?: string }[] };
      result?: string;
      is_error?: boolean;
    }[];
    const calls = events.flatMap((e) =>
      e.type === "assistant"
        ? (e.message?.content ?? []).flatMap((b) =>
            b.type === "tool_use" ? [b.name] : [],
          )
        : [],
    );
    const result = events.find((e) => e.type === "result");
    check("claude -p exits 0", run.status === 0, {
      status: run.status,
      result: result?.result,
    });
    console.log(`claude -p tool calls: ${JSON.stringify(calls)}`);
    check(
      "claude -p calls start_thread, read_events, and send_message",
      ["start_thread", "read_events", "send_message"].every((tool) =>
        calls.includes(`mcp__hd__${tool}`),
      ),
    );

    // Step 3: both turns, in Postgres.
    const turns = await h.db.query<{
      id: string;
      status: string;
      sender_user_id: string;
      ended_at: Date | null;
    }>(
      "SELECT id, status, sender_user_id, ended_at FROM turns WHERE id = ANY($1::text[]) ORDER BY queued_at",
      [[first, second]],
    );
    check(
      "both turns exist, ended as completed, and have the token's user as sender",
      turns.length === 2 &&
        turns.every(
          (t) =>
            t.status === "completed" &&
            t.ended_at !== null &&
            t.sender_user_id === alice.id,
        ),
      turns.map((t) => ({
        id: t.id === first ? "first" : t.id === second ? "second" : t.id,
        status: t.status,
        sender: t.sender_user_id === alice.id ? "token user" : "other",
        ended: t.ended_at !== null,
      })),
    );
    const threads = await h.db.query<{ n: number }>(
      "SELECT count(DISTINCT thread_id)::int AS n FROM turns WHERE id = ANY($1::text[])",
      [[first, second]],
    );
    check("both turns are in one thread", threads[0]?.n === 1);
    check(
      "no output line shows a token value",
      secrets.every((secret) => !run.out.includes(secret)),
    );
  }
} catch (error) {
  check("the run finished", false, String(error));
} finally {
  front.stop(true);
  await h.close();
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed`,
);
process.exit(failed.length === 0 ? 0 : 1);
