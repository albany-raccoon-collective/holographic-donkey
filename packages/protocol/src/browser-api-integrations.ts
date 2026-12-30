import { z } from "zod";
import { IntegrationNameSchema } from "./host-protocol.ts";
import { TimestampSchema } from "./projects.ts";

// The integration routes of the browser API (#495, #976). `apps/server/API.md`,
// section "Integrations", gives the routes. The response schemas are strict,
// as in `browser-api.ts`.
//
// No schema here has a field for a grant, an access token, a refresh token,
// or a client secret. The answers hold names, states, and times only.

/**
 * The integrations that a user can connect, in the order of
 * `GET /api/integrations`. Discord is not one of them: see
 * `DiscordIntegrationViewSchema` (#496).
 */
export const UserIntegrationNameSchema = z.enum(["notion", "amp"]);
export type UserIntegrationName = z.infer<typeof UserIntegrationNameSchema>;

/**
 * The state of a user's grant for one integration.
 * - `not-connected`: the user has no grant.
 * - `connected`: the grant works.
 * - `needs-sign-in`: the grant ended, such as after `invalid_grant`. The user
 *   must connect again.
 */
export const GrantStateSchema = z.enum([
  "not-connected",
  "connected",
  "needs-sign-in",
]);
export type GrantState = z.infer<typeof GrantStateSchema>;

/** One integration of the user, as `GET /api/integrations` shows it. */
export const IntegrationViewSchema = z.strictObject({
  name: UserIntegrationNameSchema,
  /** True if this server serves the integration. */
  available: z.boolean(),
  state: GrantStateSchema,
  /** Null when the user has no grant. */
  connectedAt: TimestampSchema.nullable(),
  /** Null until the first call with the grant. */
  lastUsedAt: TimestampSchema.nullable(),
  /**
   * Why the integration is off. Present only when `available` is false
   * because of a bad server setting (#1024). The text names the setting. It
   * never holds the value of the setting.
   */
  problem: z.string().min(1).optional(),
});
export type IntegrationView = z.infer<typeof IntegrationViewSchema>;

/**
 * Discord in `GET /api/integrations` (#496). Discord uses one bot for the
 * server, which an admin sets, so it has no state for each user and no
 * connect. `available` is true only when the bot token is set.
 */
export const DiscordIntegrationViewSchema = z.strictObject({
  name: z.literal("discord"),
  available: z.boolean(),
  /**
   * Why the integration is off. Present only when `available` is false
   * because of a bad server setting (#1024). The text names the setting. It
   * never holds the value of the setting.
   */
  problem: z.string().min(1).optional(),
});
export type DiscordIntegrationView = z.infer<
  typeof DiscordIntegrationViewSchema
>;

/** The response of `GET /api/integrations`. Discord is the last entry. */
export const IntegrationListResponseSchema = z.strictObject({
  integrations: z.array(
    z.union([IntegrationViewSchema, DiscordIntegrationViewSchema]),
  ),
});
export type IntegrationListResponse = z.infer<
  typeof IntegrationListResponseSchema
>;

/** The response of `POST /api/me/integrations/:name/connect`. */
export const IntegrationConnectResponseSchema = z.strictObject({
  /** The sign-in page of the integration. The browser goes there. */
  url: z.url(),
});
export type IntegrationConnectResponse = z.infer<
  typeof IntegrationConnectResponseSchema
>;

/** One integration that a project's threads can use. */
export const ProjectIntegrationSchema = z.strictObject({
  name: IntegrationNameSchema,
  /** False is read-only mode (#491 I4). */
  write: z.boolean(),
});
export type ProjectIntegration = z.infer<typeof ProjectIntegrationSchema>;

/** The response of `GET` and `PUT /api/projects/:id/integrations`. */
export const ProjectIntegrationsResponseSchema = z.strictObject({
  integrations: z.array(ProjectIntegrationSchema),
});
export type ProjectIntegrationsResponse = z.infer<
  typeof ProjectIntegrationsResponseSchema
>;

/**
 * The body of `PUT /api/projects/:id/integrations`. It replaces the list.
 * Each integration may be in the list only one time. This body is strict, as
 * the server had it in #495: a field that it does not know is an error.
 */
export const PutProjectIntegrationsSchema = z.strictObject({
  integrations: z
    .array(ProjectIntegrationSchema)
    .refine(
      (list) => new Set(list.map((item) => item.name)).size === list.length,
      "Each integration may be in the list only one time.",
    ),
});
export type PutProjectIntegrationsRequest = z.infer<
  typeof PutProjectIntegrationsSchema
>;

// --- Discord (#496) ---

/** A Discord ID (a snowflake): 17 to 20 digits. */
export const DiscordSnowflakeSchema = z.string().regex(/^[0-9]{17,20}$/, {
  message: "A Discord ID has 17 to 20 digits.",
});

/**
 * The body of `PUT /api/admin/integrations/discord`. The token is write
 * only: no answer gives it back.
 */
export const PutDiscordBotSchema = z.strictObject({
  botToken: z.string().min(1).max(200),
});
export type PutDiscordBotRequest = z.infer<typeof PutDiscordBotSchema>;

/**
 * The response of `GET` and `PUT /api/admin/integrations/discord`. It never
 * holds the token. The other fields are there only when `configured` is true.
 */
export const DiscordBotResponseSchema = z.strictObject({
  configured: z.boolean(),
  botUserId: DiscordSnowflakeSchema.optional(),
  botName: z.string().optional(),
  /** The URL that adds the bot to a Discord server, with the smallest permissions. */
  inviteUrl: z.url().optional(),
});
export type DiscordBotResponse = z.infer<typeof DiscordBotResponseSchema>;

/** The largest Discord channel allowlist of one project. */
export const MAX_DISCORD_CHANNELS = 50;

/** One channel on a project's Discord allowlist. */
export const DiscordChannelSchema = z.strictObject({
  id: DiscordSnowflakeSchema,
  name: z.string(),
  guildId: DiscordSnowflakeSchema,
});
export type DiscordChannel = z.infer<typeof DiscordChannelSchema>;

/** The response of `GET` and `PUT /api/projects/:id/integrations/discord/channels`. */
export const DiscordChannelsResponseSchema = z.strictObject({
  channels: z.array(DiscordChannelSchema),
});
export type DiscordChannelsResponse = z.infer<
  typeof DiscordChannelsResponseSchema
>;

/**
 * The body of `PUT /api/projects/:id/integrations/discord/channels`. It
 * replaces the allowlist. Each ID may be in the list only one time.
 */
export const PutDiscordChannelsSchema = z.strictObject({
  channelIds: z
    .array(DiscordSnowflakeSchema)
    .max(MAX_DISCORD_CHANNELS)
    .refine(
      (list) => new Set(list).size === list.length,
      "Each channel may be in the list only one time.",
    ),
});
export type PutDiscordChannelsRequest = z.infer<
  typeof PutDiscordChannelsSchema
>;
