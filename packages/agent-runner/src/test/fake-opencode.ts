#!/usr/bin/env bun
// A stand-in for `opencode serve` 1.19.6 in the runner's tests (#1066). It
// serves the part of the HTTP API that the opencode harness uses, with Basic
// auth and the SSE event stream, and loads the runner's real plugin from the
// `plugin` list of OPENCODE_CONFIG_CONTENT. The plugin reads the runner's
// control lines on stdin, as in opencode.
//
// For each prompt it calls the plugin's `chat.headers` hook and sends one
// request with those headers to `<baseURL>/messages`, and calls `shell.env`.
// The prompt text picks the events: "tool" runs a bash tool, "task" runs a
// subagent, "error" ends with an API error, "hang" stays busy until an
// abort, "stubborn" also ignores the abort, "crash" exits during the turn,
// and "dropstream" ends the event stream. "mcp" calls the tool `probe` of
// each MCP server (the config's and those that `POST /mcp` added) as
// opencode 1.19.6 does: `tool.execute.before`, then one `tools/call` with
// the same `args` object to a new process of the server's command, and the
// tool `bash`, whose args go only to the log. With "task", the subagent
// does the same. Each start, request, and hook result goes as one JSON line
// to $FAKE_OPENCODE_LOG.
//
// A prompt with an `agent` uses that agent of the config. If its permission
// is `{"*": "deny"}`, as the handoff agent's (#1187), the model request has
// `tools: []` and the prompt runs no tool, no subagent, and no MCP call,
// as opencode 1.19.6 removes every tool then. Else the model request lists
// the tools. For such an agent, $FAKE_OPENCODE_HANDOFF picks the events in
// place of the prompt text ("hang", "error", "crash", or "silent": no text).
import { appendFileSync } from "node:fs";

const log = (entry: unknown) =>
  appendFileSync(
    process.env.FAKE_OPENCODE_LOG as string,
    `${JSON.stringify(entry)}\n`,
  );

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");
const password = process.env.OPENCODE_SERVER_PASSWORD ?? "";
log({
  type: "start",
  pid: process.pid,
  args,
  envNames: Object.keys(process.env),
  vars: process.env,
  config,
});

const baseURL: string = config.provider.anthropic.options.baseURL;
const placeholder: string = config.provider.anthropic.options.apiKey;
const sessions = new Map<string, { parentID?: string }>();
// The command of each local MCP server.
const mcpServers = new Map<string, string[]>(
  Object.entries(
    (config.mcp ?? {}) as Record<string, { command: string[] }>,
  ).map(([name, server]) => [name, server.command]),
);

type Hooks = Record<string, (input: unknown, output: unknown) => Promise<void>>;
const plugins: Hooks[] = [];
for (const url of config.plugin as string[]) {
  const module = (await import(url)) as Record<string, unknown>;
  for (const value of Object.values(module)) {
    if (typeof value !== "function") continue;
    const client = {
      session: {
        get: async ({ path }: { path: { id: string } }) => ({
          data: sessions.has(path.id)
            ? { id: path.id, ...sessions.get(path.id) }
            : undefined,
        }),
      },
    };
    plugins.push(
      await (value as (input: unknown) => Promise<Hooks>)({ client }),
    );
  }
}

async function hook(name: string, input: unknown, output: unknown) {
  for (const p of plugins) await p[name]?.(input, output);
}

const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
let eventId = 0;
async function emit(type: string, properties: Record<string, unknown>) {
  const event = { id: `evt_${++eventId}`, type, properties };
  await hook("event", { event }, undefined);
  const bytes = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  for (const stream of streams) stream.enqueue(bytes);
}

let counter = 0;
const id = (prefix: string) =>
  `${prefix}_fake${String(++counter).padStart(4, "0")}`;
const aborts = new Map<string, () => void>();

async function newSession(parentID?: string): Promise<string> {
  const sid = id("ses");
  sessions.set(sid, parentID ? { parentID } : {});
  await emit("session.created", {
    sessionID: sid,
    info: { id: sid, ...(parentID ? { parentID } : {}) },
  });
  return sid;
}

/** True when the agent's permission denies every tool. */
function noTools(agent: string | undefined): boolean {
  if (!agent) return false;
  const permission = config.agent?.[agent]?.permission;
  return permission?.["*"] === "deny" && Object.keys(permission).length === 1;
}

async function modelCall(sessionID: string, agent?: string) {
  const output = {
    headers: { "x-api-key": placeholder } as Record<string, string>,
  };
  await hook("chat.headers", { sessionID, agent: agent ?? "build" }, output);
  const tools = noTools(agent)
    ? []
    : ["bash", "read", ...[...mcpServers.keys()].map((n) => `${n}_probe`)];
  const response = await fetch(`${baseURL}/messages`, {
    method: "POST",
    headers: output.headers,
    body: JSON.stringify({ sessionID, agent: agent ?? null, tools }),
  });
  await response.body?.cancel();
}

async function shellEnv(sessionID: string) {
  const output = { env: {} as Record<string, string> };
  await hook(
    "shell.env",
    { cwd: process.cwd(), sessionID, callID: "c" },
    output,
  );
  log({ type: "shell.env", sessionID, env: output.env });
}

async function mcpCalls(sessionID: string) {
  for (const [server, command] of mcpServers) {
    const tool = `${server}_probe`;
    const args: Record<string, unknown> = { session: sessionID };
    await hook(
      "tool.execute.before",
      { tool, sessionID, callID: id("call") },
      { args },
    );
    const proc = Bun.spawn(command, {
      stdin: new TextEncoder().encode(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "probe", arguments: args } })}\n`,
      ),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    log({ type: "mcp.call", sessionID, tool, stdout, stderr });
  }
  const args: Record<string, unknown> = { command: "true" };
  await hook(
    "tool.execute.before",
    { tool: "bash", sessionID, callID: id("call") },
    { args },
  );
  log({ type: "tool.args", sessionID, tool: "bash", toolArgs: args });
}

async function assistantText(sessionID: string, text: string) {
  const mid = id("msg");
  await emit("message.updated", {
    sessionID,
    info: { id: mid, sessionID, role: "assistant" },
  });
  const rid = id("prt");
  await emit("message.part.updated", {
    sessionID,
    part: {
      id: rid,
      messageID: mid,
      sessionID,
      type: "reasoning",
      text: "",
      time: { start: 1 },
    },
  });
  await emit("message.part.delta", {
    sessionID,
    messageID: mid,
    partID: rid,
    field: "text",
    delta: "thinking",
  });
  await emit("message.part.updated", {
    sessionID,
    part: {
      id: rid,
      messageID: mid,
      sessionID,
      type: "reasoning",
      text: "thinking",
      time: { start: 1, end: 2 },
    },
  });
  const tid = id("prt");
  await emit("message.part.updated", {
    sessionID,
    part: {
      id: tid,
      messageID: mid,
      sessionID,
      type: "text",
      text: "",
      time: { start: 1 },
    },
  });
  await emit("message.part.delta", {
    sessionID,
    messageID: mid,
    partID: tid,
    field: "text",
    delta: text.slice(0, 3),
  });
  await emit("message.part.delta", {
    sessionID,
    messageID: mid,
    partID: tid,
    field: "text",
    delta: text.slice(3),
  });
  await emit("message.part.updated", {
    sessionID,
    part: {
      id: tid,
      messageID: mid,
      sessionID,
      type: "text",
      text,
      time: { start: 1, end: 2 },
    },
  });
  await emit("message.part.updated", {
    sessionID,
    part: {
      id: id("prt"),
      messageID: mid,
      sessionID,
      type: "step-finish",
      reason: "stop",
      tokens: {
        input: 3,
        output: 5,
        reasoning: 0,
        cache: { read: 7, write: 0 },
      },
    },
  });
  return mid;
}

async function tool(
  sessionID: string,
  mid: string,
  name: string,
  input: unknown,
  output: string,
  metadata = {},
) {
  const pid = id("prt");
  const callID = id("call");
  const base = {
    id: pid,
    messageID: mid,
    sessionID,
    type: "tool",
    tool: name,
    callID,
  };
  await emit("message.part.updated", {
    sessionID,
    part: { ...base, state: { status: "pending", input: {} } },
  });
  await emit("message.part.updated", {
    sessionID,
    part: { ...base, state: { status: "running", input, metadata } },
  });
  return async () =>
    emit("message.part.updated", {
      sessionID,
      part: {
        ...base,
        state: { status: "completed", input, output, metadata },
      },
    });
}

async function runPrompt(sessionID: string, prompt: string, agent?: string) {
  const handoff = noTools(agent);
  // No tool can run, so only the events of the handoff mode.
  const text = handoff ? (process.env.FAKE_OPENCODE_HANDOFF ?? "") : prompt;
  const uid = id("msg");
  await emit("message.updated", {
    sessionID,
    info: { id: uid, sessionID, role: "user" },
  });
  await emit("message.part.updated", {
    sessionID,
    part: {
      id: id("prt"),
      messageID: uid,
      sessionID,
      type: "text",
      text: prompt,
    },
  });
  await emit("session.status", { sessionID, status: { type: "busy" } });
  await modelCall(sessionID, agent);
  await shellEnv(sessionID);
  if (text.includes("mcp")) await mcpCalls(sessionID);
  if (text.includes("crash")) process.exit(3);
  if (text.includes("dropstream")) {
    for (const stream of streams) stream.close();
    streams.clear();
    return;
  }
  if (text.includes("hang") || text.includes("stubborn")) {
    await new Promise<void>((resolve) => {
      if (!text.includes("stubborn")) aborts.set(sessionID, resolve);
    });
    await emit("session.error", {
      sessionID,
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
    });
    await emit("session.status", { sessionID, status: { type: "idle" } });
    return;
  }
  if (text.includes("error")) {
    await emit("session.error", {
      sessionID,
      error: {
        name: "APIError",
        data: {
          message: "boom",
          statusCode: 401,
          responseHeaders: { "x-secret": "header-not-in-events" },
          responseBody: JSON.stringify({
            type: "error",
            error: { type: "authentication_error" },
          }),
        },
      },
    });
    await emit("session.status", { sessionID, status: { type: "idle" } });
    return;
  }
  if (text.includes("silent")) {
    await emit("session.status", { sessionID, status: { type: "idle" } });
    await emit("session.idle", { sessionID });
    return;
  }
  const mid = await assistantText(sessionID, "first");
  if (text.includes("tool")) {
    const done = await tool(
      sessionID,
      mid,
      "bash",
      { command: "echo hi" },
      "hi\n",
    );
    await done();
  }
  if (text.includes("task")) {
    const task = await tool(
      sessionID,
      mid,
      "task",
      { prompt: "sub" },
      "sub done",
    );
    const child = await newSession(sessionID);
    await emit("session.status", {
      sessionID: child,
      status: { type: "busy" },
    });
    await modelCall(child);
    if (text.includes("mcp")) await mcpCalls(child);
    await assistantText(child, "child text");
    await emit("session.status", {
      sessionID: child,
      status: { type: "idle" },
    });
    await task();
  }
  await assistantText(sessionID, "FAKE-OK");
  await emit("session.status", { sessionID, status: { type: "idle" } });
  await emit("session.idle", { sessionID });
}

Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (
      req.headers.get("authorization") !==
      `Basic ${btoa(`opencode:${password}`)}`
    ) {
      return new Response("unauthorized", { status: 401 });
    }
    const body =
      req.method === "POST"
        ? await req.json().catch(() => undefined)
        : undefined;
    log({
      type: "request",
      method: req.method,
      path: url.pathname,
      query: url.search,
      body,
    });
    const path = url.pathname;
    if (path === "/global/health")
      return Response.json({ healthy: true, version: "1.19.6" });
    if (path === "/event") {
      let own: ReadableStreamDefaultController<Uint8Array>;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            own = controller;
            streams.add(controller);
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`,
              ),
            );
          },
          cancel() {
            streams.delete(own);
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (path === "/mcp" && req.method === "POST") {
      const added = body as {
        name: string;
        config: { type: string; command?: string[] };
      };
      // Test only: a server whose name starts with "fails" is refused.
      if (added.name.startsWith("fails")) {
        return Response.json({ error: "refused" }, { status: 500 });
      }
      if (added.config.type === "local" && added.config.command) {
        mcpServers.set(added.name, added.config.command);
      }
      return Response.json({});
    }
    // Test only: the headers that the plugin gives a model request of a session now.
    if (path === "/test/chat-headers") {
      const output = {
        headers: { "x-api-key": placeholder } as Record<string, string>,
      };
      await hook(
        "chat.headers",
        { sessionID: url.searchParams.get("session") },
        output,
      );
      return Response.json(output.headers);
    }
    // Test only: the args that `tool.execute.before` gives a call of a tool
    // of a session now, when the model gave `_hdTurnId: "from-model"`.
    if (path === "/test/tool-args") {
      const output = { args: { q: 1, _hdTurnId: "from-model" } };
      await hook(
        "tool.execute.before",
        {
          tool: url.searchParams.get("tool"),
          sessionID: url.searchParams.get("session"),
          callID: id("call"),
        },
        output,
      );
      return Response.json(output.args);
    }
    if (path === "/session" && req.method === "POST") {
      const sid = await newSession();
      return Response.json({ id: sid });
    }
    const match = path.match(/^\/session\/([^/]+)(\/.*)?$/);
    if (match) {
      const sid = decodeURIComponent(match[1] as string);
      if (!sessions.has(sid))
        return Response.json({ name: "NotFoundError" }, { status: 404 });
      if (!match[2]) return Response.json({ id: sid });
      if (match[2] === "/prompt_async") {
        const prompt = body as { parts: { text: string }[]; agent?: string };
        const text = prompt.parts[0]?.text ?? "";
        setTimeout(() => void runPrompt(sid, text, prompt.agent), 10);
        return new Response(null, { status: 204 });
      }
      if (match[2] === "/abort") {
        aborts.get(sid)?.();
        aborts.delete(sid);
        return Response.json(true);
      }
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`opencode server listening on http://127.0.0.1:${port}`);
