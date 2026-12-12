import { type AuthedCtx, json, type Route } from "../http.ts";
import type { Services } from "../services.ts";
import { memberThread } from "./threads.ts";

// The services health of a thread's husk (#152). Read only: the web UI
// starts no service.

export function huskServiceRoutes(s: Services): Route[] {
  return [
    {
      method: "GET",
      pattern: "/api/threads/:id/services",
      access: ["active"],
      handler: async (ctx) => {
        const thread = await memberThread(
          s.db,
          (ctx as AuthedCtx).auth.user.id,
          ctx.params.id as string,
        );
        return json({
          services: await s.huskServices.forThread(thread.id as string),
        });
      },
    },
  ];
}
