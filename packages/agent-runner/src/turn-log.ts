import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  type RunnerTurnEvent,
  RunnerTurnEventSchema,
  TURN_EVENT_BUFFER_MAX_BYTES,
  type TurnEnded,
  TurnEndedSchema,
  type TurnStarted,
} from "@holographic-donkey/protocol";

type LogRecord =
  | {
      op: "started";
      turnId: string;
      threadId?: string;
      senderUserId?: string;
    }
  | { op: "ended"; ended: TurnEnded }
  | { op: "acked"; turnId: string };

/**
 * The runner's memory of turns, on the husk's disk: every turn ID it has
 * started, and each outcome until the control plane acks it. It is an
 * append-only file of JSON lines, and each write waits for `fsync`, so a write
 * that returned survives a crash. A torn last line from a crash is ignored.
 */
export class TurnLog {
  /** Turn IDs started, in order. */
  readonly started = new Set<string>();
  /** `turn.started` metadata for unacked turns, so replay can resend it when `afterSeq === 0`. */
  readonly startedInfo = new Map<string, TurnStarted>();
  /** Outcomes not yet acked, oldest first. */
  readonly unacked = new Map<string, TurnEnded>();
  private readonly ended = new Set<string>();
  private readonly fd: number;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // Only the runner's user may read or change its memory of turns.
    chmodSync(stateDir, 0o700);
    const path = join(stateDir, "turns.jsonl");
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const line of text.split("\n")) {
      if (line) this.apply(parse(line));
    }
    this.fd = openSync(path, "a", 0o600);
    // A torn last line has no newline. Start the next record on a new line.
    if (text.length > 0 && !text.endsWith("\n")) this.write("");
  }

  /** Turns started but not ended: they were running when the last process ended. */
  get interrupted(): string[] {
    return [...this.started].filter((turnId) => !this.ended.has(turnId));
  }

  /** Saves a turn ID. Call before starting the turn's Claude Code process. */
  saveStarted(turnId: string, threadId?: string, senderUserId?: string): void {
    this.append({
      op: "started",
      turnId,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(senderUserId !== undefined ? { senderUserId } : {}),
    });
  }

  /** Saves an outcome. Call before sending its `turn.ended`. */
  saveEnded(ended: TurnEnded): void {
    this.append({ op: "ended", ended });
  }

  saveAcked(turnId: string): void {
    if (this.unacked.has(turnId) || this.startedInfo.has(turnId)) {
      this.append({ op: "acked", turnId });
    }
  }

  close(): void {
    closeSync(this.fd);
  }

  private append(record: LogRecord): void {
    this.write(`${JSON.stringify(record)}`);
    this.apply(record);
  }

  private write(line: string): void {
    writeSync(this.fd, `${line}\n`);
    fsyncSync(this.fd);
  }

  private apply(record: LogRecord | undefined): void {
    switch (record?.op) {
      case "started":
        this.started.add(record.turnId);
        if (record.threadId && record.senderUserId) {
          this.startedInfo.set(record.turnId, {
            type: "turn.started",
            turnId: record.turnId,
            threadId: record.threadId,
            senderUserId: record.senderUserId,
          });
        }
        return;
      case "ended":
        this.started.add(record.ended.turnId);
        this.ended.add(record.ended.turnId);
        this.unacked.set(record.ended.turnId, record.ended);
        return;
      case "acked":
        this.unacked.delete(record.turnId);
        this.startedInfo.delete(record.turnId);
        return;
    }
  }
}

function parse(line: string): LogRecord | undefined {
  try {
    const record = JSON.parse(line) as LogRecord;
    if (record.op === "ended") {
      TurnEndedSchema.parse(record.ended);
      return record;
    }
    if (record.op !== "started" && record.op !== "acked") return undefined;
    if (typeof record.turnId !== "string") return undefined;
    if (record.op === "started") {
      if (
        record.threadId !== undefined &&
        typeof record.threadId !== "string"
      ) {
        return undefined;
      }
      if (
        record.senderUserId !== undefined &&
        typeof record.senderUserId !== "string"
      ) {
        return undefined;
      }
    }
    return record;
  } catch {
    return undefined;
  }
}

interface Segment {
  index: number;
  path: string;
  bytes: number;
}

interface TurnBufferState {
  key: string;
  lastSeq: number;
  totalBytes: number;
  segments: Segment[];
  activeFd?: number;
  activeIndex: number;
  activeBytes: number;
}

/**
 * Per-turn event storage on the husk's disk, capped at `maxBytes` per turn.
 * Events are appended to rotated segment files under `<stateDir>/events/`
 * (named by SHA-256 of the turn ID, mode 0600) with `fsync`. When a turn
 * exceeds `maxBytes`, the oldest segment files are unlinked so the newest
 * events stay on disk without rewriting existing data. A single event larger
 * than `maxBytes` is not stored, and its sequence number is recorded in
 * `<key>.meta` so replay still reports the gap.
 */
export class TurnEventStore {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly segmentTarget: number;
  private readonly turns = new Map<string, TurnBufferState>();

  constructor(
    stateDir: string,
    maxBytes: number = TURN_EVENT_BUFFER_MAX_BYTES,
  ) {
    this.dir = join(stateDir, "events");
    this.maxBytes = Math.max(1, maxBytes);
    this.segmentTarget = Math.max(1, Math.floor(this.maxBytes / 8));
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }

  /** Appends one `turn.event` to disk, evicting oldest segments if needed. */
  append(event: RunnerTurnEvent): void {
    const state = this.stateFor(event.turnId);
    state.lastSeq = Math.max(state.lastSeq, event.seq);
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line);
    if (lineBytes > this.maxBytes) {
      this.writeMeta(state.key, state.lastSeq);
      return;
    }
    if (
      state.activeFd !== undefined &&
      state.activeBytes > 0 &&
      state.activeBytes + lineBytes > this.segmentTarget
    ) {
      closeSync(state.activeFd);
      state.activeFd = undefined;
      state.activeBytes = 0;
    }
    while (
      state.segments.length > 0 &&
      state.totalBytes + lineBytes > this.maxBytes
    ) {
      const oldest = state.segments.shift();
      if (!oldest) break;
      if (state.activeFd !== undefined && oldest.index === state.activeIndex) {
        closeSync(state.activeFd);
        state.activeFd = undefined;
        state.activeBytes = 0;
      }
      unlinkQuiet(oldest.path);
      state.totalBytes -= oldest.bytes;
    }
    if (state.activeFd === undefined) {
      state.activeIndex++;
      const path = join(
        this.dir,
        `${state.key}.${String(state.activeIndex).padStart(8, "0")}.jsonl`,
      );
      state.activeFd = openSync(path, "a", 0o600);
      state.activeBytes = 0;
      state.segments.push({ index: state.activeIndex, path, bytes: 0 });
    }
    writeSync(state.activeFd, line);
    fsyncSync(state.activeFd);
    state.activeBytes += lineBytes;
    state.totalBytes += lineBytes;
    const current = state.segments[state.segments.length - 1];
    if (current) current.bytes += lineBytes;
  }

  /** Reads stored events for `turnId` with `seq > afterSeq`, and the highest `seq` seen. */
  readAfter(
    turnId: string,
    afterSeq: number,
  ): { events: RunnerTurnEvent[]; lastSeq: number } {
    const key = turnKey(turnId);
    const state = this.turns.get(turnId);
    let lastSeq = Math.max(state?.lastSeq ?? 0, this.readMeta(key));
    const paths = state
      ? state.segments.map((segment) => segment.path)
      : this.segmentPaths(key);
    const events: RunnerTurnEvent[] = [];
    for (const path of paths) {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        const parsed = parseTurnEvent(line);
        if (!parsed || parsed.turnId !== turnId) continue;
        if (parsed.seq > lastSeq) lastSeq = parsed.seq;
        if (parsed.seq > afterSeq) events.push(parsed);
      }
    }
    return { events, lastSeq };
  }

  /** Deletes all stored event files for `turnId`. */
  delete(turnId: string): void {
    const state = this.turns.get(turnId);
    if (state) {
      if (state.activeFd !== undefined) closeSync(state.activeFd);
      this.turns.delete(turnId);
    }
    const prefix = `${turnKey(turnId)}.`;
    for (const name of readdirSync(this.dir)) {
      if (name.startsWith(prefix)) unlinkQuiet(join(this.dir, name));
    }
  }

  /** Deletes event files for any turn ID not in `keepTurnIds`. */
  prune(keepTurnIds: ReadonlySet<string>): void {
    const keep = new Set([...keepTurnIds].map(turnKey));
    for (const name of readdirSync(this.dir)) {
      const dot = name.indexOf(".");
      const key = dot === -1 ? name : name.slice(0, dot);
      if (!keep.has(key)) unlinkQuiet(join(this.dir, name));
    }
  }

  close(): void {
    for (const state of this.turns.values()) {
      if (state.activeFd !== undefined) {
        closeSync(state.activeFd);
        state.activeFd = undefined;
      }
    }
  }

  private stateFor(turnId: string): TurnBufferState {
    let state = this.turns.get(turnId);
    if (!state) {
      state = {
        key: turnKey(turnId),
        lastSeq: 0,
        totalBytes: 0,
        segments: [],
        activeIndex: 0,
        activeBytes: 0,
      };
      this.turns.set(turnId, state);
    }
    return state;
  }

  private segmentPaths(key: string): string[] {
    const prefix = `${key}.`;
    const matched: { index: number; path: string }[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".jsonl")) continue;
      const middle = name.slice(prefix.length, -".jsonl".length);
      const index = Number(middle);
      if (Number.isInteger(index) && index >= 1) {
        matched.push({ index, path: join(this.dir, name) });
      }
    }
    matched.sort((a, b) => a.index - b.index);
    return matched.map((entry) => entry.path);
  }

  private writeMeta(key: string, lastSeq: number): void {
    const tmp = join(this.dir, `${key}.meta.tmp`);
    const target = join(this.dir, `${key}.meta`);
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ lastSeq })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  }

  private readMeta(key: string): number {
    try {
      const parsed = JSON.parse(
        readFileSync(join(this.dir, `${key}.meta`), "utf8"),
      ) as { lastSeq?: unknown };
      return typeof parsed.lastSeq === "number" &&
        Number.isInteger(parsed.lastSeq) &&
        parsed.lastSeq >= 0
        ? parsed.lastSeq
        : 0;
    } catch {
      return 0;
    }
  }
}

function turnKey(turnId: string): string {
  return createHash("sha256").update(turnId).digest("hex");
}

function parseTurnEvent(line: string): RunnerTurnEvent | undefined {
  try {
    const parsed = RunnerTurnEventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
