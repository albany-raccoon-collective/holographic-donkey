import { z } from "zod";

/**
 * The agent harness that runs the turns of a thread (#1035, #1062): the CLI
 * in the husk that talks to the model through the model proxy. A thread has
 * one harness, fixed when the thread starts, because a session cannot move
 * between harnesses (#1035 Q2). Each message and record without a `harness`
 * means `claude-code` (`DEFAULT_HARNESS`), so that older runners, tokens,
 * and rows still parse.
 *
 * Only `claude-code` may use a subscription (OAuth) credential. Anthropic does
 * not permit a subscription credential in a third-party harness, so an
 * `opencode` or `pi` turn needs the sender's Anthropic API key (#1035 Q1).
 */
export const HarnessSchema = z.enum(["claude-code", "opencode", "pi"]);
export type Harness = z.infer<typeof HarnessSchema>;

/** The harness of each message and record that has no `harness`. */
export const DEFAULT_HARNESS: Harness = "claude-code";

/** True if `harness` may use a subscription (OAuth) credential. */
export function harnessAllowsSubscription(harness: Harness): boolean {
  return harness === "claude-code";
}

/**
 * The text that the server gives with `harness-needs-api-key` (#1062), and the
 * `failed` reason of a turn that the model proxy refuses for this cause.
 */
export function harnessNeedsApiKeyMessage(harness: Harness): string {
  return `${harness} needs an Anthropic API key. It cannot use a Claude subscription. Add an API key in Settings.`;
}
