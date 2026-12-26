import {
  STORE_DATA_NOTE,
  STORE_GET_MAX_BYTES,
  STORE_KEY_MAX_CHARS,
  STORE_MAX_BYTES_PER_PROJECT,
  STORE_MAX_KEYS_PER_PROJECT,
  STORE_MAX_VALUE_BYTES,
  STORE_MAX_VERSIONS,
  type StoreDeleteResult,
  type StoreGetResult,
  type StoreItemView,
  type StoreKeyInfo,
  type StoreListResult,
  type StorePutResult,
  type StoreScope,
  type StoreUsage,
  type StoreValueKind,
  type StoreVersion,
} from "@holographic-donkey/protocol";
import { type Db, one, type Row } from "./db.ts";
import { HttpError, notFound } from "./http.ts";
import { threadDeleted, usableThread, visibilityOf } from "./thread-access.ts";

// The object store for husks (#773): keys with values in two scopes. The
// rules (cece, 2026-12-25, and the orchestrator's decisions of 2026-12-26):
// - The `thread` scope of a thread follows the thread's access
//   (`usableThread`): a user who can read the thread reads it, and a user who
//   can write the thread writes it. A husk call defaults to the calling
//   thread, also for a subthread.
// - The `project` scope: the project's owner, a member of a thread of the
//   project, or any user while the project has a thread that is not deleted
//   and not private reads it. Only the owner and a member of a thread of the
//   project that is not deleted write it. A husk call defaults to the project
//   of the calling thread.
// - A user who cannot read a scope gets 404, and a user who can read it but
//   not write it gets 403 `forbidden`.
// - The limits of `packages/protocol/src/store.ts`. Each write of one
//   project's store takes the project's `store_projects` row FOR UPDATE, so
//   two writes cannot both pass a limit.
// The tools and the web routes call this class. They write the audit rows.

/** Who reads or writes: a user, and for a husk call its thread and turn. */
export interface StoreCaller {
  userId: string;
  husk?: { threadId: string; turnId: string };
}

/** The scope fields of a tool call, as `packages/protocol` parses them. */
export interface ScopeInput {
  scope: StoreScope;
  threadId?: string;
  projectId?: string;
}

/** A scope that the caller may use: its project, and its thread for a thread scope. */
export interface StoreLocation {
  scope: StoreScope;
  projectId: string;
  threadId: string | null;
}

type Access = "read" | "write";

const MEMBERS_ONLY =
  "Only the project's owner and the members of a thread of the project can write the project's store.";

export class ObjectStore {
  constructor(
    private readonly deps: {
      db: Db;
      now: () => Date;
    },
  ) {}

  // Access.

  /**
   * The scope of a tool call, if the caller may use it for `access`. Throws
   * `invalid-request` when no thread or project is given and the call is not
   * from a husk.
   */
  async locate(
    caller: StoreCaller,
    input: ScopeInput,
    access: Access,
  ): Promise<StoreLocation> {
    const db = this.deps.db;
    if (input.scope === "thread") {
      const threadId = input.threadId ?? caller.husk?.threadId;
      if (!threadId) {
        throw new HttpError(
          "invalid-request",
          "threadId: give the thread. Only a call from a husk has a default.",
        );
      }
      return this.threadLocation(caller.userId, threadId, access);
    }
    let projectId = input.projectId;
    if (!projectId && caller.husk) {
      const row = await one<{ project_id: string }>(
        db,
        "SELECT project_id FROM threads WHERE id = $1",
        [caller.husk.threadId],
      );
      projectId = row?.project_id;
    }
    if (!projectId) {
      throw new HttpError(
        "invalid-request",
        "projectId: give the project. Only a call from a husk has a default.",
      );
    }
    await this.projectAccess(caller.userId, projectId, access);
    return { scope: "project", projectId, threadId: null };
  }

  /**
   * The scope of a web route of project `projectId`: the project scope, or
   * with `threadId` the thread scope of that thread of the project.
   */
  async locateInProject(
    userId: string,
    projectId: string,
    threadId: string | undefined,
    access: Access,
  ): Promise<StoreLocation> {
    if (threadId === undefined) {
      await this.projectAccess(userId, projectId, access);
      return { scope: "project", projectId, threadId: null };
    }
    const location = await this.threadLocation(userId, threadId, access);
    if (location.projectId !== projectId) throw notFound();
    return location;
  }

  /** Throws 404 unless the user owns the project (the web delete), or 403 if the user only reads it. */
  async ownerOnly(userId: string, projectId: string): Promise<void> {
    const access = await this.projectRights(userId, projectId);
    if (!access.read) throw notFound();
    if (!access.owner) {
      throw new HttpError(
        "forbidden",
        "Only the project's owner can delete from the Store page.",
      );
    }
  }

  private async threadLocation(
    userId: string,
    threadId: string,
    access: Access,
  ): Promise<StoreLocation> {
    const { row } = await usableThread(this.deps.db, userId, threadId, access);
    return {
      scope: "thread",
      projectId: row.project_id as string,
      threadId: row.id as string,
    };
  }

  private async projectRights(userId: string, projectId: string) {
    const row = await one<{
      owner: boolean;
      member_any: boolean;
      member_live: boolean;
      public: boolean;
    }>(
      this.deps.db,
      `SELECT p.owner_user_id = $2 AS owner,
         EXISTS (SELECT 1 FROM threads t
                 JOIN thread_members m ON m.thread_id = t.id AND m.user_id = $2
                 WHERE t.project_id = p.id) AS member_any,
         EXISTS (SELECT 1 FROM threads t
                 JOIN thread_members m ON m.thread_id = t.id AND m.user_id = $2
                 WHERE t.project_id = p.id AND t.deleted_at IS NULL) AS member_live,
         EXISTS (SELECT 1 FROM threads t
                 WHERE t.project_id = p.id AND t.deleted_at IS NULL
                   AND ${visibilityOf("t")} <> 'private') AS public
       FROM projects p WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [projectId, userId],
    );
    if (!row) return { read: false, write: false, owner: false };
    return {
      read: row.owner || row.member_any || row.public,
      write: row.owner || row.member_live,
      owner: row.owner,
    };
  }

  private async projectAccess(
    userId: string,
    projectId: string,
    access: Access,
  ): Promise<void> {
    const rights = await this.projectRights(userId, projectId);
    if (!rights.read) throw notFound();
    if (access === "write" && !rights.write) {
      throw new HttpError("forbidden", MEMBERS_ONLY);
    }
  }

  // Writes.

  /**
   * Writes a new version of `key`. `value` is UTF-8 text; `file` is base64.
   * The caller checked the access with `locate(..., "write")`.
   */
  async put(
    caller: StoreCaller,
    location: StoreLocation,
    input: {
      key: string;
      value?: string;
      file?: string;
      ifVersion?: number;
    },
  ): Promise<StorePutResult> {
    const kind: StoreValueKind = input.file !== undefined ? "file" : "text";
    const bytes =
      kind === "file"
        ? Buffer.from(input.file as string, "base64")
        : Buffer.from(input.value as string, "utf8");
    if (bytes.length > STORE_MAX_VALUE_BYTES) {
      throw new HttpError(
        "store-value-too-large",
        `The value has ${bytes.length} bytes. A value has at most ${STORE_MAX_VALUE_BYTES} bytes.`,
      );
    }
    const now = this.deps.now();
    const writer = {
      userId: caller.userId,
      threadId: caller.husk?.threadId ?? null,
      turnId: caller.husk?.turnId ?? null,
    };
    return this.deps.db.transaction(async (tx) => {
      await lockScope(tx, location);
      const key = await keyRow(tx, location, input.key);
      const latest = key ? Number(key.latest_version) : 0;
      checkIfVersion(input.ifVersion, latest);
      const usage = await usageOf(tx, location.projectId);
      if (!key && usage.keys >= STORE_MAX_KEYS_PER_PROJECT) {
        throw new HttpError(
          "store-full",
          `The project's store has ${STORE_MAX_KEYS_PER_PROJECT} keys, the most it can have. Delete a key first.`,
        );
      }
      // The versions that this put pushes out: each one past the newest
      // STORE_MAX_VERSIONS - 1.
      const dropped = key
        ? Number(
            (
              await one<{ bytes: string | number | null }>(
                tx,
                `SELECT coalesce(sum(size), 0) AS bytes FROM store_versions
                 WHERE key_id = $1 AND version <= $2`,
                [key.id, latest + 1 - STORE_MAX_VERSIONS],
              )
            )?.bytes ?? 0,
          )
        : 0;
      if (usage.bytes - dropped + bytes.length > STORE_MAX_BYTES_PER_PROJECT) {
        throw new HttpError(
          "store-full",
          `The project's store would have more than ${STORE_MAX_BYTES_PER_PROJECT} bytes. Delete keys first.`,
        );
      }
      const version = latest + 1;
      let keyId = key?.id;
      if (key) {
        await tx.query(
          "UPDATE store_keys SET latest_version = $2 WHERE id = $1",
          [key.id, version],
        );
      } else {
        const made = await one<{ id: string }>(
          tx,
          `INSERT INTO store_keys (project_id, thread_id, key, latest_version, created_at)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [location.projectId, location.threadId, input.key, version, now],
        );
        keyId = made?.id;
      }
      await tx.query(
        `INSERT INTO store_versions
           (key_id, version, kind, data, size, writer_user_id, writer_thread_id, writer_turn_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          keyId,
          version,
          kind,
          bytes.toString("base64"),
          bytes.length,
          writer.userId,
          writer.threadId,
          writer.turnId,
          now,
        ],
      );
      await tx.query(
        "DELETE FROM store_versions WHERE key_id = $1 AND version <= $2",
        [keyId, version - STORE_MAX_VERSIONS],
      );
      return {
        ...location,
        key: input.key,
        version: {
          version,
          kind,
          size: bytes.length,
          writer,
          createdAt: now.toISOString(),
        },
      };
    });
  }

  /** Deletes `key` with each of its versions. The caller checked the write access. */
  async delete(
    location: StoreLocation,
    input: { key: string; ifVersion?: number },
  ): Promise<StoreDeleteResult> {
    return this.deps.db.transaction(async (tx) => {
      await lockScope(tx, location);
      const key = await keyRow(tx, location, input.key);
      if (!key) throw noKey();
      const latest = Number(key.latest_version);
      checkIfVersion(input.ifVersion, latest);
      await tx.query("DELETE FROM store_keys WHERE id = $1", [key.id]);
      return { ...location, key: input.key, deletedVersion: latest };
    });
  }

  // Reads.

  /**
   * One piece of one version of `key`, from byte `offset`: at most
   * `STORE_GET_MAX_BYTES`, and fewer if the JSON of the result would be
   * longer than `maxChars` (the tool result cap). A text piece never splits
   * a UTF-8 character.
   */
  async get(
    location: StoreLocation,
    input: { key: string; version?: number; offset: number },
    maxChars: number,
  ): Promise<StoreGetResult> {
    const { version, data, versions } = await this.readVersion(
      location,
      input.key,
      input.version,
    );
    const { offset } = input;
    if (offset > data.length) {
      throw new HttpError(
        "invalid-request",
        `offset: the value has ${data.length} bytes.`,
      );
    }
    const text = version.kind === "text";
    if (text && offset < data.length && isContinuation(data[offset])) {
      throw new HttpError(
        "invalid-request",
        "offset: give the offset of the start of a UTF-8 character, such as a nextOffset.",
      );
    }
    const build = (end: number): StoreGetResult => {
      const piece = data.subarray(offset, end);
      return {
        ...location,
        key: input.key,
        version,
        value: text ? piece.toString("utf8") : piece.toString("base64"),
        offset,
        nextOffset: end < data.length ? end : null,
        versions,
        note: STORE_DATA_NOTE,
      };
    };
    // The cap counts characters of the JSON of the result, with room for
    // the `cut` field that the cap adds.
    const budget = maxChars - 16;
    let max = Math.min(STORE_GET_MAX_BYTES, data.length - offset);
    if (max === 0) return build(offset);
    for (;;) {
      const end = text
        ? charBoundary(data, offset + max, offset)
        : offset + max;
      const result = build(end);
      if (JSON.stringify(result).length <= budget || max <= 1) return result;
      max = Math.max(1, Math.floor(max / 2));
    }
  }

  /** The full value of one version, for the web route. */
  async item(
    location: StoreLocation,
    key: string,
    versionNumber: number | undefined,
  ): Promise<StoreItemView> {
    const { version, data, versions } = await this.readVersion(
      location,
      key,
      versionNumber,
    );
    return {
      ...location,
      key,
      version,
      value:
        version.kind === "text"
          ? data.toString("utf8")
          : data.toString("base64"),
      versions,
    };
  }

  /**
   * The keys of a scope that start with `prefix`, after `after`, in code
   * point order, with the project's usage. With `maxChars`, the page ends
   * before the JSON of the result is longer, and `nextAfter` is its last key
   * when more keys follow.
   */
  async list(
    location: StoreLocation,
    input: { prefix: string; after?: string },
    maxChars?: number,
  ): Promise<StoreListResult> {
    const db = this.deps.db;
    const rows = await db.query(
      `SELECT k.key, v.version, v.kind, v.size, v.writer_user_id,
         v.writer_thread_id, v.writer_turn_id, v.created_at
       FROM store_keys k
       JOIN store_versions v ON v.key_id = k.id AND v.version = k.latest_version
       WHERE k.project_id = $1 AND k.thread_id IS NOT DISTINCT FROM $2::text
         AND starts_with(k.key, $3)
         AND ($4::text IS NULL OR k.key > $4::text COLLATE "C")
       ORDER BY k.key COLLATE "C"`,
      [
        location.projectId,
        location.threadId,
        input.prefix,
        input.after ?? null,
      ],
    );
    const keys: StoreKeyInfo[] = rows.map((row) => ({
      ...location,
      key: row.key as string,
      latest: versionView(row),
    }));
    const usage = await usageView(db, location.projectId);
    const page = (kept: StoreKeyInfo[]): StoreListResult => ({
      keys: kept,
      nextAfter:
        kept.length < keys.length ? (kept.at(-1)?.key as string) : null,
      usage,
    });
    if (maxChars === undefined) return page(keys);
    // Not `fitPage`: it keeps 32 characters of room, and `nextAfter` can
    // be a key of STORE_KEY_MAX_CHARS. Room for the longest nextAfter, and
    // for the cut field of the cap.
    let room =
      maxChars - JSON.stringify(page([])).length - STORE_KEY_MAX_CHARS - 32;
    const kept: StoreKeyInfo[] = [];
    for (const item of keys) {
      room -= JSON.stringify(item).length + 1;
      if (room < 0) break;
      kept.push(item);
    }
    return page(kept);
  }

  private async readVersion(
    location: StoreLocation,
    key: string,
    versionNumber: number | undefined,
  ) {
    const db = this.deps.db;
    const keyRowFound = await keyRow(db, location, key);
    if (!keyRowFound) throw noKey();
    const rows = await db.query(
      `SELECT version, kind, size, writer_user_id, writer_thread_id,
         writer_turn_id, created_at
       FROM store_versions WHERE key_id = $1 ORDER BY version DESC`,
      [keyRowFound.id],
    );
    const wanted = versionNumber ?? Number(keyRowFound.latest_version);
    const found = rows.find((row) => Number(row.version) === wanted);
    if (!found) {
      throw new HttpError(
        "not-found",
        `The store keeps only the last ${STORE_MAX_VERSIONS} versions of a key, and version ${wanted} is not one of them.`,
      );
    }
    const data = await one<{ data: string }>(
      db,
      "SELECT data FROM store_versions WHERE key_id = $1 AND version = $2",
      [keyRowFound.id, wanted],
    );
    // A delete or a put that pushed the version out between the two reads.
    if (!data) throw noKey();
    return {
      version: versionView(found),
      data: Buffer.from(data.data, "base64"),
      versions: rows.map(versionView),
    };
  }
}

// Purges, in the transaction of a thread delete or a project delete.

/** Deletes the keys of a thread's scope (#773): the purge with the thread. */
export async function purgeThreadStore(tx: Db, threadId: string) {
  await tx.query("DELETE FROM store_keys WHERE thread_id = $1", [threadId]);
}

/** Deletes each key of a project, in each of its scopes. */
export async function purgeProjectStore(tx: Db, projectId: string) {
  await tx.query("DELETE FROM store_keys WHERE project_id = $1", [projectId]);
}

// Helpers.

/**
 * Takes the locks of a write, in this order: the thread row FOR SHARE for a
 * thread scope (a thread delete takes it FOR UPDATE, then purges), or the
 * project row FOR SHARE for a project scope (a project delete takes it FOR
 * UPDATE, then purges), then the project's `store_projects` row FOR UPDATE.
 * It checks again that the thread or project is not deleted.
 */
async function lockScope(tx: Db, location: StoreLocation) {
  if (location.threadId !== null) {
    const thread = await one(
      tx,
      "SELECT deleted_at FROM threads WHERE id = $1 FOR SHARE",
      [location.threadId],
    );
    if (!thread) throw notFound();
    if (thread.deleted_at) throw threadDeleted();
  } else {
    const project = await one(
      tx,
      "SELECT deleted_at FROM projects WHERE id = $1 FOR SHARE",
      [location.projectId],
    );
    if (!project || project.deleted_at) throw notFound();
  }
  await tx.query(
    "INSERT INTO store_projects (project_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [location.projectId],
  );
  await tx.query(
    "SELECT 1 FROM store_projects WHERE project_id = $1 FOR UPDATE",
    [location.projectId],
  );
}

async function keyRow(db: Db, location: StoreLocation, key: string) {
  return one(
    db,
    `SELECT id, latest_version FROM store_keys
     WHERE project_id = $1 AND thread_id IS NOT DISTINCT FROM $2::text AND key = $3`,
    [location.projectId, location.threadId, key],
  );
}

function checkIfVersion(ifVersion: number | undefined, latest: number) {
  if (ifVersion === undefined || ifVersion === latest) return;
  throw new HttpError(
    "conflict",
    latest === 0
      ? `ifVersion is ${ifVersion}, but the key does not exist.`
      : `ifVersion is ${ifVersion}, but the latest version is ${latest}.`,
  );
}

const noKey = () => new HttpError("not-found", "No such key in this scope.");

async function usageOf(db: Db, projectId: string) {
  const row = await one<{ keys: string | number; bytes: string | number }>(
    db,
    `SELECT
       (SELECT count(*) FROM store_keys WHERE project_id = $1) AS keys,
       (SELECT coalesce(sum(v.size), 0) FROM store_versions v
        JOIN store_keys k ON k.id = v.key_id WHERE k.project_id = $1) AS bytes`,
    [projectId],
  );
  return { keys: Number(row?.keys ?? 0), bytes: Number(row?.bytes ?? 0) };
}

async function usageView(db: Db, projectId: string): Promise<StoreUsage> {
  return {
    ...(await usageOf(db, projectId)),
    maxKeys: STORE_MAX_KEYS_PER_PROJECT,
    maxBytes: STORE_MAX_BYTES_PER_PROJECT,
  };
}

function versionView(row: Row): StoreVersion {
  return {
    version: Number(row.version),
    kind: row.kind as StoreValueKind,
    size: Number(row.size),
    writer: {
      userId: row.writer_user_id as string,
      threadId: (row.writer_thread_id as string | null) ?? null,
      turnId: (row.writer_turn_id as string | null) ?? null,
    },
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

/** True for the second, third, or fourth byte of a UTF-8 character. */
const isContinuation = (byte: number | undefined) =>
  byte !== undefined && (byte & 0xc0) === 0x80;

/**
 * The largest end at or before `end` that does not split a UTF-8 character,
 * and more than `start` when it can be: a piece always moves forward.
 */
function charBoundary(data: Buffer, end: number, start: number): number {
  let at = Math.min(end, data.length);
  while (at > start && at < data.length && isContinuation(data[at])) at--;
  if (at > start) return at;
  // One character is longer than the piece: give the whole character.
  at = start + 1;
  while (at < data.length && isContinuation(data[at])) at++;
  return at;
}
