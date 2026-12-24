import {
  type AdminAutoUpdateResponse,
  type AdminHostListResponse,
  type AdminInviteListResponse,
  type AdminThreadVisibilityResponse,
  type AdminUserListResponse,
  type AutoUpdateInfo,
  type Capacity,
  type CreateInviteResponse,
  EmptyRequestSchema,
  SetAdminThreadVisibilityRequestSchema,
  SetMaxConcurrentTurnsRequestSchema,
  type SetMaxConcurrentTurnsResponse,
  type ThreadVisibility,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import { one } from "../db.ts";
import { autoUpdateInfo } from "../host-auto-update.ts";
import {
  type AuthedCtx,
  body,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";
import { createInvite } from "./auth.ts";

// Every admin route needs an active admin session with a recent authentication.
const admin = { access: ["active" as const], admin: true, reauth: true };

// The status file that deploy/auto-update.sh writes (#67). It is `z.object`,
// not the strict `AutoUpdateInfoSchema`, so a field that a newer script adds
// does not make the state unknown. The parse drops such a field.
const AUTO_UPDATE_STATUS = z.object({
  on: z.boolean(),
  lastCheck: z.iso.datetime().nullable(),
  lastResult: z.string().nullable(),
  failed: z
    .object({ at: z.iso.datetime().nullable(), reason: z.string() })
    .nullable(),
});

export function adminRoutes(s: Services): Route[] {
  const actor = (ctx: unknown) => (ctx as AuthedCtx).auth.user.id;
  return [
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/users",
      handler: async () => {
        const rows = await s.db.query<Record<string, unknown>>(
          `SELECT u.id, u.username, u.display_name, u.is_admin, u.created_at, u.max_concurrent_turns,
             (u.totp_secret_sealed IS NOT NULL OR EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)) AS has_second_factor
           FROM users u ORDER BY u.created_at`,
        );
        return json({
          users: rows.map((row) => ({
            id: row.id as string,
            username: row.username as string,
            displayName: row.display_name as string,
            isAdmin: row.is_admin as boolean,
            hasSecondFactor: row.has_second_factor as boolean,
            maxConcurrentTurns:
              (row.max_concurrent_turns as number | null) ?? null,
            createdAt: new Date(row.created_at as string).toISOString(),
          })),
        } satisfies AdminUserListResponse);
      },
    },
    {
      ...admin,
      method: "PUT",
      pattern: "/api/admin/users/:id/max-concurrent-turns",
      handler: async (ctx) => {
        const { maxConcurrentTurns } = await body(
          ctx,
          SetMaxConcurrentTurnsRequestSchema,
        );
        const id = ctx.params.id as string;
        const rows = await s.db.query(
          "UPDATE users SET max_concurrent_turns = $2 WHERE id = $1 RETURNING id",
          [id, maxConcurrentTurns],
        );
        if (rows.length === 0) throw notFound();
        await s.audit.record({
          action: "user.cap-changed",
          actorUserId: actor(ctx),
          subjectUserId: id,
          ip: ctx.ip,
          details: { maxConcurrentTurns },
        });
        // A higher cap can start the user's turns that wait for it.
        s.turns.capChanged(id);
        return json({
          maxConcurrentTurns,
          defaultMaxConcurrentTurns: s.config.lifecycle.maxConcurrentTurns,
        } satisfies SetMaxConcurrentTurnsResponse);
      },
    },
    {
      ...admin,
      method: "POST",
      pattern: "/api/admin/users/:id/reset-second-factor",
      handler: async (ctx) => {
        await body(ctx, EmptyRequestSchema);
        const id = ctx.params.id as string;
        const found = await s.db.query("SELECT 1 FROM users WHERE id = $1", [
          id,
        ]);
        if (found.length === 0) throw notFound();
        await s.secondFactors.resetAll(id);
        await s.sessions.revokeAll(id);
        await s.audit.record({
          action: "second-factor.reset",
          actorUserId: actor(ctx),
          subjectUserId: id,
          ip: ctx.ip,
        });
        return noContent();
      },
    },
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/auto-update",
      handler: async () => {
        // hd-setup on the machine pushes this file after each auto-update
        // command. A missing or bad file is an unknown state, not an error.
        const path = s.config.autoUpdateStatusFile;
        let autoUpdate: AutoUpdateInfo | null = null;
        try {
          if (path) {
            const parsed = AUTO_UPDATE_STATUS.safeParse(
              await Bun.file(path).json(),
            );
            if (parsed.success) autoUpdate = parsed.data;
          }
        } catch {
          // Missing, unreadable, or not JSON.
        }
        return json({ autoUpdate } satisfies AdminAutoUpdateResponse);
      },
    },
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/hosts",
      handler: async () => {
        // The connection state comes from the hub, not from last_seen_at,
        // which only a register writes (#60).
        const rows = await s.db.query<Record<string, unknown>>(
          `SELECT h.id, h.capacity, a.report AS auto_update_report, a.received_at AS auto_update_received_at,
             (SELECT count(*) FROM husks k WHERE k.host_id = h.id AND k.state NOT IN ('deleted', 'failed'))::int AS husks
           FROM hosts h LEFT JOIN host_auto_updates a ON a.host_id = h.id ORDER BY h.id`,
        );
        return json({
          hosts: rows.map((row) => {
            const id = row.id as string;
            const since = s.hub.connectedSince(id);
            return {
              id,
              connected: since !== undefined,
              connectedSince: since?.toISOString() ?? null,
              // In memory only, as for GET /hosts/release (#733).
              registration: s.hub.registration(id),
              capacity: (row.capacity as Capacity | null) ?? null,
              husks: Number(row.husks),
              // Set on every host: null with no report (#702).
              autoUpdate: autoUpdateInfo(
                id,
                row.auto_update_report,
                row.auto_update_received_at,
                s.log,
              ),
            };
          }),
        } satisfies AdminHostListResponse);
      },
    },
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/thread-visibility",
      handler: async () => {
        const row = await one(
          s.db,
          "SELECT default_thread_visibility FROM install_settings",
        );
        return json({
          defaultVisibility: (row?.default_thread_visibility ??
            "private") as ThreadVisibility,
        } satisfies AdminThreadVisibilityResponse);
      },
    },
    {
      // The visibility of the threads made after this (#718). Existing
      // threads keep theirs.
      ...admin,
      method: "PUT",
      pattern: "/api/admin/thread-visibility",
      handler: async (ctx) => {
        const { defaultVisibility } = await body(
          ctx,
          SetAdminThreadVisibilityRequestSchema,
        );
        const before = await s.db.transaction(async (tx) => {
          const row = await one(
            tx,
            "SELECT default_thread_visibility FROM install_settings FOR UPDATE",
          );
          await tx.query(
            `INSERT INTO install_settings (id, default_thread_visibility) VALUES (true, $1)
             ON CONFLICT (id) DO UPDATE SET default_thread_visibility = $1`,
            [defaultVisibility],
          );
          return (row?.default_thread_visibility ?? "private") as string;
        });
        await s.audit.record({
          action: "settings.thread-visibility-changed",
          actorUserId: actor(ctx),
          ip: ctx.ip,
          details: { from: before, to: defaultVisibility },
        });
        return json({
          defaultVisibility,
        } satisfies AdminThreadVisibilityResponse);
      },
    },
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/invites",
      handler: async () => {
        const rows = await s.db.query<Record<string, unknown>>(
          "SELECT id, created_at, expires_at, used_at, used_by FROM invites ORDER BY created_at DESC",
        );
        const iso = (value: unknown) =>
          value ? new Date(value as string).toISOString() : null;
        return json({
          invites: rows.map((row) => ({
            id: row.id as string,
            // Both columns are NOT NULL.
            createdAt: iso(row.created_at) as string,
            expiresAt: iso(row.expires_at) as string,
            usedAt: iso(row.used_at),
            usedByUserId: (row.used_by as string | null) ?? null,
          })),
        } satisfies AdminInviteListResponse);
      },
    },
    {
      ...admin,
      method: "POST",
      pattern: "/api/admin/invites",
      handler: async (ctx) => {
        await body(ctx, EmptyRequestSchema);
        const invite = await createInvite(s, actor(ctx));
        await s.audit.record({
          action: "invite.created",
          actorUserId: actor(ctx),
          ip: ctx.ip,
          details: { inviteId: invite.id },
        });
        return json({ invite } satisfies CreateInviteResponse, 201);
      },
    },
    {
      ...admin,
      method: "DELETE",
      pattern: "/api/admin/invites/:id",
      handler: async (ctx) => {
        const rows = await s.db.query(
          "DELETE FROM invites WHERE id = $1 AND used_at IS NULL RETURNING id",
          [ctx.params.id],
        );
        if (rows.length === 0) throw notFound();
        await s.audit.record({
          action: "invite.deleted",
          actorUserId: actor(ctx),
          ip: ctx.ip,
          details: { inviteId: ctx.params.id as string },
        });
        return noContent();
      },
    },
  ];
}
