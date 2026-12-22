import {
  type AdminAutoUpdateResponse,
  type AdminHostListResponse,
  type AdminInviteListResponse,
  type AdminUserListResponse,
  type CreateInviteResponse,
  MAX_CONCURRENT_TURNS_LIMIT,
  type SetMaxConcurrentTurnsRequest,
  type SetMaxConcurrentTurnsResponse,
} from "@holographic-donkey/protocol";
import { type FormEvent, useState } from "react";
import {
  type AdminUser,
  type AutoUpdateInfo,
  api,
  type HostInfo,
} from "../api.ts";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

/**
 * Admin: auto-update, hosts, users, and invite links. Every admin route needs recent
 * authentication, so loading this page can show the reauth prompt.
 */
export function AdminPage({ currentUserId }: { currentUserId: string }) {
  const data = useLoad(
    () =>
      api.sensitive(() =>
        Promise.all([
          api.get<AdminUserListResponse>("/api/admin/users"),
          api.get<AdminInviteListResponse>("/api/admin/invites"),
          api.get<AdminHostListResponse>("/api/admin/hosts"),
          api.get<AdminAutoUpdateResponse>("/api/admin/auto-update"),
        ]),
      ),
    [],
  );
  // The invite URL holds its token, and the server shows it only once.
  const [newInvite, setNewInvite] = useState<{
    url: string;
    expiresAt: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const action = useAction();
  const users = data.data?.[0].users ?? [];
  const invites = data.data?.[1].invites ?? [];
  const hosts = data.data?.[2].hosts ?? [];
  const nameOf = (id: string | null) =>
    users.find((user) => user.id === id)?.username ?? "unknown";

  return (
    <>
      <h1>Admin</h1>
      <ErrorText error={data.error ?? action.error} />
      {data.data && <AutoUpdatePanel state={data.data[3].autoUpdate} />}
      <section className="panel">
        <h2>Invite links</h2>
        <p className="muted">
          A link makes one account. It works one time and expires after 24
          hours.
        </p>
        {newInvite ? (
          <div className="invite-new">
            <p>
              <strong>Copy this link now.</strong> It is shown only once.
            </p>
            <div className="row">
              <input
                className="grow mono"
                readOnly
                aria-label="Invite link"
                value={newInvite.url}
                onFocus={(event) => event.target.select()}
              />
              <button
                type="button"
                onClick={() =>
                  navigator.clipboard
                    .writeText(newInvite.url)
                    .then(() => setCopied(true))
                }
              >
                {copied ? "Copied" : "Copy"}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setNewInvite(null);
                  setCopied(false);
                }}
              >
                Done
              </button>
            </div>
            <p className="muted small">
              Expires {formatTime(newInvite.expiresAt)}.
            </p>
          </div>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const { invite } = await api.sensitive(() =>
                  api.post<CreateInviteResponse>("/api/admin/invites"),
                );
                setNewInvite(invite);
                data.reload();
              })
            }
          >
            Make an invite link
          </button>
        )}
        <table>
          <thead>
            <tr>
              <th>Made</th>
              <th>Expires</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => {
              const expired = Date.parse(invite.expiresAt) < Date.now();
              return (
                <tr key={invite.id}>
                  <td>{formatTime(invite.createdAt)}</td>
                  <td>{formatTime(invite.expiresAt)}</td>
                  <td>
                    {invite.usedAt
                      ? `Used by ${nameOf(invite.usedByUserId)}`
                      : expired
                        ? "Expired"
                        : "Open"}
                  </td>
                  <td className="num">
                    {!invite.usedAt && (
                      <button
                        type="button"
                        className="danger small"
                        disabled={action.busy}
                        onClick={() =>
                          action.run(async () => {
                            await api.sensitive(() =>
                              api.delete(
                                `/api/admin/invites/${encodeURIComponent(invite.id)}`,
                              ),
                            );
                            data.reload();
                          })
                        }
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      <section className="panel">
        <h2>Hosts</h2>
        <p className="muted small">
          Connected is the live state of each host agent's connection. Free
          shows the host's last capacity report.
        </p>
        <table>
          <thead>
            <tr>
              <th>Host</th>
              <th>Connection</th>
              <th>CPUs free</th>
              <th>Memory free</th>
              <th>Disk free</th>
              <th>GPUs free</th>
              <th className="num">Husks</th>
            </tr>
          </thead>
          <tbody>
            {hosts.map((host) => (
              <tr key={host.id}>
                <td className="mono">{host.id}</td>
                <td>
                  {host.connected ? (
                    <>
                      <span className="badge running">Connected</span>{" "}
                      <span className="muted small">
                        since {formatTime(host.connectedSince)}
                      </span>
                    </>
                  ) : (
                    <span className="badge">Disconnected</span>
                  )}
                </td>
                <CapacityCells capacity={host.capacity} />
                <td className="num">{host.husks}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.data && hosts.length === 0 && (
          <p className="muted">
            No hosts yet. Add one with <code>hd host add</code>.
          </p>
        )}
      </section>
      <section className="panel">
        <h2>Users</h2>
        <p className="muted small">
          Max running turns is how many turns a user can have running at one
          time, on all threads. More turns wait in the queue. Leave the field
          empty to use the server default.
        </p>
        <table>
          <thead>
            <tr>
              <th>User</th>
              <th>Second factor</th>
              <th>Max running turns</th>
              <th>Joined</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id}>
                <td>
                  <strong>{user.displayName}</strong>{" "}
                  <span className="muted">@{user.username}</span>
                  {user.isAdmin && <span className="badge">Admin</span>}
                </td>
                <td>{user.hasSecondFactor ? "Yes" : "Not set up"}</td>
                <td>
                  <CapControl user={user} />
                </td>
                <td>{formatTime(user.createdAt)}</td>
                <td className="num">
                  {user.id !== currentUserId && user.hasSecondFactor && (
                    <button
                      type="button"
                      className="danger small"
                      disabled={action.busy}
                      onClick={() => {
                        if (
                          !confirm(
                            `Reset the second factor of ${user.username}? This logs them out, and they must set up a new one.`,
                          )
                        ) {
                          return;
                        }
                        action.run(async () => {
                          await api.sensitive(() =>
                            api.post(
                              `/api/admin/users/${encodeURIComponent(user.id)}/reset-second-factor`,
                            ),
                          );
                          data.reload();
                        });
                      }}
                    >
                      Reset second factor
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

/**
 * Whether auto-update is on, and the last failed auto-update (#67). hd-setup
 * turns auto-update off after a failure, until a person turns it on again.
 */
function AutoUpdatePanel({ state }: { state: AutoUpdateInfo }) {
  return (
    <section className="panel">
      <h2>Auto-update</h2>
      {state === null ? (
        <p className="muted">
          Auto-update is unknown. The server cannot read the status that{" "}
          <code>hd-setup</code> writes after each auto-update check.
        </p>
      ) : (
        <p>
          Auto-update is{" "}
          {state.on ? (
            <span className="badge running">On</span>
          ) : (
            <span className="badge">Off</span>
          )}
          {state.lastCheck && (
            <span className="muted small">
              {" "}
              Last check {formatTime(state.lastCheck)}.
            </span>
          )}
        </p>
      )}
      {state?.failed && (
        <>
          <p className="error" role="alert">
            The last auto-update failed
            {state.failed.at && <> on {formatTime(state.failed.at)}</>}:{" "}
            {state.failed.reason}
          </p>
          <p className="muted small">
            Fix the cause, then turn auto-update on again on the machine:{" "}
            <code>sudo deploy/hd-setup auto-update on</code>
          </p>
        </>
      )}
    </section>
  );
}

/** The cells of a host's last capacity report, as free of total. */
function CapacityCells({ capacity }: { capacity: HostInfo["capacity"] }) {
  if (!capacity) {
    return (
      <td colSpan={4} className="muted">
        No report yet
      </td>
    );
  }
  const gib = (mib: number) => Math.round((mib / 1024) * 10) / 10;
  const { cpus, memoryMiB, diskGiB, gpus } = capacity;
  return (
    <>
      <td>
        {cpus.free} of {cpus.total}
      </td>
      <td>
        {gib(memoryMiB.free)} of {gib(memoryMiB.total)} GiB
      </td>
      <td>
        {diskGiB.free} of {diskGiB.total} GiB
      </td>
      <td>
        {gpus.filter((gpu) => gpu.free).length} of {gpus.length}
      </td>
    </>
  );
}

/**
 * Sets how many turns a user can have running at one time, as the sender,
 * across all threads. An empty field sets the server default.
 */
function CapControl({ user }: { user: AdminUser }) {
  const [value, setValue] = useState(
    user.maxConcurrentTurns === null ? "" : String(user.maxConcurrentTurns),
  );
  const [saved, setSaved] = useState<string | null>(null);
  const action = useAction();
  const save = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const cap = value.trim() === "" ? null : Number(value);
      const result = await api.sensitive(() =>
        api.put<SetMaxConcurrentTurnsResponse>(
          `/api/admin/users/${encodeURIComponent(user.id)}/max-concurrent-turns`,
          { maxConcurrentTurns: cap } satisfies SetMaxConcurrentTurnsRequest,
        ),
      );
      setSaved(
        result.maxConcurrentTurns === null
          ? `Saved: the default, ${result.defaultMaxConcurrentTurns}`
          : "Saved",
      );
    });
  };
  return (
    <form className="row cap" onSubmit={save}>
      <input
        type="number"
        min={1}
        max={MAX_CONCURRENT_TURNS_LIMIT}
        step={1}
        className="cap-input"
        aria-label={`Max running turns for ${user.username}`}
        placeholder="Default"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          setSaved(null);
        }}
      />
      <button type="submit" className="small" disabled={action.busy}>
        Save
      </button>
      {saved && (
        <span className="ok small" role="status">
          {saved}
        </span>
      )}
      <ErrorText error={action.error} />
    </form>
  );
}
