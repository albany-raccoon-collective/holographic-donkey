import {
  ServicesViewSchema,
  ThreadSchema,
  TurnSchema,
  TurnStatusSchema,
} from "@holographic-donkey/protocol";
import { useEffect, useState } from "react";
import { z } from "zod";
import type {
  ApiTurn,
  Open,
  ServicesView,
  StreamFrame,
  Thread,
} from "../api.ts";
import { applyMessage, emptyTimeline, type Timeline } from "./timeline.ts";

export type StreamState = {
  timeline: Timeline;
  /** Turns from the `turn` frames, by turn ID. */
  turns: Record<string, ApiTurn>;
  /** The latest thread from a `thread` frame. */
  thread: Thread | null;
  /** The latest report from a `services` frame, or null before the first. */
  services: ServicesView | null;
  connected: boolean;
  /** Set when the server closed the stream for good. */
  closedReason: string | null;
  /** The close code when the server closed the stream for good, such as 4404. */
  closedCode: number | null;
};

/** Tries before giving up on a socket that never opens, such as one the server refused. */
const MAX_FAILED_OPENS = 4;
const NEVER_OPENED =
  "The live stream could not connect. Reload the page to try again.";

const closeReasons: Record<number, string> = {
  4401: "Your session ended. Log in again.",
  4403: "You are no longer a member of this thread, or it is no longer public.",
  4404: "This thread was deleted.",
};

/**
 * Follows one thread's stream WebSocket. The server first sends every stored
 * event after `afterSeq`, then live frames. On a dropped connection it opens a
 * new socket with the last `seq` it saw, so no event shows twice.
 */
export function useThreadStream(
  threadId: string,
  onSessionEnded: () => void,
): StreamState {
  const [state, setState] = useState<StreamState>(initial);

  useEffect(() => {
    setState(initial());
    let lastSeq = 0;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let failedOpens = 0;
    let stopped = false;

    const connect = () => {
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(
        `${scheme}//${location.host}/api/threads/${encodeURIComponent(threadId)}/stream?afterSeq=${lastSeq}`,
      );
      let opened = false;
      socket.onopen = () => {
        opened = true;
        delay = 1000;
        failedOpens = 0;
        setState((s) => ({ ...s, connected: true }));
      };
      socket.onmessage = (message) => {
        const frame = parseFrame(message.data);
        if (!frame) return;
        if (frame.type === "agent-event") {
          if (frame.seq <= lastSeq) return;
          lastSeq = frame.seq;
          // `applyMessage` checks the event with `AgentEventSchema`.
          setState((s) => ({
            ...s,
            timeline: applyMessage(s.timeline, frame.event),
          }));
        } else if (frame.type === "turn") {
          setState((s) => ({
            ...s,
            turns: { ...s.turns, [frame.turn.id]: frame.turn },
          }));
        } else if (frame.type === "services") {
          setState((s) => ({ ...s, services: frame.services }));
        } else {
          setState((s) => ({ ...s, thread: frame.thread }));
        }
      };
      socket.onclose = (event) => {
        if (stopped) return;
        setState((s) => ({ ...s, connected: false }));
        if (event.code === 4401) {
          onSessionEnded();
          return;
        }
        if (!opened) failedOpens++;
        const reason =
          closeReasons[event.code] ??
          (failedOpens >= MAX_FAILED_OPENS ? NEVER_OPENED : undefined);
        if (reason) {
          setState((s) => ({
            ...s,
            closedReason: reason,
            closedCode: event.code,
          }));
          return;
        }
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15_000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [threadId, onSessionEnded]);

  return state;
}

function initial(): StreamState {
  return {
    timeline: emptyTimeline,
    turns: {},
    thread: null,
    services: null,
    connected: false,
    closedReason: null,
    closedCode: null,
  };
}

/**
 * A parser built from a strict protocol schema for data from a newer server
 * (#38). It accepts fields that it does not know, at every level, and each
 * enum or string literal of the schema, such as a model, a husk state, or a
 * source kind, accepts any string. The UI shows a fallback text for a value
 * that it does not know. It checks every other field that the schema has.
 * Object and array checks, such as `.max()` on an array or `.refine()` on an
 * object, are not kept. The thread schema has refines since #611 (a subthread
 * has a `huskThreadId` and a `parentThreadId`, and a thread has no
 * `huskThreadId`), and the loose parser drops them, so the UI must not trust
 * that rule. The husk view has refines since #971 (`hostOnline` and
 * `hostOfflineSince` come together, and an online host has a null
 * `hostOfflineSince`), and the loose parser drops them too, so the UI shows
 * the host status only from `hostOnline === false` (#761). The turn schema
 * has no such checks.
 */
export function loose<T extends z.ZodType>(
  schema: T,
): z.ZodType<Open<z.output<T>>> {
  return loosen(schema) as z.ZodType<Open<z.output<T>>>;
}

function loosen(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) return z.looseObject(looseShape(schema));
  if (schema instanceof z.ZodEnum) return z.string();
  if (
    schema instanceof z.ZodLiteral &&
    [...schema.values].every((value) => typeof value === "string")
  ) {
    return z.string();
  }
  if (schema instanceof z.ZodNullable) {
    return loosen(schema.unwrap() as z.ZodType).nullable();
  }
  if (schema instanceof z.ZodOptional) {
    return loosen(schema.unwrap() as z.ZodType).optional();
  }
  if (schema instanceof z.ZodArray) {
    return z.array(loosen(schema.element as z.ZodType));
  }
  if (schema instanceof z.ZodUnion) {
    const options = (schema.options as z.ZodType[]).map(loosen);
    return z.union(options as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  }
  return schema;
}

function looseShape(schema: z.ZodObject): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(
    schema.shape as Record<string, z.ZodType>,
  )) {
    shape[key] = loosen(field);
  }
  return shape;
}

// The turn `status` stays strict, as before #38: the page drops a turn with
// a status that it does not know.
const LooseTurnSchema = z.looseObject({
  ...looseShape(TurnSchema),
  status: TurnStatusSchema,
}) as unknown as z.ZodType<ApiTurn>;
const LooseThreadSchema = loose(ThreadSchema);

// The report comes from an untrusted husk, so its fields get the protocol's
// check, and `updatedAt` must be a timestamp. The object itself is loose: an
// extra top-level field does not fail the frame, as in every other frame.
const LooseServicesViewSchema = z.looseObject(ServicesViewSchema.shape);

/**
 * Checks a frame's shape. The `event` of an `agent-event` frame is checked
 * later with `AgentEventSchema`. A frame that fails is skipped.
 */
const FrameSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("agent-event"),
    seq: z.int(),
    event: z.unknown(),
  }),
  z.looseObject({ type: z.literal("turn"), turn: LooseTurnSchema }),
  z.looseObject({ type: z.literal("thread"), thread: LooseThreadSchema }),
  z.looseObject({
    type: z.literal("services"),
    services: LooseServicesViewSchema.nullable(),
  }),
]);

/**
 * A frame, or null for a frame that fails the check. The `event` of an
 * `agent-event` frame is not checked yet.
 */
export function parseFrame(data: unknown): StreamFrame | null {
  if (typeof data !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  const frame = FrameSchema.safeParse(value);
  // Only `event` is not checked here: `applyMessage` checks it.
  return frame.success ? (frame.data as StreamFrame) : null;
}
