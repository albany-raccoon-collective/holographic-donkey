import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Effort,
  HARNESS_CAPABILITIES,
  type HarnessCapabilities,
  type IntegrationName,
  IntegrationNameSchema,
  type ModelChoice,
  type TranscriptEvent,
  type TurnStart,
} from "@holographic-donkey/protocol";
import type {
  HarnessSeed,
  HarnessSeedInput,
  HarnessServer,
  ServerHarness,
  ServerTurn,
  ServerTurnInput,
  ServerTurnSink,
} from "./harness.ts";
import { type OpencodeEvent, OpencodeTurnEvents } from "./opencode-events.ts";
import {
  capMcpJsonNotices,
  mcpJsonSkipNotice,
  readMcpJson,
} from "./opencode-mcp-json.ts";
import {
  OPENCODE_PLUGIN_FILE,
  OPENCODE_PLUGIN_SOURCE,
} from "./opencode-plugin.ts";
import { opencodeSeedDir, opencodeSeedExport } from "./opencode-seed.ts";

// The opencode harness (#1035 Q4 B, #1066): one `opencode serve` for each
// husk, with its HTTP API and its SSE event stream. See the README,
// "opencode".

/** The opencode version that the husk installs (`husk/build-base.sh`). */
export const OPENCODE_VERSION = "1.19.6";

/** The provider of every model: the model proxy speaks the Anthropic API. */
export const OPENCODE_PROVIDER = "anthropic";

/** The full opencode model ID of each HD model alias (#1035 row 12). */
export const OPENCODE_MODELS: Readonly<Record<ModelChoice, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

/** The model of a turn with no model. */
export const OPENCODE_DEFAULT_MODEL: ModelChoice = "sonnet";

/**
 * The opencode variant of each effort (#1035 row 13). opencode 1.19.6 has
 * only the Anthropic variants `high` and `max`. A lower effort gets no
 * variant, which is opencode's default.
 */
export const OPENCODE_VARIANTS: Readonly<Partial<Record<Effort, string>>> = {
  high: "high",
  xhigh: "max",
  max: "max",
};

export const OPENCODE_CAPABILITIES: HarnessCapabilities =
  HARNESS_CAPABILITIES.opencode;

/**
 * The `apiKey` of the config. It is not a credential: the plugin puts the
 * turn token in its place, and the model proxy refuses this value.
 */
export const OPENCODE_PLACEHOLDER_KEY = "hd-no-turn-token";

/** The user of the server's Basic auth (opencode's default user). */
const SERVER_USER = "opencode";

/**
 * The agent of the handoff turn (#1091, #1187). Its permission denies every
 * tool with the pattern `*`, so opencode 1.19.6 removes each tool from the
 * model request when it makes the request (`Permission.disabled()` in
 * `session/llm/request.ts`): the built-in tools, the MCP tools, also those
 * of a server that `POST /mcp` adds later, and the MCP resource tools. The
 * request then has no `tools`. The session's permission comes after the
 * agent's, but the runner puts only `false` entries into it
 * (`opencodeToolsOff()`), so it cannot give a tool back.
 */
export const OPENCODE_HANDOFF_AGENT = "hd-handoff";

/** The tools that never run in HD: `question` waits for an answer that no one gives. */
const OFF_TOOLS = ["question"];

/** The catalog file that `husk/build-base.sh` writes (#1065). */
export const OPENCODE_MODELS_PATH =
  "/usr/share/holographic-donkey/opencode-models.json";

/** Environment names that could change the config or give opencode a credential. */
export const OPENCODE_UNSET_ENV = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_PERMISSION",
  "OPENCODE_API_KEY",
  "OPENCODE_AUTH_CONTENT",
  "OPENCODE_CONSOLE_TOKEN",
  "OPENCODE_SERVER_USERNAME",
  "OPENCODE_PURE",
  "OPENCODE_TEST_MANAGED_CONFIG_DIR",
];

export interface OpencodeHarnessOptions {
  /** The opencode executable. */
  opencodePath: string;
  /** The working directory of each session, such as `/workspace/repo`. */
  cwd: string;
  /** The model proxy URL, as for Claude Code's `ANTHROPIC_BASE_URL`. */
  anthropicBaseUrl: string;
  /** The `hd-mcp` command. Default `/usr/local/bin/hd-mcp`. */
  hdMcp?: string;
  /** The catalog for `OPENCODE_MODELS_PATH`. Default `OPENCODE_MODELS_PATH`. */
  modelsPath?: string;
  /** Where the runner makes the plugin's folder. Default: the runner's tmpdir. */
  pluginParentDir?: string;
  /** More environment values for the server. Only for tests. */
  env?: Record<string, string>;
  /** How long a request to the server can take. Default 30 s. */
  requestTimeoutMs?: number;
}

/** The inline config of the server (`OPENCODE_CONFIG_CONTENT`). */
export function opencodeConfig(options: {
  anthropicBaseUrl: string;
  hdMcp: string;
  pluginUrl: string;
}): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    // Every tool runs without a prompt, as Claude Code's bypassPermissions.
    permission: "allow",
    enabled_providers: [OPENCODE_PROVIDER],
    model: `${OPENCODE_PROVIDER}/${OPENCODE_MODELS[OPENCODE_DEFAULT_MODEL]}`,
    small_model: `${OPENCODE_PROVIDER}/${OPENCODE_MODELS.haiku}`,
    provider: {
      [OPENCODE_PROVIDER]: {
        options: {
          // The Anthropic SDK of opencode adds `/messages` to this.
          baseURL: `${options.anthropicBaseUrl.replace(/\/+$/, "")}/v1`,
          apiKey: OPENCODE_PLACEHOLDER_KEY,
        },
      },
    },
    // The HD tools. The integrations are added for the turns that have them.
    mcp: { hd: { type: "local", command: [options.hdMcp], enabled: true } },
    plugin: [options.pluginUrl],
    // The managed config of the husk (#1065) says the same. Here too, so no
    // title request goes to the proxy with another config (#1035 Q8).
    agent: {
      title: { disable: true },
      [OPENCODE_HANDOFF_AGENT]: {
        description: "The HD handoff summary. It has no tools.",
        // Not a subagent, so no `task` call can pick it, and hidden.
        mode: "primary",
        hidden: true,
        permission: { "*": "deny" },
      },
    },
    autoupdate: false,
    share: "disabled",
  };
}

/** The opencode model ID of a turn. */
export function opencodeModel(model: ModelChoice | null): string {
  return OPENCODE_MODELS[model ?? OPENCODE_DEFAULT_MODEL];
}

/** The `tools` map of a prompt: the tools that the turn may not use. */
export function opencodeToolsOff(
  integrations: readonly IntegrationName[] | undefined,
): Record<string, boolean> {
  const tools: Record<string, boolean> = {};
  for (const name of OFF_TOOLS) tools[name] = false;
  const on = new Set(integrations ?? []);
  for (const name of IntegrationNameSchema.options) {
    if (!on.has(name)) tools[`${name}_*`] = false;
  }
  return tools;
}

/** The connection to one server: its event stream and its MCP servers. */
interface Connection {
  /** The turns on the server, by the ID of the root session. */
  turns: Map<string, OpencodeTurn>;
  /** The MCP servers that the server has. */
  mcp: Set<string>;
  /** Aborts the event stream. */
  stream: AbortController;
}

interface OpencodeTurn {
  events: OpencodeTurnEvents;
  /** Gets each event of the turn's sessions. */
  onEvent(event: OpencodeEvent): void;
}

export function opencodeHarness(
  options: OpencodeHarnessOptions,
): ServerHarness {
  const hdMcp = options.hdMcp ?? "/usr/local/bin/hd-mcp";
  const connections = new WeakMap<HarnessServer, Connection>();
  const timeoutMs = options.requestTimeoutMs ?? 30_000;
  const directory = `directory=${encodeURIComponent(options.cwd)}`;

  const request = async (
    server: HarnessServer,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> => {
    const separator = path.includes("?") ? "&" : "?";
    return fetch(`${server.url}${path}${separator}${directory}`, {
      method,
      headers: {
        authorization: server.authorization,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  /** Reads the event stream, and gives each event to the turn of its session. */
  const readEvents = async (
    server: HarnessServer,
    connection: Connection,
    ready: (ok: boolean) => void,
  ): Promise<void> => {
    let response: Response;
    try {
      response = await fetch(`${server.url}/event?${directory}`, {
        headers: {
          authorization: server.authorization,
          accept: "text/event-stream",
        },
        redirect: "error",
        signal: connection.stream.signal,
      });
    } catch {
      ready(false);
      return;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      ready(false);
      return;
    }
    const decoder = new TextDecoder();
    let buffer = "";
    let data: string[] = [];
    let connected = false;
    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line.startsWith("data:")) {
            data.push(line.slice(5).replace(/^ /, ""));
            continue;
          }
          if (line !== "" || data.length === 0) continue;
          const text = data.join("\n");
          data = [];
          let event: OpencodeEvent;
          try {
            event = JSON.parse(text) as OpencodeEvent;
          } catch {
            continue;
          }
          if (typeof event?.type !== "string") continue;
          if (!connected && event.type === "server.connected") {
            connected = true;
            ready(true);
          }
          for (const turn of [...connection.turns.values()]) {
            if (turn.events.owns(event)) turn.onEvent(event);
          }
        }
      }
    } catch {
      // The stream ended, as below.
    }
    ready(false);
    if (!connection.stream.signal.aborted) {
      server.fail("the opencode event stream ended");
    }
  };

  return {
    kind: "server",
    id: "opencode",
    version: OPENCODE_VERSION,
    name: "opencode",
    capabilities: OPENCODE_CAPABILITIES,
    serverPlan({ port }) {
      // A new folder of the runner's user, so `husk` can read the plugin
      // but not change it.
      const dir = mkdtempSync(
        join(options.pluginParentDir ?? tmpdir(), "hd-opencode-"),
      );
      chmodSync(dir, 0o755);
      const pluginPath = join(dir, OPENCODE_PLUGIN_FILE);
      writeFileSync(pluginPath, OPENCODE_PLUGIN_SOURCE, { mode: 0o644 });
      const password = randomBytes(32).toString("base64url");
      const url = `http://127.0.0.1:${port}`;
      return {
        command: options.opencodePath,
        args: ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
        env: {
          ...(options.env ?? {}),
          OPENCODE_CONFIG_CONTENT: JSON.stringify(
            opencodeConfig({
              anthropicBaseUrl: options.anthropicBaseUrl,
              hdMcp,
              pluginUrl: `file://${pluginPath}`,
            }),
          ),
          // The server's Basic auth. It is not a user's credential: it
          // keeps other users of the husk, such as the runner's, out.
          OPENCODE_SERVER_PASSWORD: password,
          // No outside traffic (#1035 row 16, #1065).
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
          OPENCODE_MODELS_PATH: options.modelsPath ?? OPENCODE_MODELS_PATH,
        },
        unsetEnv: OPENCODE_UNSET_ENV,
        url,
        authorization: `Basic ${Buffer.from(`${SERVER_USER}:${password}`).toString("base64")}`,
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
    async connect(server, signal) {
      const connection: Connection = {
        turns: new Map(),
        mcp: new Set(["hd"]),
        stream: new AbortController(),
      };
      // opencode prints its URL before it listens, so the runner retries.
      for (;;) {
        if (signal.aborted) return false;
        try {
          const health = await request(server, "GET", "/global/health");
          const body = (await health.json().catch(() => ({}))) as {
            healthy?: unknown;
          };
          if (health.ok && body.healthy === true) break;
        } catch {
          // Not listening yet.
        }
        await Bun.sleep(100);
      }
      const ready = await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          resolve(ok);
        };
        const onAbort = () => finish(false);
        signal.addEventListener("abort", onAbort);
        void readEvents(server, connection, finish);
      });
      if (!ready) {
        connection.stream.abort();
        return false;
      }
      connections.set(server, connection);
      return true;
    },
    disconnect(server) {
      const connection = connections.get(server);
      connections.delete(server);
      connection?.stream.abort();
      connection?.turns.clear();
    },
    runTurn(server, input, sink) {
      const connection = connections.get(server);
      let settled = false;
      let sessionId: string | undefined;
      let aborted = false;
      const control: ServerTurn = {
        abort() {
          aborted = true;
          if (sessionId === undefined) {
            settled = true;
            return;
          }
          request(
            server,
            "POST",
            `/session/${encodeURIComponent(sessionId)}/abort`,
          )
            .then((r) => r.body?.cancel())
            .catch(() => sink.log("the opencode abort request failed"));
        },
        get settled() {
          return settled;
        },
      };
      const finish = () => {
        settled = true;
        if (sessionId !== undefined) {
          connection?.turns.delete(sessionId);
          // The plugin forgets the token of the turn.
          server.control({ type: "end", sessionID: sessionId });
        }
      };
      if (!connection) {
        settled = true;
        sink.end({
          status: "failed",
          reason: "The agent runner has no connection to opencode.",
        });
        return control;
      }
      void (async () => {
        const { start } = input;
        const fail = (reason: string) => {
          finish();
          sink.end({ status: "failed", reason });
        };
        if (input.noTools && !start.resumeSessionId) {
          fail("The handoff turn has no session to resume.");
          return;
        }
        let session: string;
        try {
          session = await openSession(server, start);
        } catch (error) {
          fail((error as Error).message);
          return;
        }
        sessionId = session;
        if (aborted) {
          finish();
          return;
        }
        const events = new OpencodeTurnEvents(session, connection.mcp);
        connection.turns.set(session, {
          events,
          onEvent(event) {
            const out = events.translate(event);
            if (out.length > 0) sink.events(out);
            if (events.ended) {
              if (events.dropped > 0) {
                sink.log(
                  `opencode: ${events.dropped} subagent events had no task call`,
                );
              }
              finish();
              sink.end(events.outcome());
            }
          },
        });
        // The token and the env file entries go only into the pipe.
        server.control({
          type: "turn",
          sessionID: session,
          turnId: start.turnId,
          threadId: start.threadId,
          token: input.token,
          env: Object.fromEntries(input.env.map((e) => [e.name, e.value])),
        });
        const model = opencodeModel(start.model);
        const first: TranscriptEvent[] = [
          {
            kind: "session",
            parentCallId: null,
            harness: "opencode",
            harnessVersion: OPENCODE_VERSION,
            sessionId: session,
            model: `${OPENCODE_PROVIDER}/${model}`,
          },
        ];
        sink.events(first);
        const variant = start.effort
          ? OPENCODE_VARIANTS[start.effort]
          : undefined;
        if (input.noTools) {
          // The handoff turn adds no MCP server, and its agent has no
          // tools. No `tools` map: opencode would keep it as the session's
          // permission for the next turns.
          try {
            events.prompted();
            const prompted = await request(
              server,
              "POST",
              `/session/${encodeURIComponent(session)}/prompt_async`,
              {
                model: { providerID: OPENCODE_PROVIDER, modelID: model },
                ...(variant ? { variant } : {}),
                agent: OPENCODE_HANDOFF_AGENT,
                parts: [{ type: "text", text: start.text }],
              },
            );
            await prompted.body?.cancel();
            if (!prompted.ok) {
              throw new Error(
                `opencode did not take the prompt (HTTP ${prompted.status}).`,
              );
            }
          } catch (error) {
            fail(
              error instanceof Error && error.name === "Error"
                ? error.message
                : `The agent runner could not reach opencode (${(error as Error).name}).`,
            );
          }
          return;
        }
        // The notices of `.mcp.json` go only into the first turn of a session.
        const notices: string[] = [];
        try {
          for (const name of start.integrations ?? []) {
            if (connection.mcp.has(name)) continue;
            const added = await request(server, "POST", "/mcp", {
              name,
              config: {
                type: "local",
                command: [hdMcp, "--server", name],
                enabled: true,
              },
            });
            await added.body?.cancel();
            if (!added.ok) {
              throw new Error(
                `opencode did not add the ${name} MCP server (HTTP ${added.status}).`,
              );
            }
            connection.mcp.add(name);
          }
          // The repo's servers (#1156), with `${VAR}` from the server's
          // environment and the env file. The values go only into the body.
          const expand: Record<string, string> = {
            ...server.env,
            ...Object.fromEntries(input.env.map((e) => [e.name, e.value])),
          };
          delete expand.OPENCODE_SERVER_PASSWORD;
          const repo = readMcpJson(options.cwd, expand);
          notices.push(...repo.notices);
          for (const { name, config } of repo.servers) {
            if (aborted) break;
            // A changed entry takes effect at the next start of the server.
            if (connection.mcp.has(name)) continue;
            let status: string;
            try {
              const added = await request(server, "POST", "/mcp", {
                name,
                config,
              });
              await added.body?.cancel();
              if (added.ok) {
                connection.mcp.add(name);
                continue;
              }
              status = `HTTP ${added.status}`;
            } catch (error) {
              status = (error as Error).name;
            }
            sink.log(`opencode: .mcp.json server not added (${status})`);
            notices.push(
              mcpJsonSkipNotice(name, `opencode did not add it (${status})`),
            );
          }
          if (!start.resumeSessionId && notices.length > 0) {
            sink.events(
              capMcpJsonNotices(notices).map((text) => ({
                kind: "notice",
                parentCallId: null,
                text,
              })),
            );
          }
          if (aborted) {
            finish();
            return;
          }
          events.prompted();
          const prompted = await request(
            server,
            "POST",
            `/session/${encodeURIComponent(session)}/prompt_async`,
            {
              model: { providerID: OPENCODE_PROVIDER, modelID: model },
              ...(variant ? { variant } : {}),
              tools: opencodeToolsOff(start.integrations),
              parts: [{ type: "text", text: start.text }],
            },
          );
          await prompted.body?.cancel();
          if (!prompted.ok) {
            throw new Error(
              `opencode did not take the prompt (HTTP ${prompted.status}).`,
            );
          }
        } catch (error) {
          fail(
            error instanceof Error && error.name === "Error"
              ? error.message
              : `The agent runner could not reach opencode (${(error as Error).name}).`,
          );
        }
      })();
      return control;

      async function openSession(
        server: HarnessServer,
        start: TurnStart,
      ): Promise<string> {
        if (start.resumeSessionId) {
          const got = await request(
            server,
            "GET",
            `/session/${encodeURIComponent(start.resumeSessionId)}`,
          );
          await got.body?.cancel();
          if (got.status === 404) {
            throw new Error(
              "opencode has no session to resume for this thread.",
            );
          }
          if (!got.ok)
            throw new Error(
              `opencode did not answer for the session (HTTP ${got.status}).`,
            );
          return start.resumeSessionId;
        }
        const made = await request(server, "POST", "/session", {});
        const body = (await made.json().catch(() => ({}))) as { id?: unknown };
        if (
          !made.ok ||
          typeof body.id !== "string" ||
          body.id.length === 0 ||
          body.id.length > 200
        ) {
          throw new Error(
            `opencode did not make a session (HTTP ${made.status}).`,
          );
        }
        return body.id;
      }
    },
    seed: (input) => opencodeSeed(input, options),
    sessionPaths(home) {
      // The data folder of opencode 1.19.6, which the `opencode` backup part keeps (#1065).
      return [join(home, ".local", "share", "opencode")];
    },
  };
}

/**
 * The inline config of `opencode import` (#1089): no MCP server and no
 * plugin, so the import starts no tool and gets no turn token. Its provider
 * has the placeholder key, and an import sends no model request.
 */
export function opencodeImportConfig(options: {
  anthropicBaseUrl: string;
}): Record<string, unknown> {
  const config = opencodeConfig({ ...options, hdMcp: "", pluginUrl: "" });
  return { ...config, mcp: {}, plugin: [] };
}

/**
 * Runs as the harness's user: imports the export file $3 with opencode $2
 * in the folder $1, then removes the file, also when the import failed.
 */
const OPENCODE_IMPORT_SCRIPT =
  'cd -- "$1" || exit 1; "$2" import "$3" </dev/null; s=$?; rm -f -- "$3"; exit "$s"';

/**
 * The seed of the opencode harness (#1089): the export JSON of the
 * transcript (`opencodeSeedExport()`), as a new file under the harness's
 * HOME, and `opencode import` of it, which writes the session into
 * opencode's database. A running server reads the new session from the
 * database, so the runner need not stop it.
 */
export function opencodeSeed(
  input: HarnessSeedInput,
  options: OpencodeHarnessOptions,
): HarnessSeed {
  if (!input.home) throw new Error("the harness has no HOME");
  const seeded = opencodeSeedExport(input.events, {
    fromHarness: input.fromHarness,
    cwd: options.cwd,
    version: OPENCODE_VERSION,
    providerId: OPENCODE_PROVIDER,
    modelId: opencodeModel(null),
  });
  const path = join(opencodeSeedDir(input.home), `${seeded.sessionId}.json`);
  return {
    sessionId: seeded.sessionId,
    files: [{ path, content: seeded.json }],
    run: {
      command: "sh",
      args: [
        "-c",
        OPENCODE_IMPORT_SCRIPT,
        "sh",
        options.cwd,
        options.opencodePath,
        path,
      ],
      env: {
        ...(options.env ?? {}),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(
          opencodeImportConfig({ anthropicBaseUrl: options.anthropicBaseUrl }),
        ),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
        OPENCODE_MODELS_PATH: options.modelsPath ?? OPENCODE_MODELS_PATH,
      },
      unsetEnv: [...OPENCODE_UNSET_ENV, "OPENCODE_SERVER_PASSWORD"],
    },
  };
}

export type { ServerTurnInput, ServerTurnSink };
