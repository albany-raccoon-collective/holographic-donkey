import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ApiError,
  type ApiTurn,
  api,
  type Effort,
  errorText,
  type Husk,
  type ModelChoice,
  type Project,
  type SecretInfo,
  type Thread,
  type User,
} from "../api.ts";
import { MESSAGE_TEXT_MAX, THREAD_TITLE_MAX } from "../limits.ts";
import { Link, navigate } from "../router.tsx";
import { GithubSubscriptionsPanel } from "../thread/GithubSubscriptionsPanel.tsx";
import {
  HarnessBadge,
  HarnessSelect,
  HarnessSwitch,
  harnessCapabilities,
  harnessField,
  harnessName,
  useHarnessChoice,
} from "../thread/Harness.tsx";
import { HostOfflineNotice } from "../thread/HostStatus.tsx";
import { PendingWakeupsPanel } from "../thread/PendingWakeupsPanel.tsx";
import { PinButton } from "../thread/Pin.tsx";
import { ServicesPanel } from "../thread/ServicesPanel.tsx";
import { type MemberThread, SourceMark } from "../thread/SourceMark.tsx";
import { TerminalTab } from "../thread/TerminalTab.tsx";
import { isSubthread, ThreadFamily } from "../thread/ThreadFamily.tsx";
import { ThreadTimeline } from "../thread/ThreadTimeline.tsx";
import { useFollowLatest } from "../thread/useFollowLatest.ts";
import { useThreadStream } from "../thread/useThreadStream.tsx";
import {
  canWrite,
  PublicBadge,
  VisibilityPanel,
} from "../thread/Visibility.tsx";
import {
  EffortSelect,
  ErrorText,
  formatTime,
  ModelSelect,
  modelLabel,
  projectLabel,
  threadProjectLabel,
  useAction,
  useLoad,
} from "../ui.tsx";
import { PortalsPanel } from "./portals.tsx";

const huskLabels: Record<string, string> = {
  pending: "Husk pending",
  creating: "Starting husk",
  running: "Husk running",
  paused: "Husk paused",
  stopped: "Husk stopped",
  // A Delete husk runs in the background (#780).
  deleting: "Deleting husk…",
  deleted: "Husk deleted",
  failed: "Husk failed",
};

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** The delete warning shows in the last 3 days before the husk is deleted. */
const DELETE_WARNING_MS = 3 * DAY_MS;

/** What the thread header and the sidebar say about the husk. */
export function huskLabel(husk: Husk | null, preparing: boolean): string {
  if (preparing) return "Preparing the project";
  if (!husk) return "No husk yet";
  // A state that this page does not know, such as one from a newer server.
  return Object.hasOwn(huskLabels, husk.state)
    ? (huskLabels[husk.state] as string)
    : "Husk state unknown";
}

// The server's text for a `secrets-too-large` notice names only the project
// secrets, because every member reads it (#111). The thread creator may also
// see that their own personal secrets count.
const SECRETS_TOO_LARGE_FOR_CREATOR =
  "The husk's secrets are over the 1 MiB limit, so the husk started without them. Your personal secrets and the project secrets count toward this limit.";

/** Why the next turn waits while the project is prepared, in words. */
const TEMPLATE_WAIT_TEXT =
  "The project is being prepared. The next turn starts when it is ready. This can take some minutes.";

/** Why a queued turn waits, in words. */
function waitText(turn: ApiTurn, isMe: boolean, name: string): string | null {
  switch (turn.waiting) {
    case "cap":
      return isMe
        ? "You already have your maximum number of running turns. This turn starts when one of your turns ends."
        : `${name} already has their maximum number of running turns. This turn starts when one of their turns ends.`;
    case "room":
      return "No host has room for a husk now, or the host with this thread's saved work is full or offline. This turn starts when room comes back.";
    case "template":
      return TEMPLATE_WAIT_TEXT;
    case "husk":
      return "A turn of another thread runs in the same husk. The turns of one husk run one at a time, so this turn starts when that turn ends.";
    case null:
      return null;
    default:
      // A reason that this page does not know, such as one from a newer server.
      return "This turn waits to start.";
  }
}

/** The start page, `/`: a short empty state and the form for a new thread. */
export function NewThreadPage() {
  const data = useLoad(
    () => api.get<{ projects: Project[] }>("/api/projects"),
    [],
  );
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const choice = useHarnessChoice();
  const action = useAction();
  const projects = data.data?.projects ?? [];

  const create = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const { thread } = await api.post<{ thread: Thread }>("/api/threads", {
        projectId,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...harnessField(choice.harness),
      });
      navigate(`/threads/${encodeURIComponent(thread.id)}`);
    });
  };

  return (
    <>
      <h1>New thread</h1>
      <p className="muted">
        Open a thread from the list, or start a new one here.
      </p>
      <section className="panel">
        {data.data && projects.length === 0 ? (
          <p className="muted">
            Start with a project: <Link to="/projects">create a project</Link>,
            from a GitHub repo or with no repo.
          </p>
        ) : (
          <form className="row wrap" onSubmit={create}>
            <select
              aria-label="Project"
              required
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">Choose a project</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {projectLabel(project)}
                </option>
              ))}
            </select>
            <input
              className="grow"
              aria-label="Title"
              placeholder="Title (optional)"
              maxLength={THREAD_TITLE_MAX}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
            <HarnessSelect
              value={choice.harness}
              onChange={choice.setHarness}
              credentialKind={choice.credentialKind}
            />
            <button type="submit" className="primary" disabled={action.busy}>
              New thread
            </button>
          </form>
        )}
        <ErrorText error={action.error} />
      </section>
      <ErrorText error={data.error} />
    </>
  );
}

export function ThreadPage({
  threadId,
  me,
  onSessionEnded,
  onChanged,
  threads,
}: {
  threadId: string;
  me: User;
  onSessionEnded: () => void;
  /** Runs when the thread's title, turn, or husk state changes. */
  onChanged?: () => void;
  /** The reader's threads from `GET /api/threads`, as the sidebar has them. */
  threads?: Thread[];
}) {
  const loaded = useLoad(
    () =>
      Promise.all([
        api.get<{ thread: Thread }>(
          `/api/threads/${encodeURIComponent(threadId)}`,
        ),
        api.get<{ turns: ApiTurn[] }>(
          `/api/threads/${encodeURIComponent(threadId)}/turns`,
        ),
      ]),
    [threadId],
  );
  // Opening the page clears "Your turn" for this user only (#460). The
  // sidebar loads again once the server has the time.
  useEffect(() => {
    api
      .post(`/api/threads/${encodeURIComponent(threadId)}/seen`, {})
      .then(() => onChanged?.())
      .catch(() => {});
  }, [threadId, onChanged]);
  if (loaded.error) return <ErrorText error={loaded.error} />;
  if (!loaded.data) return <p className="muted">Loading…</p>;
  // The stream opens only once the thread loaded, so a thread the user cannot
  // see never opens a socket.
  return (
    <ThreadView
      thread={loaded.data[0].thread}
      initialTurns={loaded.data[1].turns}
      me={me}
      onSessionEnded={onSessionEnded}
      onChanged={onChanged}
      threads={threads}
    />
  );
}

export function ThreadView({
  thread: loadedThread,
  initialTurns,
  me,
  onSessionEnded,
  onChanged,
  threads,
}: {
  thread: Thread;
  initialTurns: ApiTurn[];
  me: User;
  onSessionEnded: () => void;
  onChanged?: () => void;
  /**
   * The reader's threads from `GET /api/threads` (#372). The page shows the
   * title of another thread only if it is in this list. Undefined shows none.
   */
  threads?: Thread[];
}) {
  const stream = useThreadStream(loadedThread.id, onSessionEnded);
  const action = useAction();
  const archive = useAction();
  const [terminalShown, setTerminalShown] = useState(false);
  const { following, jumpToLatest, scrollRef } = useFollowLatest(terminalShown);
  const [deleteShown, setDeleteShown] = useState(false);
  const [deleteHuskShown, setDeleteHuskShown] = useState(false);
  const undelete = useAction();
  // A thread loaded again after Start fresh. `streamThreadBefore` is the
  // stream's thread at the reload, so a later `thread` frame wins.
  const [reloaded, setReloaded] = useState<{
    thread: Thread;
    streamThreadBefore: Thread | null;
  } | null>(null);
  const thread =
    reloaded && reloaded.streamThreadBefore === stream.thread
      ? reloaded.thread
      : (stream.thread ?? loadedThread);
  // The reply of a change, such as a rename, can be a thread with no
  // wakeups, so the last thread frame, or else the loaded thread, gives
  // them then (#771).
  const pendingWakeups =
    thread.pendingWakeups ??
    stream.thread?.pendingWakeups ??
    loadedThread.pendingWakeups;
  const reload = useCallback(async () => {
    const { thread: latest } = await api.get<{ thread: Thread }>(
      `/api/threads/${encodeURIComponent(loadedThread.id)}`,
    );
    setReloaded({ thread: latest, streamThreadBefore: stream.thread });
  }, [loadedThread.id, stream.thread]);
  // Shows the thread of a reply, such as the 202 of Delete husk (#780). A
  // stream frame that came after `before`, the stream's thread when the
  // request started, is newer and wins.
  const showReply = useCallback((latest: Thread, before: Thread | null) => {
    setReloaded({ thread: latest, streamThreadBefore: before });
  }, []);
  // The server closes the stream with 4404 right after a delete (#717), maybe
  // before a `thread` frame with `deletedAt`. Load the thread again, so the
  // page becomes read-only without a reload.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (stream.closedCode === 4404) reloadRef.current().catch(() => {});
  }, [stream.closedCode]);
  // The stream does not replay `turn` frames after a reconnect, so a turn that
  // started while the socket was down is not in `turns`. Load them again once
  // for each turn ID that the timeline shows and `turns` lacks.
  const [reloadedTurns, setReloadedTurns] = useState<ApiTurn[]>([]);
  const asked = useRef(new Set<string>());
  const turns: Record<string, ApiTurn> = {};
  for (const turn of initialTurns) turns[turn.id] = turn;
  for (const turn of reloadedTurns) turns[turn.id] = turn;
  Object.assign(turns, stream.turns);
  const unknownTurns = stream.timeline.turns
    .map((t) => t.turnId)
    .filter((id) => !turns[id])
    .join(" ");
  useEffect(() => {
    const fresh = unknownTurns
      .split(" ")
      .filter((id) => id && !asked.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) asked.current.add(id);
    api
      .get<{ turns: ApiTurn[] }>(
        `/api/threads/${encodeURIComponent(loadedThread.id)}/turns`,
      )
      .then((reply) => setReloadedTurns(reply.turns))
      .catch(() => {});
  }, [unknownTurns, loadedThread.id]);

  // The sidebar shows the title, the active turn, and the husk state, so it
  // loads the threads again when one of them changes.
  const sidebarKey = JSON.stringify([
    thread.title,
    thread.activeTurnId,
    thread.turnQueued,
    thread.archivedAt,
    thread.deletedAt,
    thread.husk?.state,
    thread.visibility,
    thread.member,
  ]);
  const shownKey = useRef(sidebarKey);
  const shownTurnId = useRef(thread.activeTurnId);
  useEffect(() => {
    if (sidebarKey === shownKey.current) return;
    shownKey.current = sidebarKey;
    const ended = shownTurnId.current && !thread.activeTurnId;
    shownTurnId.current = thread.activeTurnId;
    // A turn that ends while the page is open and visible is looked at, so
    // it is not "Your turn" for this user (#465). A hidden tab does not count.
    // The sidebar loads again once the server has the time.
    if (ended && document.visibilityState === "visible") {
      api
        .post(`/api/threads/${encodeURIComponent(loadedThread.id)}/seen`, {})
        .catch(() => {})
        .then(() => onChanged?.());
      return;
    }
    onChanged?.();
  }, [sidebarKey, thread.activeTurnId, loadedThread.id, onChanged]);

  const names = new Map(thread.members.map((m) => [m.id, m.displayName]));
  const userName = (id: string) =>
    id === me.id
      ? `${names.get(id) ?? me.displayName} (you)`
      : (names.get(id) ?? "Former member");
  // Each turn is billed to its sender's own Anthropic credential.
  const payerName = (id: string) =>
    id === me.id ? "you" : (names.get(id) ?? "Former member");
  const memberThread: MemberThread = (id) => threads?.find((t) => t.id === id);
  const shown = new Set(stream.timeline.turns.map((t) => t.turnId));
  // Turns the runner never started: queued, or cancelled while queued.
  const waiting = Object.values(turns).filter(
    (turn) =>
      (turn.status === "queued" || turn.status === "cancelled") &&
      !shown.has(turn.id),
  );
  const active = thread.activeTurnId ? turns[thread.activeTurnId] : undefined;
  const husk = thread.husk;
  const preparing = waiting.some(
    (turn) => turn.status === "queued" && turn.waiting === "template",
  );
  const deletesAt = husk?.deletesAt ? Date.parse(husk.deletesAt) : null;
  // The page can stay open past the start of the delete warning, so read the
  // time again every minute.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deletesAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, [deletesAt]);
  const deleteSoon = deletesAt !== null && deletesAt - now <= DELETE_WARNING_MS;
  // A subthread uses the portals of the thread that owns its husk (#615),
  // with the owner's members. Only a reader who is in the owner can read
  // them, so until the thread list shows that, and for a reader who is not in
  // the owner, the panel keeps the subthread's own portals.
  const portalsOwner =
    isSubthread(thread) && thread.huskThreadId !== null && threads !== undefined
      ? memberThread(thread.huskThreadId)
      : undefined;
  // The server sends false only when the agent lost earlier turns (#128).
  const forgot = husk?.restored === false;
  // A deleted thread is read-only (#717): every write gets 409
  // `thread-deleted`, so the page has no composer and no husk actions.
  const deleted = thread.deletedAt !== null;
  // The kind belongs to a husk that exists, so a deleted husk or thread does
  // not show it (#56 D8).
  const showKind = !deleted && husk !== null && husk.state !== "deleted";
  const isCreator = thread.creatorUserId === me.id;
  // A user who is not a member of a public-read thread only reads it (#718):
  // no composer, no husk actions, no terminal, and no portals. On a
  // public-read-write thread, the user can do what a member can do.
  const writable = !deleted && canWrite(thread);
  const showTerminal = terminalShown && writable;

  return (
    <div className={`thread-page${showTerminal ? " show-terminal" : ""}`}>
      <header className="thread-head">
        <div className="grow">
          <ThreadTitle
            thread={thread}
            canRename={isCreator && !deleted}
            onRenamed={(renamed) =>
              setReloaded({
                thread: renamed,
                streamThreadBefore: stream.thread,
              })
            }
          />
          <div className="muted">
            {/* The project page (#1093). */}
            <Link to={`/projects/${encodeURIComponent(thread.projectId)}`}>
              {threadProjectLabel(thread)}
            </Link>{" "}
            ·{" "}
            {/* Each reader of the thread can read the project store (#859). */}
            <Link
              to={`/projects/${encodeURIComponent(thread.projectId)}/store`}
            >
              Store
            </Link>
            {" · "}
            {deleted ? (
              <span className="husk-state husk-none">Thread deleted</span>
            ) : (
              <span
                className={`husk-state husk-${preparing ? "preparing" : (husk?.state ?? "none")}`}
              >
                {huskLabel(husk, preparing)}
              </span>
            )}
            {showKind && husk && (
              <>
                {" · "}
                <span className="husk-kind">{huskKindLabel(husk.kind)}</span>
              </>
            )}
            <PublicBadge visibility={thread.visibility} />
            <HarnessBadge harness={thread.harness} />
            {!stream.connected && !stream.closedReason && " · reconnecting…"}
          </div>
          {/* Each reader sees the host status, as the kind (#761). */}
          {showKind && husk && <HostOfflineNotice husk={husk} />}
          {writable && <HuskNote husk={husk} preparing={preparing} />}
          {showKind && husk?.kind === "container" && (
            <p className="husk-note muted small" role="note">
              {CONTAINER_NOTE}
            </p>
          )}
          <ThreadFamily
            thread={thread}
            threads={threads}
            memberThread={memberThread}
          />
          {thread.archivedAt && !deleted && (
            <p className="husk-note muted small">
              This thread is archived for all members. A new message unarchives
              it.
            </p>
          )}
          <ErrorText error={archive.error} />
        </div>
        {/* Each reader can pin a thread for themself (#784). The pin state
            comes from the thread list, so the control waits for it. */}
        {!deleted && threads !== undefined && (
          <PinButton
            thread={thread}
            pinned={threads.find((t) => t.id === thread.id)?.pinned === true}
            onChanged={() => onChanged?.()}
          />
        )}
        {writable && (
          <button
            type="button"
            className="small"
            disabled={archive.busy}
            onClick={() =>
              archive.run(async () => {
                await api.post(
                  `/api/threads/${encodeURIComponent(thread.id)}/${thread.archivedAt ? "unarchive" : "archive"}`,
                  {},
                );
                await reload();
              })
            }
          >
            {thread.archivedAt ? "Unarchive" : "Archive"}
          </button>
        )}
        {isCreator &&
          !deleted &&
          !isSubthread(thread) &&
          husk &&
          HUSK_DELETABLE.has(husk.state) && (
            <DeleteHuskButton
              busy={thread.activeTurnId !== null || thread.turnQueued}
              onClick={() => setDeleteHuskShown(true)}
            />
          )}
        {isCreator && !deleted && (
          <button
            type="button"
            className="danger small"
            onClick={() => setDeleteShown(true)}
          >
            Delete thread
          </button>
        )}
      </header>
      {deleteHuskShown && !deleted && (
        <DeleteHuskDialog
          threadId={thread.id}
          streamThread={stream.thread}
          onClose={() => setDeleteHuskShown(false)}
          onStarted={showReply}
        />
      )}
      {deleteShown && !deleted && (
        <DeleteThreadDialog
          threadId={thread.id}
          subthread={isSubthread(thread)}
          onClose={() => setDeleteShown(false)}
        />
      )}
      {/* The terminal of a deleted thread gets 409 `thread-deleted`, and of a public-read thread 403 for a user who is not a member. */}
      {writable && (
        <div className="thread-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={!terminalShown}
            onClick={() => setTerminalShown(false)}
          >
            Conversation
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={terminalShown}
            onClick={() => setTerminalShown(true)}
          >
            Terminal
          </button>
        </div>
      )}
      {/* Only this part scrolls (#450). */}
      <div className="thread-scroll" ref={scrollRef}>
        {/* For a subthread, the server opens the terminal of its owner's husk (#613), and checks the reader's membership of the subthread. */}
        {showTerminal && <TerminalTab threadId={thread.id} />}
        <VisibilityPanel
          thread={thread}
          isCreator={isCreator}
          readOnly={deleted}
          onChanged={(changed) =>
            setReloaded({
              thread: changed,
              streamThreadBefore: stream.thread,
            })
          }
        />
        {/* Each user who can send to the thread can change its harness (#1092). */}
        {writable && (
          <HarnessSwitch
            thread={thread}
            onChanged={(changed) =>
              setReloaded({
                thread: changed,
                streamThreadBefore: stream.thread,
              })
            }
          />
        )}
        <SharePanel thread={thread} me={me} readOnly={deleted} />
        {/* The delete removed the husk and ended the GitHub subscriptions, so a deleted thread shows none of these panels. A reader of a public-read thread who is not a member cannot use the portals or change the subscriptions. */}
        {writable && (
          <>
            <PortalsPanel
              threadId={portalsOwner?.id ?? thread.id}
              members={portalsOwner?.members ?? thread.members}
              ownerTitle={portalsOwner?.title}
              me={me}
              services={stream.services}
            />
            {/* GitHub subscriptions need the project's repo (#1032). */}
            {thread.repo !== null && (
              <GithubSubscriptionsPanel
                threadId={thread.id}
                members={thread.members}
                me={me}
              />
            )}
          </>
        )}
        {/* The server sends the wakeups only in the thread page's thread. A wake to a deleted thread is dropped, so a deleted thread shows none (#771). */}
        {!deleted && pendingWakeups !== undefined && (
          <PendingWakeupsPanel
            wakeups={pendingWakeups}
            members={thread.members}
            me={me}
          />
        )}
        {!deleted && (
          <ServicesPanel
            report={stream.services}
            huskRunning={husk?.state === "running"}
          />
        )}
        {stream.closedReason && (
          <p className="error" role="alert">
            {stream.closedReason}
          </p>
        )}
        <ThreadTimeline
          timeline={stream.timeline}
          userName={userName}
          payerName={payerName}
          billed={(turnId) => turns[turnId]?.usage}
          sender={(turnId) => turns[turnId]?.senderUserId}
          notices={thread.notices.map((notice) =>
            notice.kind === "secrets-too-large" &&
            thread.creatorUserId === me.id
              ? { ...notice, message: SECRETS_TOO_LARGE_FOR_CREATOR }
              : notice,
          )}
          createdAt={(turnId) => turns[turnId]?.createdAt}
          model={(turnId) => turns[turnId]?.model}
          messageText={(turnId) => turns[turnId]?.text}
          source={(turnId) => turns[turnId]?.source}
          memberThread={memberThread}
        />
        {waiting.map((turn) => (
          <article
            key={turn.id}
            className={`turn turn-user turn-${turn.status}`}
            data-turn-id={turn.id}
          >
            {/* The agent message shows once the turn starts (#477). */}
            <header className="turn-header">
              <span className="turn-sender">{userName(turn.senderUserId)}</span>
              <SourceMark
                source={turn.source}
                subscriber={payerName(turn.senderUserId)}
                memberThread={memberThread}
              />
              <span className="turn-model muted small">
                {modelLabel(turn.model)}
              </span>
              <span
                className={`turn-status status-${turn.status}${turn.waiting ? " waiting" : ""}`}
              >
                {turn.status === "queued"
                  ? turn.waiting
                    ? "Waiting"
                    : "Queued"
                  : "Cancelled"}
              </span>
              {/* Only behind a running turn: Send now does not make a wait on cap, room, or template shorter (#474). */}
              {turn.status === "queued" &&
                writable &&
                !turn.waiting &&
                active?.status === "running" && (
                  <button
                    type="button"
                    className="small"
                    disabled={action.busy}
                    title="Cancel the running turn and send this message next"
                    onClick={() =>
                      action.run(() => sendNow(thread.id, turn.id, active.id))
                    }
                  >
                    Send now
                  </button>
                )}
              {turn.status === "queued" && writable && (
                <button
                  type="button"
                  className="small"
                  disabled={action.busy}
                  onClick={() => action.run(() => cancel(thread.id, turn.id))}
                >
                  Cancel
                </button>
              )}
            </header>
            <p className="item-prompt">{turn.text}</p>
            {turn.status === "queued" && turn.waiting && (
              <p className="turn-wait small">
                {waitText(
                  turn,
                  turn.senderUserId === me.id,
                  names.get(turn.senderUserId) ?? "The sender",
                )}
              </p>
            )}
          </article>
        ))}
        {stream.timeline.turns.length === 0 && waiting.length === 0 && (
          <p className="muted">
            {deleted
              ? "This thread has no messages."
              : "No messages yet. Send the first one below."}
          </p>
        )}
        <ErrorText error={action.error} />
      </div>
      {deleted && thread.deletedAt && (
        <div className="composer">
          {!following && (
            <button
              type="button"
              className="small jump-latest"
              onClick={jumpToLatest}
            >
              Jump to latest
            </button>
          )}
          <div className="husk-callout deleted-banner" role="status">
            <div className="row">
              <strong className="grow">
                Deleted {formatTime(thread.deletedAt)}
              </strong>
              {isCreator && (
                <button
                  type="button"
                  className="small"
                  disabled={undelete.busy}
                  onClick={() =>
                    undelete.run(async () => {
                      await api.post(
                        `/api/threads/${encodeURIComponent(thread.id)}/undelete`,
                        {},
                      );
                      await reload();
                    }, undeleteErrorText)
                  }
                >
                  Undelete
                </button>
              )}
            </div>
            <p className="small">
              {isCreator
                ? "This thread is read-only. Undelete brings it back with no husk, and its next message starts a fresh husk from the default branch."
                : "This thread is read-only. Only its creator can undelete it."}
            </p>
          </div>
          <ErrorText error={undelete.error} />
        </div>
      )}
      {!deleted && !writable && (
        <div className="composer">
          {!following && (
            <button
              type="button"
              className="small jump-latest"
              onClick={jumpToLatest}
            >
              Jump to latest
            </button>
          )}
          <p className="husk-callout read-only-banner" role="status">
            You can read this public thread. Only its members can send messages,
            use its husk, its terminal, and its portals.
          </p>
        </div>
      )}
      {writable && (
        <div className="composer">
          {!following && (
            <button
              type="button"
              className="small jump-latest"
              onClick={jumpToLatest}
            >
              Jump to latest
            </button>
          )}
          {active && active.status === "running" && (
            <div className="row running-bar">
              <span className="grow">
                Claude is working · billed to {payerName(active.senderUserId)}
              </span>
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={() => action.run(() => cancel(thread.id, active.id))}
              >
                Cancel turn
              </button>
            </div>
          )}
          {thread.restoreFailed && (
            <RestoreFailedBanner
              threadId={thread.id}
              hasRepo={thread.repo !== null}
              message={thread.restoreFailed.message}
              onStartedFresh={reload}
            />
          )}
          {forgot && (
            <p className="husk-callout" role="note">
              The agent does not remember the earlier turns of this thread, and
              changes that were not pushed are gone. Tell the agent again what
              it must know.
            </p>
          )}
          {deleteSoon && husk?.deletesAt && (
            <p className="husk-callout warning" role="note">
              The husk will be deleted on {formatTime(husk.deletesAt)}. Unpushed
              work and the agent's session are saved on the host, and the next
              husk gets them back. Send a message to keep the husk.
            </p>
          )}
          {!thread.member && (
            <p className="husk-callout" role="note">
              You are not a member of this thread. When you send a message, you
              become a member, and your turns are billed to your own Anthropic
              credential.
            </p>
          )}
          <ReplyBox
            threadId={thread.id}
            harness={thread.harness}
            busy={Boolean(thread.activeTurnId)}
            onSent={jumpToLatest}
          />
        </div>
      )}
    </div>
  );
}

/**
 * The server's message for a refused undelete (#720), such as "The project
 * is deleted.", shows as text. Other errors get the usual text.
 */
function undeleteErrorText(error: unknown): string {
  return error instanceof ApiError && error.code === "thread-deleted"
    ? error.message
    : errorText(error);
}

/**
 * The thread's title. The creator can rename it (#473): Rename swaps the
 * heading for an input, Enter or Save sends it, and Escape or Cancel ends the
 * edit without a request.
 */
function ThreadTitle({
  thread,
  canRename,
  onRenamed,
}: {
  thread: Thread;
  canRename: boolean;
  onRenamed: (thread: Thread) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const action = useAction();
  const input = useRef<HTMLInputElement>(null);
  const editing = draft !== null;
  useEffect(() => {
    if (!editing) return;
    input.current?.focus();
    input.current?.select();
  }, [editing]);
  const stop = () => {
    action.setError(null);
    setDraft(null);
  };
  if (!editing) {
    return (
      <div className="thread-title row">
        <h1>{thread.title}</h1>
        {canRename && (
          <button
            type="button"
            className="small"
            onClick={() => setDraft(thread.title)}
          >
            Rename
          </button>
        )}
      </div>
    );
  }
  const title = draft.trim();
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!title || action.busy) return;
    if (title === thread.title) return stop();
    void action.run(async () => {
      const reply = await api.patch<{ thread: Thread }>(
        `/api/threads/${encodeURIComponent(thread.id)}`,
        { title },
      );
      onRenamed(reply.thread);
      setDraft(null);
    });
  };
  return (
    <form className="thread-title-edit" onSubmit={save}>
      <div className="row">
        <input
          ref={input}
          className="grow"
          aria-label="Thread title"
          maxLength={THREAD_TITLE_MAX}
          value={draft}
          disabled={action.busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key === "Escape" && !action.busy) stop();
          }}
        />
        <button type="submit" disabled={action.busy || !title}>
          Save
        </button>
        <button type="button" disabled={action.busy} onClick={stop}>
          Cancel
        </button>
      </div>
      <ErrorText error={action.error} />
    </form>
  );
}

/**
 * What the thread header says about the kind of the husk's host (#56 D8). A
 * kind that a newer server adds gets a fallback text (#38).
 */
export function huskKindLabel(kind: Husk["kind"]): string {
  if (kind === "vm") return "VM";
  if (kind === "container") return "Container";
  return "Husk kind unknown";
}

/** The note under the header of a thread on a container host (#56 D8). */
export const CONTAINER_NOTE =
  "This husk shares the host's kernel with other husks. Untrusted code in any husk on this host can reach this one.";

/** What a paused, stopped, or preparing husk means for the next message. */
function HuskNote({
  husk,
  preparing,
}: {
  husk: Husk | null;
  preparing: boolean;
}) {
  let text: string | null = null;
  if (preparing) {
    text = TEMPLATE_WAIT_TEXT;
  } else if (husk?.state === "paused") {
    text = `The husk is paused, and its programs are kept. A message wakes it at once.${
      husk.stopsAt
        ? ` If nobody uses it, it stops at ${formatTime(husk.stopsAt)}.`
        : ""
    }`;
  } else if (husk?.state === "stopped") {
    text =
      "The husk is stopped, and the programs that ran in it ended. A message starts it again in about 10 seconds.";
  }
  return text ? <p className="husk-note muted small">{text}</p> : null;
}

/** The husk states that Delete husk acts on, as the server does. */
const HUSK_DELETABLE: ReadonlySet<string> = new Set([
  "running",
  "paused",
  "stopped",
]);

const TURN_ACTIVE_TEXT =
  "A turn is queued or running in this husk. Wait for it to end, or cancel it, then delete the husk.";

/**
 * Opens the Delete husk dialog (#671). While a turn is queued or running it
 * is off, and the span around it shows why, because a disabled button gets
 * no pointer events in some browsers.
 */
function DeleteHuskButton({
  busy,
  onClick,
}: {
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <span title={busy ? TURN_ACTIVE_TEXT : undefined}>
      <button
        type="button"
        className="danger small"
        disabled={busy}
        onClick={onClick}
      >
        Delete husk
      </button>
    </span>
  );
}

/**
 * Asks the creator to confirm, then starts the delete of the thread's husk,
 * which keeps the thread and the husk's saved work (#671). The server
 * answers 202 at once and deletes in the background (#780), so the dialog
 * closes on the reply. The page shows "Deleting husk…", and the stream shows
 * the end, or a notice if the delete failed.
 */
function DeleteHuskDialog({
  threadId,
  streamThread,
  onClose,
  onStarted,
}: {
  threadId: string;
  /** The stream's thread when the dialog renders. */
  streamThread: Thread | null;
  onClose: () => void;
  /** Gets the reply's thread, and the stream's thread at the click. */
  onStarted: (thread: Thread, before: Thread | null) => void;
}) {
  const action = useAction();
  const remove = () => {
    const before = streamThread;
    return action.run(
      async () => {
        const { thread } = await api.post<{ thread: Thread }>(
          `/api/threads/${encodeURIComponent(threadId)}/delete-husk`,
          {},
        );
        onClose();
        onStarted(thread, before);
      },
      (cause) =>
        cause instanceof ApiError && cause.code === "turn-active"
          ? TURN_ACTIVE_TEXT
          : errorText(cause),
    );
  };
  return (
    <div className="overlay">
      <div
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-husk-title"
      >
        <h2 id="delete-husk-title">Delete this husk?</h2>
        <p>
          The husk's VM is deleted, so it frees its disk. The thread and its
          saved work stay.
        </p>
        <p>
          The next message starts a new husk and restores the saved work into
          it.
        </p>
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
            onClick={remove}
          >
            Delete husk
          </button>
        </div>
      </div>
    </div>
  );
}

/** Asks the creator to confirm, deletes the thread, then opens the list. */
function DeleteThreadDialog({
  threadId,
  subthread,
  onClose,
}: {
  threadId: string;
  /** A subthread shares a husk, so its delete keeps the husk (#615). */
  subthread: boolean;
  onClose: () => void;
}) {
  const action = useAction();
  const remove = () =>
    action.run(async () => {
      await api.delete(`/api/threads/${encodeURIComponent(threadId)}`);
      navigate("/");
    });
  return (
    <div className="overlay">
      <div
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-thread-title"
      >
        <h2 id="delete-thread-title">Delete this thread?</h2>
        <p>
          {subthread
            ? "A running turn stops. The subthread's worktree is removed. The husk that it shares is kept."
            : "A running turn stops. The husk, its files, and its backup are deleted."}
        </p>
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
            onClick={remove}
          >
            Delete thread
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * A failed restore blocks the thread (#132). Retry restore (#740) clears the
 * block and keeps the saved work, so it asks for no confirmation. Start fresh
 * deletes the saved work of the last husk, after a confirm dialog.
 */
function RestoreFailedBanner({
  threadId,
  hasRepo,
  message,
  onStartedFresh,
}: {
  threadId: string;
  /** False for a thread of a project with no repo (#1032). */
  hasRepo: boolean;
  message: string;
  onStartedFresh: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const action = useAction();
  const retry = useAction();
  const retryRestore = () =>
    retry.run(async () => {
      await api.post(
        `/api/threads/${encodeURIComponent(threadId)}/retry-restore`,
        {},
      );
      await onStartedFresh();
    }, retryErrorText);
  const startFresh = () =>
    action.run(async () => {
      await api.post(
        `/api/threads/${encodeURIComponent(threadId)}/start-fresh`,
      );
      setConfirming(false);
      await onStartedFresh();
    });
  return (
    <>
      <div className="husk-callout failed" role="alert">
        <p>
          The husk could not restore the saved work of this thread, so new turns
          fail. The host said:
        </p>
        <p className="restore-error">{message}</p>
        <div className="row">
          <span className="grow muted small">
            A thread member can choose: Retry restore tries the saved work
            again; Start fresh deletes it.
          </span>
          <button
            type="button"
            disabled={retry.busy}
            onClick={() => {
              action.setError(null);
              retryRestore();
            }}
          >
            Retry restore
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => {
              action.setError(null);
              retry.setError(null);
              setConfirming(true);
            }}
          >
            Start fresh
          </button>
        </div>
        <ErrorText error={retry.error} />
        {!confirming && <ErrorText error={action.error} />}
      </div>
      {confirming && (
        <div className="overlay">
          <div
            className="dialog panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="start-fresh-title"
          >
            <h2 id="start-fresh-title">Start fresh?</h2>
            <p>
              Start fresh deletes the saved work of the last husk: unpushed
              commits, uncommitted changes, and the Claude Code session. You
              cannot undo this.
            </p>
            {hasRepo ? (
              <p>
                Branches that were pushed to GitHub are safe. The next turn
                starts a new husk from the repo.
              </p>
            ) : (
              <p>
                The project has no repo, so the next turn starts a new husk with
                an empty work directory.
              </p>
            )}
            <ErrorText error={action.error} />
            <div className="row">
              <span className="grow" />
              <button
                type="button"
                disabled={action.busy}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={startFresh}
              >
                Delete the saved work and start fresh
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The server's text for Retry restore (#739): `not-blocked` says that there
 * is nothing to retry, which the shared text of Start fresh does not say.
 */
function retryErrorText(error: unknown): string {
  return error instanceof ApiError &&
    (error.code === "not-blocked" || error.code === "thread-deleted")
    ? error.message
    : errorText(error);
}

async function cancel(threadId: string, turnId: string) {
  await api.post(
    `/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/cancel`,
  );
}

/** Cancels the running turn the page shows and starts this queued turn next (#474). */
async function sendNow(
  threadId: string,
  turnId: string,
  runningTurnId: string,
) {
  await api.post(
    `/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/send-now`,
    { runningTurnId },
  );
}

function ReplyBox({
  threadId,
  harness,
  busy,
  onSent,
}: {
  threadId: string;
  harness: string;
  busy: boolean;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const defaultModel = useLoad(
    () =>
      api.get<{
        defaultModel: ModelChoice | null;
        observedDefaultModel: string | null;
      }>("/api/me/default-model"),
    [],
  );
  // The model chosen for the next message only. Undefined means the default.
  const [chosen, setChosen] = useState<ModelChoice | null | undefined>();
  // Undefined until the default loads; then the message omits `model`, and
  // the server uses the sender's default.
  const model = chosen !== undefined ? chosen : defaultModel.data?.defaultModel;
  const defaultEffort = useLoad(
    () => api.get<{ defaultEffort: Effort | null }>("/api/me/default-effort"),
    [],
  );
  // The effort works like the model: chosen for the next message only.
  const [chosenEffort, setChosenEffort] = useState<Effort | null | undefined>();
  // A harness other than Claude Code lists only its own efforts, and
  // "Your default" (#1068). A pi thread, with no capabilities in the table
  // yet, keeps the full menu.
  const harnessEfforts =
    harness === "claude-code"
      ? null
      : (harnessCapabilities(harness)?.efforts ?? null);
  const savedEffort = defaultEffort.data?.defaultEffort;
  // A saved default that the harness does not list is not sent: the message
  // sends null, so the harness uses its own default.
  const defaultUnlisted =
    harnessEfforts !== null &&
    chosenEffort === undefined &&
    savedEffort != null &&
    !harnessEfforts.includes(savedEffort);
  const effort =
    chosenEffort !== undefined
      ? chosenEffort
      : harnessEfforts === null
        ? savedEffort
        : defaultUnlisted
          ? null
          : undefined;
  // One turn ID per message, kept across retries so a resend starts nothing new.
  const turnId = useRef<string | null>(null);
  const action = useAction();

  const send = useCallback(() => {
    const message = text.trim();
    if (message === "") return;
    turnId.current ??= crypto.randomUUID();
    const id = turnId.current;
    action.run(async () => {
      try {
        await api.post(
          `/api/threads/${encodeURIComponent(threadId)}/messages`,
          {
            turnId: id,
            text: message,
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
          },
        );
      } catch (error) {
        // Only a 4xx other than 429 says the turn did not start. After a
        // network error, a 5xx, or a 429, the server may have queued it, so
        // a resend keeps the ID and starts nothing new.
        if (
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          turnId.current = null;
        }
        throw error;
      }
      turnId.current = null;
      setText("");
      setChosen(undefined);
      setChosenEffort(undefined);
      onSent();
    });
  }, [text, model, effort, threadId, action, onSent]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  };
  return (
    <form
      className="reply"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <textarea
        aria-label="Message"
        placeholder={
          busy
            ? "A turn is running. Your message waits in the queue."
            : "Message the agent"
        }
        rows={3}
        maxLength={MESSAGE_TEXT_MAX}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          turnId.current = null;
        }}
        onKeyDown={onKeyDown}
      />
      {defaultModel.error && (
        <ErrorText
          error={`Could not load your default model (${defaultModel.error}). "Your default" sends no model, so the server uses your default.`}
        />
      )}
      {defaultUnlisted && (
        <p className="muted small" role="note">
          Your default effort is not available in {harnessName(harness)}; the
          harness default is used.
        </p>
      )}
      {defaultEffort.error && (
        <ErrorText
          error={`Could not load your default effort (${defaultEffort.error}). "Your default" sends no effort, so the server uses your default.`}
        />
      )}
      <div className="row">
        <ErrorText error={action.error} />
        <span className="grow muted small">Ctrl+Enter to send</span>
        <ModelSelect
          label="Model"
          value={model}
          observedDefault={defaultModel.data?.observedDefaultModel ?? null}
          disabled={model === undefined && defaultModel.loading}
          onChange={(next) => {
            setChosen(next);
            // The server keeps a turn's first model, so a new model needs a new turn.
            turnId.current = null;
          }}
        />
        <EffortSelect
          label="Effort"
          value={harnessEfforts === null ? effort : chosenEffort}
          choices={harnessEfforts ?? undefined}
          disabled={
            harnessEfforts === null &&
            effort === undefined &&
            defaultEffort.loading
          }
          onChange={(next) => {
            setChosenEffort(next);
            // The server also keeps a turn's first effort.
            turnId.current = null;
          }}
        />
        <button
          type="submit"
          className="primary"
          disabled={action.busy || text.trim() === ""}
        >
          Send
        </button>
      </div>
    </form>
  );
}

const noSecrets = Promise.resolve(false);

/**
 * True if the user has a personal secret or the project has a secret. The
 * husk gets both, so a member can read them in its terminal. A 404 on the
 * project's secrets means the user does not own the project, so it has none
 * for this user to warn about.
 */
async function creatorHasSecrets(projectId: string): Promise<boolean> {
  // The server does not send reserved secrets to the husk.
  const count = (path: string) =>
    api
      .get<{ secrets: SecretInfo[] }>(path)
      .then((r) => r.secrets.filter((secret) => !secret.reserved).length);
  const [mine, project] = await Promise.all([
    count("/api/me/secrets"),
    count(`/api/projects/${encodeURIComponent(projectId)}/secrets`).catch(
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return 0;
        throw error;
      },
    ),
  ]);
  return mine + project > 0;
}

function SharePanel({
  thread,
  me,
  readOnly,
}: {
  thread: Thread;
  me: User;
  /** A deleted thread (#717): nobody can add, remove, or leave. */
  readOnly: boolean;
}) {
  const [username, setUsername] = useState("");
  const action = useAction();
  const isCreator = thread.creatorUserId === me.id;
  const base = `/api/threads/${encodeURIComponent(thread.id)}/members`;
  const secrets = useLoad(
    () => (isCreator ? creatorHasSecrets(thread.projectId) : noSecrets),
    [isCreator, thread.projectId],
  );
  // If the check fails, warn: a missing warning is worse than an extra one.
  const warn = isCreator && (secrets.data === true || secrets.error !== null);

  const add = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      await api.post(base, { username: username.trim().toLowerCase() });
      setUsername("");
    });
  };
  const remove = (user: User) =>
    action.run(async () => {
      await api.delete(`${base}/${encodeURIComponent(user.id)}`);
      if (user.id === me.id) navigate("/");
    });

  return (
    <details className="panel share">
      <summary>
        Members ({thread.members.length})
        {thread.members.length > 1 && (
          <span className="badge shared">Shared</span>
        )}
      </summary>
      <p className="muted small">
        Members can read the thread, send messages, and cancel turns. Each
        member's turns are billed to their own Anthropic credential.
      </p>
      <ul className="list">
        {thread.members.map((member) => (
          <li key={member.id}>
            <div>
              <strong>{member.displayName}</strong>{" "}
              <span className="muted">@{member.username}</span>
              {member.id === thread.creatorUserId && (
                <span className="badge">Creator</span>
              )}
            </div>
            {!readOnly &&
              member.id !== thread.creatorUserId &&
              (isCreator || member.id === me.id) && (
                <button
                  type="button"
                  className="danger small"
                  disabled={action.busy}
                  onClick={() => remove(member)}
                >
                  {member.id === me.id ? "Leave" : "Remove"}
                </button>
              )}
          </li>
        ))}
      </ul>
      {warn && !readOnly && (
        <p className="notice" role="note">
          Members can read your personal secrets and this project's secrets
          through the terminal.
        </p>
      )}
      {isCreator && !readOnly && (
        <form className="row" onSubmit={add}>
          <input
            className="grow"
            aria-label="Username to add"
            placeholder="Username"
            autoComplete="off"
            required
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
          {/* Wait for the secrets check, so the warning shows before a share. */}
          <button type="submit" disabled={action.busy || secrets.loading}>
            Share
          </button>
        </form>
      )}
      <ErrorText error={action.error} />
    </details>
  );
}
