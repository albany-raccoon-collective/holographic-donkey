import {
  StoreDeleteQuerySchema,
  type StoreDeleteResult,
  StoreItemQuerySchema,
  type StoreItemView,
  StoreListQuerySchema,
  type StoreListResult,
} from "@holographic-donkey/protocol";
import type { z } from "zod";
import {
  type AuthedCtx,
  type Ctx,
  HttpError,
  json,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";

// The web API of the project Store page (#773). It reads the project scope,
// or with `threadId` the thread scope of a thread of the project, with the
// access rules of the tools (store.ts). Only the project's owner deletes.
// A write goes through the tools.

/** The query of a store route, or 400 `invalid-request`. */
function query<T extends z.ZodType>(ctx: Ctx, schema: T): z.output<T> {
  const parsed = schema.safeParse(Object.fromEntries(ctx.url.searchParams));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map(String),
      message: issue.message,
    }));
    const first = issues[0];
    throw new HttpError(
      "invalid-request",
      first
        ? `${first.path.join(".") || "query"}: ${first.message}`
        : "Invalid.",
      { issues },
    );
  }
  return parsed.data;
}

export function storeRoutes(s: Services): Route[] {
  const userId = (ctx: Ctx) => (ctx as AuthedCtx).auth.user.id;
  return [
    {
      method: "GET",
      pattern: "/api/projects/:id/store",
      access: ["active"],
      handler: async (ctx) => {
        const input = query(ctx, StoreListQuerySchema);
        const where = await s.store.locateInProject(
          userId(ctx),
          ctx.params.id as string,
          input.threadId,
          "read",
        );
        const list: StoreListResult = await s.store.list(where, input);
        return json(list);
      },
    },
    {
      method: "GET",
      pattern: "/api/projects/:id/store/item",
      access: ["active"],
      handler: async (ctx) => {
        const input = query(ctx, StoreItemQuerySchema);
        const where = await s.store.locateInProject(
          userId(ctx),
          ctx.params.id as string,
          input.threadId,
          "read",
        );
        const item: StoreItemView = await s.store.item(
          where,
          input.key,
          input.version,
        );
        return json(item);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/projects/:id/store/item",
      access: ["active"],
      handler: async (ctx) => {
        const input = query(ctx, StoreDeleteQuerySchema);
        const projectId = ctx.params.id as string;
        await s.store.ownerOnly(userId(ctx), projectId);
        const where = await s.store.locateInProject(
          userId(ctx),
          projectId,
          input.threadId,
          "write",
        );
        const deleted: StoreDeleteResult = await s.store.delete(where, input);
        await s.audit.record({
          action: "store.deleted",
          actorUserId: userId(ctx),
          ip: ctx.ip,
          details: {
            scope: deleted.scope,
            projectId: deleted.projectId,
            threadId: deleted.threadId,
            key: deleted.key,
            version: deleted.deletedVersion,
          },
        });
        return json(deleted);
      },
    },
  ];
}
