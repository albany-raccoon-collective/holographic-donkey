import { z } from "zod";
import { HarnessSchema } from "./harness.ts";

/**
 * An ID the control plane assigns: users, threads, turns, husks, hosts, jobs.
 * It has no control characters (U+0000 to U+001F and U+007F), so that an ID
 * can go into an HTTP header or a line of text without CR or LF (#659).
 */
export const IdSchema = z
  .string()
  .min(1)
  .max(128)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the regex refuses them.
  .regex(/^[^\u0000-\u001f\u007f]*$/, "expected no control characters");

/** An ISO 8601 timestamp with a timezone, such as `2026-12-10T02:15:54.498Z`. */
export const TimestampSchema = z.iso.datetime({ offset: true });

/** A GitHub repository as `owner/name`. */
export const RepoSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "expected owner/name");

/** The resources one husk VM gets. */
export const HuskSizeSchema = z.strictObject({
  cpus: z.int().min(1),
  memoryMiB: z.int().min(256),
  diskGiB: z.int().min(1),
});
export type HuskSize = z.infer<typeof HuskSizeSchema>;

/**
 * Who GitHub actions in a project's husks run as: the thread's creator, or
 * the GitHub App's bot account.
 */
export const GithubIdentityKindSchema = z.enum(["creator", "bot"]);
export type GithubIdentityKind = z.infer<typeof GithubIdentityKindSchema>;

/**
 * A project, with the settings its husks use. `repo` and `baseBranch` are
 * both null for a project with no repo (#1032): its husks start from the
 * base image with an empty `/workspace/repo`, and get no clone and no
 * GitHub token. `PROTOCOL_VERSION` 22 made them nullable.
 */
export const ProjectSchema = z
  .strictObject({
    id: IdSchema,
    /** The GitHub repo, or null for a project with no repo. */
    repo: RepoSchema.nullable(),
    /** The base branch, or null for a project with no repo. */
    baseBranch: z.string().min(1).nullable(),
    huskSize: HuskSizeSchema,
    githubIdentity: GithubIdentityKindSchema,
    /**
     * Nested Incus (#417), off by default. When true, `build-template` installs
     * Incus from Zabbly in the template, so the project's husks can launch VMs
     * inside the husk. The test VMs use the husk's own size. `husk-base` does
     * not change.
     */
    nestedIncus: z.boolean(),
  })
  .refine((p) => (p.repo === null) === (p.baseBranch === null), {
    message: "repo and baseBranch are both null or both set",
    path: ["baseBranch"],
  });
export type Project = z.infer<typeof ProjectSchema>;

/**
 * A turn token: an opaque random string. The control plane looks it up to
 * find its claims; husks and Claude Code never read anything from it.
 */
export const TurnTokenSchema = z
  .string()
  .regex(/^hdt_[A-Za-z0-9_-]{43}$/, "expected a turn token");
export type TurnToken = z.infer<typeof TurnTokenSchema>;

/** Makes a new turn token from 32 random bytes. */
export function generateTurnToken(): TurnToken {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `hdt_${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * What the control plane stores for a turn token. The model proxy bills every
 * call made with the token to `senderUserId`, and rejects the token after
 * `expiresAt` or once the turn ends, whichever comes first.
 */
export const TurnTokenClaimsSchema = z.strictObject({
  turnId: IdSchema,
  threadId: IdSchema,
  senderUserId: IdSchema,
  expiresAt: TimestampSchema,
  /**
   * The harness of the turn (#1062). The model proxy refuses a subscription
   * credential for a harness that `harnessAllowsSubscription` refuses, with
   * the error code `harness-needs-api-key`. Absent parses as `claude-code`,
   * so claims stored before #1062 still parse.
   */
  harness: HarnessSchema.default("claude-code"),
});
export type TurnTokenClaims = z.infer<typeof TurnTokenClaimsSchema>;

/** What `apiKeyHelper` gets back: the current turn's token. */
export const TurnTokenResponseSchema = z.strictObject({
  token: TurnTokenSchema,
  expiresAt: TimestampSchema,
});
export type TurnTokenResponse = z.infer<typeof TurnTokenResponseSchema>;

/**
 * What the git credential helper (`read`, `write`) and the `gh` wrapper
 * (`gh`, #269) in a husk ask for. A `gh` token is served only for a running
 * turn, which the husk names with `HD_TURN_ID` in the relay header
 * `x-hd-turn-id`. It has the same scope and identity as the turn's `GH_TOKEN`
 * (#264, #755): the project's repo, the turn's GitHub user, and no more
 * permission. `PROTOCOL_VERSION` 21 added `gh`: an older control plane cannot
 * decode it and closes the host connection, so it refuses a version 21 host
 * agent at `register`. Until #269, the control plane refuses `gh` with
 * `unavailable`.
 */
export const GithubTokenRequestSchema = z.strictObject({
  repo: RepoSchema,
  permission: z.enum(["read", "write", "gh"]),
});
export type GithubTokenRequest = z.infer<typeof GithubTokenRequestSchema>;

/** A short-lived GitHub token, and the account its actions show up as. */
export const GithubTokenResponseSchema = z.strictObject({
  token: z.string().min(1),
  expiresAt: TimestampSchema,
  identity: z.strictObject({
    kind: GithubIdentityKindSchema,
    login: z.string().min(1),
  }),
});
export type GithubTokenResponse = z.infer<typeof GithubTokenResponseSchema>;
