import { z } from "zod";

// JSON-RPC 2.0 messages (https://www.jsonrpc.org/specification), as MCP
// sends them. A husk's MCP calls travel through the relay's `POST /mcp` and
// the host protocol's `husk.mcp` and `husk.mcp.result` unchanged. The schemas
// check only the JSON-RPC frame. `params`, `result`, and an error's `data`
// keep every field, also fields that the schemas do not know. A batch (a JSON
// array) is not accepted.

/** A request ID: a string or an integer. MCP does not allow null. */
export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

/** `params` and `result` are JSON objects in MCP. Each field is kept. */
const JsonObjectSchema = z.record(z.string(), z.unknown());

/** A call that expects an answer with the same `id`. */
export const JsonRpcRequestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: JsonObjectSchema.optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

/** A message with no `id`. It gets no answer. */
export const JsonRpcNotificationSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string().min(1),
  params: JsonObjectSchema.optional(),
});
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

/** A request or a notification. */
export const JsonRpcCallSchema = z.union([
  JsonRpcRequestSchema,
  JsonRpcNotificationSchema,
]);
export type JsonRpcCall = z.infer<typeof JsonRpcCallSchema>;

export const JsonRpcErrorObjectSchema = z.strictObject({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

/**
 * The answer to a request, with the request's `id`. A tool error is a
 * `result` with `isError: true` in MCP, not a JSON-RPC `error`.
 */
export const JsonRpcResponseSchema = z.union([
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema,
    result: JsonObjectSchema,
  }),
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema,
    error: JsonRpcErrorObjectSchema,
  }),
]);
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;
