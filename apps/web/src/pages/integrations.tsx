import {
  type DiscordBotResponse,
  type DiscordChannel,
  type DiscordChannelsResponse,
  type DiscordIntegrationView,
  DiscordSnowflakeSchema,
  type GrantState,
  type IntegrationConnectResponse,
  type IntegrationListResponse,
  type IntegrationName,
  type IntegrationView,
  MAX_DISCORD_CHANNELS,
  type ProjectIntegration,
  type ProjectIntegrationsResponse,
  type PutDiscordBotRequest,
  type PutDiscordChannelsRequest,
  type PutProjectIntegrationsRequest,
  type UserIntegrationName,
  UserIntegrationNameSchema,
} from "@holographic-donkey/protocol";
import { type FormEvent, useEffect, useState } from "react";
import { api } from "../api.ts";
import { GuideLink } from "../guide.tsx";
import { Link, navigate, useLocation } from "../router.tsx";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

// Settings › Integrations, Admin › Integrations, and the integrations of a
// project (#497). The API gives names, states, and times only, never a token,
// so no part of these pages can show a token value. The Discord bot token goes
// from the admin's field to the `PUT` only: no React state holds it.

export const INTEGRATIONS_PATH = "/settings/integrations";
export const ADMIN_INTEGRATIONS_PATH = "/admin/integrations";

const labels: Record<UserIntegrationName, string> = {
  notion: "Notion",
  amp: "Amp",
};

/** The names of all integrations, also Discord, for the project list. */
const projectLabels: Record<IntegrationName, string> = {
  ...labels,
  discord: "Discord",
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
      <p className="muted">
        <GuideLink page="integrations.md">Read the guide</GuideLink>.
      </p>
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
 * nothing to connect, so the card has no button. Admin › Integrations sets
 * the bot, and each project owner sets the channels.
 */
function DiscordCard({ integration }: { integration: DiscordIntegrationView }) {
  return (
    <li className="panel" aria-label="Integration Discord">
      <div className="row wrap">
        <strong className="grow">
          Discord
          <span className="badge">
            {integration.available
              ? "Available"
              : integration.problem
                ? "Not available"
                : "Not available yet"}
          </span>
        </strong>
      </div>
      <p className="muted small">
        Set up by an admin. Agents use the server's Discord bot, not your
        account.
      </p>
      <ProblemNote problem={integration.problem} />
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
  const { name, available, state, problem } = integration;
  const label = labels[name];
  // A bad server setting turns the integration off (#1024).
  const canConnect = available && problem === undefined;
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
          {!canConnect && (
            <span className="badge">
              {problem ? "Not available" : "Not available yet"}
            </span>
          )}
        </strong>
        {canConnect && state !== "connected" && (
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
      {!available && !problem && (
        <p className="muted small">
          This server does not have the {label} integration yet.
        </p>
      )}
      <ProblemNote problem={problem} />
    </li>
  );
}

/**
 * Why a bad server setting turned an integration off (#1024). React shows
 * the text as plain text, never as HTML.
 */
function ProblemNote({ problem }: { problem: string | undefined }) {
  if (!problem) return null;
  return <p className="notice">Not available: {problem}</p>;
}

/**
 * Admin › Integrations (#497 part 2): the server's Discord bot. The admin
 * sets its token, and removes it. The answer never holds the token. The
 * token field is not React state: the submit reads it, clears it at once,
 * and sends it. So after the call no part of the page holds the token.
 */
export function AdminIntegrationsPage() {
  const path = "/api/admin/integrations/discord";
  const load = useLoad(() => api.get<DiscordBotResponse>(path), []);
  // The answer of the last `PUT` or `DELETE`, which replaces the first load.
  const [changed, setChanged] = useState<DiscordBotResponse | null>(null);
  const bot = changed ?? load.data ?? null;
  const action = useAction();

  const setToken = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem(
      "botToken",
    ) as HTMLInputElement;
    const botToken = field.value.trim();
    field.value = "";
    if (!botToken) return;
    void action.run(async () => {
      setChanged(
        await api.sensitive(() =>
          api.put<DiscordBotResponse>(path, {
            botToken,
          } satisfies PutDiscordBotRequest),
        ),
      );
    });
  };
  const remove = () => {
    if (
      !confirm(
        "Remove the Discord bot token? Agents cannot use Discord until an admin sets a token again. The channel lists of the projects stay.",
      )
    ) {
      return;
    }
    void action.run(async () => {
      await api.sensitive(() => api.delete(path));
      setChanged({ configured: false });
    });
  };

  return (
    <>
      <p className="muted small">
        <Link to="/admin">Admin</Link> ›
      </p>
      <h1>Integrations</h1>
      <ErrorText error={load.error ?? action.error} />
      <section className="panel" aria-label="Discord bot">
        <h2>Discord bot</h2>
        <p className="muted">
          The server uses one Discord bot for all projects. Each project owner
          selects the channels that the threads of the project can use.
        </p>
        {bot && !bot.configured && (
          <p>
            <span className="badge">Not set</span> No Discord bot is set.
            Projects cannot use Discord.
          </p>
        )}
        {bot?.configured && (
          <>
            <p>
              <span className="badge integration-connected">Set</span>{" "}
              <strong>{bot.botName ?? "Unknown bot"}</strong>
              {bot.botUserId && (
                <span className="muted mono"> · {bot.botUserId}</span>
              )}
            </p>
            {bot.inviteUrl && isWebUrl(bot.inviteUrl) && (
              <p>
                <a href={bot.inviteUrl} target="_blank" rel="noreferrer">
                  Add the bot to a Discord server
                </a>
                <span className="muted small">
                  {" "}
                  · it gets only View Channel, Send Messages, Read Message
                  History, and Send Messages in Threads.
                </span>
              </p>
            )}
          </>
        )}
        {bot && (
          <form className="row wrap" onSubmit={setToken}>
            <input
              className="grow discord-token"
              type="password"
              name="botToken"
              aria-label="Bot token"
              placeholder={bot.configured ? "A new bot token" : "The bot token"}
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              required
              disabled={action.busy}
            />
            <button type="submit" className="primary" disabled={action.busy}>
              {bot.configured ? "Replace token" : "Set token"}
            </button>
            {bot.configured && (
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={remove}
              >
                Remove
              </button>
            )}
          </form>
        )}
        <p className="muted small">
          The server checks the token with Discord, then keeps it sealed. No
          page shows it again. In the Discord developer portal, turn on the
          Message Content intent for the bot. Without it, agents cannot read the
          text of messages from other users.
        </p>
      </section>
    </>
  );
}

/**
 * The owner's settings for the integrations of a project, loaded when the
 * owner opens the section: on or off, and read-only or read and write. Each
 * change replaces the list with `PUT`, which needs recent authentication.
 * Rows for an integration that the server does not list stay as they are.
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
  const change = (name: IntegrationName, row: ProjectIntegration | null) =>
    rows &&
    save([...rows.filter((item) => item.name !== name), ...(row ? [row] : [])]);

  return (
    <div>
      <p className="muted small">
        Threads of this project can use an integration that is on. Notion and
        Amp work as the user who sent the turn, with that user's own sign-in.
        Discord works as the server's bot. Read-only shows the agent only the
        tools that read.
      </p>
      <ErrorText error={project.error ?? server.error ?? action.error} />
      {rows && server.data && (
        <ul className="list project-integration-list">
          {server.data.integrations.map((integration) => {
            const { name, available } = integration;
            const label = projectLabels[name];
            const row = rows.find((item) => item.name === name) ?? null;
            return (
              <li key={name} aria-label={`Project integration ${label}`}>
                <div className="row wrap">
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
                    {!available && name !== "discord" && (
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
                </div>
                {name === "discord" && (
                  <DiscordChannels projectId={projectId} botSet={available} />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The project's Discord channel allowlist (#496). Each add or remove
 * replaces the list with `PUT`, which needs recent authentication. The
 * server reads each channel from Discord, and its 400 text says why it
 * refused a channel. With no bot, the server refuses each `PUT`, so the
 * editor is off.
 */
function DiscordChannels({
  projectId,
  botSet,
}: {
  projectId: string;
  botSet: boolean;
}) {
  const path = `/api/projects/${encodeURIComponent(projectId)}/integrations/discord/channels`;
  const load = useLoad(() => api.get<DiscordChannelsResponse>(path), [path]);
  const [saved, setSaved] = useState<DiscordChannel[] | null>(null);
  const channels = saved ?? load.data?.channels ?? null;
  const [draft, setDraft] = useState("");
  const action = useAction();

  const save = (channelIds: string[], after?: () => void) =>
    action.run(async () => {
      const answer = await api.sensitive(() =>
        api.put<DiscordChannelsResponse>(path, {
          channelIds,
        } satisfies PutDiscordChannelsRequest),
      );
      setSaved(answer.channels);
      after?.();
    });
  const ids = channels?.map((channel) => channel.id) ?? [];
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const id = draft.trim();
    const parsed = DiscordSnowflakeSchema.safeParse(id);
    if (!parsed.success) {
      action.setError("A Discord channel ID has 17 to 20 digits.");
    } else if (ids.includes(id)) {
      action.setError("This channel is on the list already.");
    } else if (ids.length >= MAX_DISCORD_CHANNELS) {
      action.setError(
        `A project can have at most ${MAX_DISCORD_CHANNELS} channels.`,
      );
    } else {
      void save([...ids, id], () => setDraft(""));
    }
  };

  return (
    <fieldset
      className="discord-channels"
      aria-label="Discord channels"
      disabled={!botSet}
    >
      <legend>Discord channels</legend>
      {!botSet && (
        <p className="notice">
          An admin must set up the Discord bot. Until then, this project cannot
          use Discord, and its channel list cannot change.
        </p>
      )}
      <ErrorText error={load.error ?? action.error} />
      {channels && channels.length === 0 && (
        <p className="muted small">
          No channels yet. Threads use Discord only in the channels on this
          list, and in their threads.
        </p>
      )}
      {channels && channels.length > 0 && (
        <ul className="list">
          {channels.map((channel) => (
            <li
              key={channel.id}
              className="row"
              aria-label={`Discord channel ${channel.name}`}
            >
              <span className="grow">
                #{channel.name}{" "}
                <span className="muted mono small">{channel.id}</span>
              </span>
              <button
                type="button"
                className="danger small"
                disabled={action.busy}
                onClick={() =>
                  void save(ids.filter((item) => item !== channel.id))
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {channels && (
        <form className="row wrap" onSubmit={add}>
          <input
            className="grow mono"
            aria-label="Channel ID"
            placeholder="Channel ID, such as 1234567890123456789"
            inputMode="numeric"
            value={draft}
            disabled={action.busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" disabled={action.busy}>
            Add channel
          </button>
        </form>
      )}
      <p className="muted small">
        To get a channel ID, turn on Developer Mode in Discord, then right-click
        the channel and select Copy Channel ID. The bot must be in the Discord
        server of the channel.
      </p>
    </fieldset>
  );
}
