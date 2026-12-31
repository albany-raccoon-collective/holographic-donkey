import {
  DEFAULT_HARNESS,
  type Harness,
  HarnessSchema,
  harnessAllowsSubscription,
} from "@holographic-donkey/protocol";
import { type Db, one, type Row } from "./db.ts";

// The harness of a thread (#1067, #1035): fixed when the thread starts. A
// turn of a harness that cannot use a subscription needs the Anthropic API
// key of the user that the turn bills (#1035 Q1 A).

/** The harness of a thread row. A row with no known harness runs Claude Code. */
export function threadHarness(row: Row): Harness {
  const parsed = HarnessSchema.safeParse(row.harness);
  return parsed.success ? parsed.data : DEFAULT_HARNESS;
}

/**
 * True if the user can bill a turn of `harness`: each user for
 * `claude-code`, and only a user with an Anthropic API key for the other
 * harnesses. It reads only the kind of the credential, never its value.
 */
export async function canBillHarness(
  db: Db,
  userId: string,
  harness: Harness,
): Promise<boolean> {
  if (harnessAllowsSubscription(harness)) return true;
  const row = await one<{ kind: string }>(
    db,
    "SELECT kind FROM anthropic_credentials WHERE user_id = $1",
    [userId],
  );
  return row?.kind === "api-key";
}

/** The `failed` reason of a turn whose husk's runner cannot run its harness. */
export function harnessMissingReason(harness: Harness): string {
  return `${harness} is not installed in this husk.`;
}
