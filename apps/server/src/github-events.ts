import type { Db } from "./db.ts";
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
  /** For `ci.completed`: the pull requests of the run or status. */
  prNumbers: number[];
  actor: string | null;
  /** GitHub's `author_association` of the actor, if GitHub gives it. */
  authorAssociation: string | null;
  url: string;
  /** When the event happened, by GitHub's clock. */
  at: Date;
  /** At most `EXCERPT_MAX` characters of the text. */
  excerpt: string;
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
    for (const event of events) {
      const rows = await this.db.query<{ seq: string | number }>(
        `INSERT INTO github_events (key, kind, repo, number, sha, branch, pr_numbers,
           actor, author_association, url, at, excerpt, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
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
          excerpt(event.excerpt),
          recordedAt,
        ],
      );
      if (rows[0]) {
        stored.push({
          ...event,
          excerpt: excerpt(event.excerpt),
          seq: Number(rows[0].seq),
          recordedAt,
        });
      }
    }
    if (stored.length > 0) this.onRecorded?.(stored);
    return stored;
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
/** A run that is not completed after this long is no longer waited for. */
const PENDING_RUN_MAX_MS = 3 * 24 * 60 * 60_000;
/** The most open pull requests of a repo whose reviews and statuses are read. */
const MAX_TRACKED_PRS = 50;
/** The wait after a rate limit answer that gives no time. */
const RATE_LIMIT_DEFAULT_MS = 60_000;
/** The poller logs a warning when fewer requests than this are left. */
const RATE_LIMIT_LOW = 500;

type ListName = "issues" | "issue-comments" | "review-comments" | "runs";

const LIST_PATHS: Record<ListName, string> = {
  issues: `/issues?state=all&sort=updated&direction=desc&per_page=${PER_PAGE}`,
  "issue-comments": `/issues/comments?sort=updated&direction=desc&per_page=${PER_PAGE}`,
  "review-comments": `/pulls/comments?sort=updated&direction=desc&per_page=${PER_PAGE}`,
  // Runs come newest first by creation time. They have no sort by update.
  runs: `/actions/runs?per_page=${PER_PAGE}`,
};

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
  run_attempt?: number;
  actor?: User | null;
  triggering_actor?: User | null;
  pull_requests?: { number: number }[];
  created_at: string;
  updated_at: string;
}

interface PullItem {
  number: number;
  state: string;
  html_url: string;
  head: { sha: string; ref: string };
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
  /** For `runs`: the ID and creation time of each run not yet completed. */
  pending: Record<string, string>;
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
}

/** The state of one poll of one repo. */
interface RepoPoll {
  github: GithubApp;
  watched: WatchedRepo;
  /** Each pull request read in this poll, so that it is read one time. */
  pulls: Map<number, PullItem | null>;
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
        if (!(error instanceof RateLimited)) throw error;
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
    const poll: RepoPoll = { github, watched, pulls: new Map() };
    const changed = new Set<number>();
    let prSince: Date | undefined;
    for (const list of Object.keys(LIST_PATHS) as ListName[]) {
      try {
        const result = await this.pollList(poll, list);
        for (const number of result.changed) changed.add(number);
        if (list === "issues") prSince = result.since;
      } catch (error) {
        if (!(error instanceof ReadFailed)) throw error;
        this.deps.log.warn("github event list read failed", {
          repo: watched.repo,
          list,
          status: error.status,
        });
      }
    }
    await this.pollPulls(poll, changed, prSince ?? this.now());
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
      "SELECT etag, cursor, started_at, pending FROM github_poll_lists WHERE repo = $1 AND list = $2",
      [repo.toLowerCase(), list],
    );
    if (!row) return undefined;
    return {
      etag: row.etag as string | null,
      cursor: new Date(row.cursor as string),
      startedAt: new Date(row.started_at as string),
      pending: (typeof row.pending === "string"
        ? JSON.parse(row.pending)
        : row.pending) as Record<string, string>,
    };
  }

  private async saveListState(repo: string, list: string, state: ListState) {
    await this.deps.db.query(
      `INSERT INTO github_poll_lists (repo, list, etag, cursor, started_at, pending)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (repo, list) DO UPDATE SET etag = $3, cursor = $4, pending = $6`,
      [
        repo.toLowerCase(),
        list,
        state.etag,
        state.cursor,
        state.startedAt,
        JSON.stringify(state.pending),
      ],
    );
  }

  /**
   * Reads one list, and stores its new events. Returns the numbers of the
   * pull requests that changed, from the issues list, and the time from
   * which this poll stored events.
   */
  private async pollList(
    poll: RepoPoll,
    list: ListName,
  ): Promise<{ changed: number[]; since?: Date }> {
    const { github, watched } = poll;
    const state = await this.listState(watched.repo, list);
    const first = await this.get(
      github,
      watched,
      LIST_PATHS[list],
      state?.etag,
    );
    if (!first) return { changed: [] };
    const page1 = itemsOf(first.body);
    if (!state) {
      // The first poll of the repo starts from now: no old events.
      const pending: Record<string, string> = {};
      if (list === "runs") {
        for (const run of page1 as RunItem[]) {
          if (run.status !== "completed") pending[run.id] = run.created_at;
        }
      }
      await this.saveListState(watched.repo, list, {
        etag: first.etag,
        cursor: first.date,
        startedAt: first.date,
        pending,
      });
      if (list === "issues") await this.trackOpenPulls(poll, first.date);
      return { changed: [] };
    }
    const since = Math.max(
      state.cursor.getTime() - OVERLAP_MS,
      state.startedAt.getTime(),
    );
    // Read more pages until the last item of a page is older than this.
    let stopAt = since;
    if (list === "runs") {
      for (const created of Object.values(state.pending)) {
        stopAt = Math.min(stopAt, time(created));
      }
    }
    const orderTime = (item: { created_at: string; updated_at: string }) =>
      time(list === "runs" ? item.created_at : item.updated_at);
    type Item = IssueItem & CommentItem & RunItem;
    const items = [...page1] as Item[];
    let page = page1 as Item[];
    for (let n = 2; n <= MAX_PAGES; n++) {
      const last = page.at(-1);
      if (page.length < PER_PAGE || !last || orderTime(last) < stopAt) break;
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
    const events: GithubEvent[] = [];
    const changed = new Set<number>();
    const pending = { ...state.pending };
    for (const item of items) {
      if (list === "issues") {
        if (time(item.updated_at) < since) continue;
        events.push(...issueEvents(watched.repo, item, since));
        if (item.pull_request) changed.add(item.number);
      } else if (list === "issue-comments") {
        if (time(item.created_at) < since) continue;
        events.push(commentEvent(watched.repo, item, "issue.comment"));
      } else if (list === "review-comments") {
        if (time(item.created_at) < since) continue;
        events.push(commentEvent(watched.repo, item, "pr.review_comment"));
      } else {
        const wasPending = String(item.id) in pending;
        if (item.status !== "completed") {
          if (time(item.created_at) >= since || wasPending) {
            pending[item.id] = item.created_at;
          }
          continue;
        }
        delete pending[item.id];
        if (time(item.updated_at) >= since || wasPending) {
          events.push(runEvent(watched.repo, item));
        }
      }
    }
    const now = this.now().getTime();
    for (const [id, created] of Object.entries(pending)) {
      if (now - time(created) > PENDING_RUN_MAX_MS) delete pending[id];
    }
    await this.completeIssueEvents(poll, events);
    await this.deps.store.record(events);
    await this.saveListState(watched.repo, list, {
      etag: first.etag,
      cursor: new Date(cursor),
      startedAt: state.startedAt,
      pending,
    });
    return { changed: [...changed], since: new Date(since) };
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
      await this.track(poll.watched.repo, pull, since);
    }
  }

  private async track(repo: string, pull: PullItem, since: Date) {
    // A new head gets its statuses from `since`. The same head keeps its ETag.
    await this.deps.db.query(
      `INSERT INTO github_poll_prs (repo, number, url, head_sha, branch,
         reviews_since, status_since, started_at, changed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $7)
       ON CONFLICT (repo, number) DO UPDATE SET url = $3, head_sha = $4, branch = $5,
         changed_at = $7,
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
      ],
    );
  }

  /**
   * Updates the tracked pull requests from the ones that changed, then reads
   * the reviews and the head statuses of each tracked one. A closed pull
   * request is read one more time, then no longer tracked.
   */
  private async pollPulls(poll: RepoPoll, changed: Set<number>, since: Date) {
    const repo = poll.watched.repo.toLowerCase();
    const done = new Set<number>();
    for (const number of changed) {
      try {
        const pull = await this.pull(poll, number);
        if (!pull) continue;
        await this.track(poll.watched.repo, pull, since);
        if (pull.state !== "open") done.add(number);
      } catch (error) {
        if (!(error instanceof ReadFailed)) throw error;
        this.deps.log.warn("github pull request read failed", {
          repo: poll.watched.repo,
          number,
          status: error.status,
        });
      }
    }
    const rows = await this.deps.db.query<Record<string, unknown>>(
      "SELECT * FROM github_poll_prs WHERE repo = $1 ORDER BY changed_at DESC, number DESC",
      [repo],
    );
    for (const [index, row] of rows.entries()) {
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
      };
      if (index >= MAX_TRACKED_PRS) {
        done.add(tracked.number);
        continue;
      }
      await this.pollReviews(poll, tracked);
      await this.pollStatuses(poll, tracked);
    }
    for (const number of done) {
      await this.deps.db.query(
        "DELETE FROM github_poll_prs WHERE repo = $1 AND number = $2",
        [repo, number],
      );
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
            kind: "ci.completed",
            repo: watched.repo,
            number: pr.number,
            sha: pr.headSha,
            branch: pr.branch,
            prNumbers: [pr.number],
            actor: status.creator?.login ?? null,
            authorAssociation: null,
            url: status.target_url || pr.url,
            at: new Date(status.updated_at),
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

function runEvent(repo: string, run: RunItem): GithubEvent {
  const prNumbers = (run.pull_requests ?? []).map((pr) => pr.number);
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
  };
}
