import type { Harness, ModelChoice } from "@holographic-donkey/protocol";

/**
 * The most tokens of a rebuilt session when the model or the harness is not
 * in the table (#1169). A larger session takes the handoff summary (#1091).
 * It is the context of 200 000 tokens minus `NEW_TURN_MARGIN_TOKENS`.
 */
export const DEFAULT_SEED_MAX_TOKENS = 150_000;

/**
 * The room that a rebuilt session leaves in the context, in tokens. It holds
 * the harness's system prompt and tool definitions, the new prompt, and the
 * first replies and tool results of the new turn. `estimateTokens()` counts
 * one token for each 4 bytes of the files, which is high, so the margin also
 * has some room for the count to be low.
 */
export const NEW_TURN_MARGIN_TOKENS = 50_000;

/** The context size of each harness and model alias, in tokens. */
export type ContextSizes = Readonly<
  Record<Harness, Readonly<Record<ModelChoice, number>>>
>;

/**
 * The context size of each model alias and harness, in tokens. The aliases
 * are the ones a sender can choose (`ModelChoice`). Each alias without a
 * `[1m]` suffix runs with a context of 200 000 tokens in each harness, so all
 * values are 200 000 now. A model with a larger context needs a change here.
 * A size that is too large makes a handoff summary that was needed not
 * happen, so keep each value at or under the real context size.
 */
export const CONTEXT_SIZE_TOKENS: ContextSizes = {
  "claude-code": { opus: 200_000, sonnet: 200_000, haiku: 200_000 },
  opencode: { opus: 200_000, sonnet: 200_000, haiku: 200_000 },
  pi: { opus: 200_000, sonnet: 200_000, haiku: 200_000 },
};

/**
 * The most tokens of a rebuilt session for a turn's model and harness: the
 * context size minus `NEW_TURN_MARGIN_TOKENS`. A null or unknown model, or an
 * unknown harness, gets `DEFAULT_SEED_MAX_TOKENS`.
 */
export function seedMaxTokensFor(
  harness: string,
  model: string | null | undefined,
  table: ContextSizes = CONTEXT_SIZE_TOKENS,
): number {
  if (model == null) return DEFAULT_SEED_MAX_TOKENS;
  const sizes = Object.hasOwn(table, harness)
    ? table[harness as Harness]
    : undefined;
  if (!sizes || !Object.hasOwn(sizes, model)) return DEFAULT_SEED_MAX_TOKENS;
  return sizes[model as ModelChoice] - NEW_TURN_MARGIN_TOKENS;
}
