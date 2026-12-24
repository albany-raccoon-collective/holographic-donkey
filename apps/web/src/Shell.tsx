import { type ReactNode, useCallback, useEffect, useState } from "react";
import { api, type Thread, type User } from "./api.ts";
import { huskLabel } from "./pages/threads.tsx";
import { readPref, writePref } from "./prefs.ts";
import { Link } from "./router.tsx";
import { isSubthread, SubthreadBadge } from "./thread/ThreadFamily.tsx";
import { ErrorText, useLoad } from "./ui.tsx";

/**
 * The page with the sidebar: the user's threads in groups, and the other
 * screens at the bottom (#451). At phone width, a menu button opens it.
 * `children` gets `reload`, which loads the threads again, and the threads,
 * or undefined while they load. The threads are not the deleted ones.
 */
export function Shell({
  user,
  path,
  onLogout,
  children,
}: {
  user: User;
  path: string;
  onLogout: () => void;
  children: (reload: () => void, threads: Thread[] | undefined) => ReactNode;
}) {
  // Each new path loads the threads again, as the thread list page did.
  const threads = useLoad(
    () => api.get<{ threads: Thread[] }>("/api/threads"),
    [path],
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const close = () => setMenuOpen(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  // The Deleted section loads its threads only while it is open (#717), and
  // again on each new path, as the other groups do.
  const deletedOpen = !collapsed[DELETED];
  const deleted = useLoad(
    () =>
      deletedOpen
        ? api.get<{ threads: Thread[] }>("/api/threads?deleted=true")
        : Promise.resolve(undefined),
    [deletedOpen, path],
  );
  const reloadThreads = threads.reload;
  const reloadDeleted = deleted.reload;
  const reload = useCallback(() => {
    reloadThreads();
    reloadDeleted();
  }, [reloadThreads, reloadDeleted]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [menuOpen]);

  const all = threads.data?.threads ?? [];
  // The server sends the newest thread first, and each group keeps that order.
  // Each thread is in one group: Archived first, then Active, then Your turn.
  const group = (t: Thread) =>
    t.archivedAt
      ? "Archived"
      : t.activeTurnId || t.turnQueued
        ? "Active"
        : t.yourTurn
          ? "Your turn"
          : "Inactive";
  const groups: [string, Thread[]][] = [
    "Your turn",
    "Active",
    "Inactive",
    "Archived",
  ].map((name) => [name, all.filter((t) => group(t) === name)]);
  // The group of the open thread opens, so the open thread is always in view.
  // This does not change the stored choice, so the group closes again after
  // a reload on another page.
  const current = all.find(
    (t) => path === `/threads/${encodeURIComponent(t.id)}`,
  );
  const openGroup = current ? group(current) : undefined;
  useEffect(() => {
    if (openGroup)
      setCollapsed((was) =>
        was[openGroup] ? { ...was, [openGroup]: false } : was,
      );
  }, [openGroup]);
  const toggle = (name: string) => {
    const value = !collapsed[name];
    setCollapsed({ ...collapsed, [name]: value });
    // Store only this choice, so a group that opened for the open thread
    // does not stay open after a reload.
    writePref(COLLAPSED_PREF, {
      ...readPref(COLLAPSED_PREF, {}, isCollapsedMap),
      [name]: value,
    });
  };
  const links: [string, string][] = [
    ["/settings/account", "Account"],
    ["/settings/security", "Security"],
    ["/settings/github", "GitHub"],
    ["/settings/peers", "Peers"],
  ];
  const navLink = (to: string, label: string) => (
    <Link
      key={to}
      to={to}
      className={path === to ? "current" : ""}
      current={path === to}
      onNavigate={close}
    >
      {label}
    </Link>
  );

  return (
    <div className={`shell${menuOpen ? " menu-open" : ""}`}>
      <header className="topbar">
        <button
          type="button"
          className="menu-button"
          aria-expanded={menuOpen}
          aria-controls="sidebar"
          onClick={() => setMenuOpen(true)}
        >
          Menu
        </button>
        <span className="brand">Holographic Donkey</span>
      </header>
      <button
        type="button"
        className="sidebar-backdrop"
        aria-label="Close the menu"
        tabIndex={-1}
        onClick={close}
      />
      <aside id="sidebar" className="sidebar">
        <div className="sidebar-head">
          <span className="brand">Holographic Donkey</span>
          <Link
            to="/"
            className={`sidebar-new${path === "/" ? " current" : ""}`}
            current={path === "/"}
            onNavigate={close}
          >
            New thread
          </Link>
        </div>
        <nav className="sidebar-threads" aria-label="Threads">
          <ErrorText error={threads.error} />
          {groups.map(
            ([name, list]) =>
              list.length > 0 && (
                <section key={name} aria-label={name}>
                  <h2 className="sidebar-label">
                    <button
                      type="button"
                      className="sidebar-group"
                      aria-expanded={!collapsed[name]}
                      aria-controls={groupId(name)}
                      onClick={() => toggle(name)}
                    >
                      <span className="sidebar-group-name">{name}</span>
                      <span className="sidebar-count">{list.length}</span>
                    </button>
                  </h2>
                  <ul id={groupId(name)} hidden={collapsed[name]}>
                    {list.map((thread) => (
                      <li key={thread.id}>
                        <ThreadLink
                          thread={thread}
                          me={user}
                          path={path}
                          onNavigate={close}
                        />
                      </li>
                    ))}
                  </ul>
                </section>
              ),
          )}
          {threads.data && all.length === 0 && (
            <p className="muted small sidebar-empty">No threads yet.</p>
          )}
          <section aria-label={DELETED} className="sidebar-deleted">
            <h2 className="sidebar-label">
              <button
                type="button"
                className="sidebar-group"
                aria-expanded={deletedOpen}
                aria-controls={groupId(DELETED)}
                onClick={() => toggle(DELETED)}
              >
                <span className="sidebar-group-name">{DELETED}</span>
                {deletedOpen && deleted.data && (
                  <span className="sidebar-count">
                    {deleted.data.threads.length}
                  </span>
                )}
              </button>
            </h2>
            <div id={groupId(DELETED)} hidden={!deletedOpen}>
              <ErrorText error={deletedOpen ? deleted.error : null} />
              {deletedOpen && deleted.data?.threads.length === 0 && (
                <p className="muted small sidebar-empty">No deleted threads.</p>
              )}
              <ul>
                {deletedOpen &&
                  deleted.data?.threads.map((thread) => (
                    <li key={thread.id}>
                      <ThreadLink
                        thread={thread}
                        me={user}
                        path={path}
                        onNavigate={close}
                      />
                    </li>
                  ))}
              </ul>
            </div>
          </section>
        </nav>
        <nav className="sidebar-foot" aria-label="Pages">
          {navLink("/projects", "Projects")}
          <h2 className="sidebar-label">Settings</h2>
          {links.map(([to, label]) => navLink(to, label))}
          {user.isAdmin && navLink("/admin", "Admin")}
          <div className="sidebar-user">
            <span className="grow muted">{user.displayName}</span>
            <button type="button" className="link" onClick={onLogout}>
              Log out
            </button>
          </div>
        </nav>
      </aside>
      <main className="page">{children(reload, threads.data?.threads)}</main>
    </div>
  );
}

/** The stored map of group name to true when the group is collapsed (#609). */
export const COLLAPSED_PREF = "sidebar.collapsed";
/** The sidebar section of the deleted threads (#717). */
const DELETED = "Deleted";
const DEFAULT_COLLAPSED: Record<string, boolean> = {
  Archived: true,
  [DELETED]: true,
};

const isCollapsedMap = (value: unknown): value is Record<string, boolean> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((v) => typeof v === "boolean");

/** The defaults, with the user's stored choices over them. */
function readCollapsed(): Record<string, boolean> {
  return {
    ...DEFAULT_COLLAPSED,
    ...readPref(COLLAPSED_PREF, {}, isCollapsedMap),
  };
}

const groupId = (name: string) =>
  `sidebar-group-${name.toLowerCase().replace(/ /g, "-")}`;

function ThreadLink({
  thread,
  me,
  path,
  onNavigate,
}: {
  thread: Thread;
  me: User;
  path: string;
  onNavigate: () => void;
}) {
  const to = `/threads/${encodeURIComponent(thread.id)}`;
  const shared = thread.members.some((m) => m.id !== me.id);
  return (
    <Link
      to={to}
      className={`sidebar-thread${path === to ? " current" : ""}`}
      current={path === to}
      onNavigate={onNavigate}
    >
      <span className="sidebar-thread-title">
        <strong className="sidebar-title" title={thread.title}>
          {thread.title}
        </strong>
        {isSubthread(thread) && <SubthreadBadge />}
        {shared && <span className="badge shared">Shared</span>}
      </span>
      <span className="sidebar-meta muted">
        <span className="sidebar-repo">{thread.repo}</span>
        <span>
          · {thread.deletedAt ? "Deleted" : huskLabel(thread.husk, false)}
        </span>
      </span>
    </Link>
  );
}
