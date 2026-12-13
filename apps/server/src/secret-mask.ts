// Hides secret values in turn events (#91). It uses the rules of the
// setup-output mask in apps/host-agent/src/template.ts (#98): each value,
// and each line of a value with more than one line, is replaced in one pass
// with the longest first. Two rules are new here. The text is `[secret]`,
// without the name. A value or a line that `maskSkips` names is not masked,
// because each match of a short value or a common word would show where
// that value is. The web UI imports `maskSkips` for its warning, so this
// file imports nothing.
//
// The mask does not find a value that was changed, such as in base64 or in
// URL encoding.

/** A value or a line shorter than this, without its end spaces, is not masked. */
export const MIN_MASKED_LENGTH = 8;

/** The text that replaces a value. */
export const MASKED = "[secret]";

// Words of 8 or more characters that are often a test value or are common
// in output. Shorter words are skipped for their length.
const COMMON_WORDS = new Set([
  "00000000",
  "11111111",
  "12345678",
  "123456789",
  "1234567890",
  "abcdefgh",
  "abcd1234",
  "administrator",
  "anonymous",
  "changeme",
  "database",
  "development",
  "disabled",
  "everything",
  "football",
  "iloveyou",
  "localhost",
  "nothing1",
  "password",
  "password1",
  "passw0rd",
  "postgres",
  "postgresql",
  "princess",
  "production",
  "qwertyuiop",
  "required",
  "something",
  "sunshine",
  "superuser",
  "testtest",
  "trustno1",
  "undefined",
  "username",
  "welcome1",
]);

/**
 * True if the mask does not mask this value or line: it is shorter than
 * MIN_MASKED_LENGTH characters without its end spaces, or it is a common word.
 */
export function maskSkips(part: string): boolean {
  const trimmed = part.trim();
  return (
    [...trimmed].length < MIN_MASKED_LENGTH ||
    COMMON_WORDS.has(trimmed.toLowerCase())
  );
}

/** The value and, for a value with more than one line, each line. */
export function valueParts(value: string): string[] {
  // `\r\n` too, so a line printed without its `\r` is found.
  return value.includes("\n") ? [value, ...value.split(/\r?\n/)] : [value];
}

// A value in a JSON string in a JSON string has its `"`, `\`, and newlines
// escaped one time for each level. Find a value to this depth.
const ESCAPE_DEPTH = 3;

/**
 * Replaces secret values with MASKED in the JSON strings, object keys, and
 * numbers of a decoded event.
 */
export class SecretMask {
  private readonly pattern: RegExp | null;

  constructor(values: readonly string[]) {
    const texts = new Set<string>();
    for (const value of values) {
      for (const part of valueParts(value)) {
        if (maskSkips(part)) continue;
        let text = part.trim();
        texts.add(text);
        for (let depth = 0; depth < ESCAPE_DEPTH; depth++) {
          text = JSON.stringify(text).slice(1, -1);
          texts.add(text);
        }
      }
    }
    this.pattern =
      texts.size === 0
        ? null
        : new RegExp(
            [...texts]
              .sort((a, b) => b.length - a.length)
              .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join("|"),
            "g",
          );
  }

  /** Masks one string. */
  text(text: string): string {
    return this.pattern ? text.replace(this.pattern, MASKED) : text;
  }

  /**
   * A copy of a decoded JSON value with each secret value masked. A number
   * whose digits hold a value becomes the string MASKED.
   */
  json<T>(value: T): T {
    return this.walk(value) as T;
  }

  private walk(value: unknown): unknown {
    if (!this.pattern) return value;
    if (typeof value === "string") return this.text(value);
    if (typeof value === "number") {
      const digits = String(value);
      return this.text(digits) === digits ? value : MASKED;
    }
    if (Array.isArray(value)) return value.map((item) => this.walk(item));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.text(key),
          this.walk(item),
        ]),
      );
    }
    return value;
  }
}
