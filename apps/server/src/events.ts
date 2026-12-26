import type {
  ServicesView,
  StreamFrame,
  ThreadVisibility,
} from "@holographic-donkey/protocol";

/** The API's `ServicesView` shape (see API.md): a husk's latest services report. */
export type { ServicesView };

/** One message on the browser's thread WebSocket (see API.md). */
export type StreamMessage = StreamFrame;

/** The thread view of a `thread` message. */
type ThreadView = Extract<StreamMessage, { type: "thread" }>["thread"];

/** A browser watching a thread. */
export interface Subscriber {
  userId: string;
  sessionId: string;
  /**
   * True while the user is a member of the thread (#718). False for a user
   * who reads a public thread. Each `thread` message updates it from the
   * thread's members.
   */
  member: boolean;
  /**
   * Gets thread updates. A terminal or portal socket has none: it only
   * closes on a lost access, and it does not keep the husk running.
   */
  send?(message: StreamMessage): void;
  close(code: number, reason: string): void;
}

/** What kind of socket subscribes: a thread stream, a terminal, or a portal. */
export type SocketKind = "thread" | "terminal" | "portal";

/** Test hooks of the sockets that subscribe to `ThreadEvents` (#753). */
export interface SocketHooks {
  /**
   * Runs after the access check of a socket and before its subscribe. A test
   * changes the access here, to make the gap that the second check covers.
   */
  afterCheck?(
    kind: SocketKind,
    threadId: string,
    userId: string,
  ): Promise<void>;
}

/**
 * Fans thread updates out to the browsers watching each thread, and closes
 * their sockets when they lose access.
 */
export class ThreadEvents {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  /** The number of thread view reads that started, for their order. */
  private reads = 0;
  /**
   * For each thread with a view read in progress: the number of reads in
   * progress, and the order number of the newest view that was published.
   */
  private readonly views = new Map<
    string,
    { reading: number; published: number }
  >();

  /**
   * Reads the thread's view and publishes it, unless a view whose read
   * started later was already published (#847). A read can take long, and
   * a stale view would give `member` true again to a user whom a member
   * removal made a non-member. Returns the view that `read` gave.
   */
  async publishThread<T extends ThreadView>(
    threadId: string,
    read: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const order = ++this.reads;
    const state = this.views.get(threadId) ?? { reading: 0, published: 0 };
    this.views.set(threadId, state);
    state.reading += 1;
    try {
      const thread = await read();
      if (thread && order > state.published) {
        state.published = order;
        this.publish(threadId, { type: "thread", thread });
      }
      return thread;
    } finally {
      state.reading -= 1;
      // With no read in progress, no view can be stale.
      if (state.reading === 0) this.views.delete(threadId);
    }
  }

  subscribe(threadId: string, subscriber: Subscriber): () => void {
    const set = this.subscribers.get(threadId) ?? new Set<Subscriber>();
    this.subscribers.set(threadId, set);
    set.add(subscriber);
    return () => {
      set.delete(subscriber);
      if (set.size === 0) this.subscribers.delete(threadId);
    };
  }

  /**
   * The threads that have at least one open stream of a member. The stream
   * of a user who only reads a public thread does not keep its husk awake
   * (#718).
   */
  watched(): string[] {
    return [...this.subscribers]
      .filter(([, set]) =>
        [...set].some((subscriber) => subscriber.send && subscriber.member),
      )
      .map(([threadId]) => threadId);
  }

  /**
   * Sends the message to each subscriber of the thread. A `thread` message
   * gets `member` for each subscriber, from the thread's members (#718).
   */
  publish(threadId: string, message: StreamMessage): void {
    for (const subscriber of this.subscribers.get(threadId) ?? []) {
      if (message.type === "thread") {
        const member = message.thread.members.some(
          (user) => user.id === subscriber.userId,
        );
        subscriber.member = member;
        subscriber.send?.({
          ...message,
          thread: { ...message.thread, member },
        });
      } else {
        subscriber.send?.(message);
      }
    }
  }

  /**
   * After a visibility change (#718), closes with 4403 the sockets that the
   * new visibility does not allow to a non-member: all of them for
   * `private`, and the terminals and portals (sockets with no `send`) for
   * `public-read`.
   */
  closeNonMembers(threadId: string, visibility: ThreadVisibility): void {
    if (visibility === "public-read-write") return;
    for (const subscriber of [...(this.subscribers.get(threadId) ?? [])]) {
      if (subscriber.member) continue;
      if (visibility === "private" || !subscriber.send) {
        subscriber.close(4403, "not a member");
      }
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
