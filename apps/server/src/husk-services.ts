import type {
  HuskServicesReport,
  ServiceStatus,
  ServicesView,
} from "@holographic-donkey/protocol";
import { type Db, one } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import { currentHuskId } from "./husks.ts";

// Husk services health (#79, #152). The host agent forwards each husk's
// `hd-services watch` report. The server keeps the latest report per husk in
// memory only: after a restart, the host agent sends it again after
// `register`. Members see it on the thread stream and with
// `GET /api/threads/:id/services`.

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
   * Keeps a husk's report and sends it to the thread's members. Only a
   * husk on the sending host counts, and only the thread's current husk:
   * a report from a deleted, failed, or replaced husk changes nothing.
   */
  async report(hostId: string, message: HuskServicesReport): Promise<void> {
    const { huskId } = message;
    // The host check comes before the token, so a report from another
    // host cannot replace the token of a valid report and drop it.
    const husk = await one<{ thread_id: string }>(
      this.deps.db,
      "SELECT thread_id FROM husks WHERE id = $1 AND host_id = $2",
      [huskId, hostId],
    );
    if (!husk) return;
    const token = Symbol(huskId);
    this.pending.set(huskId, token);
    let current: { id: string } | undefined;
    // A `forget` during the read removes the token: the husk stopped or
    // is gone. A later report replaces it. A read that throws removes it.
    // A stop cannot come before the token: the hub handles one host's
    // frames one at a time, so this report is handled before that host's
    // stop `job.result`, and the host sends no report after the stop.
    let live = false;
    try {
      current = await one<{ id: string }>(this.deps.db, currentHuskId("$1"), [
        husk.thread_id,
      ]);
    } finally {
      live = this.pending.get(huskId) === token;
      if (live) this.pending.delete(huskId);
    }
    if (!live || current?.id !== huskId) return;
    const view: ServicesView = {
      configError: message.configError,
      services: message.services,
      updatedAt: this.deps.now().toISOString(),
    };
    this.latestByHusk.set(huskId, { threadId: husk.thread_id, view });
    await this.publish(husk.thread_id, view);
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
    const husk = await one<{ id: string }>(this.deps.db, currentHuskId("$1"), [
      threadId,
    ]);
    return (husk && this.latest(husk.id)) ?? null;
  }

  /**
   * Forgets the report of a husk that stopped, was deleted, or failed, and
   * tells the thread's members, as the host agent forgets it at stop. The
   * thread gets a new husk only after that, so its members never see the
   * report of a replaced husk. A woken husk sends a new report.
   */
  forget(huskId: string): void {
    this.pending.delete(huskId);
    const entry = this.latestByHusk.get(huskId);
    if (!entry) return;
    this.latestByHusk.delete(huskId);
    // The owner's page gets it at once; a failed read loses only the
    // subthreads' copies, and their next page load reads the view again.
    void this.publish(entry.threadId, null).catch(() => undefined);
  }

  /**
   * Sends the services view to the pages of the husk's owner and of each of
   * its subthreads (#613): a subthread uses its owner's services.
   */
  private async publish(
    ownerId: string,
    services: ServicesView | null,
  ): Promise<void> {
    this.deps.events.publish(ownerId, { type: "services", services });
    const rows = await this.deps.db.query<{ id: string }>(
      "SELECT id FROM threads WHERE husk_thread_id = $1 AND deleted_at IS NULL",
      [ownerId],
    );
    for (const { id } of rows) {
      this.deps.events.publish(id, { type: "services", services });
    }
  }
}
