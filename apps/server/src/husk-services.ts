import type {
  HuskServicesReport,
  ServiceStatus,
} from "@holographic-donkey/protocol";
import { type Db, one } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import { CURRENT } from "./husks.ts";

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

  /** Reports that wait for their database reads. `forget` cancels one. */
  private readonly pending = new Map<string, symbol>();

  /**
   * Keeps a husk's report and sends it to the thread's members. The hub
   * already checked that the husk is on the sending host. Only the
   * thread's current husk counts: a report from a deleted, failed, or
   * replaced husk changes nothing.
   */
  async report(hostId: string, message: HuskServicesReport): Promise<void> {
    const { huskId } = message;
    const token = Symbol(huskId);
    this.pending.set(huskId, token);
    const husk = await one<{ thread_id: string }>(
      this.deps.db,
      "SELECT thread_id FROM husks WHERE id = $1 AND host_id = $2",
      [huskId, hostId],
    );
    const current =
      husk &&
      (await one<{ id: string }>(this.deps.db, CURRENT, [husk.thread_id]));
    // A `forget` during the reads removed the token: the husk is gone.
    if (this.pending.get(huskId) !== token) return;
    this.pending.delete(huskId);
    if (!husk || current?.id !== huskId) return;
    const view: ServicesView = {
      configError: message.configError,
      services: message.services,
      updatedAt: this.deps.now().toISOString(),
    };
    this.latestByHusk.set(huskId, { threadId: husk.thread_id, view });
    this.deps.events.publish(husk.thread_id, {
      type: "services",
      services: view,
    });
    await this.onReport?.(husk.thread_id, message.services);
  }

  /** Called with each report of a thread's current husk. */
  onReport?: (threadId: string, services: ServiceStatus[]) => Promise<void>;

  /** A husk's latest report, or undefined if it sent none yet. */
  latest(huskId: string): ServicesView | undefined {
    return this.latestByHusk.get(huskId)?.view;
  }

  /** The latest report of the thread's current husk, or null. */
  async forThread(threadId: string): Promise<ServicesView | null> {
    const husk = await one<{ id: string }>(this.deps.db, CURRENT, [threadId]);
    return (husk && this.latest(husk.id)) ?? null;
  }

  /**
   * Forgets the report of a husk that was deleted or failed, and tells the
   * thread's members. The thread gets a new husk only after that, so its
   * members never see the report of a replaced husk.
   */
  forget(huskId: string): void {
    this.pending.delete(huskId);
    const entry = this.latestByHusk.get(huskId);
    if (!entry) return;
    this.latestByHusk.delete(huskId);
    this.deps.events.publish(entry.threadId, {
      type: "services",
      services: null,
    });
  }
}
