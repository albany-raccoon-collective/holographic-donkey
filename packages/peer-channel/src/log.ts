import { HdToolError } from "./hd.ts";

/**
 * A log of JSON lines on stderr. stdout carries the MCP messages, so the
 * log never writes there. Callers never give it the token or a message
 * text: only IDs, error codes, and counts.
 */
export interface Log {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
}

export function stderrLog(
  write = (line: string) => process.stderr.write(line),
): Log {
  const out =
    (level: string) => (msg: string, fields?: Record<string, unknown>) =>
      write(`${JSON.stringify({ level, msg, ...fields })}\n`);
  return { info: out("info"), warn: out("warn") };
}

/** The longest error message in the log, so that a long reason stays short. */
const MAX_MESSAGE = 200;

/**
 * The parts of an error that the log may show: the HD error code, or the
 * class, the SDK code, and the HTTP status, and a short message. An HD tool
 * error message is HD's own text, never a message text.
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof HdToolError) {
    return { code: error.code, message: error.message.slice(0, MAX_MESSAGE) };
  }
  if (error instanceof Error) {
    const e = error as Error & { code?: unknown; data?: { status?: unknown } };
    return {
      name: e.name,
      ...((typeof e.code === "string" || typeof e.code === "number") && {
        code: e.code,
      }),
      ...(typeof e.data?.status === "number" && { status: e.data.status }),
      message: e.message.slice(0, MAX_MESSAGE),
    };
  }
  return { name: typeof error };
}
