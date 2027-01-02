import type { GithubIdentityKind } from "@holographic-donkey/protocol";
import githubAppJwt from "universal-github-app-jwt";
import type { GithubAppConfig } from "./config.ts";
import type { SecretBox } from "./crypto.ts";
import { type Db, one, type Row } from "./db.ts";

// The GitHub App: user connections through the app's OAuth flow, the repos
// a user can reach through the app's installations, and short-lived tokens
// for husks. Every GitHub call goes through the `GithubApp` interface, so
// tests use a fake and an opt-in test uses a real app on a scratch repo.

export interface UserTokens {
  accessToken: string;
  /** Null when the app does not expire user tokens. */
  accessExpiresAt: Date | null;
  refreshToken: string | null;
  refreshExpiresAt: Date | null;
}

export interface ReachableRepo {
  /** GitHub's numeric repo ID, which stays the same when the repo moves. */
  id: number;
  repo: string;
  private: boolean;
  defaultBranch: string;
  installationId: number;
}

/**
 * What a husk token may do: `read` and `write` for git, and `gh` for the
 * turn's token of the husk's gh wrapper (#264, #269). See `repoPermissions`.
 */
export type RepoAccess = "read" | "write" | "gh";

export interface GithubApp {
  /** The app's bot login, such as `hd-app[bot]`. */
  readonly botLogin: string;
  readonly installUrl: string;
  authorizeUrl(state: string): string;
  exchangeCode(code: string): Promise<UserTokens>;
  refresh(refreshToken: string): Promise<UserTokens>;
  user(accessToken: string): Promise<{ id: number; login: string }>;
  /** Repos the user can reach through an installation of the app. */
  repos(accessToken: string): Promise<ReachableRepo[]>;
  /**
   * Narrows a user access token to one repo and one permission, with
   * GitHub's scoped-token endpoint.
   */
  scopeUserToken(
    accessToken: string,
    repo: string,
    permission: RepoAccess,
  ): Promise<{ token: string; expiresAt: Date | null }>;
  /** An installation token limited to one repo and one permission. */
  installationToken(
    installationId: number,
    repo: string,
    permission: RepoAccess,
  ): Promise<{ token: string; expiresAt: Date }>;
  /**
   * Revokes one token before it expires: an installation token from
   * `installationToken` (`bot`), or a user token from `scopeUserToken`
   * (`creator`). Only that token stops working.
   */
  revokeToken(token: string, identity: GithubIdentityKind): Promise<void>;
  /**
   * The head commit of a branch, read with a read installation token. With
   * the `etag` of an earlier answer, an unchanged branch answers
   * `not-modified`.
   */
  branchHead(
    installationId: number,
    repo: string,
    branch: string,
    etag?: string,
  ): Promise<{ commit: string; etag: string | null } | "not-modified">;
  /**
   * One GET of a repo API path, such as `/issues?state=all`, for the event
   * poller (#578). It uses a read installation token for issues and pull
   * requests. With `etag`, an unchanged answer is 304. It never
   * throws for an HTTP status: the caller reads the status and headers.
   */
  repoRead(
    installationId: number,
    repo: string,
    path: string,
    etag?: string,
  ): Promise<GithubRead>;
  /**
   * Sets one commit status (#776) with an installation token that has only
   * `statuses: write` for the one repo. The token is minted for this call,
   * used once, and revoked, also when the status write fails. It never
   * leaves this method. `revoked` is false if GitHub refused the revoke: the
   * token then expires after its hour on GitHub.
   */
  setCommitStatus(
    installationId: number,
    repo: string,
    sha: string,
    status: CommitStatus,
  ): Promise<{ revoked: boolean }>;
  /**
   * Reads one GitHub Actions run (#940), `GET /repos/{repo}/actions/runs/{runId}`,
   * with an installation token that has only `actions: read` for the one
   * repo. The token is minted for this call and revoked. It never throws for
   * an HTTP status of the read. A refused mint throws a `GithubError` with
   * step `mint`.
   */
  workflowRun(
    installationId: number,
    repo: string,
    runId: number,
  ): Promise<GithubRead>;
  /**
   * Reads the newest runs of one workflow for one head branch and event
   * (#1162), `GET /repos/{repo}/actions/workflows/{workflowId}/runs`, with an
   * installation token that has only `actions: read` for the one repo, as
   * `workflowRun`. GitHub gives the newest runs first. The token is minted
   * for this call and revoked. It never throws for an HTTP status of the
   * read. A refused mint throws a `GithubError` with step `mint`.
   */
  workflowRuns(
    installationId: number,
    repo: string,
    workflowId: number,
    filter: { branch: string; event: string },
  ): Promise<GithubRead>;
  /**
   * Runs the failed jobs of one GitHub Actions run again (#940), with
   * `POST /repos/{repo}/actions/runs/{runId}/rerun-failed-jobs` and an
   * installation token that has only `actions: write` for the one repo. This
   * is the only Actions write of the app: it never runs all jobs, cancels,
   * approves, or starts a run. The token is minted for this call, used once,
   * and revoked, also when GitHub refuses the rerun. It never leaves this
   * method. `status` is GitHub's answer (201 for a rerun). A refused mint
   * throws a `GithubError` with step `mint`.
   */
  rerunFailedJobs(
    installationId: number,
    repo: string,
    runId: number,
  ): Promise<{ status: number; revoked: boolean }>;
  /**
   * What GitHub says about a branch's protection (#43, #295). It throws only
   * if the active ruleset rules cannot be read.
   */
  branchProtection(
    installationId: number,
    repo: string,
    branch: string,
  ): Promise<BranchProtection>;
}

/** An answer of `repoRead`. `body` is null for a 304 or a body that is not JSON. */
export interface GithubRead {
  status: number;
  headers: Headers;
  body: unknown;
}

/** A commit status for `setCommitStatus` (#776). */
export interface CommitStatus {
  state: "success" | "failure";
  context: string;
  /** At most 140 characters, as GitHub allows. */
  description: string;
  targetUrl: string;
}

/**
 * The token permissions of `repoRead`. Contents read is for the push
 * timeline of `submit_review` (`GET /activity`, #776).
 */
const EVENT_READ_PERMISSIONS = {
  contents: "read",
  issues: "read",
  pull_requests: "read",
};

/** The only permission of the `setCommitStatus` token (#776). */
export const STATUS_PERMISSIONS = { statuses: "write" } as const;

/** The only permission of the `workflowRun` and `workflowRuns` tokens (#940, #1162). */
export const ACTIONS_READ_PERMISSIONS = { actions: "read" } as const;

/** The only permission of the `rerunFailedJobs` token (#940). */
export const ACTIONS_WRITE_PERMISSIONS = { actions: "write" } as const;

/**
 * The runs that `workflowRuns` reads (#1162). GitHub gives the newest first,
 * so a newer run than the run to rerun is on this page.
 */
export const WORKFLOW_RUNS_PAGE = 20;

/** A GitHub Actions run ID that is safe in a URL path. */
function checkRunId(runId: number): void {
  if (!Number.isSafeInteger(runId) || runId < 1) {
    throw new GithubError("A run ID is a positive whole number.");
  }
}

/** The rule types that block force-push and deletion of a branch. */
export const GUARD_RULES = ["non_fast_forward", "deletion"] as const;

/** Classic branch protection, from `GET .../branches/{branch}/protection`. */
export interface ClassicProtection {
  /** `allow_force_pushes.enabled` */
  allowForcePushes: boolean;
  /** `allow_deletions.enabled` */
  allowDeletions: boolean;
  /** `enforce_admins.enabled`: the protection applies to admins too. */
  enforceAdmins: boolean;
}

/**
 * A branch's protection as GitHub returns it. An `Error` value is a part
 * that the app could not read, for example without Administration read.
 */
export interface BranchProtection {
  /** The active ruleset rules on the branch, with the ID of each rule's ruleset. */
  rules: { type: string; rulesetId: number }[];
  /** Classic protection, or null if the branch has none. */
  classic: ClassicProtection | null | Error;
  /**
   * For each ruleset with a `GUARD_RULES` rule: true if its bypass list has
   * an actor.
   */
  bypass: Map<number, boolean | Error>;
}

/**
 * Whether a husk or a build may ask for a token with `requested`: the
 * project's repo, or one of its earlier names, which clones made before a
 * re-point still use. The token is always for the current repo. False for a
 * project with no repo.
 */
export function repoAllowed(project: Row, requested: string): boolean {
  // A project with no repo (#1032) allows no repo. Callers refuse it first.
  if (project.repo === null) return false;
  const names = [
    project.repo as string,
    ...(project.previous_repos as string[]),
  ];
  return names.some((name) => name.toLowerCase() === requested.toLowerCase());
}

/**
 * The app permissions of each kind of husk token. The `gh` token cannot push:
 * pushes go through git and its credential helper.
 */
export function repoPermissions(permission: RepoAccess) {
  switch (permission) {
    case "write":
      return { contents: "write", pull_requests: "write" };
    case "gh":
      return { contents: "read", issues: "write", pull_requests: "write" };
    case "read":
      return { contents: "read" };
  }
}

const asError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

export class GithubError extends Error {
  override name = "GithubError";
  constructor(
    message: string,
    readonly status?: number,
    /** `mint`: GitHub refused the token mint, not the call (#776). */
    readonly step?: "mint",
  ) {
    super(message);
  }
}

/** `branchHead` gets a new token when the kept one expires within this time. */
const TOKEN_REUSE_MARGIN_MS = 5 * 60 * 1000;

export class RealGithubApp implements GithubApp {
  private readonly api: string;
  private readonly web: string;
  readonly botLogin: string;
  readonly installUrl: string;
  private readonly readTokens = new Map<
    string,
    { token: string; expiresAt: Date }
  >();

  constructor(private readonly config: GithubAppConfig) {
    this.api = config.apiUrl ?? "https://api.github.com";
    this.web = config.webUrl ?? "https://github.com";
    this.botLogin = `${config.slug}[bot]`;
    this.installUrl = `${this.web}/apps/${config.slug}/installations/new`;
  }

  authorizeUrl(state: string): string {
    const url = new URL(`${this.web}/login/oauth/authorize`);
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("state", state);
    return url.toString();
  }

  exchangeCode(code: string): Promise<UserTokens> {
    return this.oauth({ code });
  }

  refresh(refreshToken: string): Promise<UserTokens> {
    return this.oauth({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
  }

  async user(accessToken: string): Promise<{ id: number; login: string }> {
    const user = (await this.call("GET", "/user", accessToken)) as {
      id: number;
      login: string;
    };
    return { id: user.id, login: user.login };
  }

  async repos(accessToken: string): Promise<ReachableRepo[]> {
    const repos: ReachableRepo[] = [];
    const installations = (await this.call(
      "GET",
      "/user/installations?per_page=100",
      accessToken,
    )) as { installations: { id: number }[] };
    for (const installation of installations.installations) {
      for (let page = 1; page <= 50; page++) {
        const result = (await this.call(
          "GET",
          `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`,
          accessToken,
        )) as {
          repositories: {
            id: number;
            full_name: string;
            private: boolean;
            default_branch: string;
          }[];
        };
        for (const repo of result.repositories) {
          repos.push({
            id: repo.id,
            repo: repo.full_name,
            private: repo.private,
            defaultBranch: repo.default_branch,
            installationId: installation.id,
          });
        }
        if (result.repositories.length < 100) break;
      }
    }
    return repos;
  }

  async installationToken(
    installationId: number,
    repo: string,
    permission: RepoAccess,
  ): Promise<{ token: string; expiresAt: Date }> {
    return this.mint(installationId, repo, repoPermissions(permission));
  }

  private async mint(
    installationId: number,
    repo: string,
    permissions: Record<string, string | undefined>,
  ): Promise<{ token: string; expiresAt: Date }> {
    const { token: jwt } = await githubAppJwt({
      id: this.config.appId,
      privateKey: this.config.privateKey,
    });
    const name = repo.split("/")[1];
    const result = (await this.call(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      jwt,
      { repositories: [name], permissions },
    )) as { token: string; expires_at: string };
    return { token: result.token, expiresAt: new Date(result.expires_at) };
  }

  /**
   * A read token for `branchHead` (`read`) or `repoRead` (`events`), kept in
   * memory until 5 minutes before it expires. `fresh` skips the kept token,
   * as after a 401.
   */
  private async readToken(
    installationId: number,
    repo: string,
    fresh: boolean,
    kind: "read" | "events" = "read",
  ): Promise<string> {
    const key = `${kind}:${installationId}:${repo}`;
    const kept = this.readTokens.get(key);
    if (
      !fresh &&
      kept &&
      kept.expiresAt.getTime() - Date.now() > TOKEN_REUSE_MARGIN_MS
    ) {
      return kept.token;
    }
    const minted =
      kind === "read"
        ? await this.installationToken(installationId, repo, "read")
        : await this.mint(installationId, repo, EVENT_READ_PERMISSIONS);
    this.readTokens.set(key, minted);
    return minted.token;
  }

  async repoRead(
    installationId: number,
    repo: string,
    path: string,
    etag?: string,
  ): Promise<GithubRead> {
    const read = (token: string) =>
      fetch(`${this.api}/repos/${repo}${path}`, {
        headers: {
          ...this.headers(`Bearer ${token}`),
          ...(etag ? { "If-None-Match": etag } : {}),
        },
      });
    let response = await read(
      await this.readToken(installationId, repo, false, "events"),
    );
    // GitHub revoked the kept token early: get a new one, once.
    if (response.status === 401) {
      response = await read(
        await this.readToken(installationId, repo, true, "events"),
      );
    }
    const body =
      response.status === 304 ? null : await response.json().catch(() => null);
    return { status: response.status, headers: response.headers, body };
  }

  async branchHead(
    installationId: number,
    repo: string,
    branch: string,
    etag?: string,
  ): Promise<{ commit: string; etag: string | null } | "not-modified"> {
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const read = (token: string) =>
      // The sha media type answers with the bare SHA, and 304 for If-None-Match.
      fetch(`${this.api}/repos/${repo}/commits/${ref}`, {
        headers: {
          Accept: "application/vnd.github.sha",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(etag ? { "If-None-Match": etag } : {}),
        },
      });
    let response = await read(
      await this.readToken(installationId, repo, false),
    );
    // GitHub revoked the kept token early: get a new one, once.
    if (response.status === 401) {
      response = await read(await this.readToken(installationId, repo, true));
    }
    if (response.status === 304) return "not-modified";
    if (!response.ok) {
      throw new GithubError(
        `GitHub GET /repos/${repo}/commits/:branch returned ${response.status}`,
        response.status,
      );
    }
    const commit = (await response.text()).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new GithubError("GitHub did not answer with a commit SHA.");
    }
    return { commit, etag: response.headers.get("etag") };
  }

  async setCommitStatus(
    installationId: number,
    repo: string,
    sha: string,
    status: CommitStatus,
  ): Promise<{ revoked: boolean }> {
    const { token } = await this.mint(installationId, repo, {
      ...STATUS_PERMISSIONS,
    }).catch((error) => {
      throw error instanceof GithubError
        ? new GithubError(error.message, error.status, "mint")
        : error;
    });
    let revoked = true;
    try {
      await this.call("POST", `/repos/${repo}/statuses/${sha}`, token, {
        state: status.state,
        context: status.context,
        description: status.description.slice(0, 140),
        target_url: status.targetUrl,
      });
    } finally {
      await this.revokeToken(token, "bot").catch(() => {
        revoked = false;
      });
    }
    return { revoked };
  }

  /**
   * Mints a token with only `permissions` for the one repo, gives it to
   * `use`, and revokes it after `use`, also when `use` throws. A refused
   * mint throws a `GithubError` with step `mint`.
   */
  private async withOneToken<T>(
    installationId: number,
    repo: string,
    permissions: Record<string, string>,
    use: (token: string) => Promise<T>,
  ): Promise<{ value: T; revoked: boolean }> {
    const { token } = await this.mint(installationId, repo, {
      ...permissions,
    }).catch((error) => {
      throw error instanceof GithubError
        ? new GithubError(error.message, error.status, "mint")
        : error;
    });
    const revoke = () =>
      this.revokeToken(token, "bot").then(
        () => true,
        () => false,
      );
    let value: T;
    try {
      value = await use(token);
    } catch (error) {
      await revoke();
      throw error;
    }
    return { value, revoked: await revoke() };
  }

  async workflowRun(
    installationId: number,
    repo: string,
    runId: number,
  ): Promise<GithubRead> {
    checkRunId(runId);
    const { value } = await this.withOneToken(
      installationId,
      repo,
      ACTIONS_READ_PERMISSIONS,
      async (token) => {
        const response = await fetch(
          `${this.api}/repos/${repo}/actions/runs/${runId}`,
          { headers: this.headers(`Bearer ${token}`) },
        );
        const body = await response.json().catch(() => null);
        return { status: response.status, headers: response.headers, body };
      },
    );
    return value;
  }

  async workflowRuns(
    installationId: number,
    repo: string,
    workflowId: number,
    filter: { branch: string; event: string },
  ): Promise<GithubRead> {
    checkRunId(workflowId);
    const query = new URLSearchParams({
      branch: filter.branch,
      event: filter.event,
      exclude_pull_requests: "true",
      per_page: String(WORKFLOW_RUNS_PAGE),
    });
    const { value } = await this.withOneToken(
      installationId,
      repo,
      ACTIONS_READ_PERMISSIONS,
      async (token) => {
        const response = await fetch(
          `${this.api}/repos/${repo}/actions/workflows/${workflowId}/runs?${query}`,
          { headers: this.headers(`Bearer ${token}`) },
        );
        const body = await response.json().catch(() => null);
        return { status: response.status, headers: response.headers, body };
      },
    );
    return value;
  }

  async rerunFailedJobs(
    installationId: number,
    repo: string,
    runId: number,
  ): Promise<{ status: number; revoked: boolean }> {
    checkRunId(runId);
    const { value, revoked } = await this.withOneToken(
      installationId,
      repo,
      ACTIONS_WRITE_PERMISSIONS,
      async (token) => {
        const response = await fetch(
          `${this.api}/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`,
          { method: "POST", headers: this.headers(`Bearer ${token}`) },
        );
        await response.body?.cancel();
        return response.status;
      },
    );
    return { status: value, revoked };
  }

  async branchProtection(
    installationId: number,
    repo: string,
    branch: string,
  ): Promise<BranchProtection> {
    const { token } = await this.installationToken(
      installationId,
      repo,
      "read",
    );
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const rules: BranchProtection["rules"] = [];
    for (let page = 1; page <= 10; page++) {
      const found = (await this.call(
        "GET",
        `/repos/${repo}/rules/branches/${ref}?per_page=100&page=${page}`,
        token,
      )) as { type: string; ruleset_id: number }[];
      rules.push(
        ...found.map((rule) => ({
          type: rule.type,
          rulesetId: rule.ruleset_id,
        })),
      );
      if (found.length < 100) break;
    }
    const ids = [
      ...new Set(
        rules
          .filter((rule) =>
            (GUARD_RULES as readonly string[]).includes(rule.type),
          )
          .map((rule) => rule.rulesetId),
      ),
    ];
    // Classic protection and bypass lists need Administration read (#295).
    // Without it, GitHub refuses the token, and both stay unread.
    let admin: string;
    try {
      admin = (
        await this.mint(installationId, repo, { administration: "read" })
      ).token;
    } catch (error) {
      const unread = asError(error);
      return {
        rules,
        classic: unread,
        bypass: new Map(ids.map((id) => [id, unread])),
      };
    }
    const [classic, ...bypass] = await Promise.all([
      this.classicProtection(admin, repo, ref).catch(asError),
      ...ids.map((id) => this.rulesetBypass(admin, repo, id).catch(asError)),
    ]);
    return {
      rules,
      classic: classic ?? null,
      bypass: new Map(ids.map((id, i) => [id, bypass[i] as boolean | Error])),
    };
  }

  /** Classic protection of the branch `ref`, or null if it has none. */
  private async classicProtection(
    token: string,
    repo: string,
    ref: string,
  ): Promise<ClassicProtection | null> {
    const path = `/repos/${repo}/branches/${ref}/protection`;
    const response = await fetch(`${this.api}${path}`, {
      headers: this.headers(`Bearer ${token}`),
    });
    const data = (await response.json().catch(() => ({}))) as {
      message?: string;
      enforce_admins?: { enabled?: boolean };
      allow_force_pushes?: { enabled?: boolean };
      allow_deletions?: { enabled?: boolean };
    };
    // GitHub answers 404 for a missing branch too, so only this message
    // means that the branch has no classic protection.
    if (response.status === 404 && data.message === "Branch not protected") {
      return null;
    }
    if (!response.ok) {
      throw new GithubError(
        `GitHub GET /repos/${repo}/branches/:branch/protection returned ${response.status}`,
        response.status,
      );
    }
    const enforceAdmins = data.enforce_admins?.enabled;
    const allowForcePushes = data.allow_force_pushes?.enabled;
    const allowDeletions = data.allow_deletions?.enabled;
    if (
      typeof enforceAdmins !== "boolean" ||
      typeof allowForcePushes !== "boolean" ||
      typeof allowDeletions !== "boolean"
    ) {
      throw new GithubError(
        "GitHub did not return the branch protection fields.",
      );
    }
    return { enforceAdmins, allowForcePushes, allowDeletions };
  }

  /** True if the ruleset's bypass list has an actor. */
  private async rulesetBypass(
    token: string,
    repo: string,
    id: number,
  ): Promise<boolean> {
    const ruleset = (await this.call(
      "GET",
      `/repos/${repo}/rulesets/${id}`,
      token,
    )) as { bypass_actors?: unknown[] };
    // GitHub sends `bypass_actors` only to a caller with write access to the
    // ruleset. Without it, the bypass list is unknown, not empty.
    if (!Array.isArray(ruleset.bypass_actors)) {
      throw new GithubError(
        `GitHub did not return the bypass list of ruleset ${id}.`,
      );
    }
    return ruleset.bypass_actors.length > 0;
  }

  async scopeUserToken(
    accessToken: string,
    repo: string,
    permission: RepoAccess,
  ): Promise<{ token: string; expiresAt: Date | null }> {
    const [owner, name] = repo.split("/");
    const result = (await this.call(
      "POST",
      `/applications/${this.config.clientId}/token/scoped`,
      this.basicAuth(),
      {
        access_token: accessToken,
        target: owner,
        repositories: [name],
        permissions: repoPermissions(permission),
      },
    )) as { token: string; expires_at: string | null };
    return {
      token: result.token,
      expiresAt: result.expires_at ? new Date(result.expires_at) : null,
    };
  }

  async revokeToken(
    token: string,
    identity: GithubIdentityKind,
  ): Promise<void> {
    // Both answer 204 with no body, so `call` cannot parse them.
    const response =
      identity === "bot"
        ? await fetch(`${this.api}/installation/token`, {
            method: "DELETE",
            headers: this.headers(`Bearer ${token}`),
          })
        : await fetch(
            `${this.api}/applications/${this.config.clientId}/token`,
            {
              method: "DELETE",
              headers: {
                ...this.headers(this.basicAuth()),
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ access_token: token }),
            },
          );
    if (!response.ok) {
      throw new GithubError(
        `GitHub refused to revoke a ${identity} token: ${response.status}`,
        response.status,
      );
    }
  }

  /** The app's client ID and secret, for the endpoints under `/applications`. */
  private basicAuth(): string {
    return `Basic ${btoa(`${this.config.clientId}:${this.config.clientSecret}`)}`;
  }

  private headers(authorization: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: authorization,
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  private async oauth(params: Record<string, string>): Promise<UserTokens> {
    const response = await fetch(`${this.web}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        ...params,
      }),
    });
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok || typeof data.access_token !== "string") {
      // GitHub's error codes, such as bad_verification_code, hold no secret.
      throw new GithubError(
        `GitHub refused the token request: ${String(data.error ?? response.status)}`,
        response.status,
      );
    }
    const at = (seconds: unknown) =>
      typeof seconds === "number"
        ? new Date(Date.now() + seconds * 1000)
        : null;
    return {
      accessToken: data.access_token,
      accessExpiresAt: at(data.expires_in),
      refreshToken:
        typeof data.refresh_token === "string" ? data.refresh_token : null,
      refreshExpiresAt: at(data.refresh_token_expires_in),
    };
  }

  /** `auth` is a token, sent as Bearer, or a full `Basic ...` value. */
  private async call(
    method: string,
    path: string,
    auth: string,
    payload?: unknown,
  ): Promise<unknown> {
    const response = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: auth.startsWith("Basic ") ? auth : `Bearer ${auth}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) {
      throw new GithubError(
        `GitHub ${method} ${path.split("?")[0]} returned ${response.status}`,
        response.status,
      );
    }
    return response.json();
  }
}

/** A user's stored GitHub connection, with the access token refreshed when needed. */
export class GithubConnections {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly app: GithubApp | undefined,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async save(userId: string, tokens: UserTokens): Promise<{ login: string }> {
    const app = this.requireApp();
    const user = await app.user(tokens.accessToken);
    await this.db.query(
      `INSERT INTO github_connections (user_id, github_user_id, login, access_token_sealed,
         access_expires_at, refresh_token_sealed, refresh_expires_at, connected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id) DO UPDATE SET github_user_id = $2, login = $3,
         access_token_sealed = $4, access_expires_at = $5, refresh_token_sealed = $6,
         refresh_expires_at = $7, connected_at = $8`,
      [
        userId,
        user.id,
        user.login,
        await this.box.seal(tokens.accessToken, `github-access:${userId}`),
        tokens.accessExpiresAt,
        tokens.refreshToken
          ? await this.box.seal(tokens.refreshToken, `github-refresh:${userId}`)
          : null,
        tokens.refreshExpiresAt,
        this.now(),
      ],
    );
    return { login: user.login };
  }

  async info(
    userId: string,
  ): Promise<{ login: string; connectedAt: string } | null> {
    const row = await one<{ login: string; connected_at: Date }>(
      this.db,
      "SELECT login, connected_at FROM github_connections WHERE user_id = $1",
      [userId],
    );
    return row
      ? {
          login: row.login,
          connectedAt: new Date(row.connected_at).toISOString(),
        }
      : null;
  }

  async remove(userId: string): Promise<void> {
    await this.db.query("DELETE FROM github_connections WHERE user_id = $1", [
      userId,
    ]);
  }

  /** The user's access token and expiry, refreshed if it expires within 5 minutes. */
  async token(
    userId: string,
  ): Promise<
    { token: string; expiresAt: Date | null; login: string } | undefined
  > {
    const row = await one<Record<string, unknown>>(
      this.db,
      "SELECT * FROM github_connections WHERE user_id = $1",
      [userId],
    );
    if (!row) return undefined;
    const expires = row.access_expires_at
      ? new Date(row.access_expires_at as string)
      : null;
    if (!expires || expires.getTime() - this.now().getTime() > 5 * 60 * 1000) {
      return {
        token: await this.box.open(
          row.access_token_sealed as string,
          `github-access:${userId}`,
        ),
        expiresAt: expires,
        login: row.login as string,
      };
    }
    if (!row.refresh_token_sealed) return undefined;
    const refreshed = await this.requireApp().refresh(
      await this.box.open(
        row.refresh_token_sealed as string,
        `github-refresh:${userId}`,
      ),
    );
    const { login } = await this.save(userId, refreshed);
    return {
      token: refreshed.accessToken,
      expiresAt: refreshed.accessExpiresAt,
      login,
    };
  }

  requireApp(): GithubApp {
    if (!this.app) throw new GithubError("No GitHub App is configured.");
    return this.app;
  }
}
