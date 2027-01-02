import {
  JSON_ESCAPE_DEPTH,
  MASKED,
  maskSkips,
  type SecretMask,
  type SecretMaskEntry,
  TRANSCRIPT_SUMMARY_MAX_BYTES,
  type TranscriptEvent,
  utf8Bytes,
  valueParts,
} from "@holographic-donkey/protocol";

// The mask of a secret that crosses a cut (#1140).
//
// In the `events` shape of `turn.event`, the runner translates and cuts each
// line before the server sees it, so a value that crosses a cut comes as a
// start of the value at the end of a string, and `SecretMask.text()` does not
// find it. The old `event` shape does not need this: the server masks the
// whole line first, and then translates and cuts it.
//
// Before the mask, this module removes the tail of a string that is a start
// of a text that the mask finds (a value, a line of it, trimmed, and
// JSON-escaped to `JSON_ESCAPE_DEPTH`, as `SecretMask` finds them):
//
// - At a cut point, a tail of 1 or more characters. A cut point is the cut
//   text of a `tool.result` or a `raw` with `truncated: true`, and a field
//   of `CUT_FIELDS` whose text, before the mask, is at the limit of the
//   contract. The cut points of `fromClaudeCode()` are all in this set.
// - In each other string, a tail of `OPEN_TAIL_MIN` or more characters, for
//   a cut that the server cannot see, such as in a harness that cuts a field
//   under its limit. Shorter tails stay, because many texts end with a few
//   characters that start a value.
//
// The tail is removed, not replaced, so the text stays in the limit of its
// field. A text that is all tail becomes `MASKED`, so a field that must not
// be empty stays valid.
//
// The tail is removed before the mask, not after it: a value can hold
// another value, such as a URL that holds a password, and the mask of the
// inner value would change the start of the outer value in the tail.

/** The shortest tail that is removed from a string that is not at a cut point. */
export const OPEN_TAIL_MIN = 4;

/**
 * The string fields that a translator cuts to the limit of the contract, in
 * UTF-16 code units (`z.string().max(n)` in `packages/protocol`). A field at
 * its limit can be the start of a longer text. IDs are not here: an ID is
 * not cut, because a cut ID is not the same ID.
 */
export const CUT_FIELDS: Readonly<
  Partial<Record<TranscriptEvent["kind"], Readonly<Record<string, number>>>>
> = {
  session: { harnessVersion: 64, model: 200 },
  "tool.call": { name: 200 },
  "tool.progress": { title: 200 },
  step: { model: 200, stopReason: 200 },
  retry: { reason: 2000 },
  compaction: { trigger: 200 },
  notice: { text: 2000 },
  result: { errorKind: 200, detail: 2000 },
  raw: { type: 200 },
};

/** The most bytes that `cutUtf8()` can leave under a byte limit: it does not split a character of 4 bytes. */
const UTF8_CUT_SLACK = 3;

/** One text that the mask finds, with its KMP failure table. */
interface Form {
  text: string;
  fail: Int32Array;
}

/** Removes a start of a secret value at the end of the strings of transcript events. */
export class CutMask {
  private readonly forms: Form[] = [];

  /** The same values and options as the `SERVER_MASK` mask that runs before it. */
  constructor(secrets: readonly SecretMaskEntry[]) {
    const seen = new Set<string>();
    for (const { value } of secrets) {
      for (const part of valueParts(value)) {
        if (maskSkips(part)) continue;
        let text = part.trim();
        if (text === "") continue;
        for (let depth = 0; depth <= JSON_ESCAPE_DEPTH; depth++) {
          if (depth > 0) text = JSON.stringify(text).slice(1, -1);
          if (seen.has(text)) continue;
          seen.add(text);
          this.forms.push({ text, fail: failTable(text) });
        }
      }
    }
  }

  /**
   * The length of the longest tail of `text` that is a start (shorter than
   * the whole) of a text that the mask finds.
   */
  tail(text: string): number {
    let longest = 0;
    for (const form of this.forms) {
      longest = Math.max(longest, overlap(text, form));
    }
    return longest;
  }

  /** `text` without a tail of at least `min` characters that starts a value. */
  strip(text: string, min: number): string {
    const tail = this.tail(text);
    if (tail < min || tail === 0) return text;
    const kept = text.slice(0, text.length - tail);
    return kept === "" ? MASKED : kept;
  }

  /**
   * The events with each tail that starts a value removed, then masked with
   * `mask`. Both steps work on the events as they came, because the mask
   * changes the length of a text and the start of a value that holds
   * another value.
   */
  events(
    events: readonly TranscriptEvent[],
    mask: SecretMask,
  ): TranscriptEvent[] {
    return events.map((event) => this.event(event, mask));
  }

  private event(event: TranscriptEvent, mask: SecretMask): TranscriptEvent {
    if (this.forms.length === 0) return mask.json(event);
    const cuts = cutPoints(event);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(event)) {
      out[key] = this.walk(value, key, cuts);
    }
    return mask.json(out as TranscriptEvent);
  }

  private walk(value: unknown, path: string, cuts: Set<string>): unknown {
    if (typeof value === "string") {
      return this.strip(value, cuts.has(path) ? 1 : OPEN_TAIL_MIN);
    }
    if (Array.isArray(value)) {
      return value.map((item, index) =>
        this.walk(item, `${path}.${index}`, cuts),
      );
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          this.walk(item, `${path}.${key}`, cuts),
        ]),
      );
    }
    return value;
  }
}

/**
 * The paths of the strings of one event (before the mask) that can end at a
 * cut, such as `detail` or `output.2.text`.
 */
export function cutPoints(event: TranscriptEvent): Set<string> {
  const cuts = new Set<string>();
  const fields = CUT_FIELDS[event.kind] ?? {};
  const record = event as unknown as Record<string, unknown>;
  for (const [field, limit] of Object.entries(fields)) {
    const value = record[field];
    if (typeof value === "string" && value.length >= limit) cuts.add(field);
  }
  if (event.kind === "tool.result" && event.truncated === true) {
    if (typeof event.output === "string") {
      cuts.add("output");
    } else {
      // `cutToolResult()` cuts the last text part and drops the parts after it.
      for (let index = event.output.length - 1; index >= 0; index--) {
        if (event.output[index]?.type === "text") {
          cuts.add(`output.${index}.text`);
          break;
        }
      }
    }
  }
  if (event.kind === "raw" && event.truncated === true) {
    // `rawEvent()` keeps the cut start of the JSON text as a string.
    cuts.add("value");
  }
  if (
    event.kind === "compaction" &&
    typeof event.summary === "string" &&
    utf8Bytes(event.summary) >= TRANSCRIPT_SUMMARY_MAX_BYTES - UTF8_CUT_SLACK
  ) {
    cuts.add("summary");
  }
  return cuts;
}

/** The KMP failure table of `text`: for each start, its longest proper border. */
function failTable(text: string): Int32Array {
  const fail = new Int32Array(text.length);
  let k = 0;
  for (let i = 1; i < text.length; i++) {
    while (k > 0 && text[i] !== text[k]) k = fail[k - 1] ?? 0;
    if (text[i] === text[k]) k += 1;
    fail[i] = k;
  }
  return fail;
}

/**
 * The length of the longest tail of `text` that is a start of `form.text`,
 * shorter than the whole form. Only the last `form.text.length - 1`
 * characters of `text` can be in it.
 */
function overlap(text: string, form: Form): number {
  const pattern = form.text;
  const from = Math.max(0, text.length - (pattern.length - 1));
  let k = 0;
  for (let i = from; i < text.length; i++) {
    while (k > 0 && text[i] !== pattern[k]) k = form.fail[k - 1] ?? 0;
    if (text[i] === pattern[k]) k += 1;
    if (k === pattern.length) k = form.fail[k - 1] ?? 0;
  }
  return k;
}
