import type { AuditLog } from "./audit.ts";
import type { McpTokens } from "./auth/mcp-tokens.ts";
import type { RateLimiter } from "./auth/rate-limit.ts";
import type { Challenges, SecondFactors } from "./auth/second-factor.ts";
import type { Sessions } from "./auth/sessions.ts";
import type { Config } from "./config.ts";
import type { SecretBox } from "./crypto.ts";
import type { Db } from "./db.ts";
import type { Discord } from "./discord.ts";
import type { DiscordSubscriptions } from "./discord-events.ts";
import type { DiscordGateway } from "./discord-gateway.ts";
import type { DiscordLinks } from "./discord-link.ts";
import type { DiscordRouter } from "./discord-router.ts";
import type { ThreadEvents } from "./events.ts";
import type { GithubApp } from "./github.ts";
import type { GithubEventStore, GithubPoller } from "./github-events.ts";
import type { GithubSubscriptions } from "./github-subscriptions.ts";
import type { HostHub } from "./hub.ts";
import type { HuskServices } from "./husk-services.ts";
import type { Integrations } from "./integrations.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import type { PeerInbox } from "./peers.ts";
import type { Portals } from "./portals.ts";
import type { Secrets } from "./secrets.ts";
import type { ObjectStore } from "./store.ts";
import type { Templates } from "./templates.ts";
import type { Turns } from "./turns.ts";
import type { Wakes } from "./wakes.ts";

/** Everything a route or service needs, built once in app.ts. */
export interface Services {
  config: Config;
  db: Db;
  kv: Kv;
  log: Logger;
  box: SecretBox;
  audit: AuditLog;
  sessions: Sessions;
  mcpTokens: McpTokens;
  challenges: Challenges;
  secondFactors: SecondFactors;
  limiter: RateLimiter;
  /** Undefined when no GitHub App is configured. */
  github?: GithubApp;
  hub: HostHub;
  turns: Turns;
  secrets: Secrets;
  templates: Templates;
  events: ThreadEvents;
  huskServices: HuskServices;
  portals: Portals;
  /** GitHub events of watched repos, for readers (#578). */
  githubEvents: GithubEventStore;
  /** Writes `githubEvents`. Not started until `start()`. */
  githubPoller: GithubPoller;
  /** Thread subscriptions to GitHub events, and their messages (#579). */
  githubSubscriptions: GithubSubscriptions;
  /** The waits of `peer_receive` (#706). */
  peerInbox: PeerInbox;
  /** Turn-end wakes, thread subscriptions, wakeups, and `hd-wake` (#771). */
  wakes: Wakes;
  /** The object store for husks (#773). */
  store: ObjectStore;
  /** The integration gateway and its grants (#495). */
  integrations: Integrations;
  /** The Discord bot and the channel allowlists (#496). */
  discord: Discord;
  /** The Discord gateway source (#1047). Not started until `start()`. */
  discordGateway: DiscordGateway;
  /** Thread subscriptions to Discord channels (#1047). */
  discordSubscriptions: DiscordSubscriptions;
  /** The Discord account links of `/hd link` (#1048). */
  discordLinks: DiscordLinks;
  /** The Discord project and its router thread (#1048). */
  discordRouter: DiscordRouter;
  now: () => Date;
}
