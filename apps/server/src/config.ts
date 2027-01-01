import { getDomain } from "tldts";

export interface GithubAppConfig {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  /** Defaults to https://api.github.com and https://github.com. */
  apiUrl?: string;
  webUrl?: string;
}

export interface Config {
  /** The web UI and browser API origin, such as `https://hd.example.lan`. */
  webOrigin: string;
  /**
   * Portal names end in this domain. `local` is mDNS mode: each portal is
   * `<thread id>-p<port>.local`. Any other value is DNS mode, such as
   * `husks.example-portals.lan`, with a wildcard DNS record.
   */
  portalDomain: string;
  /** Where the web UI and browser API listen. */
  webListen: { hostname: string; port: number };
  /** Where host agents and the model proxy listen. Husks reach only this one. */
  huskListen: { hostname: string; port: number };
  /** Where Caddy sends portal requests. */
  portalListen: { hostname: string; port: number };
  /** `/tls-ask` and `/portal-names`, for Caddy and the machine's mDNS service. */
  internalListen: { hostname: string; port: number };
  /** Take the client IP from the last `X-Forwarded-For` entry (behind Caddy). */
  trustProxy: boolean;
  /**
   * The base VM a host copies for a new husk when a project has no setup
   * template, because its newest template build failed.
   */
  huskTemplate: string;
  /** How often the control plane reads each project's base branch. */
  basePollIntervalMs: number;
  /** How long a template build may run before it fails. */
  buildTimeoutMs: number;
  /** How often the server reads the GitHub events of each watched repo (#578). */
  githubEventPollMs: number;
  /** The built web UI to serve, if any. */
  webDistDir?: string;
  /** The auto-update status that `hd-setup` pushes into hd-control (#67). */
  autoUpdateStatusFile?: string;
  /**
   * The release that deploy publishes after an update passed its services
   * check, as `{"commit": "<sha>", "at": "<time>"}` (#673).
   * `GET /hosts/release` reads it.
   */
  releaseFile?: string;
  github?: GithubAppConfig;
  lifecycle: LifecycleSettings;
  agentLimits: AgentLimits;
  /**
   * The integrations that this server serves (#495). An integration that is
   * not here gets the JSON-RPC error "integration not available".
   */
  integrations?: IntegrationsConfig;
}

/** The integrations of the server, from the env (#495). */
export interface IntegrationsConfig {
  /** Notion, with `NOTION_INTEGRATION=on`. */
  notion?: {
    /** The Notion MCP server: `NOTION_MCP_URL`, default `https://mcp.notion.com/mcp`. */
    mcpUrl: string;
  };
  /**
   * Amp, with `AMP_INTEGRATION=on` (#979). Amp has no dynamic client
   * registration, so the client is the CIMD document at `clientIdUrl`.
   */
  amp?: {
    /** The Amp MCP server. Always `https://ampcode.com/mcp`, except in tests. */
    mcpUrl: string;
    /** `OAUTH_CLIENT_ID_URL`: the URL of the client ID metadata document. */
    clientIdUrl: string;
  };
  /**
   * The Discord HTTP API (#496). Discord is on when an admin sets the bot
   * token. Absent: `https://discord.com/api/v10`. Only tests set it.
   */
  discord?: { apiUrl: string };
  /**
   * The integrations that are off because of a bad setting (#1024). The
   * text names the setting. It never holds the value of a setting.
   */
  problems?: Partial<Record<"notion" | "amp", string>>;
}

/** The Notion MCP server of `NOTION_MCP_URL` when it is not set. */
export const NOTION_MCP_URL = "https://mcp.notion.com/mcp";

/** The Amp MCP server (#979). */
export const AMP_MCP_URL = "https://ampcode.com/mcp";

/** An `on` or `off` switch, default off. */
function onOff(env: Record<string, string | undefined>, key: string): boolean {
  const value = env[key];
  if (value === undefined || value === "" || value === "off") return false;
  if (value !== "on") throw new ConfigError(`${key} must be on or off.`);
  return true;
}

/** An `https` URL with no user name, no password, and no fragment. */
function httpsUrl(value: string, key: string, path = false): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${key} must be a URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new ConfigError(
      `${key} must be an https URL with no user name and no fragment.`,
    );
  }
  // A CIMD client ID must contain a path component (MCP authorization).
  if (path && url.pathname === "/") {
    throw new ConfigError(`${key} must have a path.`);
  }
  return url.href;
}

/**
 * The config or the problem of one integration (#1024). A bad setting of an
 * integration turns that integration off; it does not stop the server. Each
 * `ConfigError` text of the checks names the setting and never its value.
 */
function integration<T>(check: () => T | undefined): {
  config?: T;
  problem?: string;
} {
  try {
    const config = check();
    return config === undefined ? {} : { config };
  } catch (error) {
    if (error instanceof ConfigError) return { problem: error.message };
    throw error;
  }
}

function integrations(
  env: Record<string, string | undefined>,
): IntegrationsConfig {
  const config: IntegrationsConfig = {};
  const problems: NonNullable<IntegrationsConfig["problems"]> = {};
  const notion = integration(() =>
    onOff(env, "NOTION_INTEGRATION")
      ? {
          mcpUrl: httpsUrl(
            env.NOTION_MCP_URL || NOTION_MCP_URL,
            "NOTION_MCP_URL",
          ),
        }
      : undefined,
  );
  if (notion.config) config.notion = notion.config;
  if (notion.problem) problems.notion = notion.problem;
  const amp = integration(() => {
    if (!onOff(env, "AMP_INTEGRATION")) return undefined;
    if (!env.OAUTH_CLIENT_ID_URL) {
      throw new ConfigError(
        "OAUTH_CLIENT_ID_URL is not set. AMP_INTEGRATION=on needs it: the URL of the client ID metadata document.",
      );
    }
    return {
      mcpUrl: AMP_MCP_URL,
      clientIdUrl: httpsUrl(
        env.OAUTH_CLIENT_ID_URL,
        "OAUTH_CLIENT_ID_URL",
        true,
      ),
    };
  });
  if (amp.config) config.amp = amp.config;
  if (amp.problem) problems.amp = amp.problem;
  if (Object.keys(problems).length > 0) config.problems = problems;
  return config;
}

/**
 * The limits on husk calls (#371, #367 D3 Q2). None of them restricts which
 * threads can message each other.
 */
export interface AgentLimits {
  /** The threads that husk calls of one turn may start. */
  startsPerTurn: number;
  /** The open agent-started threads of one sender (see API.md). */
  openThreadsPerSender: number;
  /** The messages, starts included, that husk calls of one turn may send. */
  messagesPerTurn: number;
  /** The highest hop count of a message: 0 from a person, the sending turn's count plus 1 from an agent. */
  maxHopCount: number;
  /** The `tools/call` messages of one husk in one minute. */
  huskCallsPerMinute: number;
  /** The `tools/call` messages of one sender's husks in one minute. */
  senderCallsPerMinute: number;
  /** The `tools/call` messages of one peer token in one minute (#706). */
  peerCallsPerMinute: number;
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  startsPerTurn: 5,
  openThreadsPerSender: 8,
  messagesPerTurn: 20,
  maxHopCount: 20,
  huskCallsPerMinute: 60,
  senderCallsPerMinute: 120,
  peerCallsPerMinute: 60,
};

function agentLimits(env: Record<string, string | undefined>): AgentLimits {
  const d = DEFAULT_AGENT_LIMITS;
  return {
    startsPerTurn: positiveInt(env, "AGENT_STARTS_PER_TURN", d.startsPerTurn),
    openThreadsPerSender: positiveInt(
      env,
      "AGENT_OPEN_THREADS_PER_SENDER",
      d.openThreadsPerSender,
    ),
    messagesPerTurn: positiveInt(
      env,
      "AGENT_MESSAGES_PER_TURN",
      d.messagesPerTurn,
    ),
    maxHopCount: positiveInt(env, "AGENT_MAX_HOP_COUNT", d.maxHopCount),
    huskCallsPerMinute: positiveInt(
      env,
      "HUSK_CALLS_PER_MINUTE",
      d.huskCallsPerMinute,
    ),
    senderCallsPerMinute: positiveInt(
      env,
      "SENDER_HUSK_CALLS_PER_MINUTE",
      d.senderCallsPerMinute,
    ),
    peerCallsPerMinute: positiveInt(
      env,
      "PEER_CALLS_PER_MINUTE",
      d.peerCallsPerMinute,
    ),
  };
}

/** When idle husks pause, stop, and are deleted, and the per-sender cap. */
export interface LifecycleSettings {
  /** A running husk pauses after this long without agent work... */
  pauseAfterWorkMs: number;
  /** ...and this long without an interaction. */
  pauseAfterInteractionMs: number;
  /** A paused husk stops after this long without use. */
  stopAfterMs: number;
  /** A stopped husk is deleted, with its backup kept, after this long without use. */
  deleteAfterMs: number;
  /**
   * A stopped husk whose threads are all archived is deleted, with its
   * backup kept, after this long without use and after the last archive
   * (#667). Not more than `deleteAfterMs`.
   */
  archivedDeleteAfterMs: number;
  /**
   * A stopped husk with a backup newer than its last use is deleted, with
   * the backup kept, after this long without use (#778). A paused husk gets
   * the same time, because its stop writes the backup first. Not more than
   * `deleteAfterMs`.
   */
  stoppedDeleteAfterMs: number;
  /** Eviction skips a husk with an interaction in this window. */
  evictionWindowMs: number;
  /** How often the sweeper looks for idle husks. */
  sweepIntervalMs: number;
  /** The running turns a sender may have at one time, unless an admin sets another cap. */
  maxConcurrentTurns: number;
  /**
   * The running turns of one husk at one time (#786), from 1 to
   * `MAX_TURNS_PER_HUSK_LIMIT`. Null gives `max(2, huskSize.cpus)` of the
   * husk's project.
   */
  maxTurnsPerHusk: number | null;
}

/** The highest value of `MAX_TURNS_PER_HUSK` (#786). */
export const MAX_TURNS_PER_HUSK_LIMIT = 16;

export const DEFAULT_LIFECYCLE: LifecycleSettings = {
  pauseAfterWorkMs: 5 * 60_000,
  pauseAfterInteractionMs: 20 * 60_000,
  stopAfterMs: 60 * 60_000,
  deleteAfterMs: 7 * 24 * 60 * 60_000,
  archivedDeleteAfterMs: 60 * 60_000,
  stoppedDeleteAfterMs: 24 * 60 * 60_000,
  evictionWindowMs: 20 * 60_000,
  sweepIntervalMs: 60_000,
  maxConcurrentTurns: 2,
  maxTurnsPerHusk: null,
};

function positiveInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`${name} must be a whole number above 0.`);
  }
  return value;
}

function lifecycle(env: Record<string, string | undefined>): LifecycleSettings {
  const seconds = (name: string, fallbackMs: number) =>
    positiveInt(env, name, fallbackMs / 1000) * 1000;
  const d = DEFAULT_LIFECYCLE;
  const deleteAfterMs = seconds("HUSK_DELETE_AFTER_SECONDS", d.deleteAfterMs);
  const archivedDeleteAfterMs = seconds(
    "HUSK_ARCHIVED_DELETE_AFTER_SECONDS",
    Math.min(d.archivedDeleteAfterMs, deleteAfterMs),
  );
  if (archivedDeleteAfterMs > deleteAfterMs) {
    throw new ConfigError(
      "HUSK_ARCHIVED_DELETE_AFTER_SECONDS must not be more than HUSK_DELETE_AFTER_SECONDS.",
    );
  }
  const stoppedDeleteAfterMs = seconds(
    "HUSK_STOPPED_DELETE_AFTER_SECONDS",
    Math.min(d.stoppedDeleteAfterMs, deleteAfterMs),
  );
  if (stoppedDeleteAfterMs > deleteAfterMs) {
    throw new ConfigError(
      "HUSK_STOPPED_DELETE_AFTER_SECONDS must not be more than HUSK_DELETE_AFTER_SECONDS.",
    );
  }
  return {
    pauseAfterWorkMs: seconds(
      "HUSK_PAUSE_AFTER_WORK_SECONDS",
      d.pauseAfterWorkMs,
    ),
    pauseAfterInteractionMs: seconds(
      "HUSK_PAUSE_AFTER_INTERACTION_SECONDS",
      d.pauseAfterInteractionMs,
    ),
    stopAfterMs: seconds("HUSK_STOP_AFTER_SECONDS", d.stopAfterMs),
    deleteAfterMs,
    archivedDeleteAfterMs,
    stoppedDeleteAfterMs,
    evictionWindowMs: seconds(
      "HUSK_EVICTION_WINDOW_SECONDS",
      d.evictionWindowMs,
    ),
    sweepIntervalMs: seconds("HUSK_SWEEP_INTERVAL_SECONDS", d.sweepIntervalMs),
    maxConcurrentTurns: positiveInt(
      env,
      "MAX_CONCURRENT_TURNS",
      d.maxConcurrentTurns,
    ),
    maxTurnsPerHusk: turnsPerHusk(env),
  };
}

function turnsPerHusk(env: Record<string, string | undefined>): number | null {
  const name = "MAX_TURNS_PER_HUSK";
  const text = env[name];
  if (text === undefined || text === "") return null;
  const value = Number(text);
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TURNS_PER_HUSK_LIMIT
  ) {
    throw new ConfigError(
      `${name} must be a whole number from 1 to ${MAX_TURNS_PER_HUSK_LIMIT}.`,
    );
  }
  return value;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** The `PORTAL_DOMAIN` of mDNS mode. */
export const MDNS_PORTAL_DOMAIN = "local";

/**
 * Refuses a portal domain that shares a registrable domain with the web UI,
 * so a portal page can never set or read the web UI's cookies. In mDNS mode,
 * each portal name is a registrable domain of its own.
 */
export function checkDomains(webOrigin: string, portalDomain: string): void {
  const url = new URL(webOrigin);
  if (url.protocol !== "https:") {
    throw new ConfigError("WEB_ORIGIN must use https.");
  }
  if (url.origin !== webOrigin) {
    throw new ConfigError(
      `WEB_ORIGIN must be an origin with no path, such as ${url.origin}.`,
    );
  }
  if (portalDomain === MDNS_PORTAL_DOMAIN) return;
  const web = getDomain(url.hostname, { allowPrivateDomains: true });
  const portal = getDomain(portalDomain.replace(/^\*\./, ""), {
    allowPrivateDomains: true,
  });
  if (!web || !portal) {
    throw new ConfigError(
      "WEB_ORIGIN and PORTAL_DOMAIN must both be domain names.",
    );
  }
  if (web === portal) {
    throw new ConfigError(
      `WEB_ORIGIN and PORTAL_DOMAIN share the registrable domain ${web}. Put portals on a different registrable domain.`,
    );
  }
}

function listen(value: string | undefined, fallback: string) {
  const text = value ?? fallback;
  const at = text.lastIndexOf(":");
  const port = Number(text.slice(at + 1));
  if (at < 0 || !Number.isInteger(port)) {
    throw new ConfigError(`expected host:port, got ${text}`);
  }
  return { hostname: text.slice(0, at), port };
}

function required(env: Record<string, string | undefined>, name: string) {
  const value = env[name];
  if (!value) throw new ConfigError(`${name} is not set.`);
  return value;
}

export async function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Promise<Config> {
  const webOrigin = required(env, "WEB_ORIGIN");
  const portalDomain = required(env, "PORTAL_DOMAIN");
  checkDomains(webOrigin, portalDomain);
  const webListen = listen(env.WEB_LISTEN, "127.0.0.1:3000");
  const huskListen = listen(env.HUSK_LISTEN, "0.0.0.0:3001");
  const portalListen = listen(env.PORTAL_LISTEN, "127.0.0.1:3002");
  const internalListen = listen(env.INTERNAL_LISTEN, "127.0.0.1:3003");
  const ports = [webListen, huskListen, portalListen, internalListen].map(
    (l) => l.port,
  );
  if (new Set(ports).size !== ports.length) {
    throw new ConfigError(
      "WEB_LISTEN, HUSK_LISTEN, PORTAL_LISTEN, and INTERNAL_LISTEN need different ports.",
    );
  }
  let github: GithubAppConfig | undefined;
  if (env.GITHUB_APP_ID) {
    github = {
      appId: env.GITHUB_APP_ID,
      slug: required(env, "GITHUB_APP_SLUG"),
      clientId: required(env, "GITHUB_APP_CLIENT_ID"),
      clientSecret: required(env, "GITHUB_APP_CLIENT_SECRET"),
      privateKey: await Bun.file(
        required(env, "GITHUB_APP_PRIVATE_KEY_FILE"),
      ).text(),
    };
  }
  const pollMinutes = Number(env.BASE_BRANCH_POLL_MINUTES ?? 5);
  if (!Number.isFinite(pollMinutes) || pollMinutes <= 0) {
    throw new ConfigError(
      "BASE_BRANCH_POLL_MINUTES must be a positive number.",
    );
  }
  const buildMinutes = Number(env.BUILD_TIMEOUT_MINUTES ?? 60);
  if (!Number.isFinite(buildMinutes) || buildMinutes <= 0) {
    throw new ConfigError("BUILD_TIMEOUT_MINUTES must be a positive number.");
  }
  return {
    webOrigin,
    portalDomain,
    webListen,
    huskListen,
    portalListen,
    internalListen,
    trustProxy: env.TRUST_PROXY === "1",
    huskTemplate: env.HUSK_TEMPLATE ?? "husk-template",
    basePollIntervalMs: pollMinutes * 60 * 1000,
    buildTimeoutMs: buildMinutes * 60 * 1000,
    githubEventPollMs: positiveInt(env, "GITHUB_EVENT_POLL_SECONDS", 10) * 1000,
    webDistDir: env.WEB_DIST_DIR,
    autoUpdateStatusFile:
      env.AUTO_UPDATE_STATUS_FILE ?? "/etc/holographic-donkey/auto-update.json",
    releaseFile: env.RELEASE_FILE ?? "/etc/holographic-donkey/release.json",
    github,
    lifecycle: lifecycle(env),
    agentLimits: agentLimits(env),
    integrations: integrations(env),
  };
}
