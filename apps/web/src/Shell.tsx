import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  type AutoUpdateAlert,
  api,
  type SessionResponse,
  type Thread,
  type User,
} from "./api.ts";
import { GuideLink } from "./guide.tsx";
import { huskLabel } from "./pages/threads.tsx";
import { readPref, writePref } from "./prefs.ts";
import { Link } from "./router.tsx";
import { HarnessBadge } from "./thread/Harness.tsx";
import { PinButton, pinnedFamilies } from "./thread/Pin.tsx";
import { isSubthread, SubthreadBadge } from "./thread/ThreadFamily.tsx";
import { PublicBadge } from "./thread/Visibility.tsx";
import {
  type Family,
  type FamilyNode,
  families,
  SECTIONS,
  type Section,
  threadState,
} from "./threadGroups.ts";
import { ErrorText, threadProjectLabel, useLoad } from "./ui.tsx";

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
  // An admin's session has the auto-update alert (#770). Each new path reads
  // it again, as for the threads.
  const alert = useLoad(
    () =>
      user.isAdmin
        ? api.get<SessionResponse>("/api/session")
        : Promise.resolve(undefined),
    [path, user.isAdmin],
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
  // The Public section (#718) works in the same way: the public threads that
  // the user is not a member of load only while it is open.
  const publicOpen = !collapsed[PUBLIC];
  const publicThreads = useLoad(
    () =>
      publicOpen
        ? api.get<{ threads: Thread[] }>("/api/threads?public=true")
        : Promise.resolve(undefined),
    [publicOpen, path],
  );
  const reloadThreads = threads.reload;
  const reloadDeleted = deleted.reload;
  const reloadPublic = publicThreads.reload;
  const reload = useCallback(() => {
    reloadThreads();
    reloadDeleted();
    reloadPublic();
  }, [reloadThreads, reloadDeleted, reloadPublic]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [menuOpen]);

  const all = threads.data?.threads ?? [];
  // Each subthread is in the group of its parent, and each group is in one
  // section by the state of all its threads (#782). The server sends the
  // newest thread first, and the groups keep that order. A group with a
  // pinned thread is only in Pinned, first, newest pin first (#784).
  const allFamilies = families(all);
  const pinnedGroups = pinnedFamilies(allFamilies);
  const sectionOf = (f: Family): string =>
    pinnedGroups.includes(f) ? PINNED : f.section;
  const groups: [string, Family[]][] = [
    [PINNED, pinnedGroups],
    ...SECTIONS.map((name): [string, Family[]] => [
      name,
      allFamilies.filter((f) => sectionOf(f) === name),
    ]),
  ];
  // The group of the open thread opens, so the open thread is always in view.
  // This does not change the stored choice, so the group closes again after
  // a reload on another page.
  const isOpen = (t: Thread) => path === `/threads/${encodeURIComponent(t.id)}`;
  const openFamily = allFamilies.find((f) => hasThread(f.top, isOpen));
  const openGroup = openFamily ? sectionOf(openFamily) : undefined;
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
    ["/settings/integrations", "Integrations"],
    ["/settings/peers", "Peers"],
  ];
  // A pinned public thread is in Pinned, from the default list, and not again
  // in Public (#784).
  const publicShown = publicThreads.data && {
    threads: publicThreads.data.threads.filter((t) => !t.pinned),
  };
  // A row, with its pin control unless `noPin` (#784), and the mark of its
  // own state if `mark` (#782).
  const row = (
    thread: Thread,
    { noPin = false, mark = false }: { noPin?: boolean; mark?: boolean } = {},
  ) => (
    <div className="sidebar-row">
      <ThreadLink
        thread={thread}
        me={user}
        path={path}
        mark={mark}
        onNavigate={close}
      />
      {!noPin && (
        <PinButton
          thread={thread}
          pinned={thread.pinned === true}
          onChanged={reload}
          compact
        />
      )}
    </div>
  );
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
                <section
                  key={name}
                  aria-label={name}
                  className={name === PINNED ? "sidebar-pinned" : undefined}
                >
                  <h2 className="sidebar-label">
                    <button
                      type="button"
                      className="sidebar-group"
                      aria-expanded={!collapsed[name]}
                      aria-controls={groupId(name)}
                      onClick={() => toggle(name)}
                    >
                      <span className="sidebar-group-name">{name}</span>
                      <span className="sidebar-count">
                        {list.reduce((n, f) => n + f.size, 0)}
                      </span>
                    </button>
                  </h2>
                  <ul id={groupId(name)} hidden={collapsed[name]}>
                    {list.map((family) => (
                      <FamilyRows
                        key={family.top.thread.id}
                        node={family.top}
                        // A thread alone is in the section of its own
                        // state, so only the rows of a larger group get
                        // the mark of their state. Pinned is not a state,
                        // so each row there has its mark (#784).
                        marks={name === PINNED || family.size > 1}
                        renderThread={(thread, mark) => row(thread, { mark })}
                      />
                    ))}
                  </ul>
                </section>
              ),
          )}
          {threads.data && all.length === 0 && (
            <p className="muted small sidebar-empty">No threads yet.</p>
          )}
          <LazySection
            name={PUBLIC}
            open={publicOpen}
            loaded={{ data: publicShown, error: publicThreads.error }}
            empty="No public threads of other users."
            onToggle={() => toggle(PUBLIC)}
            renderThread={(thread) => row(thread)}
          />
          <LazySection
            name={DELETED}
            open={deletedOpen}
            loaded={deleted}
            empty="No deleted threads."
            onToggle={() => toggle(DELETED)}
            renderThread={(thread) => row(thread, { noPin: true })}
          />
        </nav>
        <nav className="sidebar-foot" aria-label="Pages">
          {navLink("/projects", "Projects")}
          <h2 className="sidebar-label">Settings</h2>
          {links.map(([to, label]) => navLink(to, label))}
          {user.isAdmin && navLink("/admin", "Admin")}
          <GuideLink page="README.md">Help</GuideLink>
          <div className="sidebar-user">
            <span className="grow muted">{user.displayName}</span>
            <button type="button" className="link" onClick={onLogout}>
              Log out
            </button>
          </div>
        </nav>
      </aside>
      <main className="page">
        {user.isAdmin && (
          <AutoUpdateBanner alert={alert.data?.autoUpdate} onNavigate={close} />
        )}
        {children(reload, threads.data?.threads)}
      </main>
    </div>
  );
}

/**
 * The text of the auto-update banner (#770), or null when all is good. A
 * failure that turned auto-update off comes first, then a failure of the
 * control plane or of a host, then a last check older than 30 minutes.
 */
export function autoUpdateBannerText(
  alert: AutoUpdateAlert | undefined,
): string | null {
  if (!alert) return null;
  if (alert.failed && !alert.on) return "Auto-update is off after a failure";
  if (alert.failed || (alert.failedHostIds?.length ?? 0) > 0)
    return "Auto-update failed";
  if (alert.stale) return "Auto-update has not run for 30 minutes";
  return null;
}

/** The auto-update banner on every page, for an admin only (#770). */
function AutoUpdateBanner({
  alert,
  onNavigate,
}: {
  alert: AutoUpdateAlert | undefined;
  onNavigate: () => void;
}) {
  const text = autoUpdateBannerText(alert);
  if (!text) return null;
  return (
    <p className="auto-update-banner" role="status">
      <span>{text}</span>{" "}
      <Link to="/admin" onNavigate={onNavigate}>
        Open Admin
      </Link>
    </p>
  );
}

/** The stored map of group name to true when the group is collapsed (#609). */
export const COLLAPSED_PREF = "sidebar.collapsed";
/** The sidebar section of the reader's pinned threads, at the top (#784). */
const PINNED = "Pinned";
/** The sidebar section of the deleted threads (#717). */
const DELETED = "Deleted";
/** The sidebar section of other users' public threads (#718). */
const PUBLIC = "Public";
const DEFAULT_COLLAPSED: Record<string, boolean> = {
  Archived: true,
  [PUBLIC]: true,
  [DELETED]: true,
};

/**
 * A sidebar section that loads its threads only while it is open, such as
 * Deleted (#717) and Public (#718). The count shows once they loaded.
 */
function LazySection({
  name,
  open,
  loaded,
  empty,
  onToggle,
  renderThread,
}: {
  name: string;
  open: boolean;
  loaded: { data?: { threads: Thread[] }; error: string | null };
  empty: string;
  onToggle: () => void;
  renderThread: (thread: Thread) => ReactNode;
}) {
  return (
    <section
      aria-label={name}
      className={`sidebar-lazy sidebar-${name.toLowerCase()}`}
    >
      <h2 className="sidebar-label">
        <button
          type="button"
          className="sidebar-group"
          aria-expanded={open}
          aria-controls={groupId(name)}
          onClick={onToggle}
        >
          <span className="sidebar-group-name">{name}</span>
          {open && loaded.data && (
            <span className="sidebar-count">{loaded.data.threads.length}</span>
          )}
        </button>
      </h2>
      <div id={groupId(name)} hidden={!open}>
        <ErrorText error={open ? loaded.error : null} />
        {open && loaded.data?.threads.length === 0 && (
          <p className="muted small sidebar-empty">{empty}</p>
        )}
        <ul>
          {open &&
            loaded.data?.threads.map((thread) => (
              <li key={thread.id}>{renderThread(thread)}</li>
            ))}
        </ul>
      </div>
    </section>
  );
}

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

const hasThread = (node: FamilyNode, test: (t: Thread) => boolean): boolean =>
  test(node.thread) || node.children.some((c) => hasThread(c, test));

/**
 * The rows of one group (#782): the thread first, and the threads it started
 * in a list under it, so each level is indented once more.
 */
function FamilyRows({
  node,
  marks,
  renderThread,
}: {
  node: FamilyNode;
  marks: boolean;
  renderThread: (thread: Thread, mark: boolean) => ReactNode;
}) {
  return (
    <li>
      {renderThread(node.thread, marks)}
      {node.children.length > 0 && (
        <ul className="sidebar-subthreads">
          {node.children.map((child) => (
            <FamilyRows
              key={child.thread.id}
              node={child}
              marks={marks}
              renderThread={renderThread}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** The text of a row's own state mark in a group (#782). Inactive has none. */
const STATE_MARKS: Record<Section, string | null> = {
  "Your turn": "Your turn",
  Active: "Active",
  Inactive: null,
  Archived: "Archived",
};

const groupId = (name: string) =>
  `sidebar-group-${name.toLowerCase().replace(/ /g, "-")}`;

/** One thread row, as the sidebar shows it. The project page uses it too (#1093). */
export function ThreadLink({
  thread,
  me,
  path,
  mark = false,
  onNavigate,
}: {
  thread: Thread;
  me: User;
  path: string;
  /** Show the mark of the thread's own state, in a group (#782). */
  mark?: boolean;
  onNavigate: () => void;
}) {
  const state = threadState(thread);
  const stateMark = mark ? STATE_MARKS[state] : null;
  const to = `/threads/${encodeURIComponent(thread.id)}`;
  // Shared is for the reader's own threads. A public thread of other users
  // is not shared with the reader (#718).
  const shared = thread.member && thread.members.some((m) => m.id !== me.id);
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
        <PublicBadge visibility={thread.visibility} />
        <HarnessBadge harness={thread.harness} />
      </span>
      <span className="sidebar-meta muted">
        {/* On the second line, so the title keeps its room. */}
        {stateMark && (
          <span
            className={`badge state state-${state.toLowerCase().replace(/ /g, "-")}`}
          >
            {stateMark}
          </span>
        )}
        <span className="sidebar-repo">{threadProjectLabel(thread)}</span>
        <span>
          · {thread.deletedAt ? "Deleted" : huskLabel(thread.husk, false)}
        </span>
      </span>
    </Link>
  );
}
