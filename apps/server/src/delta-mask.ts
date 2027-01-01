import {
  JSON_ESCAPE_DEPTH,
  type SecretMask,
  type SecretMaskEntry,
  type TranscriptEvent,
} from "@holographic-donkey/protocol";

// The mask of streaming text pieces (#1085, #1060 D-Q2 A).
//
// The mask finds a value only in one string, so a value that is split
// across two `part.delta` pieces would reach the browser unmasked. This
// module joins the pieces of each part of a turn, and sends only text that
// can no longer be part of a value that continues in a later piece:
//
// - `hold` is the longest text that the mask can find, less one (an upper
//   bound: `holdFor()`).
// - A cut at `c` in the unsent text is safe if the window of `hold`
//   characters before `c` and `hold` characters after `c` holds no match of
//   the mask. A value that crosses `c` is at most `hold + 1` long, so it is
//   in that window. Thus no value crosses a cut, and each sent piece, which
//   is masked alone, masks each value in it as the mask of the joined text
//   does.
// - The text after the last safe cut waits for the next piece. The whole
//   `text` or `thinking` block replaces it in the browser, and the server
//   stores only that block, masked as each event is.
//
// The server streams the pieces of a turn only while it saw each piece of
// the turn: it must see `turn.started`, and a lost line (a `seq` gap, a
// `turn.dropped`, or a refused line that is skipped) stops the streaming of
// the turn. A limit stops it too. After a stop, the pieces of the turn are
// dropped, and only the whole blocks come.

/** The most unsent text of one part, in UTF-16 code units. More stops the streaming of the turn. */
export const DELTA_BUFFER_MAX_CHARS = 64 * 1024;

/** The most parts of one turn with unsent text at one time. More stops the streaming of the turn. */
export const DELTA_OPEN_PARTS_MAX = 32;

/** The most parts that one turn can stream. More stops the streaming of the turn. */
export const DELTA_PARTS_MAX = 4096;

type PartDelta = Extract<TranscriptEvent, { kind: "part.delta" }>;

/**
 * The hold-back for these secrets: an upper bound of the length of the
 * longest text that the mask finds, less one. The mask finds each value,
 * each line of it, trimmed, and JSON-escaped to `JSON_ESCAPE_DEPTH`. Each
 * of these is at most as long as the whole value escaped to that depth.
 * Zero if there is no value.
 */
export function holdFor(secrets: readonly SecretMaskEntry[]): number {
  let longest = 0;
  for (const { value } of secrets) {
    let text = value;
    for (let depth = 0; depth < JSON_ESCAPE_DEPTH; depth++) {
      text = JSON.stringify(text).slice(1, -1);
    }
    longest = Math.max(longest, text.length);
  }
  return Math.max(0, longest - 1);
}

/**
 * The longest safe cut in `text`: the count of characters at its start
 * that can go to the browser. Zero if none can.
 */
export function safeCut(text: string, mask: SecretMask, hold: number): number {
  if (hold === 0) return text.length;
  let cut = text.length - hold;
  while (cut > 0) {
    // Do not split a surrogate pair.
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) return 0;
    const window = text.slice(Math.max(0, cut - hold), cut + hold);
    if (mask.text(window) === window) return cut;
    cut -= hold;
  }
  return 0;
}

interface TurnDeltas {
  /** False after a lost line or a limit: drop each piece of the turn. */
  streaming: boolean;
  /** The last runner `seq` whose pieces were taken, so a line that comes again is not taken again. */
  lastSeq: number;
  /** The unsent text of each open part, or null for a part that is whole. */
  parts: Map<string, { pending: string } | null>;
  open: number;
}

/** The unsent text of the streaming parts of each turn, in memory. */
export class DeltaBuffers {
  private readonly turns = new Map<string, TurnDeltas>();

  /** The server saw the start of the turn, so it sees each piece from the first. */
  start(turnId: string): void {
    if (this.turns.has(turnId)) return;
    this.turns.set(turnId, {
      streaming: true,
      lastSeq: 0,
      parts: new Map(),
      open: 0,
    });
  }

  /** A line of the turn was lost: drop its buffers and each later piece. */
  stop(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    turn.streaming = false;
    turn.parts.clear();
    turn.open = 0;
  }

  /** The turn ended: forget it. */
  end(turnId: string): void {
    this.turns.delete(turnId);
  }

  /** True if the turn has a buffer state (for tests). */
  has(turnId: string): boolean {
    return this.turns.has(turnId);
  }

  /** The count of characters that the turn holds back in all parts (for tests). */
  held(turnId: string): number {
    let count = 0;
    for (const part of this.turns.get(turnId)?.parts.values() ?? []) {
      count += part?.pending.length ?? 0;
    }
    return count;
  }

  /**
   * Closes each part of the line that is whole (`text` or `thinking`): its
   * unsent text is dropped, and its later pieces too.
   */
  close(turnId: string, events: readonly TranscriptEvent[]): void {
    const turn = this.turns.get(turnId);
    if (!turn?.streaming) return;
    for (const event of events) {
      if (event.kind === "text" || event.kind === "thinking") {
        this.closePart(turn, event.partId);
      }
    }
    if (turn.parts.size > DELTA_PARTS_MAX) this.stop(turnId);
  }

  /**
   * Takes the pieces of one runner line in order, and gives the masked
   * pieces to send to the browser. A whole block in the line closes its
   * part. Gives none for a turn that does not stream, or for a line that
   * was taken before.
   */
  take(
    turnId: string,
    seq: number,
    events: readonly TranscriptEvent[],
    mask: SecretMask,
    hold: number,
  ): PartDelta[] {
    const turn = this.turns.get(turnId);
    if (!turn?.streaming || seq <= turn.lastSeq) return [];
    turn.lastSeq = seq;
    const out: PartDelta[] = [];
    for (const event of events) {
      if (event.kind === "text" || event.kind === "thinking") {
        this.closePart(turn, event.partId);
        continue;
      }
      if (event.kind !== "part.delta") continue;
      let part = turn.parts.get(event.partId);
      if (part === null) continue;
      if (part === undefined) {
        if (
          turn.open >= DELTA_OPEN_PARTS_MAX ||
          turn.parts.size >= DELTA_PARTS_MAX
        ) {
          this.stop(turnId);
          return [];
        }
        part = { pending: "" };
        turn.parts.set(event.partId, part);
        turn.open += 1;
      }
      part.pending += event.text;
      const cut = safeCut(part.pending, mask, hold);
      const sent = part.pending.slice(0, cut);
      part.pending = part.pending.slice(cut);
      if (part.pending.length > DELTA_BUFFER_MAX_CHARS) {
        this.stop(turnId);
        return [];
      }
      if (sent === "") continue;
      // The other fields are masked too, as in each event.
      out.push({ ...mask.json({ ...event, text: "" }), text: mask.text(sent) });
    }
    return out;
  }

  private closePart(turn: TurnDeltas, partId: string): void {
    if (turn.parts.get(partId)) turn.open -= 1;
    turn.parts.set(partId, null);
  }
}
