// A fake control plane for seed-turn tests (#1088): it serves only
// `TRANSCRIPT_ENDPOINT`, as the #1086 and #1142 contract says, and keeps
// each request. It does not use the server's code (#1087).
import {
  TRANSCRIPT_ENDPOINT,
  type TranscriptEvent,
  type TranscriptPage,
  type TranscriptPageItem,
} from "@holographic-donkey/protocol";

export interface FakeControlPlaneRequest {
  method: string;
  path: string;
  authorization: string | null;
  query: Record<string, string>;
}

export interface FakeControlPlane {
  url: string;
  requests: FakeControlPlaneRequest[];
  stop: () => void;
}

/**
 * One turn of a transcript: the `seq` 0 prompt item with `text` (#1142),
 * then one item for each event, from `seq` 1.
 */
export function transcriptTurn(
  turnId: string,
  text: string,
  events: TranscriptEvent[],
): TranscriptPageItem[] {
  return [
    { turnId, seq: 0, event: { kind: "prompt", parentCallId: null, text } },
    ...events.map((event, index) => ({ turnId, seq: index + 1, event })),
  ];
}

export function startFakeControlPlane(options: {
  token: string;
  ref: string;
  items: TranscriptPageItem[];
  /** Items in each page. Default 2, so a test reads more than one page. */
  pageSize?: number;
  /** An answer in place of the page, such as a 500. */
  answer?: (page: number) => Response | undefined;
}): FakeControlPlane {
  const requests: FakeControlPlaneRequest[] = [];
  const pageSize = options.pageSize ?? 2;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const query = Object.fromEntries(url.searchParams);
      requests.push({
        method: req.method,
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        query,
      });
      if (url.pathname !== TRANSCRIPT_ENDPOINT.path) {
        return new Response("not found", { status: 404 });
      }
      if (req.headers.get("authorization") !== `Bearer ${options.token}`) {
        return new Response("no", { status: 401 });
      }
      if (query.ref !== options.ref) {
        return new Response("not found", { status: 404 });
      }
      const start = query.after ? Number(query.after) : 0;
      const other = options.answer?.(start / pageSize + 1);
      if (other) return other;
      const items = options.items.slice(start, start + pageSize);
      const end = start + items.length;
      const page: TranscriptPage = {
        items,
        nextCursor: end < options.items.length ? String(end) : null,
      };
      return Response.json(page, { headers: { "cache-control": "no-store" } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}
