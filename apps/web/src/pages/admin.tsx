import {
  type AdminAutoUpdateResponse,
  type AdminHostListResponse,
  type AdminInviteListResponse,
  type AdminThreadVisibilityResponse,
  type AdminUserListResponse,
  type CreateInviteResponse,
  type ForgetHostRequest,
  type ForgetHostResponse,
  MAX_CONCURRENT_TURNS_LIMIT,
  type SetAdminThreadVisibilityRequest,
  type SetMaxConcurrentTurnsRequest,
  type SetMaxConcurrentTurnsResponse,
} from "@holographic-donkey/protocol";
import { type FormEvent, useState } from "react";
import {
  type AdminUser,
  ApiError,
  type AutoUpdateInfo,
  api,
  type HostInfo,
} from "../api.ts";
import { Link } from "../router.tsx";
import { VisibilityForm } from "../thread/Visibility.tsx";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

/**
 * Admin: auto-update, the default thread visibility, hosts, users, and
 * invite links. Every admin route needs recent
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
  // The host that the forget dialog is open for, and the last forget result.
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [forgot, setForgot] = useState<{
    hostId: string;
    result: ForgetHostResponse;
  } | null>(null);
  const users = data.data?.[0].users ?? [];
  const invites = data.data?.[1].invites ?? [];
  const hosts = data.data?.[2].hosts ?? [];
  const nameOf = (id: string | null) =>
    users.find((user) => user.id === id)?.username ?? "unknown";

  return (
    <>
      <h1>Admin</h1>
      <p>
        <Link to="/admin/integrations">Integrations</Link>
        <span className="muted"> · the Discord bot</span>
      </p>
      <ErrorText error={data.error ?? action.error} />
      {data.data && <AutoUpdatePanel state={data.data[3].autoUpdate} />}
      <HostFailureWarnings hosts={hosts} />
      <ThreadVisibilityDefault />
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
              <th />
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
                <td className="num">
                  {!host.connected && (
                    <button
                      type="button"
                      className="danger small"
                      onClick={() => {
                        setForgot(null);
                        setForgetting(host.id);
                      }}
                    >
                      Forget host
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {forgot && (
          <p className="ok small" role="status">
            {forgotText(forgot.hostId, forgot.result)}
          </p>
        )}
        {forgetting && (
          <ForgetHostDialog
            hostId={forgetting}
            onClose={() => setForgetting(null)}
            onForgot={(result) => {
              setForgetting(null);
              setForgot({ hostId: forgetting, result });
              data.reload();
            }}
            onConnected={data.reload}
          />
        )}
        {data.data && hosts.length === 0 && (
          <p className="muted">
            No hosts yet. Add one with <code>hd host add</code>.
          </p>
        )}
        {hosts.length > 0 && <HostAutoUpdateTable hosts={hosts} />}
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

/** The text of the forget dialog: what a forget deletes and what it keeps. */
export const FORGET_HOST_WARNING =
  "Use this only for a host that is gone for good. Each husk on this host is deleted. Work in these husks that was not pushed to GitHub is lost. Queued and running turns of these husks fail. The next message to each of their threads starts a new husk on another host, from the commits on GitHub. The host stays in this list with its token.";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The result line after a forget, with the counts of the server's answer. */
export function forgotText(hostId: string, result: ForgetHostResponse) {
  return `Forgot host ${hostId}: ${plural(result.husks, "husk")} deleted, ${plural(result.turns, "turn")} failed.`;
}

/**
 * Asks the admin to confirm, then forgets a host that is not connected
 * (#1006). The route needs recent authentication. If the host connected
 * meanwhile, the server answers 409 `host-connected`: the dialog shows its
 * text, and the page loads the hosts again, so the button goes away.
 */
function ForgetHostDialog({
  hostId,
  onClose,
  onForgot,
  onConnected,
}: {
  hostId: string;
  onClose: () => void;
  onForgot: (result: ForgetHostResponse) => void;
  onConnected: () => void;
}) {
  const action = useAction();
  const forget = () =>
    action.run(async () => {
      try {
        const result = await api.sensitive(() =>
          api.post<ForgetHostResponse>(
            `/api/admin/hosts/${encodeURIComponent(hostId)}/forget`,
            {} satisfies ForgetHostRequest,
          ),
        );
        onForgot(result);
      } catch (cause) {
        if (cause instanceof ApiError && cause.code === "host-connected") {
          onConnected();
        }
        throw cause;
      }
    });
  return (
    <div className="overlay">
      <div
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="forget-host-title"
      >
        <h2 id="forget-host-title">
          Forget host <code>{hostId}</code>?
        </h2>
        <p>{FORGET_HOST_WARNING}</p>
        <ErrorText error={action.error} />
        <div className="row">
          <span className="grow" />
          <button type="button" disabled={action.busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="danger"
            disabled={action.busy}
            onClick={forget}
          >
            Forget host
          </button>
        </div>
      </div>
    </div>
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

/**
 * The visibility that a new thread takes (#718). A change applies to new
 * threads only. Each creator can still change the visibility of a thread.
 */
function ThreadVisibilityDefault() {
  // It loads apart from the rest of the page, so a failure here hides only
  // this panel.
  const loaded = useLoad(
    () =>
      api.sensitive(() =>
        api.get<AdminThreadVisibilityResponse>("/api/admin/thread-visibility"),
      ),
    [],
  );
  const [changed, setChanged] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const current = changed ?? loaded.data?.defaultVisibility;
  return (
    <section className="panel" aria-label="Default thread visibility">
      <h2>Default thread visibility</h2>
      <p className="muted small">
        Each new thread takes this visibility. Existing threads keep theirs. The
        creator of a thread can change it on the thread page. A subthread always
        takes the visibility of the thread that owns its husk.
      </p>
      <ErrorText error={loaded.error} />
      {current !== undefined && (
        <VisibilityForm
          current={current}
          label="Default thread visibility"
          onSave={async (level) => {
            setSaved(false);
            const result = await api.put<AdminThreadVisibilityResponse>(
              "/api/admin/thread-visibility",
              {
                defaultVisibility: level,
              } satisfies SetAdminThreadVisibilityRequest,
            );
            setChanged(result.defaultVisibility);
            setSaved(true);
          }}
        />
      )}
      {saved && (
        <p className="ok small" role="status">
          Saved
        </p>
      )}
    </section>
  );
}

/**
 * A report older than this shows as "no report since <time>" (3a on #691):
 * 3 checks of the timer, which sends a report every 5 minutes.
 */
export const HOST_REPORT_STALE_MS = 15 * 60 * 1000;

/** The first 12 characters of a commit, as hd-setup shows it. */
const shortCommit = (sha: string) => sha.slice(0, 12);

/**
 * A warning for each host whose last auto-update report has a failure (4a on
 * #691), as the control plane's failure shows in the Auto-update panel. All
 * report text is the host's text, so it renders as text, never as HTML.
 */
function HostFailureWarnings({ hosts }: { hosts: HostInfo[] }) {
  const failed = hosts.flatMap((host) => {
    const failure = host.autoUpdate?.report.failed;
    return failure ? [{ id: host.id, failure }] : [];
  });
  if (failed.length === 0) return null;
  return (
    <section className="panel">
      <h2>Host auto-update</h2>
      {failed.map(({ id, failure }) => (
        <p key={id} className="error report-text" role="alert">
          The last auto-update of host <code>{id}</code> failed
          {failure.at && <> on {formatTime(failure.at)}</>}: {failure.reason}
        </p>
      ))}
      <p className="muted small">
        Fix the cause, then turn auto-update on again on that machine:{" "}
        <code>sudo deploy/hd-setup auto-update on</code>
      </p>
    </section>
  );
}

/**
 * The last auto-update report of each host (#703, option A of #691), from
 * `PUT /hosts/auto-update`. The server keeps only the last report.
 */
function HostAutoUpdateTable({ hosts }: { hosts: HostInfo[] }) {
  const now = Date.now();
  return (
    <>
      <h3 className="host-auto-update-title">Auto-update of each host</h3>
      <p className="muted small">
        The auto-update timer of each second machine sends a report after each
        check, every 5 minutes. A report older than 15 minutes shows as no
        report.
      </p>
      <table className="host-auto-update">
        <thead>
          <tr>
            <th>Host</th>
            <th>Registration</th>
            <th>Auto-update</th>
            <th>Last check</th>
            <th>Last result</th>
            <th>Deployed commit</th>
          </tr>
        </thead>
        <tbody>
          {hosts.map((host) => (
            <HostAutoUpdateRow key={host.id} host={host} now={now} />
          ))}
        </tbody>
      </table>
    </>
  );
}

/**
 * The registration state of a host from the live hub (#733). The server holds
 * it in memory only, so a refusal is not shown after a server restart until
 * the host agent tries to register again.
 */
function RegistrationCell({ host }: { host: HostInfo }) {
  if (host.registration === "refused-protocol") {
    return (
      <td data-registration="refused-protocol">
        <span className="badge refused">Refused: protocol version</span>
        <div className="muted small">
          Update the host agent:{" "}
          <code>sudo ~/holographic-donkey/deploy/hd-setup update</code> on that
          machine
        </div>
      </td>
    );
  }
  return (
    <td data-registration={host.registration}>
      {host.connected ? (
        <span className="badge running">Connected</span>
      ) : (
        <span className="badge">Disconnected</span>
      )}
    </td>
  );
}

function HostAutoUpdateRow({ host, now }: { host: HostInfo; now: number }) {
  const autoUpdate = host.autoUpdate ?? null;
  const registration = <RegistrationCell host={host} />;
  if (autoUpdate === null) {
    return (
      <tr data-host={host.id}>
        <td className="mono">{host.id}</td>
        {registration}
        <td colSpan={4} className="muted">
          No report yet
        </td>
      </tr>
    );
  }
  const { report, receivedAt } = autoUpdate;
  const stale = now - Date.parse(receivedAt) > HOST_REPORT_STALE_MS;
  return (
    <tr data-host={host.id}>
      <td className="mono">{host.id}</td>
      {registration}
      <td>
        {report.on ? (
          <span className="badge running">On</span>
        ) : (
          <span className="badge">Off</span>
        )}
        {stale && (
          <div className="error small" data-stale="">
            No report since {formatTime(receivedAt)}
          </div>
        )}
      </td>
      <td>{formatTime(report.lastCheck)}</td>
      <td className="report-text">
        {report.lastResult ?? <span className="muted">None</span>}
        {report.failed && (
          <div className="error small" data-failed="">
            Failed
            {report.failed.at && <> on {formatTime(report.failed.at)}</>}:{" "}
            {report.failed.reason}
          </div>
        )}
      </td>
      <td className="mono">
        {report.deployedCommit ? (
          <span title={report.deployedCommit}>
            {shortCommit(report.deployedCommit)}
          </span>
        ) : (
          <span className="muted">Unknown</span>
        )}
      </td>
    </tr>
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
