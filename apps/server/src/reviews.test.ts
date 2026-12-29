import { afterEach, describe, expect, test } from "bun:test";
import type { HuskMcpResult } from "@holographic-donkey/protocol";
import type { GithubRead } from "./github.ts";
import { callTool, mcpTools } from "./mcp-tools.ts";
import {
  MAX_ACTIVITY_PAGES,
  nextPath,
  type Push,
  writerCheck,
} from "./reviews.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";
import { WRITE_GRANT_KEEP_MS } from "./turns.ts";

// `submit_review` (#776): the server sets `review/agent` only for a thread
// that pushed no commit of the pull request. A push is by a thread if the
// thread had a write git token (a row of `git_write_grants`) at its time.

/** The clock margin of #776, as a value here, so that a change of it fails a test. */
const PUSH_MARGIN_MS = 60_000;

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";
const BOT = "hd-test[bot]";
const SHA = "c".repeat(40);
const REF = "776-submit-review";
const PR = 7;
const COMMENT = `https://github.com/${REPO}/pull/${PR}#issuecomment-555`;

describe("writerCheck", () => {
  const t0 = Date.parse("2026-12-26T10:00:00Z");
  const grant = (threadId: string, from: number, to: number) => ({
    threadId,
    grantedAt: new Date(from),
    expiresAt: new Date(to),
  });
  const push = (at: number, login: string | null = BOT): Push => ({
    type: "push",
    login,
    at: new Date(at),
  });
  const hour = 3_600_000;

  test("a push in the caller's grant, or within the margin of it, is own-work", () => {
    for (const at of [
      t0,
      t0 + hour,
      t0 - PUSH_MARGIN_MS,
      t0 + hour + PUSH_MARGIN_MS,
    ]) {
      expect(
        writerCheck([push(at)], [grant("me", t0, t0 + hour)], "me", [BOT]),
      ).toMatchObject({ refused: "own-work" });
    }
  });

  test("own-work wins over unattributed, in any order", () => {
    const grants = [grant("me", t0, t0 + hour)];
    const pushes = [push(t0 - 10 * hour), push(t0 + 1000)];
    expect(writerCheck(pushes, grants, "me", [BOT])).toMatchObject({
      refused: "own-work",
    });
  });

  test("a push in another thread's grant only is accepted", () => {
    expect(
      writerCheck([push(t0)], [grant("author", t0, t0 + hour)], "me", [BOT]),
    ).toEqual({ ok: true });
  });

  test("a push just outside the margin of the caller's grant does not count", () => {
    const grants = [grant("me", t0, t0 + hour), grant("author", 0, t0 * 2)];
    for (const at of [
      t0 - PUSH_MARGIN_MS - 1,
      t0 + hour + PUSH_MARGIN_MS + 1,
    ]) {
      expect(writerCheck([push(at)], grants, "me", [BOT])).toEqual({
        ok: true,
      });
    }
  });

  test("a bot push with no grant is unattributed, in any letter case", () => {
    for (const login of [BOT, BOT.toUpperCase()]) {
      expect(writerCheck([push(t0, login)], [], "me", [BOT])).toMatchObject({
        refused: "unattributed",
      });
    }
  });

  test("a person's push with no grant makes no thread a writer", () => {
    expect(writerCheck([push(t0, "cece")], [], "me", [BOT])).toEqual({
      ok: true,
    });
  });

  test("a push with no grant by a login that threads push as is unattributed, in any letter case", () => {
    expect(
      writerCheck([push(t0, "Alice-GH")], [], "me", [BOT, "alice-gh"]),
    ).toMatchObject({ refused: "unattributed" });
  });

  test("a push with no actor and no grant is unattributed (#871 review, decision 2)", () => {
    expect(writerCheck([push(t0, null)], [], "me", [BOT])).toMatchObject({
      refused: "unattributed",
    });
    // With a grant of another thread, it is that thread's push.
    expect(
      writerCheck([push(t0, null)], [grant("author", t0, t0 + hour)], "me", [
        BOT,
      ]),
    ).toEqual({ ok: true });
  });
});

test("nextPath keeps only the query of the next link, in GitHub's real form with the repository ID", () => {
  // The form that GitHub sends for /activity (checked on this repo, #871 review).
  const link = `<https://api.github.com/repositories/123456/activity?ref=refs%2Fheads%2Fx&per_page=100&after=Y3Vyc29y>; rel="next", <https://api.github.com/repositories/123456/activity?before=z>; rel="prev"`;
  expect(nextPath(link)).toBe(
    "/activity?ref=refs%2Fheads%2Fx&per_page=100&after=Y3Vyc29y",
  );
  expect(
    nextPath(
      `<https://ghe.test/api/v3/repos/Scratch-Org/Scratch-Repo/activity?after=1>; rel="next"`,
    ),
  ).toBe("/activity?after=1");
  expect(
    nextPath(`<https://x/repositories/1/activity?after=2>; rel="prev"`),
  ).toBe(undefined);
  // A next link to another endpoint is not followed.
  expect(nextPath(`<https://x/repositories/1/pulls?page=2>; rel="next"`)).toBe(
    undefined,
  );
  expect(nextPath(null)).toBe(undefined);
});

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
const answerOf = (response: HuskMcpResult["response"]): any => {
  if (!response.ok || !("answer" in response)) {
    throw new Error(`no answer: ${JSON.stringify(response)}`);
  }
  return response.answer;
};

const turnRow = async (turnId: string) =>
  (
    await h.db.query<{ status: string; husk_id: string | null }>(
      "SELECT status, husk_id FROM turns WHERE id = $1",
      [turnId],
    )
  )[0];

const running = (turnId: string) =>
  until(async () => (await turnRow(turnId))?.status === "running", 10_000);

const json = (body: unknown, status = 200, link?: string): GithubRead => ({
  status,
  headers: new Headers(link ? { link } : {}),
  body,
});

/**
 * alice owns a bot project with the author thread S. S's turn runs in its
 * husk. The fake GitHub has pull request #7 of the repo, with head SHA on
 * branch REF, and one review comment. `pushes` sets the activity of REF.
 */
async function fixture(identity: "bot" | "creator" = "bot", together = false) {
  h = await startServer();
  const alice = await activeUser(h, "alice");
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: `sk-ant-api03-test-token-not-real-${alice.id.slice(0, 4)}`,
  });
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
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
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity: identity,
  });
  expect(project.status).toBe(201);
  const made = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Author",
  });
  const s = made.body.thread.id as string;
  // Unless `together`, the runner does not accept turnIdEnv: the turns of
  // the husk run one at a time, as in subthreads.test.ts.
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      ...(together ? {} : { turnStartFields: ["effort"] }),
    },
  });
  const author = await runningTurn(alice, s);

  const pull = (over: Record<string, unknown> = {}) =>
    h.github.reads.set(
      `${REPO} /pulls/${PR}`,
      json({
        number: PR,
        state: "open",
        head: { sha: SHA, ref: REF, repo: { full_name: REPO } },
        base: { ref: "main", repo: { full_name: REPO } },
        ...over,
      }),
    );
  pull();
  h.github.reads.set(
    `${REPO} /issues/comments/555`,
    json({
      id: 555,
      html_url: COMMENT,
      issue_url: `https://api.github.com/repos/${REPO}/issues/${PR}`,
    }),
  );
  const activityPath = `/activity?ref=${encodeURIComponent(`refs/heads/${REF}`)}&per_page=100`;
  /**
   * The pushes to REF, newest first; the last one is the branch creation.
   * `after` is the cursor of a later page, `timestamp` a raw time.
   */
  const pushes = (
    list: {
      at: number;
      /** null: GitHub gives no actor. */
      login?: string | null;
      type?: string;
      timestamp?: string;
    }[],
    link?: string,
    after?: string,
  ) =>
    h.github.reads.set(
      `${REPO} ${activityPath}${after ? `&after=${after}` : ""}`,
      json(
        list.map((p, i) => ({
          id: i + 1,
          ref: `refs/heads/${REF}`,
          timestamp: p.timestamp ?? new Date(p.at).toISOString(),
          activity_type:
            p.type ?? (i === list.length - 1 ? "branch_creation" : "push"),
          actor: p.login === null ? null : { login: p.login ?? BOT },
        })),
        200,
        link,
      ),
    );

  let nextId = 1;
  /** One tool call from the husk during `turnId`: the result or the tool error. */
  const tool = async (
    turnId: string,
    name: string,
    args: Record<string, unknown>,
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<{ raw: string; result: any }> => {
    const response = await host.agent.callMcp(
      author.huskId,
      turnId,
      {
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      },
      "husk",
    );
    const answer = answerOf(response);
    return {
      raw: JSON.stringify(response),
      result: answer.result.isError
        ? { error: answer.result.structuredContent.error }
        : answer.result.structuredContent,
    };
  };
  const submit = async (turnId: string, over: Record<string, unknown> = {}) =>
    (
      await tool(turnId, "submit_review", {
        pr: PR,
        sha: SHA,
        verdict: "success",
        commentUrl: COMMENT,
        ...over,
      })
    ).result;
  const gitWrite = (turnId?: string) =>
    host.agent.requestGithubToken(
      author.huskId,
      { repo: REPO, permission: "write" },
      turnId,
    );

  /** A reviewer subthread of S, whose turn runs in S's husk after S's turn ends. */
  const reviewer = async () => {
    const started = await tool(author.turnId, "start_subthread", {
      title: "Review",
      turnId: crypto.randomUUID(),
      text: "Review the pull request",
    });
    const threadId = started.result.thread.id as string;
    const turnId = started.result.turn.id as string;
    await until(
      () =>
        host.runners.get(author.huskId)?.running.has(author.turnId) === true,
    );
    host.runners.get(author.huskId)?.finishTurns();
    await running(turnId);
    expect((await turnRow(turnId))?.husk_id).toBe(author.huskId);
    return { threadId, turnId };
  };
  return {
    alice,
    s,
    host,
    author,
    pull,
    pushes,
    submit,
    tool,
    gitWrite,
    reviewer,
  };
}

async function runningTurn(user: ActiveUser, threadId: string) {
  const turnId = crypto.randomUUID();
  const sent = await user.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Go" },
  );
  expect(sent.status).toBeLessThan(300);
  await running(turnId);
  return { turnId, huskId: (await turnRow(turnId))?.husk_id as string };
}

const grants = () =>
  h.db.query<{ thread_id: string; turn_id: string; repo: string }>(
    "SELECT thread_id, turn_id, repo FROM git_write_grants ORDER BY granted_at, thread_id",
  );

const reviewAudits = async () =>
  (
    await h.db.query<{ action: string; details: Record<string, unknown> }>(
      "SELECT action, details FROM audit_log WHERE action LIKE 'mcp.review-%' ORDER BY id",
    )
  ).map((row) => ({ action: row.action, details: row.details }));

describe("write grants", () => {
  test("a read token records no grant; a served write token records one grant for the named turn's thread; the cached token again adds none", async () => {
    const f = await fixture();
    expect(
      await f.host.agent.requestGithubToken(
        f.author.huskId,
        { repo: REPO, permission: "read" },
        f.author.turnId,
      ),
    ).toMatchObject({ ok: true });
    expect(await grants()).toEqual([]);
    expect(await f.gitWrite(f.author.turnId)).toMatchObject({ ok: true });
    expect(await f.gitWrite(f.author.turnId)).toMatchObject({ ok: true });
    expect(await grants()).toEqual([
      { thread_id: f.s, turn_id: f.author.turnId, repo: REPO },
    ]);
  });

  test("with two running turns in one husk, a named write request covers only its turn's thread, and an unnamed one covers both", async () => {
    const f = await fixture("bot", true);
    const started = await f.tool(f.author.turnId, "start_subthread", {
      title: "Review",
      turnId: crypto.randomUUID(),
      text: "Review the pull request",
    });
    const r = started.result.thread.id as string;
    const rTurn = started.result.turn.id as string;
    await running(rTurn);
    expect((await turnRow(f.author.turnId))?.status).toBe("running");
    expect(await f.gitWrite(rTurn)).toMatchObject({ ok: true });
    expect(await grants()).toEqual([
      { thread_id: r, turn_id: rTurn, repo: REPO },
    ]);
    expect(await f.gitWrite()).toMatchObject({ ok: true });
    const rows = await h.db.query<{ thread_id: string; turn_id: string }>(
      "SELECT thread_id, turn_id FROM git_write_grants ORDER BY turn_id",
    );
    expect(rows).toEqual(
      [
        { thread_id: r, turn_id: rTurn },
        { thread_id: f.s, turn_id: f.author.turnId },
      ].sort((a, b) => a.turn_id.localeCompare(b.turn_id)),
    );
  });

  test("a request that names no turn records a grant for the thread of each running turn", async () => {
    const f = await fixture();
    expect(await f.gitWrite()).toMatchObject({ ok: true });
    expect(await grants()).toEqual([
      { thread_id: f.s, turn_id: f.author.turnId, repo: REPO },
    ]);
  });

  test("the token sweep deletes grants 90 days after their token expired", async () => {
    const f = await fixture();
    await f.gitWrite(f.author.turnId);
    const turns = h.app.services.turns;
    h.clock.t += 3_600_000 + WRITE_GRANT_KEEP_MS - 60_000;
    await turns.sweepExpiredTokens();
    expect(await grants()).toHaveLength(1);
    h.clock.t += 120_000;
    await turns.sweepExpiredTokens();
    expect(await grants()).toEqual([]);
  });
});

describe("submit_review", () => {
  test("the author, whose write grant matches a push to the head branch, is refused with own-work, also for failure", async () => {
    const f = await fixture();
    await f.gitWrite(f.author.turnId);
    f.pushes([{ at: h.clock.t + 30_000 }, { at: h.clock.t }]);
    for (const verdict of ["success", "failure"]) {
      const result = await f.submit(f.author.turnId, { verdict });
      expect(result.error.code).toBe("forbidden");
      expect(result.error.message).toStartWith("own-work:");
    }
    expect(h.github.statuses).toEqual([]);
    expect(await reviewAudits()).toEqual([
      expect.objectContaining({
        action: "mcp.review-refused",
        details: expect.objectContaining({
          reason: "own-work",
          sourceThreadId: f.s,
          pr: PR,
          sha: SHA,
          verdict: "success",
          repo: REPO,
        }),
      }),
      expect.objectContaining({
        details: expect.objectContaining({ verdict: "failure" }),
      }),
    ]);
  });

  test("a reviewer subthread in the author's husk with no matching grant sets review/agent with a statuses-only token that is revoked and never in the husk answer or a log", async () => {
    const f = await fixture();
    await f.gitWrite(f.author.turnId);
    f.pushes([{ at: h.clock.t + 30_000 }, { at: h.clock.t }]);
    const r = await f.reviewer();
    const answer = await f.tool(r.turnId, "submit_review", {
      pr: PR,
      sha: SHA,
      verdict: "success",
      commentUrl: COMMENT,
    });
    expect(answer.result).toEqual({
      status: {
        context: "review/agent",
        state: "success",
        pr: PR,
        sha: SHA,
        targetUrl: COMMENT,
      },
    });
    expect(h.github.statuses).toEqual([
      {
        installationId: 77,
        repo: REPO,
        sha: SHA,
        status: {
          state: "success",
          context: "review/agent",
          description: `Approved by HD thread ${r.threadId}`,
          targetUrl: COMMENT,
        },
        token: expect.stringMatching(/^ghs_/),
        permissions: { statuses: "write" },
      },
    ]);
    const token = h.github.statuses[0]?.token as string;
    expect(h.github.revoked).toContainEqual({ token, identity: "bot" });
    expect(answer.raw).not.toContain(token);
    expect(h.lines.join("\n")).not.toContain(token);
    const audits = await reviewAudits();
    expect(audits).toEqual([
      {
        action: "mcp.review-submitted",
        details: expect.objectContaining({
          sourceThreadId: r.threadId,
          sourceTurnId: r.turnId,
          pr: PR,
          sha: SHA,
          verdict: "success",
          repo: REPO,
        }),
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain(token);
  });

  test("a reviewer that pushed to the branch too is refused with own-work", async () => {
    const f = await fixture();
    await f.gitWrite(f.author.turnId);
    const r = await f.reviewer();
    h.clock.t += 2 * 3_600_000;
    expect(
      await f.host.agent.requestGithubToken(
        f.author.huskId,
        { repo: REPO, permission: "write" },
        r.turnId,
      ),
    ).toMatchObject({ ok: true });
    f.pushes([{ at: h.clock.t }, { at: h.clock.t - 2 * 3_600_000 }]);
    const result = await f.submit(r.turnId);
    expect(result.error.message).toStartWith("own-work:");
  });

  test("a force push in the caller's grant is own-work", async () => {
    const f = await fixture();
    await f.gitWrite(f.author.turnId);
    f.pushes([
      { at: h.clock.t + 1000, type: "force_push" },
      { at: h.clock.t - 86_400_000, login: "cece" },
    ]);
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "own-work:",
    );
  });

  test("a push within the margin before the grant or after the token expiry is own-work", async () => {
    const f = await fixture();
    const granted = h.clock.t;
    await f.gitWrite(f.author.turnId);
    for (const at of [granted - 30_000, granted + 3_600_000 + 30_000]) {
      f.pushes([{ at }, { at: granted - 86_400_000, login: "cece" }]);
      expect((await f.submit(f.author.turnId)).error.message).toStartWith(
        "own-work:",
      );
      // The only push, so that the time range of the grant read is that push.
      f.pushes([{ at }]);
      expect((await f.submit(f.author.turnId)).error.message).toStartWith(
        "own-work:",
      );
    }
  });

  test("a push with a time that is not a date fails closed with unattributed", async () => {
    const f = await fixture();
    f.pushes([
      { at: 0, login: "cece", timestamp: "not a time" },
      { at: h.clock.t - 86_400_000, login: "cece" },
    ]);
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "unattributed:",
    );
  });

  test("the server follows GitHub's next link to the branch creation on a later page", async () => {
    const f = await fixture();
    await f.gitWrite(f.author.turnId);
    const query = `ref=${encodeURIComponent(`refs/heads/${REF}`)}&per_page=100`;
    f.pushes(
      [{ at: h.clock.t - 3_600_000, login: "cece", type: "push" }],
      `<https://api.github.com/repositories/123456/activity?${query}&after=Y3Vy>; rel="next"`,
    );
    // The second page has the author's push and the branch creation.
    f.pushes(
      [{ at: h.clock.t + 1000 }, { at: h.clock.t - 86_400_000, login: "cece" }],
      undefined,
      "Y3Vy",
    );
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "own-work:",
    );
  });

  test("a bot push that matches no grant gives unattributed", async () => {
    const f = await fixture();
    f.pushes([{ at: h.clock.t - 86_400_000 }]);
    const result = await f.submit(f.author.turnId);
    expect(result.error.code).toBe("forbidden");
    expect(result.error.message).toStartWith("unattributed:");
    expect(h.github.statuses).toEqual([]);
  });

  test("a person's push with no grant makes no thread a writer", async () => {
    const f = await fixture();
    f.pushes([
      { at: h.clock.t - 3_600_000, login: "cece" },
      { at: h.clock.t - 86_400_000, login: "cece" },
    ]);
    expect((await f.submit(f.author.turnId)).status.state).toBe("success");
  });

  test("a push with no actor and no grant gives unattributed", async () => {
    const f = await fixture();
    f.pushes([
      { at: h.clock.t - 3_600_000, login: null },
      { at: h.clock.t - 86_400_000, login: "cece" },
    ]);
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "unattributed:",
    );
  });

  test("in a creator project, a push with no grant by a login of the project's threads gives unattributed; another login is a person's push", async () => {
    const f = await fixture("creator");
    // A served user token records its login for the thread (#764). A read
    // token gives no write grant.
    expect(
      await f.host.agent.requestGithubToken(
        f.author.huskId,
        { repo: REPO, permission: "read" },
        f.author.turnId,
      ),
    ).toMatchObject({ ok: true, identity: { kind: "creator" } });
    expect(
      await h.db.query(
        "SELECT login FROM thread_github_logins WHERE thread_id = $1",
        [f.s],
      ),
    ).toEqual([{ login: "alice-gh" }]);
    f.pushes([
      { at: h.clock.t - 3_600_000, login: "Alice-GH" },
      { at: h.clock.t - 86_400_000, login: "cece" },
    ]);
    const refused = await f.submit(f.author.turnId);
    expect(refused.error.message).toStartWith("unattributed:");
    expect(refused.error.message).toContain("Alice-GH");
    f.pushes([
      { at: h.clock.t - 3_600_000, login: "cece" },
      { at: h.clock.t - 86_400_000, login: "cece" },
    ]);
    expect((await f.submit(f.author.turnId)).status.state).toBe("success");
  });

  test("a push history that does not reach the branch creation gives unattributed", async () => {
    const f = await fixture();
    // One page with no creation and no next link.
    f.pushes([
      { at: h.clock.t, login: "cece", type: "push" },
      { at: h.clock.t - 1000, login: "cece", type: "push" },
    ]);
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "unattributed:",
    );
    // A next link on every page: the server stops after MAX_ACTIVITY_PAGES.
    const path = `/activity?ref=${encodeURIComponent(`refs/heads/${REF}`)}&per_page=100`;
    f.pushes(
      [{ at: h.clock.t, login: "cece", type: "push" }],
      `<https://api.github.com/repos/${REPO}${path}>; rel="next"`,
    );
    h.github.readCalls.length = 0;
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "unattributed:",
    );
    expect(
      h.github.readCalls.filter((c) => c.includes("/activity")),
    ).toHaveLength(MAX_ACTIVITY_PAGES);
    expect(h.github.statuses).toEqual([]);
  });

  test("a fork pull request, a pull request that is not open, and a stale sha are refused", async () => {
    const f = await fixture();
    f.pushes([{ at: h.clock.t, login: "cece" }]);
    f.pull({ head: { sha: SHA, ref: REF, repo: { full_name: "mallory/r" } } });
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "fork:",
    );
    f.pull({ head: { sha: SHA, ref: REF, repo: null } });
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "fork:",
    );
    f.pull({ state: "closed" });
    expect((await f.submit(f.author.turnId)).error.message).toStartWith(
      "pr-not-open:",
    );
    f.pull();
    const stale = await f.submit(f.author.turnId, { sha: "d".repeat(40) });
    expect(stale.error.code).toBe("conflict");
    expect(stale.error.message).toStartWith("stale-sha:");
    expect(h.github.statuses).toEqual([]);
    expect((await reviewAudits()).map((a) => a.details.reason)).toEqual([
      "fork",
      "fork",
      "pr-not-open",
      "stale-sha",
    ]);
  });

  test("a commentUrl that is not a comment on the pull request is refused", async () => {
    const f = await fixture();
    f.pushes([{ at: h.clock.t, login: "cece" }]);
    h.github.reads.set(
      `${REPO} /issues/comments/556`,
      json({
        id: 556,
        html_url: `https://github.com/${REPO}/pull/${PR}#issuecomment-556`,
        issue_url: `https://api.github.com/repos/${REPO}/issues/8`,
      }),
    );
    for (const commentUrl of [
      `https://github.com/${REPO}/pull/8#issuecomment-555`,
      `https://github.com/other/repo/pull/${PR}#issuecomment-555`,
      `https://github.com/${REPO}/pull/${PR}`,
      `https://github.com/${REPO}/pull/${PR}#issuecomment-404`,
      `https://github.com/${REPO}/pull/${PR}#issuecomment-556`,
      // The comment exists, but on github.com, not on this host.
      `https://github.evil.test/${REPO}/pull/${PR}#issuecomment-555`,
    ]) {
      const result = await f.submit(f.author.turnId, { commentUrl });
      expect(result.error.message).toStartWith("bad-comment:");
    }
    expect(h.github.statuses).toEqual([]);
  });

  test("a review URL on the pull request is accepted", async () => {
    const f = await fixture();
    f.pushes([{ at: h.clock.t, login: "cece" }]);
    const url = `https://github.com/${REPO}/pull/${PR}#pullrequestreview-9`;
    h.github.reads.set(
      `${REPO} /pulls/${PR}/reviews/9`,
      json({ id: 9, html_url: url }),
    );
    const result = await f.submit(f.author.turnId, {
      commentUrl: url,
      verdict: "failure",
    });
    expect(result.status.state).toBe("failure");
    expect(h.github.statuses[0]?.status.description).toStartWith(
      "Changes requested by HD thread ",
    );
  });

  test("an app without Commit statuses (a mint refused with 403 or 422) gets status-not-allowed; another mint failure gets github-unavailable", async () => {
    const f = await fixture();
    f.pushes([{ at: h.clock.t, login: "cece" }]);
    for (const status of [403, 422]) {
      h.github.refuseStatus = status;
      const result = await f.submit(f.author.turnId);
      expect(result.error.code).toBe("github-unavailable");
      expect(result.error.message).toStartWith("status-not-allowed:");
      expect(result.error.message).toContain("Commit statuses: write");
    }
    h.github.refuseStatus = 500;
    const other = await f.submit(f.author.turnId);
    expect(other.error.code).toBe("github-unavailable");
    expect(other.error.message).toStartWith("github-unavailable:");
    expect((await reviewAudits()).map((a) => a.details.reason)).toEqual([
      "status-not-allowed",
      "status-not-allowed",
      "github-unavailable",
    ]);
  });

  test("an MCP token caller, which has no thread, is refused", async () => {
    const f = await fixture();
    const result = await callTool(
      mcpTools(h.app.services),
      {
        userId: f.alice.id,
        scope: "send",
        tokenId: "test-token-id",
        tokenName: "test-token",
      },
      "submit_review",
      { pr: PR, sha: SHA, verdict: "success", commentUrl: COMMENT },
      () => {},
    );
    expect(result.isError).toBe(true);
    expect(
      (result.structuredContent as { error: { message: string } }).error
        .message,
    ).toStartWith("not-in-husk:");
  });
});
