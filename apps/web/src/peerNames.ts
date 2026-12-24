import type { PeerListResponse } from "@holographic-donkey/protocol";
import { useEffect, useState } from "react";
import { api } from "./api.ts";

// The names of the reader's own peers, by ID, for the "From peer" mark on a
// message (#709). Only the owner of a peer can read it (`GET /api/peers`), so
// another reader gets no name. All marks on a page share one request.

let names: Promise<Map<string, string>> | null = null;

/** The reader's peers by ID. A failed request gives no names. */
export function loadPeerNames(): Promise<Map<string, string>> {
  names ??= api.get<PeerListResponse>("/api/peers").then(
    ({ peers }) => new Map(peers.map((peer) => [peer.id, peer.name])),
    () => {
      // Try again on the next mark, not with the stale failure.
      names = null;
      return new Map();
    },
  );
  return names;
}

/**
 * Drops the stored names. Call it after a peer changes, and when the session
 * ends, so that the next user does not see the names of the last one.
 */
export function forgetPeerNames() {
  names = null;
}

/** The name of the reader's peer `peerId`, or undefined. */
export function usePeerName(peerId: string | null): string | undefined {
  const [name, setName] = useState<string>();
  useEffect(() => {
    setName(undefined);
    if (peerId === null) return;
    let live = true;
    loadPeerNames().then((found) => {
      if (live) setName(found.get(peerId));
    });
    return () => {
      live = false;
    };
  }, [peerId]);
  return name;
}
