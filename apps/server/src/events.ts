import type { AgentEvent, ServiceStatus } from "@holographic-donkey/protocol";

/** The API's `ServicesView` shape (see API.md): a husk's latest services report. */
export interface ServicesView {
  configError: string | null;
  services: ServiceStatus[];
  /** When the server received the report. */
  updatedAt: string;
}

/** One message on the browser's thread WebSocket (see API.md). */
export type StreamMessage =
  | { type: "agent-event"; seq: number; event: AgentEvent }
  | { type: "turn"; turn: unknown }
  | { type: "thread"; thread: unknown }
  | { type: "services"; services: ServicesView | null };

/** A browser watching a thread. */
export interface Subscriber {
  userId: string;
  sessionId: string;
  /**
   * Gets thread updates. A terminal socket has none: it only closes on a
   * lost access, and it does not keep the husk running.
   */
  send?(message: StreamMessage): void;
  close(code: number, reason: string): void;
}

/**
 * Fans thread updates out to the browsers watching each thread, and closes
 * their sockets when they lose access.
 */
export class ThreadEvents {
  private readonly subscribers = new Map<string, Set<Subscriber>>();

  subscribe(threadId: string, subscriber: Subscriber): () => void {
    const set = this.subscribers.get(threadId) ?? new Set<Subscriber>();
    this.subscribers.set(threadId, set);
    set.add(subscriber);
    return () => {
      set.delete(subscriber);
      if (set.size === 0) this.subscribers.delete(threadId);
    };
  }

  /** The threads that have at least one open stream. Only members open one. */
  watched(): string[] {
    return [...this.subscribers]
      .filter(([, set]) => [...set].some((subscriber) => subscriber.send))
      .map(([threadId]) => threadId);
  }

  publish(threadId: string, message: StreamMessage): void {
    for (const subscriber of this.subscribers.get(threadId) ?? []) {
      subscriber.send?.(message);
    }
  }

  /** 4404: the thread was deleted. */
  closeThread(threadId: string, code: number): void {
    for (const subscriber of [...(this.subscribers.get(threadId) ?? [])]) {
      subscriber.close(code, "thread deleted");
    }
  }

  /** 4403: the user is no longer a member. */
  closeMember(threadId: string, userId: string, code: number): void {
    for (const subscriber of [...(this.subscribers.get(threadId) ?? [])]) {
      if (subscriber.userId === userId) subscriber.close(code, "not a member");
    }
  }

  /** 4401: the session ended. */
  closeSessions(sessionIds: string[], code: number): void {
    const ids = new Set(sessionIds);
    for (const set of this.subscribers.values()) {
      for (const subscriber of [...set]) {
        if (ids.has(subscriber.sessionId))
          subscriber.close(code, "session ended");
      }
    }
  }
}
