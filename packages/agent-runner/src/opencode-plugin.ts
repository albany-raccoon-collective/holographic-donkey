// The opencode plugin of the agent runner (#1066), as the text of an ES
// module. The runner writes it to a new folder of its own user (mode 0755,
// the file 0644), so `husk` can read it but not change it, and names it in
// the `plugin` list of the server's config. opencode loads it in the
// `opencode serve` process.
//
// The runner writes one JSON line to the server's stdin for each turn:
//   {"type":"turn","sessionID":..,"turnId":..,"threadId":..,"token":..,"env":{..}}
// and {"type":"end","sessionID":..} when the turn ended. Only the runner
// holds the write end of that pipe. The plugin keeps the lines in memory:
//
// - `chat.headers` sets `x-api-key` to the turn token of the request's
//   session, or of its parent session for a subagent. The token goes to the
//   model proxy only in that header. A session with no turn keeps the
//   placeholder key of the config, which the proxy refuses.
// - `shell.env` gives each shell command of a session the turn's
//   `HD_TURN_ID`, `HD_THREAD_ID`, and env file entries, and an empty
//   `OPENCODE_SERVER_PASSWORD`.
//
// The plugin never writes a token to a file, a log, or an event.

/** The name of the plugin file in its folder. */
export const OPENCODE_PLUGIN_FILE = "holographic-donkey.js";

/** The most parent sessions that the plugin follows to find a turn. */
export const OPENCODE_PLUGIN_MAX_DEPTH = 16;

export const OPENCODE_PLUGIN_SOURCE = `// Written by the Holographic Donkey agent runner (#1066). Do not edit.
import { createInterface } from "node:readline";

const KEY = Symbol.for("holographic-donkey.opencode-plugin");
const MAX_DEPTH = ${OPENCODE_PLUGIN_MAX_DEPTH};

function shared() {
  let s = globalThis[KEY];
  if (s) return s;
  s = { turns: new Map(), parents: new Map() };
  globalThis[KEY] = s;
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m.sessionID !== "string") return;
    if (m.type === "turn" && typeof m.token === "string") {
      s.turns.set(m.sessionID, {
        token: m.token,
        turnId: String(m.turnId),
        threadId: String(m.threadId),
        env: m.env && typeof m.env === "object" ? m.env : {},
      });
    } else if (m.type === "end") {
      s.turns.delete(m.sessionID);
    }
  });
  return s;
}

async function turnOf(s, client, sessionID) {
  let id = sessionID;
  for (let depth = 0; depth < MAX_DEPTH && typeof id === "string"; depth++) {
    const turn = s.turns.get(id);
    if (turn) return turn;
    let parent = s.parents.get(id);
    if (parent === undefined && client) {
      try {
        const got = await client.session.get({ path: { id } });
        parent = got?.data?.parentID ?? null;
      } catch {
        parent = null;
      }
      s.parents.set(id, parent);
    }
    id = parent ?? undefined;
  }
  return undefined;
}

export const HolographicDonkey = async (input) => {
  const s = shared();
  const client = input?.client;
  return {
    event: async ({ event }) => {
      const info = event?.properties?.info;
      if (event?.type === "session.created" && info && typeof info.id === "string") {
        s.parents.set(info.id, typeof info.parentID === "string" ? info.parentID : null);
      } else if (event?.type === "session.deleted" && info && typeof info.id === "string") {
        s.parents.delete(info.id);
      }
    },
    "chat.headers": async (hook, output) => {
      const turn = await turnOf(s, client, hook.sessionID);
      if (!turn) return;
      for (const name of Object.keys(output.headers)) {
        const lower = name.toLowerCase();
        if (lower === "x-api-key" || lower === "authorization") delete output.headers[name];
      }
      output.headers["x-api-key"] = turn.token;
    },
    "shell.env": async (hook, output) => {
      output.env.OPENCODE_SERVER_PASSWORD = "";
      const turn = hook.sessionID ? await turnOf(s, client, hook.sessionID) : undefined;
      if (!turn) return;
      for (const [name, value] of Object.entries(turn.env)) {
        if (typeof value === "string") output.env[name] = value;
      }
      output.env.HD_TURN_ID = turn.turnId;
      output.env.HD_THREAD_ID = turn.threadId;
    },
  };
};
`;
