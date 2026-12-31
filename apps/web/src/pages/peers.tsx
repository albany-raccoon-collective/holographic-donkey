import {
  type CreatePeerRequest,
  type CreatePeerTokenRequest,
  type CreatePeerTokenResponse,
  MCP_TOKEN_DEFAULT_EXPIRY_DAYS,
  MCP_TOKEN_EXPIRY_DAYS,
  type PeerListResponse,
  type PeerMessageListResponse,
  type PeerMessageView,
  type PeerMode,
  type PeerResponse,
  type PeerView,
  type UpdatePeerRequest,
  type User,
} from "@holographic-donkey/protocol";
import { type FormEvent, type ReactNode, useState } from "react";
import { ApiError, api, errorText, type Thread } from "../api.ts";
import { GuideLink } from "../guide.tsx";
import { forgetPeerNames } from "../peerNames.ts";
import { Link } from "../router.tsx";
import { SearchPicker } from "../SearchPicker.tsx";
import {
  ErrorText,
  Field,
  formatTime,
  threadProjectLabel,
  useAction,
  useLoad,
} from "../ui.tsx";

/** The lifetimes that the server takes for a peer token. */
type ExpiryDays = (typeof MCP_TOKEN_EXPIRY_DAYS)[number];

/** The modes, in the order of the menu, with what each one allows (#675). */
const MODES: [PeerMode, string, string][] = [
  [
    "off",
    "Off",
    "No thread can send to the peer. The peer can still send to its linked threads.",
  ],
  [
    "reply-only",
    "Reply only",
    "You can send first from a linked thread. Other threads can only reply to a message that the peer sent to them. Use this mode for a privileged session, such as a deploy agent.",
  ],
  ["open", "Open", "Also, the threads of each allowed sender can send first."],
];

const modeName = (mode: PeerMode) =>
  MODES.find(([value]) => value === mode)?.[1] ?? mode;

/** The warning for `open` mode (#709). */
function OpenWarning() {
  return (
    <p className="branch-warning" role="status">
      <strong>Open mode:</strong> the threads of every allowed sender can push
      text into the session. Never use open mode for a privileged session, such
      as a deploy agent.
    </p>
  );
}

/** "Alice (alice)", or "you" for the reader. */
type UserName = (userId: string) => string;
/** A thread of the reader, by ID, or undefined. */
type ThreadOf = (threadId: string) => Thread | undefined;

/** A peer error as a message: a second peer with one name gets 409. */
function peerErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "conflict") {
    return "You already have a peer with that name.";
  }
  return errorText(error);
}

/**
 * Settings › Peers (#709): the Claude Code sessions outside HD that the user
 * registers, each with one token, a mode, linked threads, and allowed senders.
 * The server returns a token's value only in the token response, so the value
 * lives only in the state of the peer's card. Every change asks for a recent
 * authentication.
 */
export function PeersPage({
  me,
  threads,
}: {
  me: User;
  /** The reader's threads, from the sidebar's list. */
  threads: Thread[] | undefined;
}) {
  const peers = useLoad(() => api.get<PeerListResponse>("/api/peers"), []);
  // A deleted thread cannot be linked, so it is not a choice.
  const choices = (threads ?? []).filter((thread) => !thread.deletedAt);
  const threadOf: ThreadOf = (id) =>
    threads?.find((thread) => thread.id === id);
  // The people the reader shares a thread with, and the reader.
  const people = new Map<string, User>([[me.id, me]]);
  for (const thread of threads ?? []) {
    for (const member of thread.members) people.set(member.id, member);
  }
  const userName: UserName = (id) => {
    if (id === me.id) return "you";
    const user = people.get(id);
    return user ? `${user.displayName} (${user.username})` : "Unknown user";
  };
  const changed = () => {
    forgetPeerNames();
    peers.reload();
  };

  return (
    <>
      <h1>Peers</h1>
      <p className="muted">
        <GuideLink page="peers.md">Read the guide</GuideLink>.
      </p>
      <section className="panel">
        <p className="muted">
          A peer is a Claude Code session outside HD, such as a deploy agent on
          another machine. Threads send it messages, and it replies, with its
          peer token on <code>{`${window.location.origin}/mcp`}</code>. Only you
          see your peers. Text from a peer shows in a thread as "From peer", not
          as a message from you.
        </p>
        <ErrorText error={peers.error} />
        {peers.data?.peers.length === 0 && (
          <p className="notice">No peers yet.</p>
        )}
        <ul className="cards">
          {peers.data?.peers.map((peer) => (
            <PeerCard
              key={peer.id}
              peer={peer}
              me={me}
              people={[...people.values()]}
              choices={choices}
              threadsLoaded={threads !== undefined}
              threadOf={threadOf}
              userName={userName}
              onChange={changed}
            />
          ))}
        </ul>
      </section>
      <NewPeerPanel
        me={me}
        people={[...people.values()]}
        choices={choices}
        onCreated={changed}
      />
    </>
  );
}

/** The parts of a peer that the create and edit forms set. */
type PeerForm = {
  name: string;
  description: string;
  mode: PeerMode;
  allowedSenderUserIds: string[];
  threadIds: string[];
};

/** The threads, the newest first (#884). */
const newestFirst = (threads: Thread[]) =>
  [...threads].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/** The fields of a peer form, for create and for edit. */
function PeerFields({
  form,
  setForm,
  me,
  people,
  choices,
}: {
  form: PeerForm;
  setForm: (form: PeerForm) => void;
  me: User;
  people: User[];
  choices: Thread[];
}) {
  const toggle = (list: string[], id: string, on: boolean) =>
    on ? [...list, id] : list.filter((item) => item !== id);
  // Keep a sender that is not a choice now, so that a save does not drop it.
  const senderIds = [
    ...people.map((user) => user.id),
    ...form.allowedSenderUserIds.filter(
      (id) => !people.some((user) => user.id === id),
    ),
  ];
  const personLabel = (id: string) => {
    if (id === me.id) return `${me.displayName} (you)`;
    const user = people.find((p) => p.id === id);
    return user ? `${user.displayName} (${user.username})` : "Unknown user";
  };
  return (
    <>
      <Field
        label="Name"
        hint="Such as chocolate-deploy: letters, digits, - and _, 64 at most."
      >
        <input
          required
          maxLength={64}
          pattern="[A-Za-z0-9_\-]{1,64}"
          value={form.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
        />
      </Field>
      <Field
        label="Description"
        hint="One line. Agents that can send to the peer see it."
      >
        <input
          maxLength={500}
          value={form.description}
          onChange={(event) =>
            setForm({ ...form, description: event.target.value })
          }
        />
      </Field>
      <fieldset className="radios">
        <legend>Mode</legend>
        {MODES.map(([value, label, about]) => (
          <label key={value} className="check">
            <input
              type="radio"
              name="mode"
              value={value}
              checked={form.mode === value}
              onChange={() => setForm({ ...form, mode: value })}
            />
            <span>
              <strong>{label}</strong> <span className="muted">{about}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {form.mode === "open" && <OpenWarning />}
      <fieldset className="radios">
        <legend>Linked threads</legend>
        <p className="muted small">
          A linked thread can send to the peer first in each mode except Off,
          and the peer can send to it. You must be a member of the thread.
        </p>
        {choices.length === 0 && <p className="muted">You have no threads.</p>}
        <SearchPicker
          label="Search threads to link"
          placeholder="Search by title, project, repo, or ID"
          items={newestFirst(choices)}
          chosen={form.threadIds}
          onChange={(threadIds) => setForm({ ...form, threadIds })}
          idOf={(thread) => thread.id}
          nameOf={(thread) => thread.title}
          searchText={(thread) => [
            thread.title,
            thread.projectName ?? "",
            thread.repo ?? "",
            thread.id,
          ]}
          describe={(thread) => (
            <>
              {thread.title}{" "}
              <span className="muted small">{threadProjectLabel(thread)}</span>
            </>
          )}
          // With no threads, "You have no threads." is the one empty state.
          noneChosen={choices.length > 0 ? "No linked threads." : undefined}
          unknownLabel={() => (
            <span className="muted">A thread you cannot see</span>
          )}
        />
      </fieldset>
      <fieldset className="radios">
        <legend>Allowed senders</legend>
        <p className="muted small">
          In open mode, the threads of these people can send first. The list has
          the people you share a thread with.
        </p>
        {senderIds.map((id) => (
          <label key={id} className="check">
            <input
              type="checkbox"
              checked={form.allowedSenderUserIds.includes(id)}
              onChange={(event) =>
                setForm({
                  ...form,
                  allowedSenderUserIds: toggle(
                    form.allowedSenderUserIds,
                    id,
                    event.target.checked,
                  ),
                })
              }
            />
            {personLabel(id)}
          </label>
        ))}
      </fieldset>
    </>
  );
}

/** The expiry menu of a new token. */
function ExpirySelect({
  value,
  onChange,
}: {
  value: ExpiryDays;
  onChange: (days: ExpiryDays) => void;
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(Number(event.target.value) as ExpiryDays)}
    >
      {MCP_TOKEN_EXPIRY_DAYS.map((days) => (
        <option key={days} value={days}>
          {days} days
        </option>
      ))}
    </select>
  );
}

/** Makes the token of `peerId`, which revokes the token before it. */
async function makeToken(peerId: string, days: ExpiryDays): Promise<string> {
  const { value } = await api.sensitive(() =>
    api.post<CreatePeerTokenResponse>(
      `/api/peers/${encodeURIComponent(peerId)}/token`,
      { expiresInDays: days } satisfies CreatePeerTokenRequest,
    ),
  );
  return value;
}

/** The new token's value, shown one time, with Copy and Done. */
function NewToken({ value, onDone }: { value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="invite-new">
      <p>
        <strong>Copy this token now.</strong> The page cannot show it again.
        Give it to the hd-peer server of the session. Do not put it in a command
        line.
      </p>
      <div className="row">
        <input
          className="grow mono"
          readOnly
          aria-label="New peer token"
          value={value}
          onFocus={(event) => event.target.select()}
        />
        <button
          type="button"
          onClick={() =>
            navigator.clipboard.writeText(value).then(() => setCopied(true))
          }
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className="primary" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

function NewPeerPanel({
  me,
  people,
  choices,
  onCreated,
}: {
  me: User;
  people: User[];
  choices: Thread[];
  onCreated: () => void;
}) {
  const empty: PeerForm = {
    name: "",
    description: "",
    mode: "off",
    allowedSenderUserIds: [me.id],
    threadIds: [],
  };
  const [form, setForm] = useState(empty);
  const [days, setDays] = useState<ExpiryDays>(MCP_TOKEN_DEFAULT_EXPIRY_DAYS);
  const [created, setCreated] = useState<{
    name: string;
    value: string;
  } | null>(null);
  const action = useAction();

  const create = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const { peer } = await api.sensitive(() =>
        api.post<PeerResponse>("/api/peers", {
          ...form,
          description: form.description.trim(),
        } satisfies CreatePeerRequest),
      );
      setForm(empty);
      onCreated();
      // The peer exists now. If the token fails, its card has New token.
      const value = await makeToken(peer.id, days);
      setCreated({ name: peer.name, value });
      onCreated();
    }, peerErrorText);
  };

  return (
    <section className="panel">
      <h2>New peer</h2>
      <ErrorText error={action.error} />
      {created && (
        <>
          <p>
            The peer <strong>{created.name}</strong> is ready.
          </p>
          <NewToken value={created.value} onDone={() => setCreated(null)} />
        </>
      )}
      <form className="stack narrow" onSubmit={create}>
        <PeerFields
          form={form}
          setForm={setForm}
          me={me}
          people={people}
          choices={choices}
        />
        <Field label="Token expires after">
          <ExpirySelect value={days} onChange={setDays} />
        </Field>
        <button type="submit" className="primary" disabled={action.busy}>
          Create peer
        </button>
      </form>
    </section>
  );
}

/** The fields of `next` that differ from `peer`, for a PATCH. */
function changes(peer: PeerView, next: PeerForm): UpdatePeerRequest {
  const same = (a: string[], b: string[]) =>
    a.length === b.length && a.every((item) => b.includes(item));
  const body: UpdatePeerRequest = {};
  if (next.name !== peer.name) body.name = next.name;
  const description = next.description.trim();
  if (description !== peer.description) body.description = description;
  if (next.mode !== peer.mode) body.mode = next.mode;
  if (!same(next.threadIds, peer.threadIds)) body.threadIds = next.threadIds;
  if (!same(next.allowedSenderUserIds, peer.allowedSenderUserIds)) {
    body.allowedSenderUserIds = next.allowedSenderUserIds;
  }
  return body;
}

function PeerCard({
  peer,
  me,
  people,
  choices,
  threadsLoaded,
  threadOf,
  userName,
  onChange,
}: {
  peer: PeerView;
  me: User;
  people: User[];
  choices: Thread[];
  /** False while the thread list is not loaded, or its load failed. */
  threadsLoaded: boolean;
  threadOf: ThreadOf;
  userName: UserName;
  onChange: () => void;
}) {
  const [editing, setEditing] = useState<PeerForm | null>(null);
  const [days, setDays] = useState<ExpiryDays>(MCP_TOKEN_DEFAULT_EXPIRY_DAYS);
  const [value, setValue] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const action = useAction();
  const path = `/api/peers/${encodeURIComponent(peer.id)}`;
  // A linked thread that is not a choice now: deleted, or the owner left it.
  // The server refuses it in a PATCH, so the Edit form drops it (#709).
  // With no thread list, nothing is known to be gone, so all IDs stay.
  const isChoice = (id: string) =>
    !threadsLoaded || choices.some((thread) => thread.id === id);
  const unavailable = peer.threadIds.filter((id) => !isChoice(id)).length;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const body = changes(peer, editing);
    if (Object.keys(body).length === 0) {
      setEditing(null);
      return;
    }
    action.run(async () => {
      await api.sensitive(() => api.patch<PeerResponse>(path, body));
      setEditing(null);
      onChange();
    }, peerErrorText);
  };
  const token = () =>
    action.run(async () => {
      setValue(await makeToken(peer.id, days));
      onChange();
    });
  const remove = () => {
    if (
      !confirm(
        `Delete the peer "${peer.name}"? Its token stops working, and its messages that wait expire.`,
      )
    ) {
      return;
    }
    action.run(async () => {
      await api.sensitive(() => api.delete(path));
      onChange();
    });
  };

  const live = peer.token !== null && !peer.token.expired;
  const list = (items: ReactNode[]) =>
    items.length === 0 ? (
      <span className="muted">none</span>
    ) : (
      items.flatMap((item, i) => (i === 0 ? [item] : [", ", item]))
    );

  return (
    <li className="panel peer" aria-label={`Peer ${peer.name}`}>
      <h3>
        {peer.name}
        <span className={`badge mode-${peer.mode}`}>{modeName(peer.mode)}</span>
        {peer.token === null && <span className="badge">No token</span>}
        {peer.token?.expired && <span className="badge">Token expired</span>}
      </h3>
      {peer.description && <p>{peer.description}</p>}
      {peer.mode === "open" && <OpenWarning />}
      <p className="muted small">
        Created {formatTime(peer.createdAt)}
        {peer.token && (
          <>
            {" "}
            · token {peer.token.expired ? "expired" : "expires"}{" "}
            {formatTime(peer.token.expiresAt)} · last used{" "}
            {formatTime(peer.token.lastUsedAt)}
          </>
        )}
      </p>
      <p className="small">
        Linked threads:{" "}
        {list(
          peer.threadIds.map((id) => {
            const thread = threadOf(id);
            return thread ? (
              <Link key={id} to={`/threads/${encodeURIComponent(id)}`}>
                {thread.title}
              </Link>
            ) : (
              <span key={id} className="muted">
                a thread you cannot see
              </span>
            );
          }),
        )}
      </p>
      <p className="small">
        Allowed senders: {list(peer.allowedSenderUserIds.map(userName))}
      </p>
      <ErrorText error={action.error} />
      {value && <NewToken value={value} onDone={() => setValue(null)} />}
      {editing ? (
        <form className="stack narrow" onSubmit={save}>
          {unavailable > 0 && (
            <p className="branch-warning" role="status">
              {unavailable === 1
                ? "1 linked thread is no longer available and will be removed when you save."
                : `${unavailable} linked threads are no longer available and will be removed when you save.`}
            </p>
          )}
          <PeerFields
            form={editing}
            setForm={setEditing}
            me={me}
            people={people}
            choices={choices}
          />
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              Save
            </button>
            <button type="button" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="row">
          <button
            type="button"
            onClick={() =>
              setEditing({
                name: peer.name,
                description: peer.description,
                mode: peer.mode,
                allowedSenderUserIds: peer.allowedSenderUserIds,
                threadIds: peer.threadIds.filter(isChoice),
              })
            }
          >
            Edit
          </button>
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the select is inside the label. */}
          <label className="row">
            <span className="muted small">Token expires after</span>
            <ExpirySelect value={days} onChange={setDays} />
          </label>
          <button type="button" disabled={action.busy} onClick={token}>
            {live ? "Rotate token" : "New token"}
          </button>
          <button type="button" onClick={() => setShowLog(!showLog)}>
            {showLog ? "Hide messages" : "Messages"}
          </button>
          <button
            type="button"
            className="danger"
            disabled={action.busy}
            onClick={remove}
          >
            Delete
          </button>
        </div>
      )}
      {showLog && <MessageLog peerId={peer.id} threadOf={threadOf} />}
    </li>
  );
}

const DIRECTIONS: Record<PeerMessageView["direction"], string> = {
  "to-peer": "To the peer",
  "from-peer": "From the peer",
};

/** The peer's newest messages, with their states and no text (#709). */
function MessageLog({
  peerId,
  threadOf,
}: {
  peerId: string;
  threadOf: ThreadOf;
}) {
  const log = useLoad(
    () =>
      api.get<PeerMessageListResponse>(
        `/api/peers/${encodeURIComponent(peerId)}/messages`,
      ),
    [peerId],
  );
  return (
    <div className="peer-log">
      <h4>Messages</h4>
      <p className="muted small">
        The newest 200, newest first. The page does not show their text.
      </p>
      <ErrorText error={log.error} />
      {log.data?.messages.length === 0 && (
        <p className="notice">No messages yet.</p>
      )}
      {log.data && log.data.messages.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Sent</th>
              <th>Direction</th>
              <th>Thread</th>
              <th className="num">Hop</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {log.data.messages.map((message) => {
              const thread = threadOf(message.threadId);
              return (
                <tr key={message.id} data-message-id={message.id}>
                  <td>{formatTime(message.createdAt)}</td>
                  <td>
                    {DIRECTIONS[message.direction]}
                    {message.inReplyTo && (
                      <span className="muted small"> (a reply)</span>
                    )}
                  </td>
                  <td>
                    {thread ? (
                      <Link
                        to={`/threads/${encodeURIComponent(message.threadId)}`}
                      >
                        {thread.title}
                      </Link>
                    ) : (
                      <span className="muted">A thread you cannot see</span>
                    )}
                  </td>
                  <td className="num">{message.hopCount}</td>
                  <td>
                    <span className={`badge state-${message.state}`}>
                      {message.state}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
