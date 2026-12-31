import { z } from "zod";
import { one } from "./db.ts";
import { type GithubApp, GithubError, type GithubRead } from "./github.ts";
import { HttpError } from "./http.ts";
import type { McpCaller } from "./mcp-tools.ts";
import type { Services } from "./services.ts";

// `submit_review` (#776): the server sets the `review/agent` commit status
// of a pull request for a reviewer thread, only if that thread pushed no
// commit of the pull request. The server never sees a push: it sees the
// write git tokens that it serves (`git_write_grants`, written in the token
// path of turns.ts). GitHub's activity API gives the pushes to the head
// branch, with their times. A push is by a thread if the thread had a write
// grant for the repo at that time. The status token is an installation
// token with only `statuses: write`, minted for each call and revoked
// (`GithubApp.setCommitStatus`). No husk token kind has `statuses`.

/** The commit status context that the merge rules require. */
export const REVIEW_CONTEXT = "review/agent";

/** The clock margin around a grant, for a push time from GitHub. */
export const PUSH_MARGIN_MS = 60_000;

/** The most pages of 100 activities that the server reads for one branch. */
export const MAX_ACTIVITY_PAGES = 10;

/** The activity types that put commits on a branch. */
const PUSH_TYPES = new Set(["push", "force_push", "branch_creation"]);

export const SubmitReviewInputSchema = z.object({
  pr: z.int().min(1),
  sha: z.string().regex(/^[0-9a-f]{40}$/, "A full commit SHA, in lower case."),
  verdict: z.enum(["success", "failure"]),
  commentUrl: z.url().max(500),
});
export type SubmitReviewInput = z.infer<typeof SubmitReviewInputSchema>;

/** Why the server refused a review. Each refusal message starts with it. */
export type ReviewRefusal =
  | "not-in-husk"
  | "no-repo"
  | "no-app"
  | "pr-not-found"
  | "fork"
  | "pr-not-open"
  | "stale-sha"
  | "own-work"
  | "unattributed"
  | "bad-comment"
  | "status-not-allowed"
  | "github-unavailable";

const refuse = (
  code: ConstructorParameters<typeof HttpError>[0],
  reason: ReviewRefusal,
  message: string,
) => new ReviewRefused(code, reason, `${reason}: ${message}`);

class ReviewRefused extends HttpError {
  constructor(
    code: ConstructorParameters<typeof HttpError>[0],
    readonly reason: ReviewRefusal,
    message: string,
  ) {
    super(code, message);
  }
}

/** One push to the head branch, from GitHub's activity API. */
export interface Push {
  type: string;
  /** The actor's login, or null if GitHub gives none. */
  login: string | null;
  at: Date;
}

/** One write grant: a write git token that a thread got (#776). */
export interface Grant {
  threadId: string;
  grantedAt: Date;
  expiresAt: Date;
}

/**
 * The matching rule (#776). A push is by each thread that had a grant from
 * `PUSH_MARGIN_MS` before its start to `PUSH_MARGIN_MS` after its expiry.
 * The caller may not review if a push is by the caller (`own-work`), or if
 * a push with no grant has a login of `threadLogins` or no actor
 * (`unattributed`): the server cannot know which thread made it.
 * `threadLogins` are the logins that threads push as: the app's bot, and
 * the logins of the project's `thread_github_logins` (#871 review, decision
 * 1). A push by another login with no grant is a person's push, and makes no
 * thread a writer.
 */
export function writerCheck(
  pushes: Push[],
  grants: Grant[],
  callerThreadId: string,
  threadLogins: string[],
): { ok: true } | { refused: "own-work" | "unattributed"; push: Push } {
  const logins = new Set(threadLogins.map((login) => login.toLowerCase()));
  let unattributed: Push | undefined;
  for (const push of pushes) {
    const at = push.at.getTime();
    const matching = grants.filter(
      (g) =>
        g.grantedAt.getTime() - PUSH_MARGIN_MS <= at &&
        at <= g.expiresAt.getTime() + PUSH_MARGIN_MS,
    );
    if (matching.some((g) => g.threadId === callerThreadId)) {
      return { refused: "own-work", push };
    }
    if (
      matching.length === 0 &&
      (push.login === null || logins.has(push.login.toLowerCase()))
    ) {
      unattributed ??= push;
    }
  }
  return unattributed
    ? { refused: "unattributed", push: unattributed }
    : { ok: true };
}

const ok = (read: GithubRead) => read.status === 200 && read.body !== null;

const unavailable = (what: string, read: GithubRead) =>
  refuse(
    "github-unavailable",
    "github-unavailable",
    `GitHub answered ${read.status} to the read of ${what}.`,
  );

/**
 * The pushes to `refs/heads/<ref>`, newest first, back to the newest
 * `branch_creation`. Undefined if the server cannot read back that far:
 * the caller then fails closed.
 */
export async function headPushes(
  github: GithubApp,
  installationId: number,
  repo: string,
  ref: string,
): Promise<Push[] | undefined> {
  const pushes: Push[] = [];
  const full = `refs/heads/${ref}`;
  let path: string | undefined =
    `/activity?ref=${encodeURIComponent(full)}&per_page=100`;
  for (let page = 0; path && page < MAX_ACTIVITY_PAGES; page++) {
    const read = await github.repoRead(installationId, repo, path);
    if (!ok(read) || !Array.isArray(read.body)) {
      throw unavailable("the branch activity", read);
    }
    for (const item of read.body as {
      activity_type?: unknown;
      ref?: unknown;
      timestamp?: unknown;
      actor?: { login?: unknown } | null;
    }[]) {
      if (item.ref !== full || typeof item.activity_type !== "string") continue;
      if (!PUSH_TYPES.has(item.activity_type)) continue;
      const at = new Date(String(item.timestamp));
      if (Number.isNaN(at.getTime())) return undefined;
      pushes.push({
        type: item.activity_type,
        login: typeof item.actor?.login === "string" ? item.actor.login : null,
        at,
      });
      if (item.activity_type === "branch_creation") return pushes;
    }
    path = nextPath(read.headers.get("link"));
  }
  return undefined;
}

/**
 * The path of the `next` link of an activity page, if any: `/activity` with
 * the link's query. GitHub gives the link as
 * `/repositories/<id>/activity?...&after=<cursor>`, not with the repo name,
 * so only its query is kept, and the read stays on the project's repo.
 */
export function nextPath(link: string | null): string | undefined {
  const next = link
    ?.split(",")
    .map((part) => /<([^>]+)>\s*;\s*rel="next"/.exec(part)?.[1])
    .find(Boolean);
  if (!next) return undefined;
  const url = new URL(next);
  if (!url.pathname.endsWith("/activity") || !url.search) return undefined;
  return `/activity${url.search}`;
}

/** Checks that `commentUrl` is a comment or a review on the pull request. */
async function checkComment(
  github: GithubApp,
  installationId: number,
  repo: string,
  pr: number,
  commentUrl: string,
): Promise<void> {
  const bad = (why: string) =>
    refuse("invalid-request", "bad-comment", `commentUrl ${why}`);
  const match =
    /^https:\/\/[^/?#]+\/([^/?#]+\/[^/?#]+)\/pull\/(\d+)#(issuecomment|pullrequestreview)-(\d+)$/.exec(
      commentUrl,
    );
  if (!match) {
    throw bad(
      "must be the URL of a comment or a review on the pull request, such as https://github.com/<repo>/pull/<n>#issuecomment-<id>.",
    );
  }
  const [, urlRepo, urlPr, kind, id] = match as unknown as string[];
  if (urlRepo?.toLowerCase() !== repo.toLowerCase() || Number(urlPr) !== pr) {
    throw bad(`is not on pull request #${pr} of ${repo}.`);
  }
  const read = await github.repoRead(
    installationId,
    repo,
    kind === "issuecomment"
      ? `/issues/comments/${id}`
      : `/pulls/${pr}/reviews/${id}`,
  );
  if (read.status === 404) throw bad("names no comment that exists.");
  if (!ok(read)) throw unavailable("the comment", read);
  const body = read.body as { html_url?: unknown; issue_url?: unknown };
  const onPr =
    kind === "issuecomment"
      ? typeof body.issue_url === "string" &&
        body.issue_url.endsWith(`/issues/${pr}`)
      : true;
  if (!onPr || body.html_url !== commentUrl) {
    throw bad(`is not on pull request #${pr} of ${repo}.`);
  }
}

/**
 * Runs `submit_review` for `caller`, and writes one audit row for each
 * result: `mcp.review-submitted`, or `mcp.review-refused` with the reason.
 * The audit row and the result never hold the status token.
 */
export async function submitReview(
  s: Services,
  caller: McpCaller,
  input: SubmitReviewInput,
): Promise<Record<string, unknown>> {
  const details = {
    ...(caller.husk
      ? {
          huskId: caller.husk.huskId,
          sourceThreadId: caller.husk.threadId,
          sourceTurnId: caller.husk.turnId,
        }
      : { tokenId: caller.tokenId as string }),
    pr: input.pr,
    sha: input.sha,
    verdict: input.verdict,
  };
  let repo: string | null = null;
  try {
    const result = await run(s, caller, input, (r) => {
      repo = r;
    });
    await s.audit.record({
      action: "mcp.review-submitted",
      actorUserId: caller.userId,
      details: { ...details, repo },
    });
    return result;
  } catch (error) {
    await s.audit.record({
      action: "mcp.review-refused",
      actorUserId: caller.userId,
      details: {
        ...details,
        repo,
        reason: error instanceof ReviewRefused ? error.reason : "internal",
      },
    });
    throw error;
  }
}

async function run(
  s: Services,
  caller: McpCaller,
  input: SubmitReviewInput,
  setRepo: (repo: string) => void,
): Promise<Record<string, unknown>> {
  // The caller is the thread of the calling turn, never an argument.
  if (!caller.husk) {
    throw refuse(
      "forbidden",
      "not-in-husk",
      "Only a turn in a husk can call submit_review: the server checks the pushes of the calling thread.",
    );
  }
  const threadId = caller.husk.threadId;
  const project = await one<{
    id: string;
    repo: string | null;
    installation_id: number | string | null;
  }>(
    s.db,
    `SELECT p.id, p.repo, p.installation_id FROM threads t JOIN projects p ON p.id = t.project_id
     WHERE t.id = $1 AND t.deleted_at IS NULL`,
    [threadId],
  );
  if (!project) throw new HttpError("not-found", "No such thread.");
  // A project with no repo (#1032) has no pull requests. The audit row keeps
  // repo: null.
  if (project.repo === null) {
    throw refuse(
      "project-has-no-repo",
      "no-repo",
      "The project has no repo, so it has no pull request to review.",
    );
  }
  const repo = project.repo;
  setRepo(repo);
  const github = s.github;
  if (!github || !project.installation_id) {
    throw refuse(
      "github-unavailable",
      "no-app",
      "The project has no GitHub App installation.",
    );
  }
  const installationId = Number(project.installation_id);
  const read = await github.repoRead(
    installationId,
    repo,
    `/pulls/${input.pr}`,
  );
  if (read.status === 404) {
    throw refuse(
      "not-found",
      "pr-not-found",
      `${repo} has no pull request #${input.pr}.`,
    );
  }
  if (!ok(read)) throw unavailable("the pull request", read);
  const pull = read.body as {
    state?: unknown;
    head?: {
      sha?: unknown;
      ref?: unknown;
      repo?: { full_name?: unknown } | null;
    };
    base?: { repo?: { full_name?: unknown } | null };
  };
  const same = (name: unknown) =>
    typeof name === "string" && name.toLowerCase() === repo.toLowerCase();
  // A pull request from a fork is outside work: only the decider takes it.
  if (!same(pull.base?.repo?.full_name) || !same(pull.head?.repo?.full_name)) {
    throw refuse(
      "forbidden",
      "fork",
      "The pull request is not from a branch of the project's repo. The decider reviews outside work.",
    );
  }
  if (pull.state !== "open") {
    throw refuse("conflict", "pr-not-open", "The pull request is not open.");
  }
  if (pull.head?.sha !== input.sha) {
    throw refuse(
      "conflict",
      "stale-sha",
      `${input.sha} is not the head of the pull request. Review the current head.`,
    );
  }
  const ref = pull.head?.ref;
  if (typeof ref !== "string") throw unavailable("the pull request", read);
  const pushes = await headPushes(github, installationId, repo, ref);
  if (!pushes) {
    throw refuse(
      "forbidden",
      "unattributed",
      "The server cannot read the push history of the branch back to its creation, so it cannot check who pushed. Ask the orchestrator to set the status.",
    );
  }
  const times = pushes.map((p) => p.at.getTime());
  const grants = (
    await s.db.query<{
      thread_id: string;
      granted_at: Date | string;
      expires_at: Date | string;
    }>(
      `SELECT thread_id, granted_at, expires_at FROM git_write_grants
       WHERE repo = lower($1) AND granted_at <= $2 AND expires_at >= $3`,
      [
        repo,
        new Date(Math.max(...times) + PUSH_MARGIN_MS),
        new Date(Math.min(...times) - PUSH_MARGIN_MS),
      ],
    )
  ).map((row) => ({
    threadId: row.thread_id,
    grantedAt: new Date(row.granted_at),
    expiresAt: new Date(row.expires_at),
  }));
  // The logins that threads of the project push as (#764): a push by one of
  // them with no grant fails closed, also in a `creator` project.
  const ownLogins = await s.db.query<{ login: string }>(
    `SELECT DISTINCT l.login FROM thread_github_logins l
     JOIN threads t ON t.id = l.thread_id WHERE t.project_id = $1`,
    [project.id],
  );
  const check = writerCheck(pushes, grants, threadId, [
    github.botLogin,
    ...ownLogins.map((row) => row.login),
  ]);
  if ("refused" in check) {
    throw check.refused === "own-work"
      ? refuse(
          "forbidden",
          "own-work",
          `This thread had a write token when ${check.push.at.toISOString()} pushed to the branch. An author cannot review its own work: use another reviewer thread.`,
        )
      : refuse(
          "forbidden",
          "unattributed",
          `The push of ${check.push.at.toISOString()} by ${check.push.login ?? "an unknown actor"} matches no write token that the server gave, so the server cannot check who pushed it. Ask the orchestrator to set the status.`,
        );
  }
  await checkComment(github, installationId, repo, input.pr, input.commentUrl);
  const status = {
    state: input.verdict,
    context: REVIEW_CONTEXT,
    description:
      `${input.verdict === "success" ? "Approved" : "Changes requested"} by HD thread ${threadId}`.slice(
        0,
        140,
      ),
    targetUrl: input.commentUrl,
  };
  try {
    const { revoked } = await github.setCommitStatus(
      installationId,
      repo,
      input.sha,
      status,
    );
    if (!revoked) {
      s.log.warn("review status token not revoked", { repo, sha: input.sha });
    }
  } catch (error) {
    if (!(error instanceof GithubError)) throw error;
    s.log.warn("review status not set", { repo, sha: input.sha, error });
    // GitHub refuses the mint of a token with a permission that the app
    // does not have with 403 or 422.
    throw error.step === "mint" &&
      (error.status === 403 || error.status === 422)
      ? refuse(
          "github-unavailable",
          "status-not-allowed",
          'The GitHub App cannot set commit statuses yet: the installation owner must approve its "Commit statuses: write" permission on GitHub. Until then, the orchestrator sets review/agent.',
        )
      : refuse(
          "github-unavailable",
          "github-unavailable",
          `GitHub did not set the status (${error.status ?? "no answer"}).`,
        );
  }
  return {
    status: {
      context: REVIEW_CONTEXT,
      state: input.verdict,
      pr: input.pr,
      sha: input.sha,
      targetUrl: input.commentUrl,
    },
  };
}
