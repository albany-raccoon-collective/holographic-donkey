import { useEffect, useState } from "react";
import type { Husk } from "../api.ts";
import { formatAgo, formatTime } from "../ui.tsx";

const MINUTE_MS = 60 * 1000;

/**
 * A notice near the husk state when the husk's host is offline (option 2 of
 * #761). The server sends `hostOnline` and `hostOfflineSince` on each husk
 * view, and a new view on the stream when the host connects or disconnects,
 * so the notice updates live. An older server does not send the fields, and
 * then the notice does not show. Only `hostOnline === false` shows it: the
 * loose parser does not keep the schema's refines, so the UI does not trust
 * that the two fields come together.
 */
export function HostOfflineNotice({ husk }: { husk: Husk }) {
  const offline = husk.hostOnline === false;
  const since = offline ? (husk.hostOfflineSince ?? null) : null;
  const sinceMs = since === null ? Number.NaN : Date.parse(since);
  // The page can stay open for a long time, so read the time again every
  // minute for the relative time.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (Number.isNaN(sinceMs)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, [sinceMs]);
  if (!offline) return null;
  return (
    <p className="husk-note host-offline small" role="status">
      {since === null || Number.isNaN(sinceMs) ? (
        HOST_OFFLINE_TEXT
      ) : (
        <>
          {HOST_OFFLINE_TEXT} since{" "}
          <time dateTime={since} title={formatTime(since)}>
            {formatAgo(sinceMs, now)}
          </time>
        </>
      )}
      .
    </p>
  );
}

export const HOST_OFFLINE_TEXT = "The husk's host is offline";
