import { z } from "zod";
import { EffortSchema, ModelChoiceSchema } from "./agent-events.ts";
import {
  McpTokenNameSchema,
  ThreadVisibilitySchema,
  TurnUsageSchema,
  UsernameSchema,
  UserSchema,
} from "./browser-api.ts";
import { CapacitySchema } from "./host-protocol.ts";
import { HostAutoUpdateReportSchema } from "./host-release.ts";
import { IdSchema, TimestampSchema } from "./projects.ts";

// The browser ↔ control plane API, stage 3 (#627): login, the session,
// invites, second factors, the account, MCP tokens, admin, and the error
// body. `apps/server/API.md` describes each shape. As in stages 1 and 2, the
// response schemas are strict, the server checks its responses against the
// types at compile time only, and its tests parse them with these schemas.
// The request schemas are `z.object`, not strict: the server drops a field
// that it does not know.

// Errors.

/** Each error code of the browser API, and of `/mcp` before the MCP handler. */
export const ErrorCodeSchema = z.enum([
  "invalid-request",
  "weak-password",
  "invalid-name",
  "reserved-name",
  "invalid-value",
  "invalid-port",
  "unauthenticated",
  "invalid-credentials",
  "origin-mismatch",
  "host-mismatch",
  "csrf-invalid",
  "second-factor-required",
  "reauth-required",
  "forbidden",
  "peer-not-allowed",
  "repo-not-reachable",
  "not-found",
  "invite-invalid",
  "user-not-found",
  "conflict",
  "username-taken",
  "last-second-factor",
  "github-not-connected",
  "anthropic-credential-missing",
  /**
   * 409: the harness of the thread or turn is not `claude-code`, and the
   * sender has no Anthropic API key (#1062). Such a harness may not use a
   * subscription credential (`harnessAllowsSubscription`).
   */
  "harness-needs-api-key",
  "turn-ended",
  "project-has-threads",
  "thread-has-subthreads",
  "repo-mismatch",
  /**
   * 409: the tool or route needs a repo, but the project has none (#1032),
   * such as `submit_review`, `subscribe_github`, `rerun_failed_jobs`, the
   * base branch rules, a template rebuild, or a re-point.
   */
  "project-has-no-repo",
  "too-many-secrets",
  "portal-limit",
  /** 409: the user has `MAX_PINS` pins, and pins one more thread (#784). */
  "pin-limit",
  "not-blocked",
  "turn-active",
  "sender-at-cap",
  "subscription-limit",
  "github-unavailable",
  "thread-archived",
  /** 409: a write to a deleted thread (#717). */
  "thread-deleted",
  "husk-is-shared",
  /** 409: a husk size that is larger than each registered host (#804). */
  "husk-size-too-large",
  /** 409: a forget of a host that is connected now (#1006). */
  "host-connected",
  "unsupported-media-type",
  "result-too-large",
  /** 413: a store value of more than `STORE_MAX_VALUE_BYTES` bytes (#773). */
  "store-value-too-large",
  /** 409: a store put over the key or byte limit of the project (#773). */
  "store-full",
  /** 404: the project's repo has no GitHub Actions run with this ID (#940). */
  "run-not-in-project-repo",
  /** 409: a `rerun_failed_jobs` of a run that did not fail (#940). */
  "run-not-failed",
  /** 409: a `rerun_failed_jobs` of a cancelled run that a newer run replaced (#1162). */
  "run-superseded",
  /** 409: a run had `RERUN_FAILED_JOBS_LIMIT` reruns (#940). */
  "rerun-limit",
  /** 409: GitHub refuses the GitHub App token, as for a missing App permission (#940). */
  "github-permission",
  "rate-limited",
  "turn-start-limit",
  "open-thread-limit",
  "turn-message-limit",
  "hop-limit",
  "husk-call-rate",
  "sender-call-rate",
  "internal",
  "backup-delete-failed",
  "husk-job-failed",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** One problem with a request body, in a 400 `invalid-request`. */
export const ErrorIssueSchema = z.strictObject({
  path: z.array(z.string()),
  message: z.string(),
});
export type ErrorIssue = z.infer<typeof ErrorIssueSchema>;

/** The body of each error response. */
export const ErrorBodySchema = z.strictObject({
  error: z.strictObject({
    code: ErrorCodeSchema,
    message: z.string(),
    /** Only for 400 `invalid-request`. */
    issues: z.array(ErrorIssueSchema).optional(),
    /** Only for 429 `rate-limited`, the same value as the `Retry-After` header. */
    retryAfterSeconds: z.int().min(1).optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

// Passwords.

/**
 * The password limits (NIST SP 800-63B), in code points after NFC. The
 * server and the web check the length with `passwordLengthProblem`.
 */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;

/**
 * Why a new password has a length that the server refuses, or undefined. It
 * counts code points after NFC, not UTF-16 units. The server also refuses
 * common passwords, which this function does not check.
 */
export function passwordLengthProblem(password: string): string | undefined {
  const length = [...password.normalize("NFC")].length;
  if (length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (length > MAX_PASSWORD_LENGTH) {
    return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  return undefined;
}

// Login and the session.

/** How far login got (see `apps/server/API.md`). */
export const SessionStageSchema = z.enum(["second-factor", "enroll", "active"]);
export type SessionStage = z.infer<typeof SessionStageSchema>;

/** `GET /api/auth/csrf`. */
export const CsrfResponseSchema = z.strictObject({ csrfToken: z.string() });
export type CsrfResponse = z.infer<typeof CsrfResponseSchema>;

/**
 * The auto-update alert in `GET /api/session` for an admin (#770). It holds
 * no failure details: those stay on the Admin page.
 * - `on`: the auto-update timer of the control plane is on.
 * - `failed`: the control plane has a failed auto-update.
 * - `stale`: auto-update is on, and its last check is missing or older than
 *   `AUTO_UPDATE_STALE_MS`.
 * - `failedHostIds`: the hosts whose last auto-update report has a failure.
 * A status that the server cannot read gives `on`, `failed`, and `stale`
 * false.
 */
export const AutoUpdateAlertSchema = z.strictObject({
  on: z.boolean(),
  failed: z.boolean(),
  stale: z.boolean(),
  failedHostIds: z.array(IdSchema),
});
export type AutoUpdateAlert = z.infer<typeof AutoUpdateAlertSchema>;

/** The age of the last check at which `AutoUpdateAlert.stale` is true. */
export const AUTO_UPDATE_STALE_MS = 30 * 60_000;

/** `GET /api/session`. */
export const SessionSchema = z.strictObject({
  user: UserSchema,
  stage: SessionStageSchema,
  csrfToken: z.string(),
  /** When the session expires, from its idle time and its age. */
  expiresAt: TimestampSchema,
  /** When the recent authentication ends, or null. */
  reauthUntil: TimestampSchema.nullable(),
  /**
   * The auto-update alert for the banner on every page (#770). Present only
   * for an admin in stage `active`, so it needs no recent authentication.
   */
  autoUpdate: AutoUpdateAlertSchema.optional(),
});
export type Session = z.infer<typeof SessionSchema>;

/**
 * The response to a login step: `POST /api/auth/login`,
 * `.../second-factor/totp`, `/api/auth/passkey`, and invite accept.
 */
export const AuthResultSchema = z.strictObject({
  user: UserSchema,
  stage: SessionStageSchema,
  csrfToken: z.string(),
});
export type AuthResult = z.infer<typeof AuthResultSchema>;

/** `POST /api/auth/second-factor/recovery`. */
export const RecoveryLoginResponseSchema = AuthResultSchema.extend({
  recoveryCodesLeft: z.int().min(0),
});
export type RecoveryLoginResponse = z.infer<typeof RecoveryLoginResponseSchema>;

/**
 * WebAuthn options from `@simplewebauthn/server`, for `startAuthentication()`
 * or `startRegistration()`. Protocol checks only `challenge`: the library
 * gives the rest of the shape.
 */
export const WebauthnOptionsSchema = z.looseObject({ challenge: z.string() });

/** `POST /api/auth/passkey/options` and `POST /api/me/passkeys/options`. */
export const PasskeyOptionsResponseSchema = z.strictObject({
  options: WebauthnOptionsSchema,
});
export type PasskeyOptionsResponse = z.infer<
  typeof PasskeyOptionsResponseSchema
>;

/** `POST /api/auth/reauth`. */
export const ReauthResponseSchema = z.strictObject({
  reauthUntil: TimestampSchema,
});
export type ReauthResponse = z.infer<typeof ReauthResponseSchema>;

/** A password, a TOTP code, or a recovery code that a request checks. */
const SecretInputSchema = z.string().min(1).max(1024);

/** A WebAuthn response from `@simplewebauthn/browser`. The server checks the rest. */
export const WebauthnResponseSchema = z.looseObject({
  id: z.string().max(1024),
});

/** A body with no fields: `{}`. */
export const EmptyRequestSchema = z.object({});
export type EmptyRequest = z.input<typeof EmptyRequestSchema>;

/** `POST /api/auth/login`. */
export const LoginRequestSchema = z.object({
  username: z.string().max(64),
  password: SecretInputSchema,
});
export type LoginRequest = z.input<typeof LoginRequestSchema>;

/** `POST /api/auth/second-factor/totp` and `POST /api/me/totp/confirm`. */
export const TotpCodeRequestSchema = z.object({ code: z.string().max(16) });
export type TotpCodeRequest = z.input<typeof TotpCodeRequestSchema>;

/** `POST /api/auth/second-factor/recovery`. */
export const RecoveryCodeRequestSchema = z.object({
  code: z.string().max(64),
});
export type RecoveryCodeRequest = z.input<typeof RecoveryCodeRequestSchema>;

/** `POST /api/auth/passkey`. */
export const PasskeyLoginRequestSchema = z.object({
  response: WebauthnResponseSchema,
});
export type PasskeyLoginRequest = z.input<typeof PasskeyLoginRequestSchema>;

/** `POST /api/auth/reauth`: exactly one of the three. */
export const ReauthRequestSchema = z.union([
  z.strictObject({ password: SecretInputSchema }),
  z.strictObject({ totpCode: z.string().max(16) }),
  z.strictObject({ passkey: WebauthnResponseSchema }),
]);
export type ReauthRequest = z.input<typeof ReauthRequestSchema>;

// Invites.

/** `GET /api/invites/:token`. */
export const InviteResponseSchema = z.strictObject({
  expiresAt: TimestampSchema,
});
export type InviteResponse = z.infer<typeof InviteResponseSchema>;

/**
 * `POST /api/invites/:token/accept`. The server checks `password` with
 * `passwordLengthProblem` and its list of common passwords, so a bad one
 * gets 400 `weak-password`, not `invalid-request`.
 */
export const AcceptInviteRequestSchema = z.object({
  username: UsernameSchema,
  displayName: z.string().trim().min(1).max(64),
  password: z.string().max(1024),
});
export type AcceptInviteRequest = z.input<typeof AcceptInviteRequestSchema>;

// Second factors.

export const PasskeySchema = z.strictObject({
  id: IdSchema,
  name: z.string(),
  createdAt: TimestampSchema,
  /** Null until the passkey is used. */
  lastUsedAt: TimestampSchema.nullable(),
});
export type Passkey = z.infer<typeof PasskeySchema>;

/** `GET /api/me/second-factors`. */
export const SecondFactorStatusSchema = z.strictObject({
  totp: z.boolean(),
  passkeys: z.array(PasskeySchema),
  recoveryCodesLeft: z.int().min(0),
});
export type SecondFactorStatus = z.infer<typeof SecondFactorStatusSchema>;

/** `POST /api/me/totp/setup`. */
export const TotpSetupResponseSchema = z.strictObject({
  secret: z.string(),
  otpauthUrl: z.string(),
});
export type TotpSetupResponse = z.infer<typeof TotpSetupResponseSchema>;

/**
 * `POST /api/me/totp/confirm`. `recoveryCodes` is only in the response to
 * the account's first second factor, which also moves the session to
 * `active` with a new session ID.
 */
export const FactorAddedSchema = z.strictObject({
  recoveryCodes: z.array(z.string()).optional(),
  stage: SessionStageSchema,
  csrfToken: z.string(),
});
export type FactorAdded = z.infer<typeof FactorAddedSchema>;

/** `POST /api/me/passkeys`. */
export const PasskeyAddedSchema = FactorAddedSchema.extend({
  passkey: PasskeySchema,
});
export type PasskeyAdded = z.infer<typeof PasskeyAddedSchema>;

/** `POST /api/me/passkeys`. */
export const AddPasskeyRequestSchema = z.object({
  response: WebauthnResponseSchema,
  name: z.string().trim().min(1).max(64),
});
export type AddPasskeyRequest = z.input<typeof AddPasskeyRequestSchema>;

/** `POST /api/me/recovery-codes`. */
export const RecoveryCodesResponseSchema = z.strictObject({
  recoveryCodes: z.array(z.string()),
});
export type RecoveryCodesResponse = z.infer<typeof RecoveryCodesResponseSchema>;

// The account.

/**
 * `PUT /api/me/password`. The server checks `newPassword` as it checks an
 * invite password.
 */
export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().max(1024),
});
export type ChangePasswordRequest = z.input<typeof ChangePasswordRequestSchema>;

/** One of the user's live sessions. `id` is a public handle, not the session ID. */
export const SessionInfoSchema = z.strictObject({
  id: IdSchema,
  current: z.boolean(),
  stage: SessionStageSchema,
  createdAt: TimestampSchema,
  lastUsedAt: TimestampSchema,
  expiresAt: TimestampSchema,
  userAgent: z.string(),
  ip: z.string(),
});
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

/** `GET /api/me/sessions`, newest first. */
export const SessionListResponseSchema = z.strictObject({
  sessions: z.array(SessionInfoSchema),
});
export type SessionListResponse = z.infer<typeof SessionListResponseSchema>;

/** `api-key`: an Anthropic API key. `subscription`: a Claude subscription token. */
export const AnthropicCredentialKindSchema = z.enum([
  "api-key",
  "subscription",
]);
export type AnthropicCredentialKind = z.infer<
  typeof AnthropicCredentialKindSchema
>;

/** The user's Anthropic credential, without its value. */
export const AnthropicCredentialSchema = z.strictObject({
  kind: AnthropicCredentialKindSchema,
  last4: z.string(),
  updatedAt: TimestampSchema,
});
export type AnthropicCredential = z.infer<typeof AnthropicCredentialSchema>;

/** `GET` and `PUT /api/me/anthropic-credential`. */
export const AnthropicCredentialResponseSchema = z.strictObject({
  credential: AnthropicCredentialSchema.nullable(),
});
export type AnthropicCredentialResponse = z.infer<
  typeof AnthropicCredentialResponseSchema
>;

/** `PUT /api/me/anthropic-credential`. */
export const PutAnthropicCredentialRequestSchema = z.object({
  kind: AnthropicCredentialKindSchema,
  value: z.string().trim().min(8).max(4096),
});
export type PutAnthropicCredentialRequest = z.input<
  typeof PutAnthropicCredentialRequestSchema
>;

/** `GET /api/me/default-model`. */
export const DefaultModelResponseSchema = z.strictObject({
  /** Null: Claude Code's own default. */
  defaultModel: ModelChoiceSchema.nullable(),
  /** The model ID of the user's latest turn with a null model, or null. */
  observedDefaultModel: z.string().nullable(),
});
export type DefaultModelResponse = z.infer<typeof DefaultModelResponseSchema>;

/** `PUT /api/me/default-model`. */
export const PutDefaultModelRequestSchema = z.object({
  defaultModel: ModelChoiceSchema.nullable(),
});
export type PutDefaultModelRequest = z.input<
  typeof PutDefaultModelRequestSchema
>;

/** The response to `PUT /api/me/default-model`. */
export const PutDefaultModelResponseSchema = z.strictObject({
  defaultModel: ModelChoiceSchema.nullable(),
});
export type PutDefaultModelResponse = z.infer<
  typeof PutDefaultModelResponseSchema
>;

/** `GET` and `PUT /api/me/default-effort`. Null: Claude Code's own default. */
export const DefaultEffortResponseSchema = z.strictObject({
  defaultEffort: EffortSchema.nullable(),
});
export type DefaultEffortResponse = z.infer<typeof DefaultEffortResponseSchema>;

/** `PUT /api/me/default-effort`. */
export const PutDefaultEffortRequestSchema = z.object({
  defaultEffort: EffortSchema.nullable(),
});
export type PutDefaultEffortRequest = z.input<
  typeof PutDefaultEffortRequestSchema
>;

/**
 * The state of a thread in `GET /api/me/usage`, for the user who asks (#717):
 * `left` if the user is not a member now, else `deleted`, `archived`, or
 * `open`, in that order.
 */
export const UsageThreadStateSchema = z.enum([
  "open",
  "archived",
  "deleted",
  "left",
]);
export type UsageThreadState = z.infer<typeof UsageThreadStateSchema>;

/**
 * `GET /api/me/usage`: the usage of the turns that the user sent. Each row
 * names its thread, also a deleted thread or a thread that the user left
 * (#717).
 */
export const UsageResponseSchema = z.strictObject({
  total: TurnUsageSchema,
  byThread: z.array(
    z.strictObject({
      threadId: IdSchema,
      title: z.string(),
      state: UsageThreadStateSchema,
      usage: TurnUsageSchema,
    }),
  ),
});
export type UsageResponse = z.infer<typeof UsageResponseSchema>;

// Personal MCP tokens (#509).

/** `read`: the read tools. `send`: the read tools and the send tools. */
export const McpTokenScopeSchema = z.enum(["read", "send"]);
export type McpTokenScope = z.infer<typeof McpTokenScopeSchema>;

/** The lifetimes that a new MCP token can have, in days. */
export const MCP_TOKEN_EXPIRY_DAYS = [7, 30, 90] as const;
export const MCP_TOKEN_DEFAULT_EXPIRY_DAYS = 30;

/** An MCP token as the API shows it: never the value or the hash. */
export const McpTokenViewSchema = z.strictObject({
  id: IdSchema,
  name: z.string(),
  scope: McpTokenScopeSchema,
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  /** Null until the first use. */
  lastUsedAt: TimestampSchema.nullable(),
  expired: z.boolean(),
});
export type McpTokenView = z.infer<typeof McpTokenViewSchema>;

/** `GET /api/me/mcp-tokens`, newest first. */
export const McpTokenListResponseSchema = z.strictObject({
  tokens: z.array(McpTokenViewSchema),
});
export type McpTokenListResponse = z.infer<typeof McpTokenListResponseSchema>;

/** `POST /api/me/mcp-tokens`. */
export const CreateMcpTokenRequestSchema = z.object({
  name: McpTokenNameSchema,
  scope: McpTokenScopeSchema,
  expiresInDays: z
    .literal(MCP_TOKEN_EXPIRY_DAYS)
    .default(MCP_TOKEN_DEFAULT_EXPIRY_DAYS),
});
export type CreateMcpTokenRequest = z.input<typeof CreateMcpTokenRequestSchema>;

/** The response to `POST /api/me/mcp-tokens`. `value` is only in this response. */
export const CreateMcpTokenResponseSchema = z.strictObject({
  value: z.string(),
  token: McpTokenViewSchema,
});
export type CreateMcpTokenResponse = z.infer<
  typeof CreateMcpTokenResponseSchema
>;

// Admin.

/** A user in `GET /api/admin/users`. */
export const AdminUserSchema = UserSchema.extend({
  hasSecondFactor: z.boolean(),
  /** How many turns the user can run at one time. Null: the server default. */
  maxConcurrentTurns: z.int().min(1).nullable(),
  createdAt: TimestampSchema,
});
export type AdminUser = z.infer<typeof AdminUserSchema>;

/** `GET /api/admin/users`, oldest first. */
export const AdminUserListResponseSchema = z.strictObject({
  users: z.array(AdminUserSchema),
});
export type AdminUserListResponse = z.infer<typeof AdminUserListResponseSchema>;

/** The highest cap of running turns that an admin can set for a user. */
export const MAX_CONCURRENT_TURNS_LIMIT = 100;

/** `PUT /api/admin/users/:id/max-concurrent-turns`. Null: the server default. */
export const SetMaxConcurrentTurnsRequestSchema = z.object({
  maxConcurrentTurns: z.int().min(1).max(MAX_CONCURRENT_TURNS_LIMIT).nullable(),
});
export type SetMaxConcurrentTurnsRequest = z.input<
  typeof SetMaxConcurrentTurnsRequestSchema
>;

/** The response to `PUT /api/admin/users/:id/max-concurrent-turns`. */
export const SetMaxConcurrentTurnsResponseSchema = z.strictObject({
  maxConcurrentTurns: z.int().min(1).nullable(),
  defaultMaxConcurrentTurns: z.int().min(1),
});
export type SetMaxConcurrentTurnsResponse = z.infer<
  typeof SetMaxConcurrentTurnsResponseSchema
>;

/** A host agent in `GET /api/admin/hosts`. */
export const HostInfoSchema = z.strictObject({
  id: IdSchema,
  /** Whether the host agent is connected now, from the live connection. */
  connected: z.boolean(),
  connectedSince: TimestampSchema.nullable(),
  /**
   * The registration state of the host, from the live hub, as in
   * `GET /hosts/release` (#733). The server holds it in memory only, so a
   * server restart loses it.
   * `accepted`: the host has a registered connection now.
   * `refused-protocol`: the host has no registered connection now, and the
   * server refused its last register for an incompatible protocol version.
   * `none`: no register since the server started, or no refusal after the
   * last accepted connection.
   */
  registration: z.enum(["accepted", "refused-protocol", "none"]),
  /** The host's last capacity report. Null: it never sent one. */
  capacity: CapacitySchema.nullable(),
  /** How many husks are placed on the host and not deleted or failed. */
  husks: z.int().min(0),
  /**
   * The last auto-update report of the host (#701). Null or absent: the
   * server has no report for the host. The web UI shows a report older than
   * 15 minutes as "no report since <time>", from `receivedAt`.
   */
  autoUpdate: z
    .strictObject({
      report: HostAutoUpdateReportSchema,
      receivedAt: TimestampSchema,
    })
    .nullable()
    .optional(),
});
export type HostInfo = z.infer<typeof HostInfoSchema>;

/** `GET /api/admin/hosts`. */
export const AdminHostListResponseSchema = z.strictObject({
  hosts: z.array(HostInfoSchema),
});
export type AdminHostListResponse = z.infer<typeof AdminHostListResponseSchema>;

/**
 * `POST /api/admin/hosts/:id/forget` (#1006): admin only, with reauth, and an
 * empty body. Use it only for a host that is gone for good. In one
 * transaction, each husk on the host that is not deleted becomes deleted and
 * no longer points at the host, so no `wake` or restore goes to the host
 * again. Each queued or running turn of those husks fails with
 * `FORGOT_HOST_MESSAGE`, and each of their threads gets a notice with the same
 * text and the kind `HOST_FORGOTTEN_KIND`. The next message to such a thread
 * starts a new husk on a host that is online, with no restore. The host row
 * and its token stay.
 * An unknown host gets 404 `not-found`. A host that is connected now gets 409
 * `host-connected`, and nothing changes.
 */
export const ForgetHostRequestSchema = z.object({});
export type ForgetHostRequest = z.input<typeof ForgetHostRequestSchema>;

/**
 * The answer of `POST /api/admin/hosts/:id/forget` (#1006).
 * `husks`: how many husks became deleted.
 * `turns`: how many queued or running turns failed.
 * A second forget of the same host answers 0 and 0.
 */
export const ForgetHostResponseSchema = z.strictObject({
  husks: z.int().min(0),
  turns: z.int().min(0),
});
export type ForgetHostResponse = z.infer<typeof ForgetHostResponseSchema>;

/**
 * The input of the MCP tool `forget_host` (#1006): the `id` of the host, as in
 * `GET /api/admin/hosts`. The tool is admin only and has the rules of
 * `POST /api/admin/hosts/:id/forget`.
 */
export const ForgetHostToolInputSchema = z.object({
  hostId: IdSchema,
});
export type ForgetHostToolInput = z.input<typeof ForgetHostToolInputSchema>;

/** The result of the MCP tool `forget_host` (#1006): as the route's answer. */
export const ForgetHostToolResultSchema = ForgetHostResponseSchema;
export type ForgetHostToolResult = ForgetHostResponse;

/**
 * The reason of each turn that a forget of a host fails, and the message of
 * the notice in each of its threads (#1006).
 */
export const FORGOT_HOST_MESSAGE =
  "An admin forgot the husk's host. Work that was not pushed is lost.";

/** The `ThreadNotice.kind` of the notice of a forget of a host (#1006). */
export const HOST_FORGOTTEN_KIND = "host-forgotten";

/** The auto-update state that `hd-setup` pushes into hd-control (#67). */
export const AutoUpdateInfoSchema = z.strictObject({
  on: z.boolean(),
  lastCheck: TimestampSchema.nullable(),
  lastResult: z.string().nullable(),
  /** The last failed auto-update, until a successful update or `on`. */
  failed: z
    .strictObject({ at: TimestampSchema.nullable(), reason: z.string() })
    .nullable(),
});
export type AutoUpdateInfo = z.infer<typeof AutoUpdateInfoSchema>;

/** `GET /api/admin/auto-update`. Null: the server cannot read the state. */
export const AdminAutoUpdateResponseSchema = z.strictObject({
  autoUpdate: AutoUpdateInfoSchema.nullable(),
});
export type AdminAutoUpdateResponse = z.infer<
  typeof AdminAutoUpdateResponseSchema
>;

/**
 * `GET /api/admin/thread-visibility` (#718): the visibility that a new thread
 * takes at creation. It starts at `private`. A change applies to new threads
 * only: existing threads keep their visibility.
 */
export const AdminThreadVisibilityResponseSchema = z.strictObject({
  defaultVisibility: ThreadVisibilitySchema,
});
export type AdminThreadVisibilityResponse = z.infer<
  typeof AdminThreadVisibilityResponseSchema
>;

/**
 * `PUT /api/admin/thread-visibility` (#718): admin only, with reauth. The
 * response is `AdminThreadVisibilityResponse`.
 */
export const SetAdminThreadVisibilityRequestSchema = z.object({
  defaultVisibility: ThreadVisibilitySchema,
});
export type SetAdminThreadVisibilityRequest = z.input<
  typeof SetAdminThreadVisibilityRequestSchema
>;

/** An invite in `GET /api/admin/invites`. */
export const InviteInfoSchema = z.strictObject({
  id: IdSchema,
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  usedAt: TimestampSchema.nullable(),
  usedByUserId: IdSchema.nullable(),
});
export type InviteInfo = z.infer<typeof InviteInfoSchema>;

/** `GET /api/admin/invites`, newest first. */
export const AdminInviteListResponseSchema = z.strictObject({
  invites: z.array(InviteInfoSchema),
});
export type AdminInviteListResponse = z.infer<
  typeof AdminInviteListResponseSchema
>;

/** A new invite. `url` holds the token, and is only in this response. */
export const NewInviteSchema = z.strictObject({
  id: IdSchema,
  url: z.string(),
  expiresAt: TimestampSchema,
});
export type NewInvite = z.infer<typeof NewInviteSchema>;

/** `POST /api/admin/invites`. */
export const CreateInviteResponseSchema = z.strictObject({
  invite: NewInviteSchema,
});
export type CreateInviteResponse = z.infer<typeof CreateInviteResponseSchema>;
