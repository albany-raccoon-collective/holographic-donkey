import {
  type DiscordBotResponse,
  type DiscordChannelsResponse,
  type DiscordLinkResponse,
  type DiscordRouterView,
  type IntegrationConnectResponse,
  type IntegrationListResponse,
  type IntegrationName,
  PostDiscordLinkSchema,
  type ProjectIntegrationsResponse,
  PutDiscordBotSchema,
  PutDiscordChannelsSchema,
  PutDiscordRouterSchema,
  PutProjectIntegrationsSchema,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import { DiscordRefusal } from "../discord.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  type Route,
} from "../http.ts";
import { IntegrationError, USER_INTEGRATIONS } from "../integrations.ts";
import type { Services } from "../services.ts";
import { ownedProject } from "./projects.ts";

// The integration routes (#495), in the style of the secrets routes. The
// answers hold states and names, never a grant value.

const ConnectSchema = z.strictObject({});

/** A Discord refusal as an HTTP error. Its text never holds a value. */
async function discordAnswer<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DiscordRefusal) {
      throw new HttpError(error.code, error.message);
    }
    throw error;
  }
}

export function integrationRoutes(s: Services): Route[] {
  const authed = (ctx: unknown) => (ctx as AuthedCtx).auth;
  /** A user integration name from the path, or 404. */
  const userIntegration = (ctx: unknown): IntegrationName => {
    const name = (ctx as AuthedCtx).params.name;
    if (!(USER_INTEGRATIONS as readonly string[]).includes(name ?? "")) {
      throw new HttpError("not-found", "No such integration.");
    }
    return name as IntegrationName;
  };
  const projectId = async (ctx: unknown) =>
    (
      await ownedProject(
        s,
        authed(ctx).user.id,
        (ctx as AuthedCtx).params.id as string,
      )
    ).id as string;

  return [
    {
      method: "GET",
      pattern: "/api/integrations",
      access: ["active"],
      handler: async (ctx) =>
        json({
          integrations: await s.integrations.list(authed(ctx).user.id),
        } satisfies IntegrationListResponse),
    },
    {
      method: "POST",
      pattern: "/api/me/integrations/:name/connect",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        await body(ctx, ConnectSchema);
        const name = userIntegration(ctx);
        if (!s.integrations.available(name)) {
          throw new HttpError(
            "conflict",
            `This server does not serve the ${name} integration.`,
          );
        }
        const { user, session } = authed(ctx);
        try {
          return json({
            url: await s.integrations.connect(user.id, session.id, name),
          } satisfies IntegrationConnectResponse);
        } catch (error) {
          // Only a text that this server wrote: never a value.
          s.log.warn("integration sign-in not started", {
            integration: name,
            errorName: error instanceof Error ? error.name : "unknown",
            ...(error instanceof IntegrationError && { reason: error.message }),
          });
          throw new HttpError(
            "conflict",
            error instanceof IntegrationError
              ? `The ${name} sign-in could not start: ${error.message}`
              : `The ${name} sign-in could not start. Try again later.`,
          );
        }
      },
    },
    {
      // The integration sends the browser here with GET, which has no CSRF
      // header. The single-use `state`, bound to this user and session,
      // stands in for it, with PKCE.
      method: "GET",
      pattern: "/api/integrations/:name/callback",
      access: ["active"],
      handler: async (ctx) => {
        const name = userIntegration(ctx);
        const { user, session } = authed(ctx);
        let result: "connected" | "denied" | "failed";
        try {
          result = await s.integrations.callback(
            user.id,
            session.id,
            name,
            ctx.url.searchParams,
            ctx.ip,
          );
        } catch (error) {
          s.log.warn("integration sign-in failed", {
            integration: name,
            errorName: error instanceof Error ? error.name : "unknown",
          });
          result = "failed";
        }
        return new Response(null, {
          status: 303,
          headers: {
            Location: `/settings/integrations?integration=${name}&result=${result}`,
          },
        });
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/integrations/:name",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const name = userIntegration(ctx);
        const removed = await s.integrations.disconnect(
          authed(ctx).user.id,
          name,
          (ctx as AuthedCtx).ip,
        );
        if (!removed) {
          throw new HttpError("not-found", `${name} is not connected.`);
        }
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/projects/:id/integrations",
      access: ["active"],
      handler: async (ctx) =>
        json({
          integrations: await s.integrations.projectIntegrations(
            await projectId(ctx),
          ),
        } satisfies ProjectIntegrationsResponse),
    },
    {
      method: "PUT",
      pattern: "/api/projects/:id/integrations",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const id = await projectId(ctx);
        const input = await body(ctx, PutProjectIntegrationsSchema);
        await s.integrations.setProjectIntegrations(id, input.integrations);
        await s.audit.record({
          action: "integration.project-changed",
          actorUserId: authed(ctx).user.id,
          ip: (ctx as AuthedCtx).ip,
          details: {
            projectId: id,
            integrations: input.integrations
              .map((item) => `${item.name}:${item.write ? "write" : "read"}`)
              .join(","),
          },
        });
        return json({
          integrations: await s.integrations.projectIntegrations(id),
        } satisfies ProjectIntegrationsResponse);
      },
    },

    // --- Discord (#496) ---
    {
      method: "GET",
      pattern: "/api/admin/integrations/discord",
      access: ["active"],
      admin: true,
      handler: async () =>
        json((await s.discord.bot()) satisfies DiscordBotResponse),
    },
    {
      method: "PUT",
      pattern: "/api/admin/integrations/discord",
      access: ["active"],
      admin: true,
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, PutDiscordBotSchema);
        const bot = await discordAnswer(() =>
          s.discord.setToken(
            input.botToken,
            authed(ctx).user.id,
            (ctx as AuthedCtx).ip,
          ),
        );
        // A configured bot has the Discord project (#1048), with this
        // admin as its owner.
        await s.discordRouter.ensureProject(authed(ctx).user.id);
        return json(bot satisfies DiscordBotResponse);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/admin/integrations/discord",
      access: ["active"],
      admin: true,
      reauth: true,
      handler: async (ctx) => {
        await s.discord.removeToken(authed(ctx).user.id, (ctx as AuthedCtx).ip);
        return noContent();
      },
    },
    // --- Discord router and account link (#1048) ---
    {
      method: "GET",
      pattern: "/api/admin/integrations/discord/router",
      access: ["active"],
      admin: true,
      handler: async (ctx) => {
        await s.discordRouter.ensureProject(authed(ctx).user.id);
        return json((await s.discordRouter.view()) satisfies DiscordRouterView);
      },
    },
    {
      method: "PUT",
      pattern: "/api/admin/integrations/discord/router",
      access: ["active"],
      admin: true,
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, PutDiscordRouterSchema);
        return json(
          (await s.discordRouter.setEnabled(
            authed(ctx).user.id,
            input.enabled,
            (ctx as AuthedCtx).ip,
          )) satisfies DiscordRouterView,
        );
      },
    },
    {
      method: "GET",
      pattern: "/api/me/integrations/discord/link",
      access: ["active"],
      handler: async (ctx) =>
        json({
          link: await s.discordLinks.get(authed(ctx).user.id),
        } satisfies DiscordLinkResponse),
    },
    {
      method: "POST",
      pattern: "/api/me/integrations/discord/link",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, PostDiscordLinkSchema);
        return json({
          link: await s.discordLinks.redeem(
            authed(ctx).user.id,
            input.code,
            (ctx as AuthedCtx).ip,
          ),
        } satisfies DiscordLinkResponse);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/integrations/discord/link",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const removed = await s.discordLinks.unlink(
          authed(ctx).user.id,
          (ctx as AuthedCtx).ip,
        );
        if (!removed) {
          throw new HttpError("not-found", "Your account has no Discord link.");
        }
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/projects/:id/integrations/discord/channels",
      access: ["active"],
      handler: async (ctx) =>
        json({
          channels: await s.discord.channels(await projectId(ctx)),
        } satisfies DiscordChannelsResponse),
    },
    {
      method: "PUT",
      pattern: "/api/projects/:id/integrations/discord/channels",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const id = await projectId(ctx);
        const input = await body(ctx, PutDiscordChannelsSchema);
        return json({
          channels: await discordAnswer(() =>
            s.discord.setChannels(
              id,
              input.channelIds,
              authed(ctx).user.id,
              (ctx as AuthedCtx).ip,
            ),
          ),
        } satisfies DiscordChannelsResponse);
      },
    },
  ];
}
