import {
  STORE_DATA_NOTE,
  STORE_MAX_BYTES_PER_PROJECT,
  STORE_MAX_KEYS_PER_PROJECT,
} from "@holographic-donkey/protocol";
import { useState } from "react";
import {
  ApiError,
  api,
  type ProjectResponse,
  type StoreItemView,
  type StoreKeyInfo,
  type StoreListResult,
  type StoreVersion,
  type Thread,
  type User,
} from "../api.ts";
import { GuideLink } from "../guide.tsx";
import { Link } from "../router.tsx";
import {
  ErrorText,
  Field,
  formatTime,
  projectLabel,
  useAction,
  useLoad,
} from "../ui.tsx";

// The project Store page (#773, part 3): the keys of the project scope, or
// of the thread scope of one thread of the project, with the project's
// usage; the value of a key and its kept versions, as text; and, for the
// project's owner only, Delete, which asks first. Agents write the keys with
// the store tools; this page only reads and deletes. Each value shows as
// text in a <pre>, never as HTML.

/** "1.5 MiB", "12 KiB", "300 bytes". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const shown = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${units[unit]}`;
}

export function StorePage({
  projectId,
  me,
  threads,
}: {
  projectId: string;
  me: User;
  threads: Thread[] | undefined;
}) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/store`;
  // Only the owner can read the project itself. Another reader gets 404,
  // which this page does not show: it shows the store with no Delete, and
  // takes the repo name from a thread of the project in the sidebar list, if
  // there is one (#859).
  const project = useLoad(
    () =>
      api
        .get<ProjectResponse>(`/api/projects/${encodeURIComponent(projectId)}`)
        .catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.status === 404) return null;
          throw cause;
        }),
    [projectId],
  );
  const isOwner = project.data?.project.ownerUserId === me.id;
  const projectThreads = (threads ?? []).filter(
    (thread) => thread.projectId === projectId,
  );
  // The project's name or repo (#1032). A thread has only the repo.
  const repo =
    project.data === null
      ? projectThreads[0]?.repo
      : project.data && projectLabel(project.data.project);
  const threadTitle = (id: string | null) =>
    projectThreads.find((thread) => thread.id === id)?.title ?? null;

  // "" is the project scope; else the ID of a thread of the project.
  const [threadId, setThreadId] = useState("");
  const [prefix, setPrefix] = useState("");
  // `conflict` is true after a delete got 409 `conflict`: the panel then
  // shows the latest version again, with the conflict text.
  const [open, setOpen] = useState<{
    key: string;
    version?: number;
    conflict?: boolean;
  } | null>(null);
  const scopeQuery = threadId ? `threadId=${encodeURIComponent(threadId)}` : "";
  const list = useLoad(() => {
    const query = new URLSearchParams();
    if (threadId) query.set("threadId", threadId);
    if (prefix) query.set("prefix", prefix);
    const text = query.toString();
    return api.get<StoreListResult>(text ? `${base}?${text}` : base);
  }, [base, threadId, prefix]);
  const keys = list.data?.keys ?? [];

  return (
    <>
      <h1>
        Store
        {repo && (
          <>
            {" "}
            of <code>{repo}</code>
          </>
        )}
      </h1>
      <p className="notice">
        Agents in husks keep notes and state here with the store tools. This
        page reads the keys, and the project's owner can delete them.{" "}
        {STORE_DATA_NOTE} <GuideLink page="store.md">Read the guide</GuideLink>.
      </p>
      <div className="row wrap bottom">
        <Field label="Scope">
          <select
            value={threadId}
            onChange={(event) => {
              setThreadId(event.target.value);
              setOpen(null);
            }}
          >
            <option value="">The project (each thread)</option>
            {projectThreads.map((thread) => (
              <option key={thread.id} value={thread.id}>
                Thread: {thread.title}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Keys that start with">
          <input
            autoComplete="off"
            spellCheck={false}
            placeholder="notes/"
            value={prefix}
            onChange={(event) => setPrefix(event.target.value)}
          />
        </Field>
      </div>
      <ErrorText error={list.error} />
      {list.data && (
        <p className="muted" role="status">
          The project uses {list.data.usage.keys} of{" "}
          {STORE_MAX_KEYS_PER_PROJECT} keys and{" "}
          {formatBytes(list.data.usage.bytes)} of{" "}
          {formatBytes(STORE_MAX_BYTES_PER_PROJECT)}, in all its scopes.
        </p>
      )}
      {keys.length > 0 && (
        <ul className="list store-keys">
          {keys.map((item) => (
            <KeyRow
              key={item.key}
              item={item}
              me={me}
              threadTitle={threadTitle}
              shown={open?.key === item.key}
              onShow={() =>
                setOpen(open?.key === item.key ? null : { key: item.key })
              }
            />
          ))}
        </ul>
      )}
      {list.data && keys.length === 0 && (
        <p className="muted">
          {prefix ? "No keys start with this text." : "No keys in this scope."}
        </p>
      )}
      {open && (
        <ValuePanel
          key={`${threadId}/${open.key}/${open.version ?? "latest"}`}
          base={base}
          scopeQuery={scopeQuery}
          name={open.key}
          version={open.version}
          me={me}
          isOwner={isOwner}
          threadTitle={threadTitle}
          conflict={open.conflict === true}
          onVersion={(version) => setOpen({ key: open.key, version })}
          onConflict={() => {
            setOpen({ key: open.key, conflict: true });
            list.reload();
          }}
          onDeleted={() => {
            setOpen(null);
            list.reload();
          }}
        />
      )}
      <p>
        <Link to="/projects">Back to Projects</Link>
      </p>
    </>
  );
}

function KeyRow({
  item,
  me,
  threadTitle,
  shown,
  onShow,
}: {
  item: StoreKeyInfo;
  me: User;
  threadTitle: (id: string | null) => string | null;
  shown: boolean;
  onShow: () => void;
}) {
  return (
    <li>
      <div>
        <code>{item.key}</code>
        <div className="muted">{versionLine(item.latest, me, threadTitle)}</div>
      </div>
      <button type="button" className="small" onClick={onShow}>
        {shown ? "Hide" : "Show"}
      </button>
    </li>
  );
}

/** "Version 3 · text, 12 bytes · by you in Notes · Dec 26, 2026, 10:00 AM" */
function versionLine(
  version: StoreVersion,
  me: User,
  threadTitle: (id: string | null) => string | null,
): string {
  const writer = version.writer;
  const who = writer.userId === me.id ? "you" : `user ${writer.userId}`;
  const where = writer.threadId
    ? ` in ${threadTitle(writer.threadId) ?? `thread ${writer.threadId}`}`
    : " with an MCP token";
  const kind = version.kind === "file" ? "file" : "text";
  return `Version ${version.version} · ${kind}, ${formatBytes(version.size)} · by ${who}${where} · ${formatTime(version.createdAt)}`;
}

const CONFLICT_TEXT =
  "An agent wrote a new version since this page read the key, so nothing was deleted. The page now shows the latest version. To delete the key, click Delete again.";

function ValuePanel({
  base,
  scopeQuery,
  name,
  version,
  me,
  isOwner,
  threadTitle,
  conflict,
  onVersion,
  onConflict,
  onDeleted,
}: {
  base: string;
  scopeQuery: string;
  name: string;
  version: number | undefined;
  me: User;
  isOwner: boolean;
  threadTitle: (id: string | null) => string | null;
  conflict: boolean;
  onVersion: (version: number) => void;
  onConflict: () => void;
  onDeleted: () => void;
}) {
  const item = useLoad(() => {
    const query = new URLSearchParams(scopeQuery);
    query.set("key", name);
    if (version !== undefined) query.set("version", String(version));
    return api.get<StoreItemView>(`${base}/item?${query}`);
  }, [base, scopeQuery, name, version]);
  const action = useAction();
  const data = item.data;
  const latest = data?.versions[0];

  const remove = () => {
    if (!data || !latest) return;
    const count = data.versions.length;
    if (
      !confirm(
        `Delete the key ${name} with its ${count} ${count === 1 ? "version" : "versions"}? Agents can no longer read it, and this cannot be undone.`,
      )
    ) {
      return;
    }
    action.run(async () => {
      const query = new URLSearchParams(scopeQuery);
      query.set("key", name);
      query.set("ifVersion", String(latest.version));
      try {
        await api.delete(`${base}/item?${query}`);
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.code === "conflict")) {
          throw cause;
        }
        // Read the key again and show its latest version. If this panel
        // already shows the latest version, its key in the parent does not
        // change, so it must reload itself.
        item.reload();
        onConflict();
        return;
      }
      onDeleted();
    });
  };

  return (
    <section className="panel store-value" aria-label={`Key ${name}`}>
      <div className="row">
        <h2 className="grow">
          <code>{name}</code>
        </h2>
        {isOwner && data && (
          <button
            type="button"
            className="danger small"
            disabled={action.busy}
            onClick={remove}
          >
            Delete
          </button>
        )}
      </div>
      <ErrorText
        error={item.error ?? action.error ?? (conflict ? CONFLICT_TEXT : null)}
      />
      {data && (
        <>
          <p className="muted">{versionLine(data.version, me, threadTitle)}</p>
          {data.version.kind === "file" && (
            <p className="muted">A file: its bytes show as base64.</p>
          )}
          <pre className="store-text">{data.value}</pre>
          <h3>Versions</h3>
          <ul className="list store-versions">
            {data.versions.map((kept) => (
              <li key={kept.version}>
                <div className="muted">
                  {versionLine(kept, me, threadTitle)}
                </div>
                {kept.version === data.version.version ? (
                  <span className="muted">Shown</span>
                ) : (
                  <button
                    type="button"
                    className="small"
                    onClick={() => onVersion(kept.version)}
                  >
                    Show version {kept.version}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
