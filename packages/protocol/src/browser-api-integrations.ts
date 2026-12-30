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
 * `GET /api/integrations`. Discord is not one of them (#496).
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
});
export type IntegrationView = z.infer<typeof IntegrationViewSchema>;

/** The response of `GET /api/integrations`. */
export const IntegrationListResponseSchema = z.strictObject({
  integrations: z.array(IntegrationViewSchema),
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
