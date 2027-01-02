import type { Db } from "./db.ts";

/** What the audit log records. Details never hold secrets. */
export type AuditAction =
  | "login"
  | "login.failed"
  | "second-factor.added"
  | "second-factor.removed"
  | "second-factor.reset"
  | "recovery-codes.created"
  | "session.revoked"
  | "mcp-token.created"
  | "mcp-token.revoked"
  | "mcp.thread-started"
  | "mcp.message-sent"
  | "mcp.turn-cancelled"
  | "mcp.thread-archived"
  | "mcp.husk-deleted"
  | "mcp.restore-retried"
  | "mcp.project-updated"
  | "mcp.github-subscribed"
  | "mcp.github-unsubscribed"
  | "mcp.discord-subscribed"
  | "mcp.discord-unsubscribed"
  | "mcp.threads-subscribed"
  | "mcp.threads-unsubscribed"
  | "mcp.wakeup-scheduled"
  | "mcp.wakeup-cancelled"
  | "mcp.store-put"
  | "mcp.store-deleted"
  | "mcp.review-submitted"
  | "mcp.review-refused"
  | "mcp.failed-jobs-rerun"
  | "store.deleted"
  | "mcp.peer-message-sent"
  | "mcp.peer-message-received"
  | "peer.created"
  | "peer.updated"
  | "peer.mode-changed"
  | "peer.token-created"
  | "peer.deleted"
  | "password.changed"
  | "credential.changed"
  | "credential.removed"
  | "secret.changed"
  | "secret.removed"
  | "github.connected"
  | "github.disconnected"
  | "integration.connected"
  | "integration.removed"
  | "integration.call"
  | "integration.project-changed"
  | "integration.discord-token-set"
  | "integration.discord-token-removed"
  | "integration.discord-channels-changed"
  | "integration.discord-linked"
  | "integration.discord-unlinked"
  | "integration.discord-router-changed"
  | "invite.created"
  | "invite.deleted"
  | "invite.accepted"
  | "thread.member-added"
  | "thread.member-removed"
  | "thread.visibility-changed"
  | "thread.harness-changed"
  | "settings.thread-visibility-changed"
  | "admin.created"
  | "user.cap-changed"
  | "host.added"
  | "host.forgotten"
  | "terminal.opened"
  | "terminal.closed";

export interface AuditEntry {
  action: AuditAction;
  actorUserId?: string | null;
  subjectUserId?: string | null;
  ip?: string;
  details?: Record<string, string | number | boolean | null>;
}

export class AuditLog {
  constructor(private readonly db: Db) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO audit_log (action, actor_user_id, subject_user_id, ip, details)
       VALUES ($1, $2, $3, $4, $5::text::jsonb)`,
      [
        entry.action,
        entry.actorUserId ?? null,
        entry.subjectUserId ?? null,
        entry.ip ?? "",
        JSON.stringify(entry.details ?? {}),
      ],
    );
  }
}
