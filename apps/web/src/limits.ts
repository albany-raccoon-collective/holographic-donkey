import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  passwordLengthProblem,
  SendMessageRequestSchema,
  ThreadTitleSchema,
} from "@holographic-donkey/protocol";

// The input limits the server checks, in one place, so that each page uses
// the same numbers (#625).

function maxLength(schema: { maxLength: number | null }): number {
  if (schema.maxLength === null) throw new Error("The schema has no maximum.");
  return schema.maxLength;
}

/** The longest thread title the server takes, from `ThreadTitleSchema`. */
export const THREAD_TITLE_MAX = maxLength(ThreadTitleSchema);

/** The longest message text the server takes, from `SendMessageRequestSchema`. */
export const MESSAGE_TEXT_MAX = maxLength(SendMessageRequestSchema.shape.text);

/** The password limits, from protocol, which the server also uses. */
export const PASSWORD_MIN = MIN_PASSWORD_LENGTH;
export const PASSWORD_MAX = MAX_PASSWORD_LENGTH;

/**
 * Why the server refuses a new password for its length, or undefined: the
 * server's own check, from protocol. It counts code points after NFC, not
 * UTF-16 units, so the browser's `minLength` and `maxLength` do not do this
 * check.
 */
export { passwordLengthProblem };
