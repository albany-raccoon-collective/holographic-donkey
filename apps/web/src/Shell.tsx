import { type ReactNode, useEffect, useState } from "react";
import { api, type Thread, type User } from "./api.ts";
import { huskLabel } from "./pages/threads.tsx";
import { Link } from "./router.tsx";
import { ErrorText, useLoad } from "./ui.tsx";

/**
 * The page with the sidebar: the user's threads in groups, and the other
 * screens at the bottom (#451). At phone width, a menu button opens it.
 * `children` gets `reload`, which loads the threads again, and the threads,
 * or undefined while they load.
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
  const links: [string, string][] = [
    ["/settings/account", "Account"],
    ["/settings/security", "Security"],
    ["/settings/github", "GitHub"],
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
                  <h2 className="sidebar-label">{name}</h2>
                  <ul>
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
      <main className="page">
        {children(threads.reload, threads.data?.threads)}
      </main>
    </div>
  );
}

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
        {shared && <span className="badge shared">Shared</span>}
      </span>
      <span className="sidebar-meta muted">
        <span className="sidebar-repo">{thread.repo}</span>
        <span>· {huskLabel(thread.husk, false)}</span>
      </span>
    </Link>
  );
}
