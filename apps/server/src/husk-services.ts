import type {
  HuskServicesReport,
  ServiceStatus,
} from "@holographic-donkey/protocol";
import { type Db, one } from "./db.ts";
import type { ThreadEvents } from "./events.ts";

// Husk services health (#79, #152). The host agent forwards each husk's
// `hd-services watch` report. The server keeps the latest report per husk in
// memory only: after a restart, the host agent sends it again after
// `register`. Members see it on the thread stream and with
// `GET /api/threads/:id/services`.

/** The API's `ServicesView` shape (see API.md). */
export interface ServicesView {
  configError: string | null;
  services: ServiceStatus[];
  /** When the server received the report. */
  updatedAt: string;
}

export class HuskServices {
  private readonly latestByHusk = new Map<
    string,
    { threadId: string; view: ServicesView }
  >();

  constructor(
    private readonly deps: { db: Db; events: ThreadEvents; now: () => Date },
  ) {}

  /**
   * Keeps a husk's report and sends it to the thread's members. The hub
   * already checked that the husk is on the sending host. A report for a
   * deleted husk changes nothing.
   */
  async report(hostId: string, message: HuskServicesReport): Promise<void> {
    const husk = await one<{ thread_id: string }>(
      this.deps.db,
      "SELECT thread_id FROM husks WHERE id = $1 AND host_id = $2 AND state <> 'deleted'",
      [message.huskId, hostId],
    );
    if (!husk) return;
    const view: ServicesView = {
      configError: message.configError,
      services: message.services,
      updatedAt: this.deps.now().toISOString(),
    };
    this.latestByHusk.set(message.huskId, { threadId: husk.thread_id, view });
    this.deps.events.publish(husk.thread_id, {
      type: "services",
      services: view,
    });
  }

  /** A husk's latest report, or undefined if it sent none yet. */
  latest(huskId: string): ServicesView | undefined {
    return this.latestByHusk.get(huskId)?.view;
  }

  /** The latest report of the thread's newest husk, or null. */
  async forThread(threadId: string): Promise<ServicesView | null> {
    const husk = await one<{ id: string }>(
      this.deps.db,
      "SELECT id FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    );
    return (husk && this.latest(husk.id)) ?? null;
  }

  /** Forgets a deleted husk's report, and tells the thread's members. */
  forget(huskId: string): void {
    const entry = this.latestByHusk.get(huskId);
    if (!entry) return;
    this.latestByHusk.delete(huskId);
    this.deps.events.publish(entry.threadId, {
      type: "services",
      services: null,
    });
  }
}
