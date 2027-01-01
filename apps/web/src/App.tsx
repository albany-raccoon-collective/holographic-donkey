import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  ApiError,
  api,
  type Session,
  type SessionResponse,
  type Thread,
  type User,
} from "./api.ts";
import { AccountPage } from "./pages/account.tsx";
import { AdminPage } from "./pages/admin.tsx";
import {
  EnrollPage,
  InvitePage,
  LoginPage,
  SecondFactorPage,
} from "./pages/auth.tsx";
import {
  AdminIntegrationsPage,
  DiscordLinkPage,
  IntegrationsPage,
} from "./pages/integrations.tsx";
import { PeersPage } from "./pages/peers.tsx";
import { GithubPage, ProjectPage, ProjectsPage } from "./pages/projects.tsx";
import { ReauthDialog, SecurityPage } from "./pages/security.tsx";
import { StorePage } from "./pages/store.tsx";
import { NewThreadPage, ThreadPage } from "./pages/threads.tsx";
import { forgetPeerNames } from "./peerNames.ts";
import { Link, navigate, useLocation } from "./router.tsx";
import { Shell } from "./Shell.tsx";
import { ErrorText } from "./ui.tsx";

/** Decodes one path segment, or null when its percent escapes are broken. */
function segment(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

const PORTAL_AUTHORIZE = "/api/portals/authorize?";

/**
 * Where `?next=` sends a person after login: the portal authorize step, which
 * the server puts in `next` when a portal needs a login (#189). Any other
 * value is ignored, so `next` cannot lead to another site.
 */
function portalNext(search: string): string | null {
  const next = new URLSearchParams(search).get("next");
  return next?.startsWith(PORTAL_AUTHORIZE) ? next : null;
}

export function App() {
  // undefined while the first `GET /api/session` runs; null when logged out.
  const [session, setSession] = useState<Session | null | undefined>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reauth, setReauth] = useState<((ok: boolean) => void) | null>(null);
  const here = useLocation();
  const path = here.split("?")[0] ?? "/";
  const portalUrl =
    session?.stage === "active" ? portalNext(location.search) : null;

  /** Reads the session, which also gives the CSRF token and `reauthUntil`. */
  const refresh = useCallback(async () => {
    try {
      const result = await api.get<SessionResponse>("/api/session");
      setSession({ user: result.user, stage: result.stage });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setSession(null);
      else setLoadError(String(error));
    }
  }, []);

  const loggedOut = useCallback(() => {
    api.forgetSession();
    forgetPeerNames();
    setSession(null);
  }, []);

  useEffect(() => {
    api.onUnauthenticated = loggedOut;
    api.onReauthRequired = () =>
      new Promise<boolean>((resolve) => setReauth(() => resolve));
    refresh();
  }, [refresh, loggedOut]);

  // A full page load, because `authorize` is a server route. `replace` keeps
  // the login address out of the history, so Back does not redirect again.
  useEffect(() => {
    if (portalUrl) location.replace(portalUrl);
  }, [portalUrl]);

  const onSession = useCallback(
    (next: Session) => {
      // Login responses have no `reauthUntil`, so read the session before an
      // active screen runs a sensitive action.
      if (next.stage === "active") refresh();
      else setSession(next);
    },
    [refresh],
  );
  const logout = useCallback(async () => {
    await api.post("/api/auth/logout").catch(() => undefined);
    loggedOut();
    navigate("/", true);
  }, [loggedOut]);

  const invite = segment(path.match(/^\/invite\/([^/]+)$/)?.[1]);
  let page: ReactNode;
  if (loadError) {
    page = <ErrorText error={`The server did not answer: ${loadError}`} />;
  } else if (session === undefined || portalUrl) {
    page = null;
  } else if (invite) {
    page = session ? (
      <main className="auth">
        <div className="auth-card panel">
          <h1>Invite link</h1>
          <p>
            You are logged in as {session.user.username}. Log out to make a new
            account with this invite.
          </p>
          <button type="button" onClick={logout}>
            Log out
          </button>
        </div>
      </main>
    ) : (
      <InvitePage token={invite} onSession={onSession} />
    );
  } else if (session === null) {
    page = <LoginPage onSession={onSession} />;
  } else if (session.stage === "second-factor") {
    page = (
      <SecondFactorPage
        session={session}
        onSession={onSession}
        onLogout={logout}
      />
    );
  } else if (session.stage === "enroll") {
    page = (
      <EnrollPage session={session} onSession={onSession} onLogout={logout} />
    );
  } else {
    page = (
      <Shell user={session.user} path={path} onLogout={logout}>
        {(reloadThreads, threads) => (
          <ActivePage
            path={path}
            user={session.user}
            onLoggedOut={loggedOut}
            onThreadChanged={reloadThreads}
            threads={threads}
          />
        )}
      </Shell>
    );
  }

  return (
    <>
      {page}
      {reauth && (
        <ReauthDialog
          onDone={(ok) => {
            reauth(ok);
            setReauth(null);
          }}
        />
      )}
    </>
  );
}

function ActivePage({
  path,
  user,
  onLoggedOut,
  onThreadChanged,
  threads,
}: {
  path: string;
  user: User;
  onLoggedOut: () => void;
  onThreadChanged: () => void;
  threads: Thread[] | undefined;
}) {
  const id = segment(path.match(/^\/threads\/([^/]+)$/)?.[1]);
  if (id) {
    return (
      <ThreadPage
        key={id}
        threadId={id}
        me={user}
        onSessionEnded={onLoggedOut}
        onChanged={onThreadChanged}
        threads={threads}
      />
    );
  }
  const storeProject = segment(path.match(/^\/projects\/([^/]+)\/store$/)?.[1]);
  if (storeProject) {
    return (
      <StorePage
        key={storeProject}
        projectId={storeProject}
        me={user}
        threads={threads}
      />
    );
  }
  const project = segment(path.match(/^\/projects\/([^/]+)$/)?.[1]);
  if (project) {
    return (
      <ProjectPage
        key={project}
        projectId={project}
        me={user}
        threads={threads}
      />
    );
  }
  switch (path) {
    case "/":
      return <NewThreadPage />;
    case "/projects":
      return <ProjectsPage threads={threads} />;
    case "/settings/account":
      return <AccountPage onLoggedOut={onLoggedOut} />;
    case "/settings/security":
      return <SecurityPage />;
    case "/settings/github":
      return <GithubPage />;
    case "/settings/integrations":
      return <IntegrationsPage />;
    case "/settings/integrations/discord":
      return <DiscordLinkPage />;
    case "/settings/peers":
      return <PeersPage me={user} threads={threads} />;
    case "/admin":
      if (user.isAdmin) return <AdminPage currentUserId={user.id} />;
      break;
    case "/admin/integrations":
      if (user.isAdmin) return <AdminIntegrationsPage />;
  }
  return (
    <>
      <h1>Not found</h1>
      <Link to="/">Start a new thread</Link>
    </>
  );
}
