import {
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

/** The password limits of `apps/server/src/auth/passwords.ts`. */
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/**
 * Why the server refuses a new password for its length, or undefined. Like
 * the server, it counts code points after NFC, not UTF-16 units, so the
 * browser's `minLength` and `maxLength` do not do this check.
 */
export function passwordLengthProblem(password: string): string | undefined {
  const length = [...password.normalize("NFC")].length;
  if (length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  return undefined;
}
