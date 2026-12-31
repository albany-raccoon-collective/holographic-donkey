import { type Db, one } from "./db.ts";
import type { GithubApp, GithubRead } from "./github.ts";
import type { Logger } from "./log.ts";

// GitHub events of watched repos (#578). A source writes each event to the
// `GithubEventStore` one time, and readers read only the store. Today the
// one source is `GithubPoller`, which reads GitHub's REST lists with
// conditional requests. A webhook relay can replace it later and write to
// the same store, with no change to the readers.

export const GITHUB_EVENT_KINDS = [
  "issue.opened",
  "issue.closed",
  "issue.comment",
  "pr.opened",
  "pr.closed",
  "pr.merged",
  "pr.review",
  "pr.review_comment",
  "ci.completed",
  // #771: a new head of an open PR, and deployments.
  "pr.pushed",
  "deploy.waiting",
  "deploy.completed",
  // #925: a commit status, such as review/agent.
  "status.changed",
] as const;
export type GithubEventKind = (typeof GITHUB_EVENT_KINDS)[number];

export interface GithubEvent {
  /** Unique for each event, from GitHub's IDs, such as `comment:123`. */
  key: string;
  kind: GithubEventKind;
  repo: string;
  /** The issue or pull request number, or null for a run with no PR. */
  number: number | null;
  sha: string | null;
  branch: string | null;
  /** For `ci.completed` and `status.changed`: the pull requests of the run or status. */
  prNumbers: number[];
  actor: string | null;
  /** GitHub's `author_association` of the actor, if GitHub gives it. */
  authorAssociation: string | null;
  url: string;
  /** When the event happened, by GitHub's clock. */
  at: Date;
  /** At most `EXCERPT_MAX` characters of the text. */
  excerpt: string;
  /**
   * The author of the issue or pull request of the event, and GitHub's
   * `author_association` of that author (#579). A title and a branch are
   * that author's text. Null when the poller does not know it.
   */
  subjectAuthor?: string | null;
  subjectAssociation?: string | null;
  /**
   * For `ci.completed`, `status.changed`, `pr.pushed`, and
   * `deploy.waiting`: the repo of the run's, status's, or pull request's
   * head, such as a fork. For `deploy.completed`: the repo, because a
   * deployment is in the repo.
   */
  headRepo?: string | null;
  /**
   * For `ci.completed`: the count of the other runs of the same head that
   * the poller knew as not completed when it recorded the event (#925). The
   * `settled` ci mode uses it. Null for all other events, and for an event
   * from before #925.
   */
  pendingRuns?: number | null;
}

export interface StoredGithubEvent extends GithubEvent {
  seq: number;
  recordedAt: Date;
}

/** The store deletes an event this long after it recorded it. */
export const EVENT_KEEP_MS = 7 * 24 * 60 * 60_000;
export const EXCERPT_MAX = 500;

/** Cuts text to `EXCERPT_MAX` characters (code points, as Postgres counts). */
export function excerpt(text: string | null | undefined): string {
  const chars = Array.from(text ?? "");
  return chars.length <= EXCERPT_MAX
    ? chars.join("")
    : chars.slice(0, EXCERPT_MAX).join("");
}

/**
 * Removes NUL characters, which Postgres text cannot hold. Without this, one
 * comment with a NUL would stop its list on every poll.
 */
function clean<T extends string | null>(text: T): T {
  return (text === null ? null : text.replaceAll("\u0000", "")) as T;
}

/** The event with no NUL in its text, and its excerpt cut. */
function cleaned(event: GithubEvent): GithubEvent {
  return {
    ...event,
    key: clean(event.key),
    repo: clean(event.repo),
    sha: clean(event.sha),
    branch: clean(event.branch),
    actor: clean(event.actor),
    authorAssociation: clean(event.authorAssociation),
    url: clean(event.url),
    excerpt: excerpt(clean(event.excerpt)),
    subjectAuthor: clean(event.subjectAuthor ?? null),
    subjectAssociation: clean(event.subjectAssociation ?? null),
    headRepo: clean(event.headRepo ?? null),
    pendingRuns: event.pendingRuns ?? null,
  };
}

/** The events that the sources wrote. Readers read only this. */
export class GithubEventStore {
  /** Called with the events that `record` stored, after it stored them. */
  onRecorded?: (events: StoredGithubEvent[]) => void;

  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Stores each event whose key is new. Returns the events it stored. */
  async record(events: GithubEvent[]): Promise<StoredGithubEvent[]> {
    const stored: StoredGithubEvent[] = [];
    const recordedAt = this.now();
    for (const event of events.map(cleaned)) {
      const rows = await this.db.query<{ seq: string | number }>(
        `INSERT INTO github_events (key, kind, repo, number, sha, branch, pr_numbers,
           actor, author_association, url, at, excerpt, recorded_at,
           subject_author, subject_association, head_repo, pending_runs)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT (key) DO NOTHING RETURNING seq`,
        [
          event.key,
          event.kind,
          event.repo,
          event.number,
          event.sha,
          event.branch,
          JSON.stringify(event.prNumbers),
          event.actor,
          event.authorAssociation,
          event.url,
          event.at,
          event.excerpt,
          recordedAt,
          event.subjectAuthor,
          event.subjectAssociation,
          event.headRepo,
          event.pendingRuns,
        ],
      );
      if (rows[0]) {
        stored.push({
          ...event,
          seq: Number(rows[0].seq),
          recordedAt,
        });
      }
    }
    if (stored.length > 0) this.onRecorded?.(stored);
    return stored;
  }

  /** The keys in `keys` that the store has. */
  async known(keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await this.db.query<{ key: string }>(
      "SELECT key FROM github_events WHERE key IN (SELECT jsonb_array_elements_text($1::text::jsonb))",
      [JSON.stringify(keys.map(clean))],
    );
    return new Set(rows.map((row) => row.key));
  }

  /** The events after `seq`, oldest first. */
  async since(afterSeq = 0, limit = 100): Promise<StoredGithubEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM github_events WHERE seq > $1 ORDER BY seq LIMIT $2",
      [afterSeq, limit],
    );
    return rows.map((row) => ({
      seq: Number(row.seq),
      key: row.key as string,
      kind: row.kind as GithubEventKind,
      repo: row.repo as string,
      number: row.number === null ? null : Number(row.number),
      sha: row.sha as string | null,
      branch: row.branch as string | null,
      prNumbers: (typeof row.pr_numbers === "string"
        ? JSON.parse(row.pr_numbers)
        : row.pr_numbers) as number[],
      actor: row.actor as string | null,
      authorAssociation: row.author_association as string | null,
      url: row.url as string,
      at: new Date(row.at as string),
      excerpt: row.excerpt as string,
      subjectAuthor: (row.subject_author as string | null) ?? null,
      subjectAssociation: (row.subject_association as string | null) ?? null,
      headRepo: (row.head_repo as string | null) ?? null,
      pendingRuns: row.pending_runs === null ? null : Number(row.pending_runs),
      recordedAt: new Date(row.recorded_at as string),
    }));
  }

  /** Deletes the events recorded more than `EVENT_KEEP_MS` ago. */
  async prune(): Promise<void> {
    await this.db.query("DELETE FROM github_events WHERE recorded_at < $1", [
      new Date(this.now().getTime() - EVENT_KEEP_MS),
    ]);
  }
}

/** Something that writes GitHub events to a `GithubEventStore`. */
export interface GithubEventSource {
  start(): void;
  close(): void;
}

/** A repo to poll, and the installation of the app that reaches it. */
export interface WatchedRepo {
  repo: string;
  installationId: number;
}

export interface GithubPollerDeps {
  db: Db;
  store: GithubEventStore;
  log: Logger;
  /** Undefined when no GitHub App is configured: the poller does nothing. */
  github?: GithubApp;
  /** The repos to poll. The poller calls it at the start of each poll. */
  watched: () => Promise<WatchedRepo[]>;
  intervalMs: number;
  now?: () => Date;
}

/** Items on one page of a list. */
const PER_PAGE = 50;
/** The most pages of one list in one poll. */
const MAX_PAGES = 10;
/**
 * The poller also reads items up to this long before its cursor, because a
 * list can show an item late, with its earlier time. In a check on GitHub
 * (#578), a review changed the PR's `updated_at` in the issues list between
 * 5 and 65 s after the review. The event keys stop repeats.
 */
const OVERLAP_MS = 5 * 60_000;
/** A run that is not completed this long after the poller saw it start is no longer read. */
const PENDING_RUN_MAX_MS = 3 * 24 * 60 * 60_000;
/** The most open pull requests of a repo whose reviews and statuses are read. */
const MAX_TRACKED_PRS = 50;
/** The wait after a rate limit answer that gives no time. */
const RATE_LIMIT_DEFAULT_MS = 60_000;
/** The poller logs a warning when fewer requests than this are left. */
const RATE_LIMIT_LOW = 500;
/** A closed pull request's row stays this long, so the overlap does not read it again. */
const CLOSED_KEEP_MS = 24 * 60 * 60_000;

type ListName = "issues" | "issue-comments" | "review-comments" | "runs";

const LIST_PATHS: Record<ListName, string> = {
  issues: `/issues?state=all&sort=updated&direction=desc&per_page=${PER_PAGE}`,
  "issue-comments": `/issues/comments?sort=updated&direction=desc&per_page=${PER_PAGE}`,
  "review-comments": `/pulls/comments?sort=updated&direction=desc&per_page=${PER_PAGE}`,
  // Runs come newest first by creation time. They have no sort by update.
  runs: `/actions/runs?per_page=${PER_PAGE}`,
};

/**
 * The runs that are not completed. A re-run keeps its first `created_at`, so
 * it can be far down the runs list. These lists show it (#578).
 */
const ACTIVE_RUN_LISTS = {
  "runs-queued": `/actions/runs?status=queued&per_page=${PER_PAGE}`,
  "runs-in-progress": `/actions/runs?status=in_progress&per_page=${PER_PAGE}`,
  // A run that waits for a deployment approval (#771, deploy.waiting).
  "runs-waiting": `/actions/runs?status=waiting&per_page=${PER_PAGE}`,
} as const;

/** The deployments list, newest first (#771, deploy.completed). */
const DEPLOYMENTS_PATH = `/deployments?per_page=${PER_PAGE}`;

/** The deployment states that end a deployment (#771). */
export const FINAL_DEPLOYMENT_STATES = new Set([
  "success",
  "failure",
  "error",
  "inactive",
]);

interface User {
  login?: string;
}

interface IssueItem {
  id: number;
  number: number;
  title?: string;
  body?: string | null;
  state: string;
  html_url: string;
  user?: User | null;
  author_association?: string;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  pull_request?: { merged_at?: string | null };
}

interface CommentItem {
  id: number;
  body?: string | null;
  html_url: string;
  user?: User | null;
  author_association?: string;
  created_at: string;
  updated_at: string;
  issue_url?: string;
  pull_request_url?: string;
  commit_id?: string;
}

interface RunItem {
  id: number;
  name?: string | null;
  status: string | null;
  conclusion: string | null;
  html_url: string;
  head_sha: string;
  head_branch: string | null;
  head_repository?: { full_name?: string } | null;
  run_attempt?: number;
  actor?: User | null;
  triggering_actor?: User | null;
  pull_requests?: { number: number }[];
  created_at: string;
  updated_at: string;
}

interface PullItem {
  number: number;
  title?: string;
  state: string;
  html_url: string;
  head: { sha: string; ref: string; repo?: { full_name?: string } | null };
  user?: User | null;
  author_association?: string;
  merged_at?: string | null;
  merged_by?: User | null;
  updated_at: string;
}

interface ReviewItem {
  id: number;
  state: string;
  body?: string | null;
  html_url: string;
  user?: User | null;
  author_association?: string;
  submitted_at?: string | null;
  commit_id?: string;
}

interface PendingDeploymentItem {
  environment?: { id?: number; name?: string } | null;
}

interface DeploymentItem {
  id: number;
  sha?: string | null;
  environment?: string | null;
  creator?: User | null;
  created_at: string;
}

interface DeploymentStatusItem {
  id: number;
  state: string;
  environment?: string | null;
  creator?: User | null;
  target_url?: string | null;
  log_url?: string | null;
  created_at: string;
}

interface StatusItem {
  id: number;
  state: string;
  context?: string;
  description?: string | null;
  target_url?: string | null;
  creator?: User | null;
  updated_at: string;
}

interface ListState {
  etag: string | null;
  /** The newest `updated_at` read, by GitHub's clock. */
  cursor: Date;
  /** The time of the first read. No event before it is stored. */
  startedAt: Date;
}

interface TrackedPr {
  number: number;
  url: string;
  headSha: string;
  branch: string;
  reviewsEtag: string | null;
  reviewsSince: Date;
  statusEtag: string | null;
  statusSince: Date;
  startedAt: Date;
  /** The pull request's author and GitHub's association of that author. */
  author: string | null;
  authorAssociation: string | null;
  /** The repo of the head branch, such as a fork. */
  headRepo: string | null;
}

/** The state of one poll of one repo. */
interface RepoPoll {
  github: GithubApp;
  watched: WatchedRepo;
  /** Each pull request read in this poll, so that it is read one time. */
  pulls: Map<number, PullItem | null>;
  /** The runs added to `github_poll_runs` in this poll. */
  newRuns: Set<number>;
}

/** GitHub answered with a rate limit. The poller waits until `until`. */
class RateLimited extends Error {
  override name = "RateLimited";
  constructor(readonly until: number) {
    super("GitHub rate limit");
  }
}

/** A list or call answered with an error status, such as 403 or 404. */
class ReadFailed extends Error {
  override name = "ReadFailed";
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`GitHub GET ${path.split("?")[0]} returned ${status}`);
  }
}

const time = (text: string | null | undefined) =>
  text ? Date.parse(text) : Number.NaN;

const FINAL_STATUSES = new Set(["success", "failure", "error"]);

/**
 * Reads new events of each watched repo every `intervalMs`, with the ETag of
 * the last answer of each list, and writes them to the store.
 */
export class GithubPoller implements GithubEventSource {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  /** The end of a rate limit for each installation, in ms. */
  private readonly pausedUntil = new Map<number, number>();
  private lowestRemaining?: { installationId: number; remaining: number };
  private readonly now: () => Date;

  constructor(private readonly deps: GithubPollerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.poll()
        .catch((error) =>
          this.deps.log.error("github event poll failed", { error }),
        )
        .finally(() => {
          this.running = false;
        });
    }, this.deps.intervalMs);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One poll of every watched repo. */
  async poll(): Promise<void> {
    await this.deps.store.prune();
    if (!this.deps.github) return;
    const repos = await this.deps.watched();
    this.lowestRemaining = undefined;
    for (const watched of repos) {
      const paused = this.pausedUntil.get(watched.installationId);
      if (paused !== undefined && this.now().getTime() < paused) continue;
      this.pausedUntil.delete(watched.installationId);
      try {
        await this.pollRepo(this.deps.github, watched);
      } catch (error) {
        if (!(error instanceof RateLimited)) {
          // One repo must not stop the repos after it.
          this.deps.log.error("github event poll of a repo failed", {
            repo: watched.repo,
            installationId: watched.installationId,
            error,
          });
          continue;
        }
        this.pausedUntil.set(watched.installationId, error.until);
        this.deps.log.warn("github rate limit: event poll waits", {
          repo: watched.repo,
          installationId: watched.installationId,
          until: new Date(error.until).toISOString(),
        });
      }
    }
    const low = this.lowestRemaining as
      | { installationId: number; remaining: number }
      | undefined;
    if (low && low.remaining < RATE_LIMIT_LOW) {
      this.deps.log.warn("github rate limit is low", { ...low });
    }
  }

  private async pollRepo(github: GithubApp, watched: WatchedRepo) {
    const poll: RepoPoll = {
      github,
      watched,
      pulls: new Map(),
      newRuns: new Set(),
    };
    const lists = [
      ...(Object.keys(LIST_PATHS) as ListName[]).map(
        (list) => [list, () => this.pollList(poll, list)] as const,
      ),
      ...(
        Object.entries(ACTIVE_RUN_LISTS) as [
          keyof typeof ACTIVE_RUN_LISTS,
          string,
        ][]
      ).map(
        ([list, path]) =>
          [list, () => this.pollActiveRuns(poll, list, path)] as const,
      ),
    ];
    for (const [list, read] of lists) {
      try {
        await read();
      } catch (error) {
        if (!(error instanceof ReadFailed)) throw error;
        this.deps.log.warn("github event list read failed", {
          repo: watched.repo,
          list,
          status: error.status,
        });
      }
    }
    await this.pollPendingRuns(poll);
    await this.pollPulls(poll);
    try {
      await this.pollDeployments(poll);
    } catch (error) {
      if (!(error instanceof ReadFailed)) throw error;
      this.deps.log.warn("github event list read failed", {
        repo: watched.repo,
        list: "deployments",
        status: error.status,
      });
    }
    await this.pollPendingDeployments(poll);
  }

  /**
   * Stores one `deploy.waiting` for each environment that a waiting run
   * waits for (#771). The key has the run attempt, so a re-run that waits
   * again is a new event.
   */
  private async recordWaiting(poll: RepoPoll, run: RunItem) {
    const read = await this.get(
      poll.github,
      poll.watched,
      `/actions/runs/${run.id}/pending_deployments`,
    );
    const pending = (
      Array.isArray(read?.body) ? read.body : []
    ) as PendingDeploymentItem[];
    const events = pending.flatMap((item): GithubEvent[] => {
      const name = item.environment?.name;
      if (!name) return [];
      const prNumbers = runPrNumbers(poll.watched.repo, run);
      return [
        {
          key: `waiting:${run.id}:${run.run_attempt ?? 1}:${item.environment?.id ?? name}`,
          kind: "deploy.waiting",
          repo: poll.watched.repo,
          number: prNumbers[0] ?? null,
          sha: run.head_sha,
          branch: run.head_branch,
          prNumbers,
          actor: (run.triggering_actor ?? run.actor)?.login ?? null,
          authorAssociation: null,
          url: run.html_url,
          at: new Date(run.updated_at),
          excerpt: `${name}: waiting`,
          headRepo: run.head_repository?.full_name ?? null,
        },
      ];
    });
    await this.deps.store.record(events);
  }

  /**
   * Reads the deployments list, and tracks each new deployment until its
   * status is final (#771). The first read of a repo starts from now.
   */
  private async pollDeployments(poll: RepoPoll) {
    const { github, watched } = poll;
    const list = "deployments";
    const state = await this.listState(watched.repo, list);
    const read = await this.get(github, watched, DEPLOYMENTS_PATH, state?.etag);
    if (!read) return;
    if (state) {
      const since = Math.max(
        state.cursor.getTime() - OVERLAP_MS,
        state.startedAt.getTime(),
      );
      for (const deployment of itemsOf(read.body) as DeploymentItem[]) {
        if (time(deployment.created_at) < since) continue;
        await this.deps.db.query(
          `INSERT INTO github_poll_deployments (repo, deployment_id, environment, sha, added_at)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (repo, deployment_id) DO NOTHING`,
          [
            watched.repo.toLowerCase(),
            deployment.id,
            deployment.environment ?? "",
            deployment.sha ?? null,
            this.now(),
          ],
        );
      }
    }
    await this.saveListState(watched.repo, list, {
      etag: read.etag,
      cursor: read.date,
      startedAt: state?.startedAt ?? read.date,
    });
  }

  /**
   * Reads the newest status of each tracked deployment, with its ETag, and
   * stores `deploy.completed` when it is final (#771).
   */
  private async pollPendingDeployments(poll: RepoPoll) {
    const { github, watched } = poll;
    const repo = watched.repo.toLowerCase();
    const rows = await this.deps.db.query<Record<string, unknown>>(
      "SELECT * FROM github_poll_deployments WHERE repo = $1 ORDER BY deployment_id",
      [repo],
    );
    const now = this.now().getTime();
    for (const row of rows) {
      const id = Number(row.deployment_id);
      const drop = () =>
        this.deps.db.query(
          "DELETE FROM github_poll_deployments WHERE repo = $1 AND deployment_id = $2",
          [repo, id],
        );
      if (
        now - new Date(row.added_at as string).getTime() >
        PENDING_RUN_MAX_MS
      ) {
        await drop();
        continue;
      }
      try {
        const read = await this.get(
          github,
          watched,
          `/deployments/${id}/statuses?per_page=1`,
          row.etag as string | null,
        );
        if (!read) continue;
        const [status] = itemsOf(read.body) as DeploymentStatusItem[];
        if (status && FINAL_DEPLOYMENT_STATES.has(status.state)) {
          const environment = (row.environment as string) || "deployment";
          await this.deps.store.record([
            {
              key: `deploy:${id}:${status.id}`,
              kind: "deploy.completed",
              repo: watched.repo,
              number: null,
              sha: (row.sha as string | null) ?? null,
              branch: null,
              prNumbers: [],
              actor: status.creator?.login ?? null,
              authorAssociation: null,
              url:
                status.target_url ||
                status.log_url ||
                `https://github.com/${watched.repo}/deployments`,
              at: new Date(status.created_at),
              excerpt: `${environment}: ${status.state}`,
              headRepo: watched.repo,
            },
          ]);
          await drop();
        } else {
          await this.deps.db.query(
            "UPDATE github_poll_deployments SET etag = $3 WHERE repo = $1 AND deployment_id = $2",
            [repo, id, read.etag],
          );
        }
      } catch (error) {
        if (!(error instanceof ReadFailed)) throw error;
        if (error.status === 404) await drop();
        this.deps.log.warn("github deployment read failed", {
          repo: watched.repo,
          deploymentId: id,
          status: error.status,
        });
      }
    }
  }

  /**
   * One GET. Returns null for 304. Throws `RateLimited` for a rate limit and
   * `ReadFailed` for any other error status.
   */
  private async get(
    github: GithubApp,
    watched: WatchedRepo,
    path: string,
    etag?: string | null,
  ): Promise<{ body: unknown; etag: string | null; date: Date } | null> {
    const read = await github.repoRead(
      watched.installationId,
      watched.repo,
      path,
      etag ?? undefined,
    );
    this.noteRemaining(watched.installationId, read);
    const limited = this.rateLimitEnd(read);
    if (limited !== null) throw new RateLimited(limited);
    if (read.status === 304) return null;
    if (read.status < 200 || read.status >= 300) {
      throw new ReadFailed(path, read.status);
    }
    const dateHeader = time(read.headers.get("date"));
    return {
      body: read.body,
      etag: read.headers.get("etag"),
      date: Number.isNaN(dateHeader) ? this.now() : new Date(dateHeader),
    };
  }

  private noteRemaining(installationId: number, read: GithubRead) {
    const text = read.headers.get("x-ratelimit-remaining");
    if (text === null) return;
    const remaining = Number(text);
    if (
      Number.isFinite(remaining) &&
      (!this.lowestRemaining || remaining < this.lowestRemaining.remaining)
    ) {
      this.lowestRemaining = { installationId, remaining };
    }
  }

  /**
   * The end of a rate limit in ms, or null if the answer is not one. GitHub
   * gives `retry-after` in seconds, or `x-ratelimit-reset` in epoch seconds
   * with `x-ratelimit-remaining: 0`.
   */
  private rateLimitEnd(read: GithubRead): number | null {
    if (read.status !== 403 && read.status !== 429) return null;
    const now = this.now().getTime();
    const retryAfter = Number(read.headers.get("retry-after") ?? Number.NaN);
    if (Number.isFinite(retryAfter)) return now + retryAfter * 1000;
    if (read.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(read.headers.get("x-ratelimit-reset"));
      return Number.isFinite(reset)
        ? Math.max(reset * 1000, now)
        : now + RATE_LIMIT_DEFAULT_MS;
    }
    const message = (read.body as { message?: unknown } | null)?.message;
    if (
      read.status === 429 ||
      (typeof message === "string" && /rate limit/i.test(message))
    ) {
      return now + RATE_LIMIT_DEFAULT_MS;
    }
    return null;
  }

  private async listState(
    repo: string,
    list: string,
  ): Promise<ListState | undefined> {
    const [row] = await this.deps.db.query<Record<string, unknown>>(
      "SELECT etag, cursor, started_at FROM github_poll_lists WHERE repo = $1 AND list = $2",
      [repo.toLowerCase(), list],
    );
    if (!row) return undefined;
    return {
      etag: row.etag as string | null,
      cursor: new Date(row.cursor as string),
      startedAt: new Date(row.started_at as string),
    };
  }

  private async saveListState(repo: string, list: string, state: ListState) {
    await this.deps.db.query(
      `INSERT INTO github_poll_lists (repo, list, etag, cursor, started_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (repo, list) DO UPDATE SET etag = $3, cursor = $4`,
      [repo.toLowerCase(), list, state.etag, state.cursor, state.startedAt],
    );
  }

  /**
   * Reads one list, and stores its new events. For the issues list, it also
   * tracks each pull request that changed. It saves the ETag and the cursor
   * only after this, so a failure reads the list again at the next poll.
   */
  private async pollList(poll: RepoPoll, list: ListName): Promise<void> {
    const { github, watched } = poll;
    const state = await this.listState(watched.repo, list);
    const first = await this.get(
      github,
      watched,
      LIST_PATHS[list],
      state?.etag,
    );
    if (!first) return;
    const page1 = itemsOf(first.body);
    if (!state) {
      // The first poll of the repo starts from now: no old events. The
      // active run lists add the runs that are not completed.
      if (list === "issues") await this.trackOpenPulls(poll, first.date);
      await this.saveListState(watched.repo, list, {
        etag: first.etag,
        cursor: first.date,
        startedAt: first.date,
      });
      return;
    }
    const since = Math.max(
      state.cursor.getTime() - OVERLAP_MS,
      state.startedAt.getTime(),
    );
    // Read more pages until the last item of a page is older than `since`.
    const orderTime = (item: { created_at: string; updated_at: string }) =>
      time(list === "runs" ? item.created_at : item.updated_at);
    type Item = IssueItem & CommentItem & RunItem;
    const items = [...page1] as Item[];
    let page = page1 as Item[];
    for (let n = 2; n <= MAX_PAGES; n++) {
      const last = page.at(-1);
      if (page.length < PER_PAGE || !last || orderTime(last) < since) break;
      const next = await this.get(
        github,
        watched,
        `${LIST_PATHS[list]}&page=${n}`,
      );
      page = itemsOf(next?.body) as Item[];
      items.push(...page);
      if (n === MAX_PAGES && page.length === PER_PAGE) {
        this.deps.log.warn(
          "github event list has more pages than the poller reads",
          { repo: watched.repo, list },
        );
      }
    }
    let cursor = state.cursor.getTime();
    for (const item of items) cursor = Math.max(cursor, time(item.updated_at));
    let events: GithubEvent[] = [];
    for (const item of items) {
      if (list === "issues") {
        if (time(item.updated_at) < since) continue;
        events.push(...issueEvents(watched.repo, item, since));
      } else if (list === "issue-comments") {
        if (time(item.created_at) < since) continue;
        events.push(commentEvent(watched.repo, item, "issue.comment"));
      } else if (list === "review-comments") {
        if (time(item.created_at) < since) continue;
        events.push(commentEvent(watched.repo, item, "pr.review_comment"));
      } else if (item.status !== "completed") {
        if (time(item.created_at) >= since) await this.addRun(poll, item);
      } else if (time(item.updated_at) >= since) {
        events.push(runEvent(watched.repo, item));
        await this.dropRun(watched.repo, item.id);
      }
    }
    if (list === "issues") {
      // An item in the overlap was handled before: no detail reads again.
      const known = await this.deps.store.known(events.map((e) => e.key));
      events = events.filter((event) => !known.has(event.key));
      await this.completeIssueEvents(poll, events);
      await this.trackChanged(
        poll,
        items.filter(
          (item) => item.pull_request && time(item.updated_at) >= since,
        ),
        new Date(since),
      );
    }
    for (const event of events) await this.countPending(watched.repo, event);
    await this.deps.store.record(events);
    await this.saveListState(watched.repo, list, {
      etag: first.etag,
      cursor: new Date(cursor),
      startedAt: state.startedAt,
    });
  }

  /** Adds each run of a list of runs that are not completed to `github_poll_runs`. */
  private async pollActiveRuns(poll: RepoPoll, list: string, path: string) {
    const state = await this.listState(poll.watched.repo, list);
    const read = await this.get(poll.github, poll.watched, path, state?.etag);
    if (!read) return;
    for (const run of itemsOf(read.body) as RunItem[]) {
      if (run.status !== "completed") await this.addRun(poll, run);
    }
    await this.saveListState(poll.watched.repo, list, {
      etag: read.etag,
      cursor: read.date,
      startedAt: state?.startedAt ?? read.date,
    });
  }

  private async addRun(poll: RepoPoll, run: RunItem) {
    const rows = await this.deps.db.query(
      `INSERT INTO github_poll_runs (repo, run_id, added_at, head_sha) VALUES ($1, $2, $3, $4)
       ON CONFLICT (repo, run_id) DO NOTHING RETURNING run_id`,
      [
        poll.watched.repo.toLowerCase(),
        run.id,
        this.now(),
        run.head_sha ?? null,
      ],
    );
    if (rows.length > 0) poll.newRuns.add(run.id);
  }

  /**
   * Sets `pendingRuns` of a run's `ci.completed`: the other runs of its head
   * in `github_poll_runs`, without the runs that `pollPendingRuns` drops for
   * their age (#925). Call it before the store records the event.
   */
  private async countPending(repo: string, event: GithubEvent) {
    const runId = event.key.match(/^run:(\d+):/)?.[1];
    if (event.kind !== "ci.completed" || !runId || event.sha === null) return;
    const row = await one<{ n: string | number }>(
      this.deps.db,
      `SELECT count(*) AS n FROM github_poll_runs
       WHERE repo = $1 AND head_sha = $2 AND run_id <> $3 AND added_at >= $4`,
      [
        repo.toLowerCase(),
        event.sha,
        Number(runId),
        new Date(this.now().getTime() - PENDING_RUN_MAX_MS),
      ],
    );
    event.pendingRuns = Number(row?.n ?? 0);
  }

  private async dropRun(repo: string, id: number) {
    await this.deps.db.query(
      "DELETE FROM github_poll_runs WHERE repo = $1 AND run_id = $2",
      [repo.toLowerCase(), id],
    );
  }

  /**
   * Reads each run that is not completed, with its ETag, and stores its end.
   * A run added in this poll is read at the next poll.
   */
  private async pollPendingRuns(poll: RepoPoll) {
    const { github, watched } = poll;
    const rows = await this.deps.db.query<{
      run_id: string | number;
      etag: string | null;
      added_at: string | Date;
    }>(
      "SELECT run_id, etag, added_at FROM github_poll_runs WHERE repo = $1 ORDER BY run_id",
      [watched.repo.toLowerCase()],
    );
    const now = this.now().getTime();
    for (const row of rows) {
      const id = Number(row.run_id);
      if (poll.newRuns.has(id)) continue;
      if (now - new Date(row.added_at).getTime() > PENDING_RUN_MAX_MS) {
        await this.dropRun(watched.repo, id);
        continue;
      }
      try {
        const read = await this.get(
          github,
          watched,
          `/actions/runs/${id}`,
          row.etag,
        );
        if (!read) continue;
        const run = read.body as RunItem;
        if (run?.status === "completed") {
          const event = runEvent(watched.repo, run);
          await this.countPending(watched.repo, event);
          await this.deps.store.record([event]);
          await this.dropRun(watched.repo, id);
        } else {
          if (run?.status === "waiting") await this.recordWaiting(poll, run);
          // A row from before #925 gets its head here.
          await this.deps.db.query(
            "UPDATE github_poll_runs SET etag = $3, head_sha = coalesce(head_sha, $4) WHERE repo = $1 AND run_id = $2",
            [watched.repo.toLowerCase(), id, read.etag, run?.head_sha ?? null],
          );
        }
      } catch (error) {
        if (!(error instanceof ReadFailed)) throw error;
        if (error.status === 404) await this.dropRun(watched.repo, id);
        this.deps.log.warn("github run read failed", {
          repo: watched.repo,
          runId: id,
          status: error.status,
        });
      }
    }
  }

  /**
   * Tracks each pull request of the issues list that changed since the
   * poller last handled it. A 404 skips the pull request. Any other error
   * stops the list, so that it is read again at the next poll.
   */
  private async trackChanged(poll: RepoPoll, items: IssueItem[], since: Date) {
    const repo = poll.watched.repo.toLowerCase();
    for (const item of items) {
      const [row] = await this.deps.db.query<{
        seen_updated_at: string | Date | null;
      }>(
        "SELECT seen_updated_at FROM github_poll_prs WHERE repo = $1 AND number = $2",
        [repo, item.number],
      );
      if (
        row?.seen_updated_at &&
        new Date(row.seen_updated_at).getTime() >= time(item.updated_at)
      ) {
        continue;
      }
      let pull: PullItem | null;
      try {
        pull = await this.pull(poll, item.number);
      } catch (error) {
        if (!(error instanceof ReadFailed) || error.status !== 404) throw error;
        this.deps.log.warn("github pull request read failed", {
          repo: poll.watched.repo,
          number: item.number,
          status: error.status,
        });
        continue;
      }
      if (pull) {
        await this.track(poll.watched.repo, pull, since, item.updated_at);
      }
    }
  }

  /** One pull request, read at most one time in a poll. */
  private async pull(poll: RepoPoll, number: number): Promise<PullItem | null> {
    if (poll.pulls.has(number)) return poll.pulls.get(number) ?? null;
    const read = await this.get(poll.github, poll.watched, `/pulls/${number}`);
    const pull = (read?.body as PullItem | undefined)?.head
      ? (read?.body as PullItem)
      : null;
    poll.pulls.set(number, pull);
    return pull;
  }

  /** Adds the closer of each close event, and the head of each PR event. */
  private async completeIssueEvents(poll: RepoPoll, events: GithubEvent[]) {
    for (const event of events) {
      if (event.number === null) continue;
      try {
        if (event.kind === "issue.closed" || event.kind === "pr.closed") {
          const read = await this.get(
            poll.github,
            poll.watched,
            `/issues/${event.number}`,
          );
          const issue = read?.body as { closed_by?: User | null } | undefined;
          event.actor = issue?.closed_by?.login ?? null;
        }
        if (event.kind.startsWith("pr.")) {
          const pull = await this.pull(poll, event.number);
          if (pull) {
            event.sha = pull.head.sha;
            event.branch = pull.head.ref;
            if (event.kind === "pr.merged") {
              event.actor = pull.merged_by?.login ?? null;
            }
          }
        }
      } catch (error) {
        if (!(error instanceof ReadFailed)) throw error;
        this.deps.log.warn("github event detail read failed", {
          repo: poll.watched.repo,
          number: event.number,
          status: error.status,
        });
      }
    }
  }

  /** At the first poll: track the open pull requests, newest first. */
  private async trackOpenPulls(poll: RepoPoll, since: Date) {
    const read = await this.get(
      poll.github,
      poll.watched,
      `/pulls?state=open&sort=updated&direction=desc&per_page=${MAX_TRACKED_PRS}`,
    );
    for (const pull of itemsOf(read?.body) as PullItem[]) {
      await this.track(poll.watched.repo, pull, since, pull.updated_at);
    }
  }

  /**
   * Adds or updates the row of a pull request. `seen` is the issues list
   * `updated_at` that this handles. A new head gets its statuses from
   * `since`. The same head keeps its ETag.
   */
  private async track(repo: string, pull: PullItem, since: Date, seen: string) {
    // A new head of an open pull request that the poller tracked is a push
    // (#771). The first poll of a repo and a new row are no push.
    const [before] = await this.deps.db.query<{ head_sha: string }>(
      "SELECT head_sha FROM github_poll_prs WHERE repo = $1 AND number = $2",
      [repo.toLowerCase(), pull.number],
    );
    if (before && before.head_sha !== pull.head.sha && pull.state === "open") {
      await this.deps.store.record([
        {
          key: `pushed:${pull.number}:${pull.head.sha}`,
          kind: "pr.pushed",
          repo,
          number: pull.number,
          sha: pull.head.sha,
          branch: pull.head.ref,
          prNumbers: [pull.number],
          actor: null,
          authorAssociation: null,
          url: pull.html_url,
          at: new Date(pull.updated_at),
          excerpt: pull.title ?? "",
          subjectAuthor: pull.user?.login ?? null,
          subjectAssociation: pull.author_association ?? null,
          headRepo: pull.head.repo?.full_name ?? null,
        },
      ]);
    }
    await this.deps.db.query(
      `INSERT INTO github_poll_prs (repo, number, url, head_sha, branch,
         reviews_since, status_since, started_at, seen_updated_at, closed, changed_at,
         author, author_association, head_repo)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $8, $9, $7, $10, $11, $12)
       ON CONFLICT (repo, number) DO UPDATE SET url = $3, head_sha = $4, branch = $5,
         changed_at = $7, seen_updated_at = $8, closed = $9, done = false,
         author = $10, author_association = $11, head_repo = $12,
         status_etag = CASE WHEN github_poll_prs.head_sha = $4
           THEN github_poll_prs.status_etag END,
         status_since = CASE WHEN github_poll_prs.head_sha = $4
           THEN github_poll_prs.status_since ELSE $6 END`,
      [
        repo.toLowerCase(),
        pull.number,
        pull.html_url,
        pull.head.sha,
        pull.head.ref,
        since,
        this.now(),
        new Date(seen),
        pull.state !== "open",
        pull.user?.login ?? null,
        pull.author_association ?? null,
        pull.head.repo?.full_name ?? null,
      ],
    );
  }

  /**
   * Reads the reviews and the head statuses of each tracked pull request:
   * the open ones (at most `MAX_TRACKED_PRS`, the ones that changed last),
   * and each closed one one more time.
   */
  private async pollPulls(poll: RepoPoll) {
    const repo = poll.watched.repo.toLowerCase();
    await this.deps.db.query(
      "DELETE FROM github_poll_prs WHERE repo = $1 AND done AND changed_at < $2",
      [repo, new Date(this.now().getTime() - CLOSED_KEEP_MS)],
    );
    const rows = await this.deps.db.query<Record<string, unknown>>(
      "SELECT * FROM github_poll_prs WHERE repo = $1 AND NOT done ORDER BY changed_at DESC, number DESC",
      [repo],
    );
    let open = 0;
    for (const row of rows) {
      const tracked: TrackedPr = {
        number: Number(row.number),
        url: row.url as string,
        headSha: row.head_sha as string,
        branch: row.branch as string,
        reviewsEtag: row.reviews_etag as string | null,
        reviewsSince: new Date(row.reviews_since as string),
        statusEtag: row.status_etag as string | null,
        statusSince: new Date(row.status_since as string),
        startedAt: new Date(row.started_at as string),
        author: (row.author as string | null) ?? null,
        authorAssociation: (row.author_association as string | null) ?? null,
        headRepo: (row.head_repo as string | null) ?? null,
      };
      if (!row.closed && ++open > MAX_TRACKED_PRS) {
        await this.deps.db.query(
          "DELETE FROM github_poll_prs WHERE repo = $1 AND number = $2",
          [repo, tracked.number],
        );
        continue;
      }
      await this.pollReviews(poll, tracked);
      await this.pollStatuses(poll, tracked);
      if (row.closed) {
        await this.deps.db.query(
          "UPDATE github_poll_prs SET done = true WHERE repo = $1 AND number = $2",
          [repo, tracked.number],
        );
      }
    }
  }

  private async pollReviews(poll: RepoPoll, pr: TrackedPr) {
    const { github, watched } = poll;
    const path = `/pulls/${pr.number}/reviews?per_page=100`;
    try {
      const first = await this.get(github, watched, path, pr.reviewsEtag);
      if (!first) return;
      // Reviews come oldest first, so read every page.
      const reviews = [...itemsOf(first.body)] as ReviewItem[];
      let page = reviews;
      for (let n = 2; n <= MAX_PAGES && page.length === 100; n++) {
        const next = await this.get(github, watched, `${path}&page=${n}`);
        page = itemsOf(next?.body) as ReviewItem[];
        reviews.push(...page);
      }
      const since = Math.max(
        pr.reviewsSince.getTime() - OVERLAP_MS,
        pr.startedAt.getTime(),
      );
      const events = reviews
        .filter(
          (review) =>
            review.state !== "PENDING" && time(review.submitted_at) >= since,
        )
        .map(
          (review): GithubEvent => ({
            key: `review:${review.id}`,
            kind: "pr.review",
            repo: watched.repo,
            number: pr.number,
            sha: review.commit_id ?? pr.headSha,
            branch: pr.branch,
            prNumbers: [pr.number],
            actor: review.user?.login ?? null,
            authorAssociation: review.author_association ?? null,
            url: review.html_url,
            at: new Date(review.submitted_at as string),
            excerpt: [review.state, review.body].filter(Boolean).join(": "),
            subjectAuthor: pr.author,
            subjectAssociation: pr.authorAssociation,
          }),
        );
      await this.deps.store.record(events);
      await this.deps.db.query(
        "UPDATE github_poll_prs SET reviews_etag = $3, reviews_since = $4 WHERE repo = $1 AND number = $2",
        [watched.repo.toLowerCase(), pr.number, first.etag, first.date],
      );
    } catch (error) {
      if (!(error instanceof ReadFailed)) throw error;
      this.deps.log.warn("github reviews read failed", {
        repo: watched.repo,
        number: pr.number,
        status: error.status,
      });
    }
  }

  private async pollStatuses(poll: RepoPoll, pr: TrackedPr) {
    const { github, watched } = poll;
    const path = `/commits/${pr.headSha}/status?per_page=100`;
    try {
      const read = await this.get(github, watched, path, pr.statusEtag);
      if (!read) return;
      const statuses =
        (read.body as { statuses?: StatusItem[] } | null)?.statuses ?? [];
      const since = Math.max(
        pr.statusSince.getTime() - OVERLAP_MS,
        pr.startedAt.getTime(),
      );
      const events = statuses
        .filter(
          (status) =>
            FINAL_STATUSES.has(status.state) &&
            time(status.updated_at) >= since,
        )
        .map(
          (status): GithubEvent => ({
            key: `status:${status.id}`,
            kind: "status.changed",
            repo: watched.repo,
            number: pr.number,
            sha: pr.headSha,
            branch: pr.branch,
            prNumbers: [pr.number],
            actor: status.creator?.login ?? null,
            authorAssociation: null,
            url: status.target_url || pr.url,
            at: new Date(status.updated_at),
            subjectAuthor: pr.author,
            subjectAssociation: pr.authorAssociation,
            headRepo: pr.headRepo,
            excerpt: [
              `${status.context ?? "status"}: ${status.state}`,
              status.description,
            ]
              .filter(Boolean)
              .join(": "),
          }),
        );
      await this.deps.store.record(events);
      await this.deps.db.query(
        "UPDATE github_poll_prs SET status_etag = $3, status_since = $4 WHERE repo = $1 AND number = $2 AND head_sha = $5",
        [
          watched.repo.toLowerCase(),
          pr.number,
          read.etag,
          read.date,
          pr.headSha,
        ],
      );
    } catch (error) {
      if (!(error instanceof ReadFailed)) throw error;
      this.deps.log.warn("github status read failed", {
        repo: watched.repo,
        number: pr.number,
        status: error.status,
      });
    }
  }
}

/** The items of a list answer: an array, or `workflow_runs` of the runs list. */
function itemsOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const runs = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
  return Array.isArray(runs) ? runs : [];
}

/** The open, close, and merge events of an issue or PR that changed. */
function issueEvents(
  repo: string,
  item: IssueItem,
  since: number,
): GithubEvent[] {
  const pr = Boolean(item.pull_request);
  const base = {
    repo,
    number: item.number,
    sha: null,
    branch: null,
    prNumbers: pr ? [item.number] : [],
    url: item.html_url,
    subjectAuthor: item.user?.login ?? null,
    subjectAssociation: item.author_association ?? null,
  };
  const events: GithubEvent[] = [];
  if (time(item.created_at) >= since) {
    events.push({
      ...base,
      key: `opened:${item.id}`,
      kind: pr ? "pr.opened" : "issue.opened",
      actor: item.user?.login ?? null,
      authorAssociation: item.author_association ?? null,
      at: new Date(item.created_at),
      excerpt: [item.title, item.body].filter(Boolean).join("\n\n"),
    });
  }
  if (item.state === "closed" && time(item.closed_at) >= since) {
    const merged = Boolean(item.pull_request?.merged_at);
    events.push({
      ...base,
      // A reopened issue can close again, so the key has the close time.
      key: merged ? `merged:${item.id}` : `closed:${item.id}:${item.closed_at}`,
      kind: merged ? "pr.merged" : pr ? "pr.closed" : "issue.closed",
      actor: null,
      authorAssociation: null,
      at: new Date(item.closed_at as string),
      excerpt: item.title ?? "",
    });
  }
  return events;
}

function commentEvent(
  repo: string,
  item: CommentItem,
  kind: "issue.comment" | "pr.review_comment",
): GithubEvent {
  const url = kind === "issue.comment" ? item.issue_url : item.pull_request_url;
  const number = Number(url?.match(/\/(\d+)$/)?.[1] ?? Number.NaN);
  return {
    key: `${kind === "issue.comment" ? "comment" : "review-comment"}:${item.id}`,
    kind,
    repo,
    number: Number.isInteger(number) ? number : null,
    sha: item.commit_id ?? null,
    branch: null,
    prNumbers:
      kind === "pr.review_comment" && Number.isInteger(number) ? [number] : [],
    actor: item.user?.login ?? null,
    authorAssociation: item.author_association ?? null,
    url: item.html_url,
    at: new Date(item.created_at),
    excerpt: item.body ?? "",
  };
}

/**
 * The branch of a merge-queue run: `gh-readonly-queue/<base>/pr-<n>-<sha>`
 * (#1046). The base can hold slashes, so the PR part is read from the end.
 */
const MERGE_QUEUE_BRANCH =
  /^gh-readonly-queue\/.+\/pr-([1-9][0-9]{0,9})-[0-9a-f]{40,64}$/;

/**
 * The pull request of a merge-queue branch, or null for another branch.
 * GitHub gives a merge-queue run no `pull_requests`, so its branch is the
 * only link to its PR (#1046).
 */
export function mergeQueuePr(branch: string | null): number | null {
  const match = branch?.match(MERGE_QUEUE_BRANCH);
  const number = match ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * The pull requests of a run. A merge-queue run has none from GitHub, so
 * its branch gives its PR (#1046), but only when the branch is in the repo
 * itself: a fork can name its own branch like a merge-queue branch.
 */
function runPrNumbers(repo: string, run: RunItem): number[] {
  const numbers = (run.pull_requests ?? []).map((pr) => pr.number);
  if (numbers.length > 0) return numbers;
  const head = run.head_repository?.full_name;
  if (!head || head.toLowerCase() !== repo.toLowerCase()) return [];
  const queued = mergeQueuePr(run.head_branch);
  return queued === null ? [] : [queued];
}

function runEvent(repo: string, run: RunItem): GithubEvent {
  const prNumbers = runPrNumbers(repo, run);
  return {
    key: `run:${run.id}:${run.run_attempt ?? 1}`,
    kind: "ci.completed",
    repo,
    number: prNumbers[0] ?? null,
    sha: run.head_sha,
    branch: run.head_branch,
    prNumbers,
    actor: (run.triggering_actor ?? run.actor)?.login ?? null,
    authorAssociation: null,
    url: run.html_url,
    at: new Date(run.updated_at),
    excerpt: `${run.name ?? "workflow"}: ${run.conclusion ?? "completed"}`,
    headRepo: run.head_repository?.full_name ?? null,
  };
}
