import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FakeAgentRunner } from "@holographic-donkey/protocol";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  reauth,
  startServer,
  until,
} from "./test/harness.ts";
import {
  NO_GITHUB_ACCESS_KIND,
  NO_GITHUB_ACCESS_NOTICE,
  OLD_RUNNER_EFFORT_KIND,
} from "./turns.ts";

// The GitHub user of a turn (#755, #269 option B): on a public-read-write
// thread of a creator project, a turn of a sender who is not the creator
// acts on GitHub as its sender. Else it acts as the creator, or as the bot.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

async function connectGithub(user: ActiveUser, login: string) {
  h.github.reach.set(login, [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  const back = await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  expect(back.status).toBe(303);
}

/**
 * alice owns a project and a thread with `visibility`, and invites bob.
 * alice, bob, and carol have an Anthropic credential. alice and bob have a
 * GitHub connection, and carol has one if `carolGithub`. carol is not a
 * member. The runner keeps each turn running until the test ends it.
 */
async function fixture(options: {
  identity?: "creator" | "bot";
  visibility: "private" | "public-read" | "public-read-write";
  carolGithub?: boolean;
}) {
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
  await connectGithub(alice, "alice-gh");
  await connectGithub(bob, "bob-gh");
  if (options.carolGithub !== false) await connectGithub(carol, "carol-gh");
  for (const user of [alice, bob, carol]) {
    const saved = await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
    expect(saved.status).toBe(200);
  }
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity: options.identity ?? "creator",
  });
  expect(project.status).toBe(201);
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Shared work",
  });
  const threadId = thread.body.thread.id as string;
  const invited = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/members`,
    { username: "bob" },
  );
  expect(invited.status).toBe(201);
  await setVisibility(alice, threadId, options.visibility);
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  return { alice, bob, carol, threadId, host };
}

async function setVisibility(
  alice: ActiveUser,
  threadId: string,
  visibility: "private" | "public-read" | "public-read-write",
) {
  await reauth(h, alice);
  const set = await alice.client.req(
    "PATCH",
    `/api/threads/${threadId}/visibility`,
    { visibility },
  );
  expect(set.status).toBe(200);
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** `user` sends a turn; returns it when it runs, with its husk and runner. */
async function runningTurn(f: Fixture, user: ActiveUser) {
  const turnId = crypto.randomUUID();
  const sent = await user.client.req(
    "POST",
    `/api/threads/${f.threadId}/messages`,
    { turnId, text: "Push it" },
  );
  expect(sent.status).toBeLessThan(300);
  await until(async () => f.host.runners.size === 1);
  const runner = [...f.host.runners.values()][0] as FakeAgentRunner;
  await until(async () => runner.running.has(turnId));
  const [huskId] = [...f.host.agent.husks.keys()] as string[];
  return { turnId, runner, huskId: huskId as string };
}

/** Ends a running turn, and waits until the server has it as ended. */
async function finish(f: Fixture, user: ActiveUser, turnId: string) {
  await user.client.req(
    "POST",
    `/api/threads/${f.threadId}/turns/${turnId}/cancel`,
    {},
  );
  await until(async () => {
    const rows = await h.db.query("SELECT status FROM turns WHERE id = $1", [
      turnId,
    ]);
    return rows[0]?.status === "cancelled";
  });
}

/** The GitHub login of the user token that a scoped token came from. */
async function loginOf(token: string | null | undefined): Promise<string> {
  const scoped = h.github.scoped.find((s) => s.token === token);
  if (!scoped) throw new Error("not a scoped token");
  return (await h.github.user(scoped.from)).login;
}

/** A git token request; the token and its login, or the refusal. */
async function git(
  f: Fixture,
  huskId: string,
  permission: "read" | "write",
  turnId?: string,
) {
  return f.host.agent.requestGithubToken(
    huskId,
    { repo: REPO, permission },
    turnId,
  );
}

async function gitLogin(
  f: Fixture,
  huskId: string,
  permission: "read" | "write",
  turnId?: string,
) {
  const reply = await git(f, huskId, permission, turnId);
  if (!reply.ok || reply.kind !== "github") {
    throw new Error(`no token: ${JSON.stringify(reply)}`);
  }
  const login = await loginOf(reply.token);
  // The login that the husk gets is the login of the token's user.
  expect(reply.identity).toEqual({ kind: "creator", login });
  return login;
}

const notices = async (threadId: string) =>
  h.db.query<{ message: string; kind: string | null }>(
    `SELECT message, kind FROM thread_notices
     WHERE thread_id = $1 AND kind IS DISTINCT FROM $2 ORDER BY id`,
    [threadId, OLD_RUNNER_EFFORT_KIND],
  );

describe("the GitHub user of a turn (#755)", () => {
  test("on a public-read-write thread, a turn of a user who joined by a send gets gh and git tokens as that user", async () => {
    const f = await fixture({ visibility: "public-read-write" });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    // carol joined by the send.
    const member = await h.db.query(
      "SELECT 1 FROM thread_members WHERE thread_id = $1 AND user_id = $2",
      [f.threadId, f.carol.id],
    );
    expect(member).toHaveLength(1);
    const carolGh = await turnGhToken(turnId);
    expect(await loginOf(carolGh)).toBe("carol-gh");
    expect(await gitLogin(f, huskId, "write", turnId)).toBe("carol-gh");
    // One turn runs, so a request that names no turn gets the same user.
    expect(await gitLogin(f, huskId, "write")).toBe("carol-gh");
    // The clone before the turn used the creator, read only.
    expect(h.github.scoped[0]).toMatchObject({ permission: "read" });
    expect(await loginOf(h.github.scoped[0]?.token)).toBe("alice-gh");
    // The read token now is carol's: the clone's token is not reused for her.
    expect(await gitLogin(f, huskId, "read", turnId)).toBe("carol-gh");
    // The turn's end revokes its gh token, as a user token.
    await finish(f, f.carol, turnId);
    await until(() => h.github.revoked.some((r) => r.token === carolGh));
    expect(h.github.revoked).toContainEqual({
      token: carolGh as string,
      identity: "creator",
    });
    // The creator's own turn on the thread acts as the creator.
    const own = await runningTurn(f, f.alice);
    expect(await loginOf(await turnGhToken(own.turnId))).toBe("alice-gh");
    expect(await gitLogin(f, huskId, "write", own.turnId)).toBe("alice-gh");
  });

  for (const visibility of ["private", "public-read"] as const) {
    test(`on a ${visibility} thread, a turn of an invited member acts as the creator`, async () => {
      const f = await fixture({ visibility });
      const { turnId, huskId } = await runningTurn(f, f.bob);
      expect(await loginOf(await turnGhToken(turnId))).toBe("alice-gh");
      expect(await gitLogin(f, huskId, "write", turnId)).toBe("alice-gh");
      expect(await gitLogin(f, huskId, "write")).toBe("alice-gh");
      expect(await notices(f.threadId)).toEqual([]);
    });
  }

  test("a sender with no GitHub connection gets no gh token, no git token, and a notice, and the turn runs", async () => {
    const f = await fixture({
      visibility: "public-read-write",
      carolGithub: false,
    });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    expect(await turnGhToken(turnId)).toBeNull();
    for (const named of [turnId, undefined]) {
      for (const permission of ["read", "write"] as const) {
        expect(await git(f, huskId, permission, named)).toMatchObject({
          ok: false,
          error: { code: "unavailable" },
        });
      }
    }
    await until(async () => (await notices(f.threadId)).length === 1);
    expect(await notices(f.threadId)).toEqual([
      expect.objectContaining({
        message: NO_GITHUB_ACCESS_NOTICE,
        kind: NO_GITHUB_ACCESS_KIND,
      }),
    ]);
    const [turn] = await h.db.query("SELECT status FROM turns WHERE id = $1", [
      turnId,
    ]);
    expect(turn?.status).toBe("running");
    // Only the clone's read token, as alice.
    expect(h.github.scoped).toHaveLength(1);
  });

  test("a creator with no GitHub connection gets no notice", async () => {
    const f = await fixture({ visibility: "public-read-write" });
    // A first turn makes the husk and its clone while alice is connected.
    const first = await runningTurn(f, f.alice);
    await finish(f, f.alice, first.turnId);
    await reauth(h, f.alice);
    const removed = await f.alice.client.req(
      "DELETE",
      "/api/github/connection",
    );
    expect(removed.status).toBeLessThan(300);
    const { turnId } = await runningTurn(f, f.alice);
    expect(await turnGhToken(turnId)).toBeNull();
    await h.app.services.turns.idle();
    expect(await notices(f.threadId)).toEqual([]);
  });

  test("a change to private while a turn runs keeps the turn's user; the next turn uses the new rule", async () => {
    const f = await fixture({ visibility: "public-read-write" });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    const ghToken = await turnGhToken(turnId);
    await setVisibility(f.alice, f.threadId, "private");
    expect(await gitLogin(f, huskId, "write", turnId)).toBe("carol-gh");
    expect(await gitLogin(f, huskId, "write")).toBe("carol-gh");
    // The turn keeps its gh token: not revoked.
    expect(h.github.revoked.some((r) => r.token === ghToken)).toBe(false);
    await finish(f, f.carol, turnId);
    // carol is a member now; on a private thread she acts as the creator.
    const next = await runningTurn(f, f.carol);
    expect(await loginOf(await turnGhToken(next.turnId))).toBe("alice-gh");
    expect(await gitLogin(f, huskId, "write", next.turnId)).toBe("alice-gh");
  });

  test("a bot project does not change: a sender's turn on a public-read-write thread acts as the bot", async () => {
    const f = await fixture({
      identity: "bot",
      visibility: "public-read-write",
      carolGithub: false,
    });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    expect(await turnGhToken(turnId)).toEqual(expect.any(String));
    for (const named of [turnId, undefined]) {
      expect(await git(f, huskId, "write", named)).toMatchObject({
        ok: true,
        identity: { kind: "bot", login: h.github.botLogin },
      });
    }
    expect(h.github.scoped).toEqual([]);
    expect(await notices(f.threadId)).toEqual([]);
  });
});

/** A relay `gh` token request for the gh wrapper (#269). */
async function gh(
  f: Fixture,
  huskId: string,
  turnId?: string,
  repo: string = REPO,
) {
  return f.host.agent.requestGithubToken(
    huskId,
    { repo, permission: "gh" },
    turnId,
  );
}

/**
 * The turn's gh token in its sealed `turn_tokens` row, or null. The runner
 * never gets it in `turn.start` (#1003), so the tests read it here. The
 * turn's end wipes it, so read it before.
 */
async function turnGhToken(turnId: string): Promise<string | null> {
  const [row] = await h.db.query(
    "SELECT gh_token_sealed FROM turn_tokens WHERE turn_id = $1",
    [turnId],
  );
  return row?.gh_token_sealed
    ? h.box.open(row.gh_token_sealed as string, `gh:${turnId}`)
    : null;
}

/** The gh tokens that GitHub made for users, in order. */
const ghScoped = () => h.github.scoped.filter((s) => s.permission === "gh");

describe("the relay gh token for the gh wrapper (#269)", () => {
  for (const [visibility, sender, login] of [
    ["public-read-write", "carol", "carol-gh"],
    ["private", "bob", "alice-gh"],
  ] as const) {
    test(`a turn of ${sender} on a ${visibility} thread gets its gh token only from the relay, not in turn.start, and GitHub makes no new token`, async () => {
      const f = await fixture({ visibility });
      const { turnId, runner, huskId } = await runningTurn(f, f[sender]);
      const ghToken = (await turnGhToken(turnId)) as string;
      // The turn's environment gets no GH_TOKEN (#1003).
      expect(runner.ghTokens.has(turnId)).toBe(true);
      expect(runner.ghTokens.get(turnId)).toBeNull();
      expect(ghScoped()).toEqual([
        expect.objectContaining({ token: ghToken, repo: REPO }),
      ]);
      for (let i = 0; i < 3; i++) {
        const reply = await gh(f, huskId, turnId);
        expect(reply).toMatchObject({
          ok: true,
          kind: "github",
          token: ghToken,
          identity: { kind: "creator", login },
        });
      }
      // The same token: no new mint, no other repo, no other permission.
      expect(ghScoped()).toHaveLength(1);
      expect(await loginOf(ghToken)).toBe(login);
      expect(h.github.revoked).toEqual([]);
    });
  }

  test("a turn that runs longer than its first token's life still gets a gh token, as the same user, repo, and permission", async () => {
    const f = await fixture({ visibility: "public-read-write" });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    const first = (await turnGhToken(turnId)) as string;
    const served: string[] = [];
    // Five hours in steps of 56 minutes: each step is within 5 minutes of
    // the expiry of the token before it, which lives 1 hour.
    for (let step = 0; step < 5; step++) {
      h.advance(56 * 60 * 1000);
      const reply = await gh(f, huskId, turnId);
      if (!reply.ok || reply.kind !== "github") {
        throw new Error(`no token: ${JSON.stringify(reply)}`);
      }
      expect(Date.parse(reply.expiresAt)).toBeGreaterThan(h.clock.t);
      expect(reply.identity).toEqual({ kind: "creator", login: "carol-gh" });
      expect(await loginOf(reply.token)).toBe("carol-gh");
      // A second command in the same step gets the same token.
      expect(await gh(f, huskId, turnId)).toMatchObject({ token: reply.token });
      served.push(reply.token);
    }
    expect(new Set([first, ...served]).size).toBe(6);
    // Every token is for the project's repo with the gh permission only.
    expect(ghScoped().map((s) => s.token)).toEqual([first, ...served]);
    // The clone's read token is the only other token.
    expect(h.github.scoped.map((s) => [s.repo, s.permission])).toEqual([
      [REPO, "read"],
      ...Array(6).fill([REPO, "gh"]),
    ]);
    // Each replaced token is revoked; the last one goes at the turn's end.
    await until(() => h.github.revoked.length === 5);
    expect(h.github.revoked.map((r) => r.token)).toEqual([
      first,
      ...served.slice(0, -1),
    ]);
    // Postgres keeps the token sealed only.
    expect(
      JSON.stringify(await h.db.query("SELECT * FROM turn_tokens")),
    ).not.toContain(served.at(-1) as string);
    await finish(f, f.carol, turnId);
    await until(() => h.github.revoked.length === 6);
    expect(h.github.revoked.at(-1)).toEqual({
      token: served.at(-1) as string,
      identity: "creator",
    });
  });

  test("no running turn gives no gh token: no turn named, another turn, an ended turn, or another repo", async () => {
    const f = await fixture({ visibility: "public-read-write" });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    const before = h.github.scoped.length;
    const refused = (code: string) => ({ ok: false, error: { code } });
    // The terminal names no turn, and gets no gh token.
    expect(await gh(f, huskId)).toMatchObject(refused("no-active-turn"));
    expect(await gh(f, huskId, crypto.randomUUID())).toMatchObject(
      refused("no-active-turn"),
    );
    expect(await gh(f, huskId, turnId, "scratch-org/other-repo")).toMatchObject(
      refused("repo-not-allowed"),
    );
    await finish(f, f.carol, turnId);
    expect(await gh(f, huskId, turnId)).toMatchObject(
      refused("no-active-turn"),
    );
    // A turn of another husk does not count either.
    expect(await gh(f, "husk-not-here", turnId)).toMatchObject({ ok: false });
    expect(h.github.scoped).toHaveLength(before);
  });

  test("a sender with no GitHub connection gets no gh token from the relay", async () => {
    const f = await fixture({
      visibility: "public-read-write",
      carolGithub: false,
    });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    expect(await turnGhToken(turnId)).toBeNull();
    expect(await gh(f, huskId, turnId)).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    // Not the creator's token in place of carol's.
    expect(ghScoped()).toEqual([]);
  });

  test("a bot project's turn gets its own installation gh token, and a new one near its expiry", async () => {
    const f = await fixture({
      identity: "bot",
      visibility: "public-read-write",
    });
    const { turnId, huskId } = await runningTurn(f, f.carol);
    const first = (await turnGhToken(turnId)) as string;
    const bot = { kind: "bot", login: h.github.botLogin };
    expect(await gh(f, huskId, turnId)).toMatchObject({
      ok: true,
      token: first,
      identity: bot,
    });
    const ghMints = () => h.github.minted.filter((m) => m.permission === "gh");
    expect(ghMints()).toHaveLength(1);
    h.advance(56 * 60 * 1000);
    const next = await gh(f, huskId, turnId);
    expect(next).toMatchObject({ ok: true, identity: bot });
    if (!next.ok || next.kind !== "github") throw new Error("no token");
    expect(next.token).not.toBe(first);
    expect(ghMints()).toEqual([
      { installationId: 77, repo: REPO, permission: "gh" },
      { installationId: 77, repo: REPO, permission: "gh" },
    ]);
    await until(() => h.github.revoked.length === 1);
    expect(h.github.revoked).toEqual([{ token: first, identity: "bot" }]);
  });
});
