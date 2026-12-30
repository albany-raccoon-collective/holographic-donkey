import {
  type DiscordIntegrationView,
  type GrantState,
  type IntegrationConnectResponse,
  type IntegrationListResponse,
  type IntegrationView,
  type ProjectIntegration,
  type ProjectIntegrationsResponse,
  type PutProjectIntegrationsRequest,
  type UserIntegrationName,
  UserIntegrationNameSchema,
} from "@holographic-donkey/protocol";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { navigate, useLocation } from "../router.tsx";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

// Settings › Integrations and the integrations of a project (#497 part 1).
// The API gives names, states, and times only, never a token, so no part of
// these pages can show a token value.

export const INTEGRATIONS_PATH = "/settings/integrations";

const labels: Record<UserIntegrationName, string> = {
  notion: "Notion",
  amp: "Amp",
};

const stateLabels: Record<GrantState, string> = {
  "not-connected": "Not connected",
  connected: "Connected",
  "needs-sign-in": "Needs sign-in again",
};

/** The page's text for the result of the sign-in callback. */
function resultBanner(query: URLSearchParams) {
  const name = UserIntegrationNameSchema.safeParse(query.get("integration"));
  if (!name.success) return null;
  const label = labels[name.data];
  switch (query.get("result")) {
    case "connected":
      return (
        <p className="ok" role="status">
          {label} is connected.
        </p>
      );
    case "denied":
      return (
        <p className="notice" role="status">
          You did not give access to {label}. Nothing changed.
        </p>
      );
    case "failed":
      return (
        <p className="error" role="alert">
          {label} did not connect. Try again.
        </p>
      );
  }
  return null;
}

/**
 * The sign-in page of an integration is on another site, but it must be a
 * web page: a `javascript:` URL must not run in this origin.
 */
export function isWebUrl(url: string) {
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** Settings › Integrations: connect and disconnect each integration. */
export function IntegrationsPage() {
  const location = useLocation();
  const [result] = useState(() => new URLSearchParams(location.split("?")[1]));
  useEffect(() => {
    // Show the callback result once, and keep it out of the history.
    if (location.includes("?")) navigate(INTEGRATIONS_PATH, true);
  }, [location]);
  const list = useLoad(
    () => api.get<IntegrationListResponse>("/api/integrations"),
    [],
  );
  const action = useAction();
  return (
    <>
      <h1>Integrations</h1>
      {resultBanner(result)}
      <p className="muted">
        Agents in the threads you send to can use an integration that you
        connect, as you. The server keeps your sign-in and never gives it to a
        husk. A project uses an integration only when its owner turns it on.
      </p>
      <ErrorText error={list.error ?? action.error} />
      <ul className="cards">
        {list.data?.integrations.map((integration) =>
          integration.name === "discord" ? (
            <DiscordCard key="discord" integration={integration} />
          ) : (
            <IntegrationCard
              key={integration.name}
              integration={integration}
              action={action}
              onChanged={list.reload}
            />
          ),
        )}
      </ul>
    </>
  );
}

/**
 * Discord (#496): one bot for the server, which an admin sets. A user has
 * nothing to connect, so the card has no button. The admin and project
 * pages for Discord are #497 part 2.
 */
function DiscordCard({ integration }: { integration: DiscordIntegrationView }) {
  return (
    <li className="panel" aria-label="Integration Discord">
      <div className="row wrap">
        <strong className="grow">
          Discord
          <span className="badge">
            {integration.available ? "Available" : "Not available yet"}
          </span>
        </strong>
      </div>
      <p className="muted small">
        Set up by an admin. Agents use the server's Discord bot, not your
        account.
      </p>
    </li>
  );
}

function IntegrationCard({
  integration,
  action,
  onChanged,
}: {
  integration: IntegrationView;
  action: ReturnType<typeof useAction>;
  onChanged: () => void;
}) {
  const { name, available, state } = integration;
  const label = labels[name];
  const path = `/api/me/integrations/${encodeURIComponent(name)}`;
  const connect = () =>
    // A 409 `conflict` text tells why the sign-in could not start.
    action.run(async () => {
      const { url } = await api.sensitive(() =>
        api.post<IntegrationConnectResponse>(`${path}/connect`, {}),
      );
      if (!isWebUrl(url)) {
        throw new Error(
          "The server sent a sign-in URL that is not a web page.",
        );
      }
      window.location.assign(url);
    });
  const disconnect = () =>
    action.run(async () => {
      await api.sensitive(() => api.delete(path));
      onChanged();
    });
  return (
    <li className="panel" aria-label={`Integration ${label}`}>
      <div className="row wrap">
        <strong className="grow">
          {label}
          {/* With no grant, "Not available yet" says all. */}
          {(available || state !== "not-connected") && (
            <span className={`badge integration-${state}`}>
              {stateLabels[state]}
            </span>
          )}
          {!available && <span className="badge">Not available yet</span>}
        </strong>
        {available && state !== "connected" && (
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={connect}
          >
            {state === "needs-sign-in" ? "Sign in again" : "Connect"}
          </button>
        )}
        {state !== "not-connected" && (
          <button
            type="button"
            className="danger"
            disabled={action.busy}
            onClick={disconnect}
          >
            Disconnect
          </button>
        )}
      </div>
      {integration.connectedAt !== null && (
        <div className="muted">
          Connected {formatTime(integration.connectedAt)} · last used{" "}
          {formatTime(integration.lastUsedAt)}
        </div>
      )}
      {state === "needs-sign-in" && (
        <p className="notice">
          Your {label} sign-in ended. Agents cannot use {label} as you until you
          sign in again.
        </p>
      )}
      {!available && (
        <p className="muted small">
          This server does not have the {label} integration yet.
        </p>
      )}
    </li>
  );
}

/**
 * The owner's settings for the integrations of a project, loaded when the
 * owner opens the section: on or off, and
 * read-only or read and write. Each change replaces the list with `PUT`,
 * which needs recent authentication. Rows for an integration that this page
 * does not show, such as Discord (#497 part 2), stay as they are.
 */
export function ProjectIntegrations({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="secrets project-integrations"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Integrations</summary>
      {open && <ProjectIntegrationsEditor projectId={projectId} />}
    </details>
  );
}

function ProjectIntegrationsEditor({ projectId }: { projectId: string }) {
  const path = `/api/projects/${encodeURIComponent(projectId)}/integrations`;
  const project = useLoad(
    () => api.get<ProjectIntegrationsResponse>(path),
    [path],
  );
  const server = useLoad(
    () => api.get<IntegrationListResponse>("/api/integrations"),
    [],
  );
  const action = useAction();
  const [saved, setSaved] = useState<ProjectIntegration[] | null>(null);
  const rows = saved ?? project.data?.integrations ?? null;

  const save = (next: ProjectIntegration[]) =>
    action.run(async () => {
      const answer = await api.sensitive(() =>
        api.put<ProjectIntegrationsResponse>(path, {
          integrations: next,
        } satisfies PutProjectIntegrationsRequest),
      );
      setSaved(answer.integrations);
    });
  const change = (name: UserIntegrationName, row: ProjectIntegration | null) =>
    rows &&
    save([...rows.filter((item) => item.name !== name), ...(row ? [row] : [])]);

  return (
    <div>
      <p className="muted small">
        Threads of this project can use an integration that is on, as the user
        who sent the turn, with that user's own sign-in. Read-only shows the
        agent only the tools that read.
      </p>
      <ErrorText error={project.error ?? server.error ?? action.error} />
      {rows && server.data && (
        <ul className="list">
          {server.data.integrations.flatMap((integration) => {
            // Discord on a project is #497 part 2: its row stays as it is.
            if (integration.name === "discord") return [];
            const { name, available } = integration;
            const label = labels[name];
            const row = rows.find((item) => item.name === name) ?? null;
            return (
              <li key={name} aria-label={`Project integration ${label}`}>
                <label className="check grow">
                  <input
                    type="checkbox"
                    checked={row !== null}
                    // An integration that is not available can only go off.
                    disabled={action.busy || (!available && row === null)}
                    onChange={(event) =>
                      change(
                        name,
                        event.target.checked ? { name, write: false } : null,
                      )
                    }
                  />
                  {label}
                  {!available && (
                    <span className="badge">Not available yet</span>
                  )}
                </label>
                {row && (
                  <select
                    aria-label={`${label} access`}
                    value={row.write ? "write" : "read"}
                    disabled={action.busy}
                    onChange={(event) =>
                      change(name, {
                        name,
                        write: event.target.value === "write",
                      })
                    }
                  >
                    <option value="read">Read-only</option>
                    <option value="write">Read and write</option>
                  </select>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
