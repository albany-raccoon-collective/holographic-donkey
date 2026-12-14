// The one mask that hides secret values in text (#299). The host agent masks
// setup output with it (#98), the control plane masks turn events and stored
// host error text (#91), and the web UI warns with `maskSkips` about a value
// that the control plane does not mask. Each value, and each line of a value
// with more than one line, is replaced in one pass with the longest first.
// The callers differ on purpose, so `SecretMaskOptions` holds the
// differences.
//
// The mask does not find a value that was changed, such as in base64 or in
// URL encoding.

/** A value or a line shorter than this, without its end spaces, is skipped by `maskSkips`. */
export const MIN_MASKED_LENGTH = 8;

/** The text that replaces a value when `names` is false. */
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
 * True if a mask with `skipWeak` does not mask this value or line: it is
 * shorter than MIN_MASKED_LENGTH characters without its end spaces, or it
 * is a common word. Each match of such a value would show where it is.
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

/** A secret to mask. */
export interface SecretMaskEntry {
  name: string;
  value: string;
}

/** The intended differences between the callers of the mask. */
export interface SecretMaskOptions {
  /** Replace a value with `[secret NAME]`. If false, with MASKED. */
  names: boolean;
  /** Find each value and line without its end spaces. */
  trim: boolean;
  /**
   * Skip each value and line that `maskSkips` names. If false, skip only an
   * empty value and a blank line of a value with more than one line.
   */
  skipWeak: boolean;
  /** Also find each value as it is in a JSON string, to a depth of 3 (`JSON_ESCAPE_DEPTH`). */
  jsonEscapes: boolean;
}

/**
 * The host agent's mask for `.agents/setup` output (#98): `[secret NAME]`,
 * each value and line as it is, and short values too.
 */
export const SETUP_OUTPUT_MASK: SecretMaskOptions = {
  names: true,
  trim: false,
  skipWeak: false,
  jsonEscapes: false,
};

/**
 * The control plane's mask for turn events (#91) and for host error text
 * that it stores (#299): `[secret]`, each value and line without its end
 * spaces, no value that `maskSkips` names, and JSON escapes too. The web UI
 * warns about a value that this mask skips.
 */
export const SERVER_MASK: SecretMaskOptions = {
  names: false,
  trim: true,
  skipWeak: true,
  jsonEscapes: true,
};

/**
 * A value in a JSON string in a JSON string has its `"`, `\`, and newlines
 * escaped one time for each level. With `jsonEscapes`, the mask finds a
 * value to this depth.
 */
export const JSON_ESCAPE_DEPTH = 3;

/** Replaces secret values in text and in decoded JSON values. */
export class SecretMask {
  private readonly pattern: RegExp | null;
  // The name of the secret for each text that the pattern finds.
  private readonly names = new Map<string, string>();

  constructor(
    secrets: readonly SecretMaskEntry[],
    private readonly options: SecretMaskOptions,
  ) {
    for (const { name, value } of secrets) {
      for (const part of valueParts(value)) {
        // A blank line would mask each space; a whole value of spaces stays.
        const skip = options.skipWeak
          ? maskSkips(part)
          : part !== value && part.trim() === "";
        if (skip) continue;
        let text = options.trim ? part.trim() : part;
        // An empty text matches everywhere, so never mask it.
        if (text === "") continue;
        this.names.set(text, name);
        if (!options.jsonEscapes) continue;
        for (let depth = 0; depth < JSON_ESCAPE_DEPTH; depth++) {
          text = JSON.stringify(text).slice(1, -1);
          this.names.set(text, name);
        }
      }
    }
    this.pattern =
      this.names.size === 0
        ? null
        : new RegExp(
            [...this.names.keys()]
              .sort((a, b) => b.length - a.length)
              .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join("|"),
            "g",
          );
  }

  /** Masks one string. Call it before you cut the text, so a cut does not leave part of a value. */
  text(text: string): string {
    if (!this.pattern) return text;
    return text.replace(this.pattern, (found) =>
      this.options.names ? `[secret ${this.names.get(found)}]` : MASKED,
    );
  }

  /**
   * A copy of a decoded JSON value with each secret value masked in its
   * strings, object keys, and numbers. A number whose digits hold a value
   * becomes the string MASKED.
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
