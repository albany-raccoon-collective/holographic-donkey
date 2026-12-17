import { type FormEvent, useState } from "react";
import {
  api,
  MAX_PORT,
  MAX_PORTALS,
  MIN_PORT,
  type Portal,
  type User,
} from "../api.ts";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

/** The most characters of a portal title that the list shows (#230). */
export const MAX_TITLE_LENGTH = 80;

/** Cuts a title to MAX_TITLE_LENGTH characters, with an ellipsis. */
function shortTitle(title: string) {
  // By code point, so the cut never splits a surrogate pair.
  const chars = Array.from(title);
  return chars.length > MAX_TITLE_LENGTH
    ? `${chars.slice(0, MAX_TITLE_LENGTH - 1).join("")}…`
    : title;
}

/**
 * The thread's portals: links to web servers that run in its husk (#78 D7).
 * Every member can add and delete them. A link opens in a new tab, and the
 * new page gets no `window.opener` and no `Referer`, because the husk is
 * untrusted.
 */
export function PortalsPanel({
  threadId,
  members,
  me,
}: {
  threadId: string;
  members: User[];
  me: User;
}) {
  const base = `/api/threads/${encodeURIComponent(threadId)}/portals`;
  const loaded = useLoad(() => api.get<{ portals: Portal[] }>(base), [base]);
  const [port, setPort] = useState("");
  const action = useAction();
  const portals = loaded.data?.portals ?? [];
  const full = portals.length >= MAX_PORTALS;
  const names = new Map(members.map((m) => [m.id, m.displayName]));
  const addedBy = (id: string | null) =>
    id === null
      ? "a service"
      : id === me.id
        ? "you"
        : (names.get(id) ?? "a former member");

  // Add and delete share one rule: the list loads again after a failed change
  // too. Every member can change the portals, so a failure such as the limit
  // being reached, or a portal that another member already deleted, means the
  // list on screen is out of date. SecretsEditor reloads only after success,
  // because a failed save there leaves the stored secrets as they were.
  const change = (request: () => Promise<unknown>, done?: () => void) =>
    action.run(async () => {
      try {
        await request();
        done?.();
      } finally {
        loaded.reload();
      }
    });
  const add = (event: FormEvent) => {
    event.preventDefault();
    change(
      () => api.post(base, { port: Number(port) }),
      () => setPort(""),
    );
  };
  const remove = (portal: Portal) =>
    change(() => api.delete(`${base}/${portal.port}`));

  return (
    // Another member can add a portal, so the list loads again on each open.
    <details
      className="panel portals"
      onToggle={(event) => {
        if (event.currentTarget.open) loaded.reload();
      }}
    >
      <summary>Portals ({loaded.data ? portals.length : "…"})</summary>
      <p className="muted small">
        A portal opens a web server that runs in the husk, such as a dev server,
        in a new tab. Only members of this thread can open it.
      </p>
      {loaded.data && portals.length === 0 && (
        <p className="muted">No portals yet. Add the port of a server.</p>
      )}
      <ul className="list">
        {portals.map((portal) => (
          <li key={portal.port}>
            <div className="grow">
              {/* The husk sends the title, so it shows only as text. */}
              {portal.title && (
                <div className="portal-title">{shortTitle(portal.title)}</div>
              )}
              <a
                className="portal-link"
                href={portal.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {portal.url}
              </a>
              <div className="muted">
                Port {portal.port} · added by {addedBy(portal.createdBy)} on{" "}
                {formatTime(portal.createdAt)}
              </div>
            </div>
            <button
              type="button"
              className="danger small"
              aria-label={`Delete portal ${portal.port}`}
              disabled={action.busy}
              onClick={() => remove(portal)}
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      {full ? (
        <p className="muted small">
          This thread has {MAX_PORTALS} portals, the maximum. Delete one to add
          another.
        </p>
      ) : (
        <form className="row" onSubmit={add}>
          <input
            className="grow"
            type="number"
            aria-label="Port"
            placeholder="Port, such as 5173"
            min={MIN_PORT}
            max={MAX_PORT}
            step={1}
            required
            value={port}
            onChange={(event) => setPort(event.target.value)}
          />
          <button type="submit" disabled={action.busy || !loaded.data}>
            Add portal
          </button>
        </form>
      )}
      <ErrorText error={loaded.error ?? action.error} />
    </details>
  );
}
