import {
  AddPasskeyRequestSchema,
  type AnthropicCredential,
  type AnthropicCredentialResponse,
  ChangePasswordRequestSchema,
  CreateMcpTokenRequestSchema,
  type CreateMcpTokenResponse,
  type DefaultEffortResponse,
  type DefaultModelResponse,
  type Effort,
  EmptyRequestSchema,
  type FactorAdded,
  type McpTokenListResponse,
  type ModelChoice,
  type PasskeyAdded,
  type PasskeyOptionsResponse,
  PutAnthropicCredentialRequestSchema,
  PutDefaultEffortRequestSchema,
  PutDefaultModelRequestSchema,
  type PutDefaultModelResponse,
  type RecoveryCodesResponse,
  type SecondFactorStatus,
  type SessionListResponse,
  TotpCodeRequestSchema,
  type TotpSetupResponse,
  type TurnUsage,
  type UsageResponse,
  type UsageThreadState,
} from "@holographic-donkey/protocol";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { mcpTokenView } from "../auth/mcp-tokens.ts";
import {
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "../auth/passwords.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import { type Db, one } from "../db.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";
import { limited, startSession } from "./auth.ts";

const SETUP_STAGES = ["enroll", "active"] as const;

/** Reauth is needed, except for the first second factor in stage `enroll`. */
const reauthUnlessEnrolling = (ctx: AuthedCtx) =>
  ctx.auth.session.stage !== "enroll";

export function usageSelect(where: string): string {
  return `SELECT
    coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
    coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
    coalesce(sum(cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens,
    coalesce(sum(cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens
    FROM usage u ${where}`;
}

export function toUsage(row: Record<string, unknown> | undefined): TurnUsage {
  return {
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cacheCreationInputTokens: Number(row?.cache_creation_input_tokens ?? 0),
    cacheReadInputTokens: Number(row?.cache_read_input_tokens ?? 0),
  };
}

export function meRoutes(s: Services): Route[] {
  const authed = (ctx: unknown) => (ctx as AuthedCtx).auth;

  /**
   * After a second factor is added: if it is the first one, makes recovery
   * codes and moves the session to `active` with a new session ID.
   */
  const afterAdd = async (
    ctx: AuthedCtx,
    method: string,
  ): Promise<FactorAdded> => {
    const { user, session } = ctx.auth;
    await s.audit.record({
      action: "second-factor.added",
      actorUserId: user.id,
      subjectUserId: user.id,
      ip: ctx.ip,
      details: { method },
    });
    if (session.stage !== "enroll") {
      return { stage: session.stage, csrfToken: session.csrfToken };
    }
    const recoveryCodes = await s.secondFactors.newRecoveryCodes(user.id);
    const next = await startSession(s, ctx, user.id, "active", true);
    return { recoveryCodes, stage: next.stage, csrfToken: next.csrfToken };
  };

  /** Refuses to remove the last second factor. */
  const keepOne = async (userId: string, removing: "totp" | string) => {
    const status = await s.secondFactors.status(userId);
    const left =
      (status.totp && removing !== "totp" ? 1 : 0) +
      status.passkeys.filter((key) => key.id !== removing).length;
    if (left === 0) {
      throw new HttpError(
        "last-second-factor",
        "Add another second factor before you remove this one.",
      );
    }
  };

  const removed = (ctx: AuthedCtx, method: string) =>
    s.audit.record({
      action: "second-factor.removed",
      actorUserId: ctx.auth.user.id,
      subjectUserId: ctx.auth.user.id,
      ip: ctx.ip,
      details: { method },
    });

  return [
    {
      method: "GET",
      pattern: "/api/me/second-factors",
      access: [...SETUP_STAGES],
      handler: async (ctx) =>
        json(
          (await s.secondFactors.status(
            authed(ctx).user.id,
          )) satisfies SecondFactorStatus,
        ),
    },
    {
      method: "POST",
      pattern: "/api/me/totp/setup",
      access: [...SETUP_STAGES],
      reauth: reauthUnlessEnrolling,
      handler: async (ctx) => {
        await body(ctx, EmptyRequestSchema);
        const { user, session } = authed(ctx);
        return json(
          (await s.secondFactors.startTotp(
            user.id,
            user.username,
            session.id,
          )) satisfies TotpSetupResponse,
        );
      },
    },
    {
      method: "POST",
      pattern: "/api/me/totp/confirm",
      access: [...SETUP_STAGES],
      reauth: reauthUnlessEnrolling,
      handler: async (ctx) => {
        const { code } = await body(ctx, TotpCodeRequestSchema);
        const { user, session } = authed(ctx);
        await limited(s, [RateLimiter.ip(ctx.ip)], () =>
          s.secondFactors.confirmTotp(user.id, session.id, code),
        );
        return json(
          (await afterAdd(ctx as AuthedCtx, "totp")) satisfies FactorAdded,
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/totp",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const { user } = authed(ctx);
        if (!(await s.secondFactors.status(user.id)).totp) throw notFound();
        await keepOne(user.id, "totp");
        await s.secondFactors.removeTotp(user.id);
        await removed(ctx as AuthedCtx, "totp");
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/me/passkeys/options",
      access: [...SETUP_STAGES],
      reauth: reauthUnlessEnrolling,
      handler: async (ctx) => {
        await body(ctx, EmptyRequestSchema);
        const { user, session } = authed(ctx);
        const options = await s.secondFactors.registrationOptions(
          user,
          session.id,
        );
        // A spread copy, as in `POST /api/auth/passkey/options`.
        return json({
          options: { ...options },
        } satisfies PasskeyOptionsResponse);
      },
    },
    {
      method: "POST",
      pattern: "/api/me/passkeys",
      access: [...SETUP_STAGES],
      reauth: reauthUnlessEnrolling,
      handler: async (ctx) => {
        const input = await body(ctx, AddPasskeyRequestSchema);
        const { user, session } = authed(ctx);
        const passkey = await s.secondFactors.register(
          user.id,
          session.id,
          input.response as unknown as RegistrationResponseJSON,
          input.name,
        );
        if (!passkey) {
          throw new HttpError(
            "invalid-credentials",
            "The passkey was not accepted.",
          );
        }
        return json(
          {
            passkey,
            ...(await afterAdd(ctx as AuthedCtx, "passkey")),
          } satisfies PasskeyAdded,
          201,
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/passkeys/:id",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const { user } = authed(ctx);
        const id = ctx.params.id as string;
        const status = await s.secondFactors.status(user.id);
        if (!status.passkeys.some((key) => key.id === id)) throw notFound();
        await keepOne(user.id, id);
        await s.secondFactors.removePasskey(user.id, id);
        await removed(ctx as AuthedCtx, "passkey");
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/me/recovery-codes",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        await body(ctx, EmptyRequestSchema);
        const { user } = authed(ctx);
        const recoveryCodes = await s.secondFactors.newRecoveryCodes(user.id);
        await s.audit.record({
          action: "recovery-codes.created",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
        });
        return json({ recoveryCodes } satisfies RecoveryCodesResponse);
      },
    },
    // Account
    {
      method: "PUT",
      pattern: "/api/me/password",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, ChangePasswordRequestSchema);
        const { user, session } = authed(ctx);
        await limited(
          s,
          [RateLimiter.account(user.username), RateLimiter.ip(ctx.ip)],
          async () => {
            const row = await one<{ password_hash: string }>(
              s.db,
              "SELECT password_hash FROM users WHERE id = $1",
              [user.id],
            );
            return verifyPassword(input.currentPassword, row?.password_hash);
          },
        );
        const problem = await passwordProblem(input.newPassword);
        if (problem) throw new HttpError("weak-password", problem);
        await s.db.query("UPDATE users SET password_hash = $2 WHERE id = $1", [
          user.id,
          await hashPassword(input.newPassword),
        ]);
        await s.sessions.revokeAll(user.id, session.id);
        await s.audit.record({
          action: "password.changed",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
        });
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/me/sessions",
      access: ["active"],
      handler: async (ctx) => {
        const { user, session: current } = authed(ctx);
        const sessions = await s.sessions.list(user.id);
        return json({
          sessions: sessions.map((session) => ({
            id: session.id,
            current: session.id === current.id,
            stage: session.stage,
            createdAt: session.createdAt.toISOString(),
            lastUsedAt: session.lastUsedAt.toISOString(),
            expiresAt: session.expiresAt.toISOString(),
            userAgent: session.userAgent,
            ip: session.ip,
          })),
        } satisfies SessionListResponse);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/sessions/:id",
      access: ["active"],
      handler: async (ctx) => {
        const { user } = authed(ctx);
        const id = ctx.params.id as string;
        const mine = await s.sessions.list(user.id);
        if (!mine.some((session) => session.id === id)) throw notFound();
        await s.sessions.revoke([id]);
        await s.audit.record({
          action: "session.revoked",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
        });
        return noContent();
      },
    },
    // Personal MCP tokens (#509)
    {
      method: "GET",
      pattern: "/api/me/mcp-tokens",
      access: ["active"],
      handler: async (ctx) => {
        const tokens = await s.mcpTokens.list(authed(ctx).user.id);
        const now = s.now();
        return json({
          tokens: tokens.map((t) => mcpTokenView(t, now)),
        } satisfies McpTokenListResponse);
      },
    },
    {
      method: "POST",
      pattern: "/api/me/mcp-tokens",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, CreateMcpTokenRequestSchema);
        const { user } = authed(ctx);
        const { value, token } = await s.mcpTokens.create(
          user.id,
          input.name,
          input.scope,
          input.expiresInDays,
        );
        await s.audit.record({
          action: "mcp-token.created",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
          details: { tokenId: token.id, name: token.name, scope: token.scope },
        });
        return json(
          {
            value,
            token: mcpTokenView(token, s.now()),
          } satisfies CreateMcpTokenResponse,
          201,
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/mcp-tokens/:id",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const { user } = authed(ctx);
        const token = await s.mcpTokens.revoke(
          user.id,
          ctx.params.id as string,
        );
        if (!token) throw notFound();
        await s.audit.record({
          action: "mcp-token.revoked",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
          details: { tokenId: token.id, name: token.name, scope: token.scope },
        });
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/me/anthropic-credential",
      access: ["active"],
      handler: async (ctx) =>
        json({
          credential: await credentialInfo(s, authed(ctx).user.id),
        } satisfies AnthropicCredentialResponse),
    },
    {
      method: "PUT",
      pattern: "/api/me/anthropic-credential",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, PutAnthropicCredentialRequestSchema);
        const { user } = authed(ctx);
        await s.db.query(
          `INSERT INTO anthropic_credentials (user_id, kind, value_sealed, last4, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (user_id) DO UPDATE SET kind = $2, value_sealed = $3, last4 = $4, updated_at = $5`,
          [
            user.id,
            input.kind,
            await s.box.seal(input.value, `anthropic:${user.id}`),
            input.value.slice(-4),
            s.now(),
          ],
        );
        await s.audit.record({
          action: "credential.changed",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
          details: { kind: input.kind },
        });
        return json({
          credential: await credentialInfo(s, user.id),
        } satisfies AnthropicCredentialResponse);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/anthropic-credential",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const { user } = authed(ctx);
        await s.db.query(
          "DELETE FROM anthropic_credentials WHERE user_id = $1",
          [user.id],
        );
        await s.audit.record({
          action: "credential.removed",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
        });
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/me/default-model",
      access: ["active"],
      handler: async (ctx) => {
        const row = await one<{
          default_model: ModelChoice | null;
          observed_default_model: string | null;
        }>(
          s.db,
          "SELECT default_model, observed_default_model FROM users WHERE id = $1",
          [authed(ctx).user.id],
        );
        return json({
          defaultModel: row?.default_model ?? null,
          observedDefaultModel: row?.observed_default_model ?? null,
        } satisfies DefaultModelResponse);
      },
    },
    {
      method: "PUT",
      pattern: "/api/me/default-model",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, PutDefaultModelRequestSchema);
        await s.db.query("UPDATE users SET default_model = $2 WHERE id = $1", [
          authed(ctx).user.id,
          input.defaultModel,
        ]);
        return json({
          defaultModel: input.defaultModel,
        } satisfies PutDefaultModelResponse);
      },
    },
    {
      method: "GET",
      pattern: "/api/me/default-effort",
      access: ["active"],
      handler: async (ctx) =>
        json({
          defaultEffort: await defaultEffort(s.db, authed(ctx).user.id),
        } satisfies DefaultEffortResponse),
    },
    {
      method: "PUT",
      pattern: "/api/me/default-effort",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, PutDefaultEffortRequestSchema);
        await s.db.query("UPDATE users SET default_effort = $2 WHERE id = $1", [
          authed(ctx).user.id,
          input.defaultEffort,
        ]);
        return json({
          defaultEffort: input.defaultEffort,
        } satisfies DefaultEffortResponse);
      },
    },
    {
      method: "GET",
      pattern: "/api/me/usage",
      access: ["active"],
      handler: async (ctx) => {
        const { user } = authed(ctx);
        const total = await one(s.db, usageSelect("WHERE u.user_id = $1"), [
          user.id,
        ]);
        const byThread = await s.db.query<Record<string, unknown>>(
          `SELECT t.thread_id, th.title,
             CASE WHEN m.user_id IS NULL THEN 'left'
                  WHEN th.deleted_at IS NOT NULL THEN 'deleted'
                  WHEN th.archived_at IS NOT NULL THEN 'archived'
                  ELSE 'open' END AS state,
             sum(u.input_tokens)::bigint AS input_tokens,
             sum(u.output_tokens)::bigint AS output_tokens,
             sum(u.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
             sum(u.cache_read_input_tokens)::bigint AS cache_read_input_tokens
           FROM usage u JOIN turns t ON t.id = u.turn_id
           JOIN threads th ON th.id = t.thread_id
           LEFT JOIN thread_members m ON m.thread_id = th.id AND m.user_id = u.user_id
           WHERE u.user_id = $1
           GROUP BY t.thread_id, th.title, th.deleted_at, th.archived_at, m.user_id
           ORDER BY t.thread_id`,
          [user.id],
        );
        // Each row names its thread, also one that is deleted or that the
        // user left (#717): the user paid for its turns.
        return json({
          total: toUsage(total),
          byThread: byThread.map((row) => ({
            threadId: row.thread_id as string,
            title: row.title as string,
            state: row.state as UsageThreadState,
            usage: toUsage(row),
          })),
        } satisfies UsageResponse);
      },
    },
  ];
}

/** The user's default model: null means Claude Code's own default. */
export async function defaultModel(
  db: Db,
  userId: string,
): Promise<ModelChoice | null> {
  const row = await one<{ default_model: ModelChoice | null }>(
    db,
    "SELECT default_model FROM users WHERE id = $1",
    [userId],
  );
  return row?.default_model ?? null;
}

/** The user's default effort: null means Claude Code's own default. */
export async function defaultEffort(
  db: Db,
  userId: string,
): Promise<Effort | null> {
  const row = await one<{ default_effort: Effort | null }>(
    db,
    "SELECT default_effort FROM users WHERE id = $1",
    [userId],
  );
  return row?.default_effort ?? null;
}

async function credentialInfo(
  s: Services,
  userId: string,
): Promise<AnthropicCredential | null> {
  const row = await one<{
    kind: AnthropicCredential["kind"];
    last4: string;
    updated_at: Date;
  }>(
    s.db,
    "SELECT kind, last4, updated_at FROM anthropic_credentials WHERE user_id = $1",
    [userId],
  );
  return row
    ? {
        kind: row.kind,
        last4: row.last4,
        updatedAt: new Date(row.updated_at).toISOString(),
      }
    : null;
}
