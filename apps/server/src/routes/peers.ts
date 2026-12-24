import {
  CreatePeerRequestSchema,
  CreatePeerTokenRequestSchema,
  type CreatePeerTokenResponse,
  type PeerListResponse,
  type PeerMessageListResponse,
  type PeerResponse,
  UpdatePeerRequestSchema,
} from "@holographic-donkey/protocol";
import { type AuthedCtx, body, json, noContent, type Route } from "../http.ts";
import {
  createPeer,
  createPeerToken,
  deletePeer,
  listPeers,
  peerMessages,
  updatePeer,
} from "../peers.ts";
import type { Services } from "../services.ts";

// The peer routes (#706). Only the owner sees and changes a peer: a peer of
// another user gets `not-found`. Each route needs an active session, so a
// second factor. A create, a change, a token, and a delete also need a
// recent authentication.

export function peerRoutes(s: Services): Route[] {
  const user = (ctx: unknown) => (ctx as AuthedCtx).auth.user;
  return [
    {
      method: "GET",
      pattern: "/api/peers",
      access: ["active"],
      handler: async (ctx) =>
        json({
          peers: await listPeers(s, user(ctx).id),
        } satisfies PeerListResponse),
    },
    {
      method: "POST",
      pattern: "/api/peers",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, CreatePeerRequestSchema);
        const peer = await createPeer(s, user(ctx).id, input, ctx.ip);
        return json({ peer } satisfies PeerResponse, 201);
      },
    },
    {
      method: "PATCH",
      pattern: "/api/peers/:id",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, UpdatePeerRequestSchema);
        const peer = await updatePeer(
          s,
          user(ctx).id,
          ctx.params.id as string,
          input,
          ctx.ip,
        );
        return json({ peer } satisfies PeerResponse);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/peers/:id",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        await deletePeer(s, user(ctx).id, ctx.params.id as string, ctx.ip);
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/peers/:id/token",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, CreatePeerTokenRequestSchema);
        const made = await createPeerToken(
          s,
          user(ctx).id,
          ctx.params.id as string,
          input.expiresInDays,
          ctx.ip,
        );
        return json(made satisfies CreatePeerTokenResponse, 201);
      },
    },
    {
      method: "GET",
      pattern: "/api/peers/:id/messages",
      access: ["active"],
      handler: async (ctx) =>
        json({
          messages: await peerMessages(
            s,
            user(ctx).id,
            ctx.params.id as string,
          ),
        } satisfies PeerMessageListResponse),
    },
  ];
}
