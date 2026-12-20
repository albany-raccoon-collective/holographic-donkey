import { z } from "zod";
import type { McpScope } from "./auth/mcp-tokens.ts";
import { HttpError } from "./http.ts";
import { listProjects } from "./routes/projects.ts";
import type { Services } from "./services.ts";

// The MCP tool registry (#511). This module has no HTTP code: `/mcp` (mcp.ts)
// serves these tools for an MCP token, and #370 serves them for husk calls,
// as the running turn's sender. A tool calls the same server code as the
// web API, and throws an `HttpError` with the web API's codes.

/** Who calls a tool: a user, with the scope of the call. */
export interface McpCaller {
  userId: string;
  scope: McpScope;
}

export interface McpTool {
  name: string;
  description: string;
  /** The arguments. A Zod object, so that `tools/list` can show a JSON Schema. */
  input: z.ZodObject;
  /** `read` tools are for every caller; `send` tools only for `send` callers. */
  scope: McpScope;
  /** Returns a JSON object, the tool's structured result. */
  handler: (
    caller: McpCaller,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}

/** Whether a caller of this scope may see and call the tool. */
export const toolAllowed = (tool: McpTool, scope: McpScope) =>
  tool.scope === "read" || scope === "send";

/** The tools of the control plane. #512 and #513 add to this list. */
export function mcpTools(s: Services): McpTool[] {
  return [
    {
      name: "list_projects",
      description:
        "List your projects: each project's ID, GitHub repo, base branch, husk size, and setup template state.",
      input: z.object({}),
      scope: "read",
      handler: async (caller) => ({
        projects: await listProjects(s, caller.userId),
      }),
    },
  ];
}

/** An MCP tool result. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

const result = (
  value: Record<string, unknown>,
  isError?: true,
): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value,
  ...(isError && { isError }),
});

/** The one tool error shape: the web API's error body, with `isError`. */
export const toolError = (error: HttpError): ToolResult =>
  result({ error: { code: error.code, message: error.message } }, true);

/**
 * Runs a tool for a caller. An unknown tool, a tool outside the caller's
 * scope, wrong arguments, and an `HttpError` from the tool all become a
 * tool error. Any other error becomes `internal`, and `onError` gets it.
 */
export async function callTool(
  tools: McpTool[],
  caller: McpCaller,
  name: string,
  args: unknown,
  onError: (error: unknown) => void,
): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return toolError(new HttpError("not-found", "No such tool."));
  if (!toolAllowed(tool, caller.scope)) {
    return toolError(
      new HttpError(
        "forbidden",
        `This tool needs a token with scope ${tool.scope}.`,
      ),
    );
  }
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return toolError(
      new HttpError(
        "invalid-request",
        first
          ? `${first.path.map(String).join(".") || "arguments"}: ${first.message}`
          : "Invalid.",
      ),
    );
  }
  try {
    return result(await tool.handler(caller, parsed.data));
  } catch (error) {
    if (error instanceof HttpError) return toolError(error);
    onError(error);
    return toolError(new HttpError("internal", "Something went wrong."));
  }
}
