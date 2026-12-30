import { SQL } from "bun";

/**
 * The Postgres access the server needs. Production uses `Bun.SQL`; tests use
 * PGlite, a real Postgres compiled to WebAssembly, so CI needs no database.
 */
export interface Db {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs SQL with several statements and no parameters, such as a migration. */
  exec(text: string): Promise<void>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type Row = Record<string, unknown>;

/** The first row, or undefined. */
export async function one<T = Row>(
  db: Db,
  text: string,
  params?: unknown[],
): Promise<T | undefined> {
  return (await db.query<T>(text, params))[0];
}

export function connectPostgres(url: string): Db {
  return wrapPostgres(new SQL(url));
}

function wrapPostgres(sql: SQL): Db {
  const wrap = (runner: SQL, inTransaction: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) =>
      [...(await runner.unsafe(text, params as never[]))] as T[],
    exec: async (text) => {
      await runner.unsafe(text);
    },
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> =>
      inTransaction
        ? fn(wrap(runner, true))
        : ((await sql.begin((tx) => fn(wrap(tx, true)))) as T),
    close: async () => {
      await sql.close();
    },
  });
  return wrap(sql, false);
}

function testSchemaName(): string {
  return `test_${crypto.randomUUID().replaceAll("-", "")}`;
}

function guardedDb(raw: Db, onClose: () => Promise<void>): Db {
  let closed = false;
  const open = () => {
    if (closed) throw new Error("Test database is closed");
  };
  return {
    query: async (text, params) => {
      open();
      return raw.query(text, params);
    },
    exec: async (text) => {
      open();
      return raw.exec(text);
    },
    transaction: async (fn) => {
      open();
      return raw.transaction(fn);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await onClose();
    },
  };
}

async function dropPostgresSchema(
  serverUrl: string,
  schema: string,
): Promise<void> {
  // Close the test pool before calling this, then drop from a separate admin
  // connection so DROP SCHEMA ... CASCADE cannot deadlock with in-flight
  // queries on the test pool (#314). Terminate any lingering non-idle backend
  // tagged with this schema first so no abandoned transaction holds table locks.
  const admin = new SQL(serverUrl, { max: 1 });
  try {
    await admin.unsafe(
      `SELECT pg_terminate_backend(pid, 5000)
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND application_name = $1
         AND state IS DISTINCT FROM 'idle'`,
      [schema],
    );
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin.close();
  }
}

/**
 * A database for tests: one shared PGlite with a schema per test by default,
 * or with `HD_TEST_DATABASE_URL` set, a schema per test in that Postgres
 * database, dropped on close.
 */
export async function createTestDb(): Promise<Db> {
  const schema = testSchemaName();
  const serverUrl = process.env.HD_TEST_DATABASE_URL;
  if (serverUrl) {
    const raw = wrapPostgres(
      new SQL(serverUrl, {
        connection: { search_path: schema, application_name: schema },
      }),
    );
    const cleanup = async () => {
      try {
        await raw.close();
      } finally {
        await dropPostgresSchema(serverUrl, schema);
      }
    };
    try {
      await raw.exec(`CREATE SCHEMA ${schema}`);
      await migrate(raw);
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
    return guardedDb(raw, cleanup);
  }

  // PGlite has one connection, so `search_path` is shared across the instance.
  // Serial tests reuse one shared PGlite; a concurrent caller gets its own.
  const useShared = !pgliteInUse;
  if (useShared) pgliteInUse = true;
  let pg: PGlite | undefined;
  const cleanup = async () => {
    try {
      if (!pg) return;
      if (useShared) {
        await pg.exec(
          `DROP SCHEMA IF EXISTS ${schema} CASCADE; SET search_path TO ''`,
        );
      } else {
        await pg.close();
      }
    } finally {
      if (useShared) pgliteInUse = false;
    }
  };
  try {
    pg = useShared ? await sharedPglite() : await startPglite();
    await pg.exec(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    const raw = wrapPglite(pg);
    await migrate(raw);
    return guardedDb(raw, cleanup);
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

/**
 * Starts the shared PGlite that tests create schemas in, if the tests use
 * PGlite. A new PGlite takes about 0.7 s to start, and over 5 s on a busy
 * machine. Call this before the tests, so that no test or hook pays for the
 * start (#293, #307).
 */
export async function prepareTestDb(): Promise<void> {
  if (!process.env.HD_TEST_DATABASE_URL) await sharedPglite();
}

type PGlite = import("@electric-sql/pglite").PGliteInterface;
let shared: Promise<PGlite> | undefined;
let pgliteInUse = false;

async function startPglite(): Promise<PGlite> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  await pg.waitReady;
  return pg;
}

function sharedPglite(): Promise<PGlite> {
  shared ??= startPglite();
  return shared;
}

function wrapPglite(pg: PGlite): Db {
  type Queryable = Pick<PGlite, "query" | "exec">;
  const wrap = (runner: Queryable, inTransaction: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) =>
      (await runner.query<T>(text, params)).rows,
    exec: async (text) => {
      await runner.exec(text);
    },
    transaction: (fn) =>
      inTransaction
        ? fn(wrap(runner, true))
        : pg.transaction((tx) => fn(wrap(tx, true))),
    close: () => pg.close(),
  });
  return wrap(pg, false);
}

// Each migration runs once, in order. Never edit one that has shipped; add a
// new one instead.
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id text PRIMARY KEY,
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    is_admin boolean NOT NULL DEFAULT false,
    totp_secret_sealed text,
    totp_last_step bigint,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE recovery_codes (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash text NOT NULL UNIQUE,
    used_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE passkeys (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id text NOT NULL UNIQUE,
    public_key text NOT NULL,
    counter bigint NOT NULL,
    transports jsonb NOT NULL DEFAULT '[]',
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
  );

  CREATE TABLE sessions (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    csrf_token text NOT NULL,
    stage text NOT NULL,
    reauth_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    user_agent text NOT NULL DEFAULT '',
    ip text NOT NULL DEFAULT ''
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  -- Single-use, short-lived values: WebAuthn challenges, pending TOTP
  -- secrets, and GitHub OAuth state. Bound to a session, or before login to
  -- the hash of the browser's CSRF cookie.
  CREATE TABLE auth_challenges (
    id text PRIMARY KEY,
    kind text NOT NULL,
    session_id text REFERENCES sessions(id) ON DELETE CASCADE,
    anon_hash text,
    lookup_hash text,
    data jsonb NOT NULL,
    expires_at timestamptz NOT NULL
  );

  CREATE TABLE invites (
    id text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    created_by text NOT NULL REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    used_by text REFERENCES users(id)
  );

  CREATE TABLE audit_log (
    id serial PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    action text NOT NULL,
    actor_user_id text,
    subject_user_id text,
    ip text NOT NULL DEFAULT '',
    details jsonb NOT NULL DEFAULT '{}'
  );

  CREATE TABLE github_connections (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    github_user_id bigint NOT NULL,
    login text NOT NULL,
    access_token_sealed text NOT NULL,
    access_expires_at timestamptz,
    refresh_token_sealed text,
    refresh_expires_at timestamptz,
    connected_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE anthropic_credentials (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL,
    value_sealed text NOT NULL,
    last4 text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE projects (
    id text PRIMARY KEY,
    owner_user_id text NOT NULL REFERENCES users(id),
    repo text NOT NULL,
    base_branch text NOT NULL,
    husk_size jsonb NOT NULL,
    github_identity text NOT NULL,
    installation_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );

  CREATE TABLE threads (
    id text PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects(id),
    creator_user_id text NOT NULL REFERENCES users(id),
    title text NOT NULL,
    claude_session_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );

  CREATE TABLE thread_members (
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    added_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (thread_id, user_id)
  );

  CREATE TABLE hosts (
    id text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz,
    capacity jsonb
  );

  CREATE TABLE husks (
    id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    host_id text REFERENCES hosts(id),
    state text NOT NULL,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX husks_thread ON husks(thread_id);

  -- The turn ID is the message's idempotency key: one message, one turn.
  CREATE TABLE messages (
    turn_id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    sender_user_id text NOT NULL REFERENCES users(id),
    text text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE turns (
    id text PRIMARY KEY REFERENCES messages(turn_id) ON DELETE CASCADE,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    sender_user_id text NOT NULL REFERENCES users(id),
    husk_id text REFERENCES husks(id),
    status text NOT NULL,
    reason text,
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    started_at timestamptz,
    ended_at timestamptz
  );
  CREATE INDEX turns_thread ON turns(thread_id, queued_at);

  CREATE TABLE turn_events (
    seq bigserial PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id text NOT NULL,
    event jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX turn_events_thread ON turn_events(thread_id, seq);

  -- Claims follow TurnTokenClaimsSchema. The token itself is sealed so the
  -- control plane can hand it to the husk's apiKeyHelper while the turn runs,
  -- and is wiped when the turn ends.
  CREATE TABLE turn_tokens (
    token_hash text PRIMARY KEY,
    turn_id text NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
    thread_id text NOT NULL,
    sender_user_id text NOT NULL,
    expires_at timestamptz NOT NULL,
    token_sealed text,
    revoked_at timestamptz
  );

  CREATE TABLE usage (
    id serial PRIMARY KEY,
    turn_id text NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id),
    input_tokens bigint NOT NULL,
    output_tokens bigint NOT NULL,
    cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
    cache_read_input_tokens bigint NOT NULL DEFAULT 0,
    model text,
    at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX usage_user ON usage(user_id);
  CREATE INDEX usage_turn ON usage(turn_id);
  `,
  // Secrets for husks (#80). A value is sealed with the context
  // secret:<scope>:<owner_id>:<name>. owner_id is a user ID or a project ID,
  // so the triggers delete a user's or a project's secrets with it.
  `
  CREATE TABLE secrets (
    id text PRIMARY KEY,
    scope text NOT NULL CHECK (scope IN ('user', 'project')),
    owner_id text NOT NULL,
    name text NOT NULL,
    value_sealed text NOT NULL,
    updated_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (scope, owner_id, name)
  );

  CREATE FUNCTION delete_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM secrets WHERE scope = 'user' AND owner_id = OLD.id;
    RETURN OLD;
  END $$;
  CREATE TRIGGER users_delete_secrets AFTER DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION delete_user_secrets();

  -- A project is deleted with deleted_at, or with DELETE.
  CREATE FUNCTION delete_project_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM secrets WHERE scope = 'project' AND owner_id = OLD.id;
    RETURN OLD;
  END $$;
  CREATE TRIGGER projects_delete_secrets AFTER DELETE ON projects
    FOR EACH ROW EXECUTE FUNCTION delete_project_secrets();
  CREATE TRIGGER projects_soft_delete_secrets AFTER UPDATE OF deleted_at ON projects
    FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION delete_project_secrets();
  `,
  // Husk lifecycle (#115). The server always writes the two use times; the
  // defaults only fill rows from before this migration. backup_host_id is
  // the host that keeps the husk's backup, after a stop wrote one, until a
  // spawn restores it or a thread delete removes it. restored is null for a
  // husk that had nothing to restore, false when the agent lost its earlier
  // turns. waiting says why a queued turn has not started.
  `
  ALTER TABLE husks
    ADD COLUMN last_work_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN last_interaction_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN backup_host_id text REFERENCES hosts(id),
    ADD COLUMN restored boolean;
  ALTER TABLE users ADD COLUMN max_concurrent_turns int CHECK (max_concurrent_turns > 0);
  -- Why a queued turn waits: 'cap', 'room', or 'template'. #116 adds the
  -- same column, so IF NOT EXISTS keeps one.
  ALTER TABLE turns ADD COLUMN IF NOT EXISTS waiting text;
  CREATE INDEX turns_sender_active ON turns(sender_user_id) WHERE status IN ('queued', 'running');
  `,
  // Setup templates (#81 part E). One row per build of a project on a host.
  // `build_job_id` is the build-template job's ID, which the host agent puts
  // in token.request and env.request. A row is `gone` when the host deleted
  // its template. `head_*` on projects is the base branch's head commit as
  // the last poll saw it, with GitHub's ETag for that branch.
  `
  CREATE TABLE templates (
    id text PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    host_id text NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    base_commit text,
    name text,
    build_job_id text UNIQUE,
    state text NOT NULL CHECK (state IN ('building', 'ready', 'failed', 'gone')),
    reason text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- A build still running at this time fails (BUILD_TIMEOUT_MINUTES).
    expires_at timestamptz,
    built_at timestamptz
  );
  CREATE INDEX templates_project_host ON templates(project_id, host_id, created_at);
  -- One build per project per host at a time.
  CREATE UNIQUE INDEX templates_one_build ON templates(project_id, host_id)
    WHERE state = 'building';

  ALTER TABLE projects ADD COLUMN head_branch text;
  ALTER TABLE projects ADD COLUMN head_commit text;
  ALTER TABLE projects ADD COLUMN head_etag text;
  `,
  // Secrets for setup (#97). Each change to a project secret increments
  // projects.secrets_version. templates.secrets_version is the project's
  // version when the build started, or when it read the secrets with
  // env.request. A template with a lower version than its project is out of
  // date: a spawn never copies it.
  `
  ALTER TABLE projects ADD COLUMN secrets_version int NOT NULL DEFAULT 0;
  ALTER TABLE templates ADD COLUMN secrets_version int NOT NULL DEFAULT 0;
  `,
  // A failed restore (#132). restore_retried_at is set after the first
  // restore-failed spawn, and cleared by a spawn that works. The thread is
  // blocked while restore_failed_at is set: its turns fail at once until a
  // member chooses Start fresh. A notice is a line the server posts in a
  // thread, such as after Start fresh.
  `
  ALTER TABLE threads ADD COLUMN restore_retried_at timestamptz;
  ALTER TABLE threads ADD COLUMN restore_failed_message text;
  ALTER TABLE threads ADD COLUMN restore_failed_at timestamptz;
  CREATE TABLE thread_notices (
    id bigserial PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    message text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX thread_notices_thread ON thread_notices(thread_id, id);
  `,
  // Portals (#158). A portal is a port of a thread's husk that members open
  // at <thread id>-p<port>.<PORTAL_DOMAIN>. A portal session is the
  // __Host-hd_portal cookie of one portal host; it works only while its web
  // session does. husks.last_portal_at is the last portal request.
  `
  CREATE TABLE portals (
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    port int NOT NULL CHECK (port BETWEEN 1 AND 65535),
    created_by text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (thread_id, port)
  );

  CREATE TABLE portal_sessions (
    id text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    port int NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX portal_sessions_session ON portal_sessions(session_id);

  ALTER TABLE husks ADD COLUMN last_portal_at timestamptz;
  `,
  // Re-point a project (#208). github_repo_id is GitHub's numeric repo ID,
  // null for a project made before this migration until its first re-point.
  // previous_repos holds the project's earlier names: husks cloned before a
  // re-point still ask for tokens with them.
  `
  ALTER TABLE projects ADD COLUMN github_repo_id bigint;
  ALTER TABLE projects ADD COLUMN previous_repos jsonb NOT NULL DEFAULT '[]';
  `,
  // Portals from services (#161). A service with a portal entry registers
  // its port with the service's title, and with no created_by.
  `
  ALTER TABLE portals ADD COLUMN title text;
  ALTER TABLE portals ALTER COLUMN created_by DROP NOT NULL;
  `,
  // A model for each turn (#223). Each is null (Claude Code's default) or a
  // ModelChoiceSchema value; the API checks the value.
  `
  ALTER TABLE users ADD COLUMN default_model text;
  ALTER TABLE turns ADD COLUMN model text;
  `,
  // A gh token for each turn (#264): sealed until the turn ends, then
  // revoked on GitHub. gh_identity is the GithubIdentityKind it acts as.
  `
  ALTER TABLE turn_tokens ADD COLUMN gh_token_sealed text;
  ALTER TABLE turn_tokens ADD COLUMN gh_identity text;
  `,
  // One git token for each husk and permission (#43): sealed, reused across
  // turns until it nears expiry, and revoked on GitHub when the husk pauses,
  // stops, fails, or is deleted, or its thread is deleted. repo and identity
  // are the project's when it was minted; a token for another one is not
  // reused. No foreign key: a row must outlive its husk row until revoked.
  `
  CREATE TABLE husk_git_tokens (
    husk_id text NOT NULL,
    permission text NOT NULL,
    token_sealed text NOT NULL,
    identity text NOT NULL,
    login text NOT NULL,
    repo text NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (husk_id, permission)
  );
  `,
  // A notice's kind (#111). The web app shows a different text for some
  // kinds to some readers. Null for a plain notice.
  `
  ALTER TABLE thread_notices ADD COLUMN kind text;
  `,
  // Per-turn runner event sequence number for restart replay (#305).
  // Tracks the highest turn.event seq stored (or accounted for by turn.dropped).
  `
  ALTER TABLE turns ADD COLUMN last_event_seq bigint NOT NULL DEFAULT 0;
  `,
  // An effort for each turn (#331). Each is null (Claude Code's default) or
  // an EffortSchema value; the API checks the value. old_runner_noticed is
  // true once the thread has the turn's old-runner effort notice.
  `
  ALTER TABLE users ADD COLUMN default_effort text;
  ALTER TABLE turns ADD COLUMN effort text;
  ALTER TABLE turns ADD COLUMN old_runner_noticed boolean NOT NULL DEFAULT false;
  `,
  // The project's repo when a template build started (#228). A build that
  // ends after a re-point builds once more with the new remote. Null for a
  // row from before this migration.
  `
  ALTER TABLE templates ADD COLUMN repo text;
  `,
  // The model that Claude Code's default ran last for each user (#386): the
  // `system`/`init` model of the user's latest turn with a null model.
  `
  ALTER TABLE users ADD COLUMN observed_default_model text;
  `,
  // Nested Incus for each project (#422). A template row keeps the setting
  // when its build started, so a spawn never copies a template built with
  // the other setting. Each earlier build had it off.
  `
  ALTER TABLE projects ADD COLUMN nested_incus boolean NOT NULL DEFAULT false;
  ALTER TABLE templates ADD COLUMN nested_incus boolean NOT NULL DEFAULT false;
  `,
  // The sidebar's "Your turn" and "Archived" groups (#460). last_seen_at is
  // when the member last opened the thread page. Existing members count as
  // having seen their threads now, so the first deploy puts no old thread
  // under "Your turn". archived_at is set by any member and cleared by
  // Unarchive or a new message.
  `
  ALTER TABLE thread_members ADD COLUMN last_seen_at timestamptz;
  UPDATE thread_members SET last_seen_at = now();
  ALTER TABLE threads ADD COLUMN archived_at timestamptz;
  `,
  // Send now (#474). The thread's pump starts the queued turn with the
  // newest sent_now_at first, then the others in queue order.
  `
  ALTER TABLE turns ADD COLUMN sent_now_at timestamptz;
  `,
  // Personal MCP tokens (#509). Only the SHA-256 hash of the value is kept,
  // as for sessions. last_used_at is null until the first use.
  `
  CREATE TABLE mcp_tokens (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    scope text NOT NULL CHECK (scope IN ('read', 'send')),
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    last_used_at timestamptz,
    revoked_at timestamptz
  );
  CREATE INDEX mcp_tokens_user ON mcp_tokens(user_id);
  `,
  // The first cancel of a running turn (#513). A repeat cancel sends the
  // stop again but writes no second mcp.turn-cancelled audit row.
  `
  ALTER TABLE turns ADD COLUMN cancel_requested_at timestamptz;
  `,
  // GitHub events of watched repos (#578). github-events.ts stores each
  // event one time by its key, and deletes it 7 days after recorded_at.
  // github_poll_lists keeps the ETag and the cursor (the newest updated_at
  // read) of each list of a repo. started_at is the time of the first read:
  // no event before it is stored. github_poll_runs holds the Actions runs
  // that are not completed, each read with its own ETag until it completes.
  // github_poll_prs holds the pull requests whose reviews and head commit
  // statuses the poller reads, with an ETag for each. seen_updated_at is
  // the issues list updated_at that the poller last handled. A closed pull
  // request is read one more time (done), and its row stays for 1 day, so
  // that the list overlap does not read it again.
  `
  CREATE TABLE github_events (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key text NOT NULL UNIQUE,
    kind text NOT NULL,
    repo text NOT NULL,
    number int,
    sha text,
    branch text,
    pr_numbers jsonb NOT NULL DEFAULT '[]',
    actor text,
    author_association text,
    url text NOT NULL,
    at timestamptz NOT NULL,
    excerpt text NOT NULL DEFAULT '' CHECK (char_length(excerpt) <= 500),
    recorded_at timestamptz NOT NULL
  );
  CREATE INDEX github_events_recorded ON github_events(recorded_at);
  CREATE INDEX github_events_repo ON github_events(repo, seq);
  CREATE TABLE github_poll_lists (
    repo text NOT NULL,
    list text NOT NULL,
    etag text,
    cursor timestamptz NOT NULL,
    started_at timestamptz NOT NULL,
    PRIMARY KEY (repo, list)
  );
  CREATE TABLE github_poll_runs (
    repo text NOT NULL,
    run_id bigint NOT NULL,
    etag text,
    added_at timestamptz NOT NULL,
    PRIMARY KEY (repo, run_id)
  );
  CREATE TABLE github_poll_prs (
    repo text NOT NULL,
    number int NOT NULL,
    url text NOT NULL,
    head_sha text NOT NULL,
    branch text NOT NULL,
    reviews_etag text,
    reviews_since timestamptz NOT NULL,
    status_etag text,
    status_since timestamptz NOT NULL,
    started_at timestamptz NOT NULL,
    seen_updated_at timestamptz,
    closed boolean NOT NULL DEFAULT false,
    done boolean NOT NULL DEFAULT false,
    changed_at timestamptz NOT NULL,
    PRIMARY KEY (repo, number)
  );
  `,
  // GitHub subscriptions of threads (#579). A subscription matches the
  // events of its thread's project repo with seq > after_seq. The matcher
  // reads github_events after github_match_state.matched_seq, and adds one
  // github_deliveries row for each thread and event, in the transaction
  // that moves the cursor. A delivery row waits (turn_id null) until the
  // server sends it in a message; turn_id is set in the transaction that
  // inserts that message. messages.source is 'person' or 'github'; #370
  // adds 'agent'.
  // subject_author and subject_association are the author of the issue or
  // pull request of an event, whose text a title or branch is. head_repo
  // is the head repo of a CI result, such as a fork.
  `
  CREATE TABLE github_subscriptions (
    id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    subscriber_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    repo text NOT NULL,
    kinds jsonb NOT NULL,
    filter_type text NOT NULL CHECK (filter_type IN ('repo', 'number', 'branch')),
    filter_number int,
    filter_branch text,
    include_outside boolean NOT NULL DEFAULT false,
    after_seq bigint NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    ended_at timestamptz,
    end_reason text
  );
  CREATE INDEX github_subscriptions_thread ON github_subscriptions(thread_id) WHERE ended_at IS NULL;
  CREATE INDEX github_subscriptions_user ON github_subscriptions(subscriber_user_id) WHERE ended_at IS NULL;
  CREATE TABLE github_match_state (
    id int PRIMARY KEY CHECK (id = 1),
    matched_seq bigint NOT NULL
  );
  INSERT INTO github_match_state (id, matched_seq)
    SELECT 1, coalesce(max(seq), 0) FROM github_events;
  CREATE TABLE github_deliveries (
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    event_seq bigint NOT NULL REFERENCES github_events(seq) ON DELETE CASCADE,
    subscription_id text NOT NULL REFERENCES github_subscriptions(id) ON DELETE CASCADE,
    queued_at timestamptz NOT NULL,
    turn_id text,
    delivered_at timestamptz,
    PRIMARY KEY (thread_id, event_seq)
  );
  CREATE INDEX github_deliveries_waiting ON github_deliveries(thread_id) WHERE turn_id IS NULL;
  ALTER TABLE messages ADD COLUMN source text NOT NULL DEFAULT 'person';
  ALTER TABLE github_events ADD COLUMN subject_author text;
  ALTER TABLE github_events ADD COLUMN subject_association text;
  ALTER TABLE github_events ADD COLUMN head_repo text;
  ALTER TABLE github_poll_prs ADD COLUMN author text;
  ALTER TABLE github_poll_prs ADD COLUMN author_association text;
  ALTER TABLE github_poll_prs ADD COLUMN head_repo text;
  `,
  // Husk calls (#370, #367 D5 A). A message that a husk call sends has
  // source 'agent', and the thread and turn of the call. A thread that a
  // husk call starts has the calling thread as its parent, for cleanup and
  // display only. Threads are soft-deleted, so the parent stays.
  `
  ALTER TABLE messages ADD COLUMN source_thread_id text REFERENCES threads(id) ON DELETE SET NULL;
  ALTER TABLE messages ADD COLUMN source_turn_id text;
  ALTER TABLE threads ADD COLUMN parent_thread_id text REFERENCES threads(id) ON DELETE SET NULL;
  `,
  // Depth and limits (#371, #367 D3). depth: 0 for a thread that a person
  // started, else the parent's depth plus 1. parent_turn_id: the turn whose
  // husk call started the thread, for the starts-per-turn limit. hop_count:
  // 0 for a message from a person or from GitHub events, else the sending
  // turn's count plus 1. Existing agent messages keep hop count 0.
  `
  ALTER TABLE threads ADD COLUMN depth integer NOT NULL DEFAULT 0;
  ALTER TABLE threads ADD COLUMN parent_turn_id text;
  ALTER TABLE messages ADD COLUMN hop_count integer NOT NULL DEFAULT 0;
  CREATE INDEX threads_parent_turn ON threads(parent_turn_id) WHERE parent_turn_id IS NOT NULL;
  CREATE INDEX threads_agent_started ON threads(creator_user_id) WHERE parent_thread_id IS NOT NULL;
  CREATE INDEX messages_source_turn ON messages(source_turn_id) WHERE source_turn_id IS NOT NULL;
  WITH RECURSIVE d(id, depth) AS (
    SELECT id, 0 FROM threads WHERE parent_thread_id IS NULL
    UNION ALL
    SELECT t.id, d.depth + 1 FROM threads t JOIN d ON t.parent_thread_id = d.id
  )
  UPDATE threads SET depth = d.depth FROM d WHERE threads.id = d.id AND d.depth > 0;
  UPDATE threads SET parent_turn_id = m.source_turn_id FROM messages m
  WHERE threads.parent_thread_id IS NOT NULL AND m.thread_id = threads.id
    AND m.source = 'agent'
    AND m.turn_id = (SELECT f.id FROM turns f WHERE f.thread_id = threads.id
                     ORDER BY f.queued_at, f.id LIMIT 1);
  `,
  // Subthreads (#613, #608 stage 1). A subthread has no husk of its own: it
  // runs in the husk of husk_thread_id, the thread that owns the husk. That
  // thread is never a subthread. Null for a thread.
  `
  ALTER TABLE threads ADD COLUMN husk_thread_id text REFERENCES threads(id);
  CREATE INDEX threads_husk_thread ON threads(husk_thread_id) WHERE husk_thread_id IS NOT NULL;
  `,
  // Turns at the same time in one husk (#617). turn_id_env is true once the
  // server sent the turn's turn.start with turnIdEnv, so the runner set
  // HD_TURN_ID and the turn's calls name it. A husk runs a second turn only
  // while each of its running turns has it.
  `
  ALTER TABLE turns ADD COLUMN turn_id_env boolean NOT NULL DEFAULT false;
  `,
  // The archived husk delete (#667). backup_at is when a stop job of the
  // server wrote the husk's backup, set with backup_host_id. Null for a husk
  // with no such backup, such as one that a host reported as stopped.
  `
  ALTER TABLE husks ADD COLUMN backup_at timestamptz;
  `,
  // HD peers (#675, #706). A peer is a Claude Code session outside HD that
  // its owner registers. It is soft-deleted, so that its messages and the
  // sources of its turns stay. peer_senders and peer_threads hold the
  // allowed senders and the linked threads, in the owner's order. A peer has
  // at most one live token: only its SHA-256 hash is kept, as for MCP tokens.
  // peer_messages holds the text of each message in both directions:
  // `to-peer` from a thread, with the sending turn (null for a personal MCP
  // token) and its sender, and `from-peer` to a thread, with the turn that it
  // made. A message expires 24 h after it is made. A peer message's turn has
  // source 'peer', with the peer, the peer message, and the `to-peer` message
  // that it answers. source_peer_id is null after a delete of the peer row
  // (only through a delete of its owner's user row); source_peer_ref keeps
  // the peer's ID, with no foreign key, for the turn's source (#724).
  `
  CREATE TABLE peers (
    id text PRIMARY KEY,
    owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    mode text NOT NULL CHECK (mode IN ('off', 'reply-only', 'open')),
    created_at timestamptz NOT NULL,
    deleted_at timestamptz
  );
  CREATE UNIQUE INDEX peers_owner_name ON peers(owner_user_id, name) WHERE deleted_at IS NULL;
  CREATE TABLE peer_senders (
    peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    position int NOT NULL,
    PRIMARY KEY (peer_id, user_id)
  );
  CREATE TABLE peer_threads (
    peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    position int NOT NULL,
    PRIMARY KEY (peer_id, thread_id)
  );
  CREATE INDEX peer_threads_thread ON peer_threads(thread_id);
  CREATE TABLE peer_tokens (
    id text PRIMARY KEY,
    peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    last_used_at timestamptz,
    revoked_at timestamptz
  );
  CREATE INDEX peer_tokens_peer ON peer_tokens(peer_id) WHERE revoked_at IS NULL;
  CREATE TABLE peer_messages (
    id text PRIMARY KEY,
    peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    direction text NOT NULL CHECK (direction IN ('to-peer', 'from-peer')),
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id text,
    sender_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    in_reply_to text REFERENCES peer_messages(id) ON DELETE SET NULL,
    hop_count int NOT NULL CHECK (hop_count >= 0),
    state text NOT NULL CHECK (state IN ('queued', 'delivered', 'acked', 'expired')),
    text text NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
  );
  CREATE INDEX peer_messages_inbox ON peer_messages(peer_id, created_at) WHERE direction = 'to-peer' AND state IN ('queued', 'delivered');
  CREATE INDEX peer_messages_peer ON peer_messages(peer_id, created_at);
  CREATE INDEX peer_messages_reply ON peer_messages(in_reply_to) WHERE in_reply_to IS NOT NULL;
  CREATE INDEX peer_messages_turn ON peer_messages(turn_id) WHERE turn_id IS NOT NULL;
  ALTER TABLE messages ADD COLUMN source_peer_id text REFERENCES peers(id) ON DELETE SET NULL;
  ALTER TABLE messages ADD COLUMN source_peer_ref text;
  ALTER TABLE messages ADD COLUMN source_peer_message_id text;
  ALTER TABLE messages ADD COLUMN peer_in_reply_to text;
  `,
  // The auto-update report of a host (#702, option A and 2a of #691): only
  // the last report of each host, and when the server got it. A new report
  // replaces the row.
  `
  CREATE TABLE host_auto_updates (
    host_id text PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
    report jsonb NOT NULL,
    received_at timestamptz NOT NULL
  );
  `,
  // Thread visibility (#718, #744). Each existing thread stays private. A
  // subthread uses the visibility of its owner thread. install_settings has
  // one row: the visibility that a new thread takes at creation.
  `
  ALTER TABLE threads ADD COLUMN visibility text NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'public-read', 'public-read-write'));
  CREATE INDEX threads_public ON threads(visibility) WHERE visibility <> 'private';
  CREATE TABLE install_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    default_thread_visibility text NOT NULL DEFAULT 'private'
      CHECK (default_thread_visibility IN ('private', 'public-read', 'public-read-write'))
  );
  INSERT INTO install_settings (id) VALUES (true);
  `,
  // The GitHub user of each turn and of each git token (#755). A turn of a
  // sender who is not the creator, on a public-read-write thread of a
  // creator project, acts on GitHub as its sender. A cached git token is
  // reused only for the same user. Null for a bot token, and for the rows
  // before this migration: a null turn user is the creator, and a null git
  // token user matches no creator user, so that token is minted again.
  `
  ALTER TABLE turn_tokens ADD COLUMN github_user_id text;
  ALTER TABLE husk_git_tokens ADD COLUMN user_id text;
  `,
  // The instance kind of each host (#56 D7, #758): the host agent sends it
  // in each register, and the server writes it there. A host row from
  // before this migration ran only VMs, so the default is vm.
  `
  ALTER TABLE hosts ADD COLUMN instance_kind text NOT NULL DEFAULT 'vm'
    CHECK (instance_kind IN ('vm', 'container'));
  `,
  // Wakes (#771). A wake turn has messages.source 'wake' and wake_kind
  // 'turn-ended' (with wake_thread_id and wake_turn_id: the watched turn),
  // 'timer' (with wake_wakeup_id), or 'husk'. wake_turns holds the kept lines
  // of each wake turn: later wakes join a queued wake turn (W4). turns.
  // notify_thread_id is the notify thread of a call with notify (W1).
  // wake_outbox holds the turn-end wakes that the transaction of a turn end
  // wrote, until the delivery queues them; it has no foreign key, so that a
  // turn end takes no lock on the notify thread's row. thread_subscriptions
  // has one row for each pair of threads; unsubscribe deletes it. A wakeup
  // is pending until it fires, is cancelled, or is dropped. husk_wakes keeps
  // the answer of each hd-wake call by husk and wake ID, and counts the
  // queued ones for the rate limit (W6). github_poll_deployments holds the
  // deployments that the poller reads until their status is final, for
  // deploy.completed (W3).
  `
  ALTER TABLE messages ADD COLUMN wake_kind text;
  ALTER TABLE messages ADD COLUMN wake_thread_id text;
  ALTER TABLE messages ADD COLUMN wake_turn_id text;
  ALTER TABLE messages ADD COLUMN wake_wakeup_id text;
  ALTER TABLE turns ADD COLUMN notify_thread_id text;
  CREATE TABLE wake_turns (
    turn_id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    lines int NOT NULL,
    dropped int NOT NULL DEFAULT 0,
    body text NOT NULL
  );
  CREATE INDEX wake_turns_thread ON wake_turns(thread_id);
  CREATE TABLE wake_outbox (
    id bigserial PRIMARY KEY,
    thread_id text NOT NULL,
    watch_thread_id text NOT NULL,
    turn_id text NOT NULL,
    outcome text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (thread_id, turn_id)
  );
  CREATE TABLE thread_subscriptions (
    id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    watch_thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    subscriber_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    UNIQUE (thread_id, watch_thread_id)
  );
  CREATE INDEX thread_subscriptions_watch ON thread_subscriptions(watch_thread_id);
  CREATE TABLE wakeups (
    id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    creator_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text text NOT NULL,
    fire_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    hop_count int NOT NULL,
    state text NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled', 'dropped')),
    ended_at timestamptz,
    turn_id text
  );
  CREATE INDEX wakeups_pending ON wakeups(fire_at) WHERE state = 'pending';
  CREATE INDEX wakeups_thread ON wakeups(thread_id) WHERE state = 'pending';
  CREATE TABLE husk_wakes (
    husk_id text NOT NULL,
    wake_id text NOT NULL,
    queued boolean NOT NULL,
    response jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (husk_id, wake_id)
  );
  CREATE INDEX husk_wakes_rate ON husk_wakes(husk_id, created_at) WHERE queued;
  CREATE TABLE github_poll_deployments (
    repo text NOT NULL,
    deployment_id bigint NOT NULL,
    environment text NOT NULL,
    sha text,
    etag text,
    added_at timestamptz NOT NULL,
    PRIMARY KEY (repo, deployment_id)
  );
  `,
  // Per-user thread pins (#784). A pin is only for its user. The pin of a
  // deleted thread stays, and the list does not show it while the thread is
  // deleted.
  `
  CREATE TABLE thread_pins (
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    pinned_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, thread_id)
  );
  `,
  // The object store for husks (#773). store_keys has one row for each key:
  // thread_id is the thread of a thread scope key, and null for a project
  // scope key. store_versions keeps the last 10 versions of each key, with
  // the value as base64 (a text value can hold a NUL, which a Postgres text
  // cannot), its size in bytes, and its writer. The writer's IDs have no
  // foreign key, so that a version keeps them for the trace. store_projects
  // has one row for each project with a store: each write of the project's
  // store takes it FOR UPDATE, so that the key and byte limits hold. A thread
  // delete deletes the keys of its thread scope, and a project delete the
  // keys of the project.
  `
  CREATE TABLE store_projects (
    project_id text PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE TABLE store_keys (
    id bigserial PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    thread_id text REFERENCES threads(id) ON DELETE CASCADE,
    key text NOT NULL,
    latest_version int NOT NULL CHECK (latest_version >= 1),
    created_at timestamptz NOT NULL
  );
  CREATE UNIQUE INDEX store_keys_project ON store_keys(project_id, key) WHERE thread_id IS NULL;
  CREATE UNIQUE INDEX store_keys_thread ON store_keys(thread_id, key) WHERE thread_id IS NOT NULL;
  CREATE TABLE store_versions (
    key_id bigint NOT NULL REFERENCES store_keys(id) ON DELETE CASCADE,
    version int NOT NULL CHECK (version >= 1),
    kind text NOT NULL CHECK (kind IN ('text', 'file')),
    data text NOT NULL,
    size int NOT NULL CHECK (size >= 0),
    writer_user_id text NOT NULL,
    writer_thread_id text,
    writer_turn_id text,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (key_id, version)
  );
  `,
  // The keys of a project in all its scopes (#854 review): the usage count
  // of each store write, and the purge with a project delete.
  `
  CREATE INDEX store_keys_project_all ON store_keys(project_id);
  `,
  // One cached git token for each GitHub user of a husk (#765): the key
  // gets user_id, so a mint for one user does not replace and revoke the
  // token of another user. A bot token has the user '' (a key column cannot
  // be null). A row from before this migration with a null user gets '':
  // a bot row stays valid, and a creator row matches no user, as before.
  //
  // The GitHub logins that count as the thread's own account (#764): each
  // login for which the server gave a user token to a turn of the thread,
  // in lower case. They stay for the life of the thread.
  `
  UPDATE husk_git_tokens SET user_id = '' WHERE user_id IS NULL;
  ALTER TABLE husk_git_tokens ALTER COLUMN user_id SET DEFAULT '';
  ALTER TABLE husk_git_tokens ALTER COLUMN user_id SET NOT NULL;
  ALTER TABLE husk_git_tokens DROP CONSTRAINT husk_git_tokens_pkey;
  ALTER TABLE husk_git_tokens ADD PRIMARY KEY (husk_id, permission, user_id);
  CREATE TABLE thread_github_logins (
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    login text NOT NULL,
    PRIMARY KEY (thread_id, login)
  );
  `,
  // Each write git token that the relay served, for each thread that the
  // request covered (#776): the threads of the named turn, or of all running
  // turns of the husk. `submit_review` matches the pushes to a pull request
  // branch against these rows. A row has no foreign keys, so that it stays
  // after its thread or husk is deleted. The token sweep deletes rows that
  // expired more than 90 days ago. A cached token served again to the same
  // turn adds no row: the first grant of a token gives the earliest time.
  `
  CREATE TABLE git_write_grants (
    husk_id text NOT NULL,
    thread_id text NOT NULL,
    turn_id text NOT NULL,
    repo text NOT NULL,
    granted_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (husk_id, thread_id, turn_id, repo, expires_at)
  );
  CREATE INDEX git_write_grants_repo ON git_write_grants(repo, expires_at);
  `,
  // A spawn whose job timed out on the server (#902). The host job goes on,
  // so the next turn reads the stored result of the same job ID and applies
  // the spawn steps, then clears the column. Null for all other husks.
  `
  ALTER TABLE husks ADD COLUMN spawn_timed_out_at timestamptz;
  `,
  // The release commit at the last start of the server (#880). At each start
  // the server compares it with the commit of the release file. If both are
  // known and differ, each thread with a running turn gets a notice. Null
  // until a start reads a valid commit.
  `
  ALTER TABLE install_settings ADD COLUMN release_commit text;
  `,
  // Thread subscriptions that cover subthreads (#924). include_subthreads:
  // true if a turn end in a subthread of watch_thread_id, at each depth,
  // also wakes the notify thread. False for the subscriptions before #924.
  `
  ALTER TABLE thread_subscriptions ADD COLUMN include_subthreads boolean NOT NULL DEFAULT false;
  `,
  // A spawn that a host agent restart cut (#937). spawn_retried_at is set
  // when the server spawns one more time after such a cut, and cleared by a
  // spawn that works or by the failure of the retry. So a server restart
  // does not give a second retry.
  `
  ALTER TABLE threads ADD COLUMN spawn_retried_at timestamptz;
  `,
  // The ci mode of a GitHub subscription (#925): 'each-run' (as before) or
  // 'settled'. github_poll_runs.head_sha is the head of a run that is not
  // completed; it is null for a row from before this migration until the
  // poller reads the run again. github_events.pending_runs is, for the
  // ci.completed of a run, the count of the other runs of the same head
  // that were not completed when the store recorded the event. It is null
  // for all other events.
  `
  ALTER TABLE github_subscriptions ADD COLUMN ci text NOT NULL DEFAULT 'each-run'
    CHECK (ci IN ('each-run', 'settled'));
  ALTER TABLE github_poll_runs ADD COLUMN head_sha text;
  ALTER TABLE github_events ADD COLUMN pending_runs int;
  `,
  // The path of a person's message (#939), from the auth of its request:
  // 'web' for a browser session, 'mcp' for an MCP token, with the token's ID
  // and its name at the time of the message. Never the token value or its
  // hash. Null for the messages before #939 and for the other sources: an
  // unknown path. No foreign key, so that the row keeps the token's ID.
  `
  ALTER TABLE messages ADD COLUMN via text CHECK (via IN ('web', 'mcp'));
  ALTER TABLE messages ADD COLUMN via_token_id text;
  ALTER TABLE messages ADD COLUMN via_token_name text;
  ALTER TABLE messages ADD CONSTRAINT messages_via_token CHECK (
    (via = 'mcp') = (via_token_id IS NOT NULL AND via_token_name IS NOT NULL)
    AND (via IS NOT NULL OR (via_token_id IS NULL AND via_token_name IS NULL))
  );
  `,
  // The reruns of the failed jobs of each GitHub Actions run with the tool
  // rerun_failed_jobs (#940), so that the limit of 2 holds across a restart
  // of the server. run_id is GitHub's run ID, which is unique on GitHub, so
  // a rename of the repo does not reset the count. repo is the project's
  // repo at the first rerun, in lower case. A row has no foreign keys, so
  // that a thread or project delete does not reset the count.
  `
  CREATE TABLE ci_reruns (
    run_id bigint PRIMARY KEY,
    repo text NOT NULL,
    reruns int NOT NULL CHECK (reruns >= 0),
    updated_at timestamptz NOT NULL
  );
  `,
  // Idle wakeups (#942). idle_for is the idleFor of schedule_wakeup, in
  // seconds. Each time another wake of the thread is queued or a turn of the
  // thread starts, fire_at moves to that time plus idle_for. Null for a
  // fixed wakeup, also for each wakeup from before this migration.
  `
  ALTER TABLE wakeups ADD COLUMN idle_for int CHECK (idle_for > 0);
  `,
  // The integration gateway (#495). integration_clients keeps the OAuth
  // client that dynamic client registration gave for each issuer and
  // redirect URI, so the server registers one time (a new registration
  // orphans the grants of the old one). client_sealed is the client JSON,
  // sealed with the context integration-client:<issuer>|<redirect_uri>.
  // integration_grants keeps each user's grant: the access and refresh
  // tokens, sealed with the context integration-access:<integration>:<user>
  // and integration-refresh:<integration>:<user>. A grant in state
  // needs-sign-in has no tokens. A refresh takes the row FOR UPDATE.
  // integration_oauth_states keeps one pending sign-in: the SHA-256 of its
  // state, the user and the session that started it, and its PKCE verifier, sealed with the context
  // integration-verifier:<state_hash>. project_integrations lists the
  // integrations that the threads of a project can use; write is false for
  // read-only mode (#491 I4).
  `
  CREATE TABLE integration_clients (
    issuer text NOT NULL,
    redirect_uri text NOT NULL,
    client_sealed text NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (issuer, redirect_uri)
  );
  CREATE TABLE integration_grants (
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    integration text NOT NULL,
    issuer text NOT NULL,
    redirect_uri text NOT NULL,
    state text NOT NULL CHECK (state IN ('connected', 'needs-sign-in')),
    access_sealed text,
    refresh_sealed text,
    access_expires_at timestamptz,
    connected_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    last_used_at timestamptz,
    PRIMARY KEY (user_id, integration),
    CHECK ((state = 'connected') = (access_sealed IS NOT NULL)),
    CHECK (state = 'connected' OR refresh_sealed IS NULL)
  );
  CREATE TABLE integration_oauth_states (
    state_hash text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id text NOT NULL,
    integration text NOT NULL,
    issuer text NOT NULL,
    redirect_uri text NOT NULL,
    verifier_sealed text NOT NULL,
    expires_at timestamptz NOT NULL
  );
  CREATE INDEX integration_oauth_states_user
    ON integration_oauth_states (user_id, integration);
  CREATE TABLE project_integrations (
    project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    integration text NOT NULL,
    write boolean NOT NULL DEFAULT false,
    PRIMARY KEY (project_id, integration)
  );
  `,
];

export async function migrate(db: Db): Promise<void> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set(
    (
      await db.query<{ version: number }>(
        "SELECT version FROM schema_migrations",
      )
    ).map((row) => Number(row.version)),
  );
  for (const [index, migration] of MIGRATIONS.entries()) {
    const version = index + 1;
    if (done.has(version)) continue;
    await db.transaction(async (tx) => {
      await tx.exec(migration);
      await tx.query("INSERT INTO schema_migrations (version) VALUES ($1)", [
        version,
      ]);
    });
  }
}
