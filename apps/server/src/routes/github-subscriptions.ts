import type {
  GithubSubscriptionListResponse,
  GithubSubscriptionResponse,
} from "@holographic-donkey/protocol";
import { SubscribeSchema } from "../github-subscriptions.ts";
import { type AuthedCtx, body, json, type Route } from "../http.ts";
import type { Services } from "../services.ts";

// The GitHub subscriptions of a thread (#579). The MCP tools
// subscribe_github, unsubscribe_github, and list_github_subscriptions call
// the same functions.

export function githubSubscriptionRoutes(s: Services): Route[] {
  const user = (ctx: unknown) => (ctx as AuthedCtx).auth.user;
  return [
    {
      method: "GET",
      pattern: "/api/threads/:id/github-subscriptions",
      access: ["active"],
      handler: async (ctx) =>
        json({
          subscriptions: await s.githubSubscriptions.list(
            user(ctx).id,
            ctx.params.id as string,
          ),
        } satisfies GithubSubscriptionListResponse),
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/github-subscriptions",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, SubscribeSchema);
        return json(
          {
            subscription: await s.githubSubscriptions.subscribe(
              user(ctx).id,
              ctx.params.id as string,
              input,
            ),
          } satisfies GithubSubscriptionResponse,
          201,
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/threads/:id/github-subscriptions/:subscriptionId",
      access: ["active"],
      handler: async (ctx) => {
        return json({
          subscription: await s.githubSubscriptions.unsubscribe(
            user(ctx).id,
            ctx.params.id as string,
            ctx.params.subscriptionId as string,
          ),
        } satisfies GithubSubscriptionResponse);
      },
    },
  ];
}
