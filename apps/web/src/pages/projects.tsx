import { MAX_PROJECT_NAME_LENGTH } from "@holographic-donkey/protocol";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import {
  ApiError,
  api,
  type BranchBypass,
  type BranchRules,
  type BranchRulesResponse,
  type CreateProjectRequest,
  errorText,
  type GithubConnection,
  type GithubConnectRequest,
  type GithubConnectResponse,
  type GithubReposResponse,
  type HuskSize,
  type Project,
  type ProjectListResponse,
  type ProjectResponse,
  type Thread,
  type UpdateProjectRequest,
  type User,
} from "../api.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { ThreadLink } from "../Shell.tsx";
import {
  HarnessSelect,
  harnessField,
  useHarnessChoice,
} from "../thread/Harness.tsx";
import {
  ErrorText,
  Field,
  formatTime,
  NO_REPO_LABEL,
  projectLabel,
  threadProjectLabel,
  useAction,
  useLoad,
} from "../ui.tsx";
import { ProjectIntegrations } from "./integrations.tsx";
import { SecretsEditor } from "./secrets.tsx";

/** Settings › GitHub: connect, see, and disconnect the GitHub account. */
export function GithubPage() {
  const location = useLocation();
  const [result] = useState(() => new URLSearchParams(location.split("?")[1]));
  useEffect(() => {
    // Show the callback result once, and keep it out of the history.
    if (location.includes("?")) navigate("/settings/github", true);
  }, [location]);
  const github = useLoad(
    () => api.get<GithubConnection>("/api/github/connection"),
    [],
  );
  const action = useAction();
  const connection = github.data?.connection;
  const noApp = github.data?.installUrl === null;
  const error = result.get("error");
  return (
    <>
      <h1>GitHub</h1>
      {result.get("connected") === "1" && (
        <p className="ok" role="status">
          GitHub is connected.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          GitHub did not connect ({error}). Try again.
        </p>
      )}
      <ErrorText error={github.error ?? action.error} />
      {github.data && (
        <section className="panel">
          <h2>Your GitHub account</h2>
          {connection ? (
            <div className="row">
              <span>
                Connected as <strong>@{connection.login}</strong>
              </span>
              <span className="muted">
                since {formatTime(connection.connectedAt)}
              </span>
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    await api.sensitive(() =>
                      api.delete("/api/github/connection"),
                    );
                    github.reload();
                  })
                }
              >
                Disconnect
              </button>
            </div>
          ) : (
            <>
              <p className="muted">
                Connect GitHub so agents can clone your repos and push branches
                as you.
              </p>
              <div className="row wrap">
                <button
                  type="button"
                  className="primary"
                  disabled={action.busy || noApp}
                  onClick={() =>
                    action.run(
                      async () => {
                        const { url } = await api.post<GithubConnectResponse>(
                          "/api/github/connect",
                          {} satisfies GithubConnectRequest,
                        );
                        if (!isGithubUrl(url)) {
                          throw new Error(
                            "The server sent a URL that is not on GitHub.",
                          );
                        }
                        window.location.assign(url);
                      },
                      // The server sends this code also when it has no
                      // GitHub App, so its own message is the correct one.
                      (cause) =>
                        cause instanceof ApiError &&
                        cause.code === "github-not-connected"
                          ? cause.message
                          : errorText(cause),
                    )
                  }
                >
                  Connect GitHub
                </button>
                {noApp && (
                  <span className="notice">
                    This server has no GitHub App yet, so you cannot connect
                    GitHub.
                  </span>
                )}
              </div>
            </>
          )}
          {github.data.installUrl === null ? (
            <GithubAppSetup origin={window.location.origin} />
          ) : (
            isGithubUrl(github.data.installUrl) && (
              <p className="muted small">
                A repo must also have the GitHub App installed.{" "}
                <a
                  href={github.data.installUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Install the GitHub App
                </a>
              </p>
            )
          )}
        </section>
      )}
    </>
  );
}

/** The setup prompt for an admin, with a copy button. */
function GithubAppSetup({ origin }: { origin: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const prompt = githubAppSetupPrompt(origin);
  return (
    <div className="app-setup">
      <p className="muted small">
        An admin can give this prompt to a coding agent, such as Claude Code, to
        set up a GitHub App for this server.
      </p>
      <pre>{prompt}</pre>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(prompt).then(
            () => {
              setCopied(true);
              setCopyFailed(false);
            },
            () => setCopyFailed(true),
          )
        }
      >
        {copied ? "Copied" : "Copy prompt"}
      </button>
      {copyFailed && (
        <p className="notice" role="status">
          The copy did not work. Select the prompt and copy it by hand.
        </p>
      )}
    </div>
  );
}

/**
 * Tells a coding agent how to register a GitHub App for the server at
 * `origin`. The URLs, permissions, and variables come from `apps/server`:
 * the callback route, `repoPermissions`, and `loadConfig`. The server has
 * no webhook route, because GitHub cannot reach a LAN server (PLAN.md).
 */
export function githubAppSetupPrompt(origin: string): string {
  return `Set up a GitHub App for the Holographic Donkey server at ${origin}.

1. On GitHub, register a new GitHub App (Settings > Developer settings > GitHub Apps > New GitHub App) with these settings:
   - Homepage URL: ${origin}
   - Callback URL: ${origin}/api/github/callback
   - Webhook: clear "Active". The server has no webhook URL. GitHub cannot reach it on the LAN, so it polls GitHub.
   - Where can this GitHub App be installed: select "Any account". With "Only on this account", step 5 fails for other accounts and organizations.
   - Expire user authorization tokens: on or off. The server accepts both.
   - Repository permissions: Contents: Read and write. Issues: Read and write. Pull requests: Read and write. Commit statuses: Read and write. Administration: Read-only. GitHub adds Metadata: Read-only.
   - Issues: Read and write lets husks use gh for issues and comments.
   - Commit statuses: Read and write lets the server set review/agent for submit_review, with a token that has only this permission, for one repo, minted for one call and revoked after it. No husk token gets it. The installation owner must approve this permission on GitHub after it is added. Until then, submit_review gets status-not-allowed.
   - Administration: Read-only lets the server read classic branch protection and ruleset bypass lists, to check that GitHub blocks force-push and deletion of each project's base branch. The app cannot change any setting with it.
2. Generate a client secret and a private key for the app. Do not print them, and do not commit them.
3. Set these environment variables for the server:
   - GITHUB_APP_ID: the App ID.
   - GITHUB_APP_SLUG: the app's slug, from https://github.com/apps/<slug>.
   - GITHUB_APP_CLIENT_ID: the Client ID.
   - GITHUB_APP_CLIENT_SECRET: the client secret.
   - GITHUB_APP_PRIVATE_KEY_FILE: the path of the private key .pem file.
   - WEB_ORIGIN must be ${origin}.
4. Restart the server, because it reads these variables when it starts.
5. Install the app on the accounts or organizations whose repos the agents use.`;
}

/** True for a URL on GitHub itself, so the UI never follows another link. */
export function isGithubUrl(url: string | null) {
  return url?.startsWith("https://github.com/") ?? false;
}

/** How often the page reads the projects again while a template builds. */
const BUILD_POLL_MS = 5000;
const DEFAULT_SIZE: HuskSize = { cpus: 2, memoryMiB: 4096, diskGiB: 20 };
/** The server's smallest husk size with nested Incus on (#422). */
const NESTED_SIZE: HuskSize = { cpus: 4, memoryMiB: 8192, diskGiB: 30 };

/** Raises each part of `size` to at least NESTED_SIZE, as the server does. */
const nestedSize = (size: HuskSize): HuskSize => ({
  cpus: Math.max(size.cpus, NESTED_SIZE.cpus),
  memoryMiB: Math.max(size.memoryMiB, NESTED_SIZE.memoryMiB),
  diskGiB: Math.max(size.diskGiB, NESTED_SIZE.diskGiB),
});

const NESTED_INCUS_HELP = `Agents in the husk use a restricted Incus project. They can run VMs and unprivileged containers in the husk, but they cannot see what the project's setup script made as root, and they cannot set Incus project limits. The husk uses a larger size: at least ${NESTED_SIZE.cpus} CPUs, ${NESTED_SIZE.memoryMiB / 1024} GiB memory, and ${NESTED_SIZE.diskGiB} GiB disk.`;

/** Reads the projects again while `building` is true, as long as it is shown. */
function usePollWhileBuilding(building: boolean, reload: () => void) {
  useEffect(() => {
    // The API sends no event when a build ends, so read the projects again.
    if (!building) return;
    const timer = setInterval(reload, BUILD_POLL_MS);
    return () => clearInterval(timer);
  }, [building, reload]);
}

/** Starts a thread in the project with the chosen harness, then opens it. */
function useNewThread() {
  const action = useAction();
  const choice = useHarnessChoice();
  const start = (projectId: string) =>
    action.run(async () => {
      const { thread } = await api.post<{ thread: Thread }>("/api/threads", {
        projectId,
        ...harnessField(choice.harness),
      });
      navigate(`/threads/${encodeURIComponent(thread.id)}`);
    });
  const harnessSelect = (
    <HarnessSelect
      value={choice.harness}
      onChange={choice.setHarness}
      credentialKind={choice.credentialKind}
    />
  );
  return { ...action, start, harnessSelect };
}

/** The open threads of a project: not archived and not deleted. */
const openThreadCount = (threads: Thread[], projectId: string) =>
  threads.filter(
    (thread) =>
      thread.projectId === projectId && !thread.archivedAt && !thread.deletedAt,
  ).length;

export const projectPath = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}`;

/** The Projects page (#1093): one compact row for each project. */
export function ProjectsPage({ threads }: { threads: Thread[] | undefined }) {
  const projects = useLoad(
    () => api.get<ProjectListResponse>("/api/projects"),
    [],
  );
  const newThread = useNewThread();
  const [creating, setCreating] = useState(false);
  usePollWhileBuilding(
    projects.data?.projects.some(
      (project) => project.template?.state === "building",
    ) ?? false,
    projects.reload,
  );
  return (
    <>
      <div className="row page-head">
        <h1 className="grow">Projects</h1>
        {/* The harness of each New thread on this page (#1068). */}
        {newThread.harnessSelect}
        {!creating && (
          <button type="button" onClick={() => setCreating(true)}>
            New project
          </button>
        )}
      </div>
      {creating && (
        <NewProject
          onCreated={() => {
            setCreating(false);
            projects.reload();
          }}
          onCancel={() => setCreating(false)}
        />
      )}
      <ErrorText error={projects.error ?? newThread.error} />
      <ul className="project-list">
        {projects.data?.projects.map((project) => {
          const count = openThreadCount(threads ?? [], project.id);
          return (
            <li key={project.id} className="project-row">
              <Link to={projectPath(project.id)} className="project-row-link">
                <strong className="project-row-name">
                  {projectLabel(project)}
                </strong>
                <span className="muted small project-row-repo">
                  {project.repo ?? NO_REPO_LABEL}
                </span>
                <span className="muted small project-row-count">
                  {count} open {count === 1 ? "thread" : "threads"}
                </span>
                <ProjectBadges project={project} />
              </Link>
              <button
                type="button"
                className="primary small"
                disabled={newThread.busy}
                onClick={() => newThread.start(project.id)}
              >
                New thread
              </button>
            </li>
          );
        })}
      </ul>
      {projects.data?.projects.length === 0 && (
        <p className="muted">No projects yet.</p>
      )}
    </>
  );
}

/** The badges of a row: only for a state that needs attention. */
function ProjectBadges({ project }: { project: Project }) {
  const state = project.template?.state;
  return (
    <>
      {state === "building" && (
        <span className="badge running">Template building</span>
      )}
      {state === "failed" && (
        <span className="badge refused">Template failed</span>
      )}
      {project.repo !== null && <BranchRulesBadge project={project} />}
    </>
  );
}

function BranchRulesBadge({ project }: { project: Project }) {
  const rules = useBranchRules(project);
  if (!rules || !branchRulesNeedWarning(rules)) return null;
  return <span className="badge refused">Branch rules</span>;
}

/** The sections of the project page, in order, with their anchors. */
const SECTIONS = {
  threads: "Threads",
  overview: "Overview",
  template: "Setup template",
  nested: "Nested Incus",
  secrets: "Secrets",
  store: "Store",
  integrations: "Integrations",
  settings: "Settings",
  danger: "Danger zone",
} as const;
type SectionKey = keyof typeof SECTIONS;
const sectionId = (key: SectionKey) => `project-${key}`;

function Section({ id, children }: { id: SectionKey; children: ReactNode }) {
  return (
    <section
      className="panel project-section"
      id={sectionId(id)}
      aria-labelledby={`${sectionId(id)}-heading`}
    >
      <h2 id={`${sectionId(id)}-heading`}>{SECTIONS[id]}</h2>
      {children}
    </section>
  );
}

function SectionMenu({ keys }: { keys: SectionKey[] }) {
  return (
    <nav className="section-menu" aria-label="Sections">
      {keys.map((key) => (
        <a key={key} href={`#${sectionId(key)}`}>
          {SECTIONS[key]}
        </a>
      ))}
    </nav>
  );
}

/**
 * The page of one project (#1093), at `/projects/:id`. Only the owner can
 * read the project (`GET /api/projects/:id` answers 404 to another user). A
 * member of a thread of the project gets a short page with the project's
 * threads and its store, as the Store page does (#859).
 */
export function ProjectPage({
  projectId,
  me,
  threads,
}: {
  projectId: string;
  me: User;
  threads: Thread[] | undefined;
}) {
  const loaded = useLoad(
    () =>
      api
        .get<ProjectResponse>(`/api/projects/${encodeURIComponent(projectId)}`)
        .catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.status === 404) return null;
          throw cause;
        }),
    [projectId],
  );
  const project = loaded.data?.project;
  usePollWhileBuilding(project?.template?.state === "building", loaded.reload);
  const newThread = useNewThread();
  const projectThreads = (threads ?? []).filter(
    (thread) => thread.projectId === projectId,
  );

  if (loaded.data === undefined) {
    return <ErrorText error={loaded.error} />;
  }
  if (!project) {
    const first = projectThreads[0];
    if (!first) {
      return (
        <>
          <h1>Project not found</h1>
          <p>
            No project with this ID is yours, and none of your threads is in it.{" "}
            <Link to="/projects">Open Projects</Link>
          </p>
        </>
      );
    }
    // Another user's project, with a thread that the reader is a member of.
    return (
      <>
        <h1>{threadProjectLabel(first)}</h1>
        <p className="muted">
          {first.repo ?? NO_REPO_LABEL} · Only the project owner can see its
          settings.
        </p>
        <SectionMenu keys={["threads", "store"]} />
        <Section id="threads">
          <ProjectThreads threads={projectThreads} me={me} />
        </Section>
        <Section id="store">
          <StoreLink projectId={projectId} />
        </Section>
      </>
    );
  }

  const isOwner = project.ownerUserId === me.id;
  const hasRepo = project.repo !== null;
  const keys: SectionKey[] = [
    "threads",
    "overview",
    ...(hasRepo ? (["template", "nested"] as const) : []),
    "secrets",
    "store",
    ...(isOwner ? (["integrations", "settings"] as const) : []),
    "danger",
  ];
  return (
    <>
      <div className="row page-head">
        <div className="grow">
          <h1>{projectLabel(project)}</h1>
          <p className="muted">{project.repo ?? NO_REPO_LABEL}</p>
        </div>
        {newThread.harnessSelect}
        <button
          type="button"
          className="primary"
          disabled={newThread.busy}
          onClick={() => newThread.start(project.id)}
        >
          New thread
        </button>
      </div>
      <ErrorText error={loaded.error ?? newThread.error} />
      <SectionMenu keys={keys} />
      <Section id="threads">
        <ProjectThreads threads={projectThreads} me={me} />
      </Section>
      <Section id="overview">
        {hasRepo ? (
          <>
            <div className="muted">
              Base branch <code>{project.baseBranch}</code> · husk{" "}
              {project.huskSize.cpus} CPUs, {project.huskSize.memoryMiB / 1024}{" "}
              GiB memory, {project.huskSize.diskGiB} GiB disk · pushes as{" "}
              {project.githubIdentity === "creator"
                ? "the thread's creator"
                : "the GitHub App bot"}
            </div>
            <BranchRulesWarning project={project} />
          </>
        ) : (
          // A project with no repo (#1032) has no base branch, no pushes,
          // no setup template, and no nested Incus.
          <div className="muted">
            No repo: each husk starts with an empty work directory · husk{" "}
            {project.huskSize.cpus} CPUs, {project.huskSize.memoryMiB / 1024}{" "}
            GiB memory, {project.huskSize.diskGiB} GiB disk
          </div>
        )}
      </Section>
      {hasRepo && (
        <>
          <Section id="template">
            <TemplateStatus
              project={project}
              isOwner={isOwner}
              onRebuilt={loaded.reload}
            />
          </Section>
          <Section id="nested">
            <NestedIncusSetting
              project={project}
              isOwner={isOwner}
              onChanged={loaded.reload}
            />
          </Section>
        </>
      )}
      <Section id="secrets">
        <ProjectSecrets projectId={project.id} />
      </Section>
      <Section id="store">
        <StoreLink projectId={project.id} />
      </Section>
      {isOwner && (
        <>
          <Section id="integrations">
            <ProjectIntegrations projectId={project.id} />
          </Section>
          <Section id="settings">
            <EditHuskSize project={project} onChanged={loaded.reload} />
            {hasRepo && (
              <RepointProject project={project} onRepointed={loaded.reload} />
            )}
          </Section>
        </>
      )}
      <Section id="danger">
        <DeleteProject projectId={project.id} />
      </Section>
    </>
  );
}

function StoreLink({ projectId }: { projectId: string }) {
  return (
    <p>
      <Link to={`${projectPath(projectId)}/store`}>Store</Link>{" "}
      <span className="muted">
        · the keys that agents keep for this project
      </span>
    </p>
  );
}

/**
 * The reader's threads of the project, newest first, as rows of the
 * sidebar. Archived threads show only after "Show archived".
 */
function ProjectThreads({ threads, me }: { threads: Thread[]; me: User }) {
  const [showArchived, setShowArchived] = useState(false);
  const newestFirst = [...threads].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const archived = newestFirst.filter((thread) => thread.archivedAt);
  const shown = showArchived
    ? newestFirst
    : newestFirst.filter((thread) => !thread.archivedAt);
  return (
    <>
      {shown.length === 0 ? (
        <p className="muted">
          {archived.length > 0
            ? "No open threads."
            : "You have no threads in this project."}
        </p>
      ) : (
        <ul className="project-threads">
          {shown.map((thread) => (
            <li key={thread.id}>
              <ThreadLink
                thread={thread}
                me={me}
                path=""
                mark={thread.archivedAt !== null}
                onNavigate={() => undefined}
              />
            </li>
          ))}
        </ul>
      )}
      {archived.length > 0 && (
        <button
          type="button"
          className="small"
          aria-pressed={showArchived}
          onClick={() => setShowArchived(!showArchived)}
        >
          {showArchived
            ? "Hide archived"
            : `Show archived (${archived.length})`}
        </button>
      )}
    </>
  );
}

/** Delete, with the server's text when the project still has threads. */
function DeleteProject({ projectId }: { projectId: string }) {
  const action = useAction();
  return (
    <>
      <p className="muted small">
        Delete the project's threads first. A deleted project cannot come back.
      </p>
      <button
        type="button"
        className="danger"
        disabled={action.busy}
        onClick={() =>
          action.run(async () => {
            await api.delete(`/api/projects/${encodeURIComponent(projectId)}`);
            navigate("/projects");
          })
        }
      >
        Delete
      </button>
      <ErrorText error={action.error} />
    </>
  );
}

/** The project's base branch rules (#43), or undefined while they load. */
function useBranchRules(project: Project) {
  return useLoad(
    () =>
      api.get<BranchRulesResponse>(
        `/api/projects/${encodeURIComponent(project.id)}/branch-rules`,
      ),
    [project.id, project.repo, project.baseBranch],
  ).data?.branchRules;
}

/** True when `BranchRulesWarning` shows a warning for these rules. */
function branchRulesNeedWarning(rules: BranchRules): boolean {
  if (rules.status !== "read") return true;
  if (!rules.fullCheck) return true;
  return !rules.forcePushBlocked || !rules.deletionBlocked;
}

/**
 * A warning when GitHub does not block force-push or deletion on the
 * project's base branch, or when the server cannot read its rules (#43).
 * It informs; the project works the same.
 */
function BranchRulesWarning({ project }: { project: Project }) {
  const rules = useBranchRules(project);
  if (!rules) return null;
  const branch = <code>{project.baseBranch}</code>;
  const fix = (
    <>
      Add a repository ruleset on GitHub that targets it, with "Restrict
      deletions" and "Block force pushes" on and no bypass list. Agents in this
      project push to the repo.
    </>
  );
  if (rules.status === "unknown") {
    return (
      <p className="branch-warning" role="status">
        <strong>Base branch rules unknown:</strong> the server could not read
        the GitHub rules of {branch}, so it cannot tell if force-push and
        deletion are blocked. Make sure that GitHub blocks them.
      </p>
    );
  }
  if (rules.status !== "read") {
    // A status this web does not know (#636): no bypass lists to read.
    return (
      <p className="branch-warning" role="status">
        <strong>Base branch rules status unknown:</strong> the server sent a
        status that this page does not know, so it cannot tell if force-push and
        deletion are blocked on {branch}. Make sure that GitHub blocks them.
      </p>
    );
  }
  const actions = [
    {
      name: "force-push",
      blocked: rules.forcePushBlocked,
      bypass: rules.forcePushBypass,
    },
    {
      name: "deletion",
      blocked: rules.deletionBlocked,
      bypass: rules.deletionBypass,
    },
  ];
  const open = actions.filter((action) => !action.blocked);
  const names = open.map((action) => action.name).join(" or ");
  const byKind = (kind: BranchBypass) =>
    open
      .filter((action) => action.bypass.includes(kind))
      .map((action) => action.name)
      .join(" and ");
  const rulesetBypass = byKind("ruleset");
  const classicBypass = byKind("classic");
  const bypasses = [
    rulesetBypass &&
      `People or apps on its bypass list can bypass the ruleset that blocks ${rulesetBypass}. `,
    classicBypass &&
      `Admins can bypass the classic branch protection that blocks ${classicBypass}, because it does not include administrators. `,
  ]
    .filter(Boolean)
    .join("");
  if (!rules.fullCheck) {
    // A failed read never makes the branch "not protected" (#295).
    return (
      <p className="branch-warning" role="status">
        <strong>Base branch rules partly checked:</strong>{" "}
        {open.length > 0
          ? `the rules that the server read do not block ${names} on `
          : "the rules that the server read block force-push and deletion on "}
        {branch}, but the server could not check classic branch protection and
        ruleset bypass lists. {bypasses}Give the GitHub App the Administration:
        Read-only permission, as the{" "}
        <a href={APP_SETUP_DOCS} target="_blank" rel="noreferrer">
          app setup steps
        </a>{" "}
        say.
      </p>
    );
  }
  if (open.length === 0) return null;
  return (
    <p className="branch-warning" role="status">
      <strong>Base branch not protected:</strong> GitHub does not block {names}{" "}
      on {branch} for everyone. {bypasses}
      {fix}
    </p>
  );
}

/** The GitHub App setup steps, which list the permissions the app needs. */
const APP_SETUP_DOCS =
  "https://github.com/albany-raccoon-collective/holographic-donkey/blob/main/deploy/README.md#install";

/** The short form of a commit, as GitHub shows it. */
const shortCommit = (commit: string | null) => commit?.slice(0, 7) ?? "unknown";

/** The project's newest setup template build, and a rebuild button for the owner. */
function TemplateStatus({
  project,
  isOwner,
  onRebuilt,
}: {
  project: Project;
  isOwner: boolean;
  onRebuilt: () => void;
}) {
  const action = useAction();
  const template = project.template;
  let state: string;
  if (!template) state = "Not built yet.";
  else if (template.state === "building") {
    state = `Building at commit ${shortCommit(template.commit)}. New threads wait until it is ready.`;
  } else if (template.state === "ready") {
    state = `Ready at commit ${shortCommit(template.commit)}, built ${formatTime(template.builtAt)}.`;
  } else if (template.state !== "failed") {
    // A state this web does not know (#636): say so, do not call it failed.
    state = "State unknown.";
  } else {
    state = `Failed at commit ${shortCommit(template.commit)}, ${formatTime(template.builtAt)}. ${
      project.nestedIncus
        ? "New husks do not start until a build succeeds, because a husk without setup has no Incus."
        : "New husks start without setup until a build succeeds."
    }`;
  }
  return (
    <div className={`template template-${template?.state ?? "none"}`}>
      <div className="row">
        <span className="grow">
          <strong>Setup template:</strong> {state}
        </span>
        {isOwner && (
          <button
            type="button"
            className="small"
            disabled={action.busy || template?.state === "building"}
            onClick={() =>
              action.run(async () => {
                await api.post(
                  `/api/projects/${encodeURIComponent(project.id)}/rebuild`,
                  {},
                );
                onRebuilt();
              })
            }
          >
            Rebuild
          </button>
        )}
      </div>
      {template?.state === "failed" && template.reason && (
        <pre className="template-reason">{template.reason}</pre>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}

/** The project's nested Incus setting (#423), which only the owner changes. */
function NestedIncusSetting({
  project,
  isOwner,
  onChanged,
}: {
  project: Project;
  isOwner: boolean;
  onChanged: () => void;
}) {
  const action = useAction();
  return (
    <div className="nested-incus">
      <label className="check">
        <input
          type="checkbox"
          checked={project.nestedIncus}
          disabled={!isOwner || action.busy}
          onChange={(event) => {
            const nestedIncus = event.target.checked;
            action.run(async () => {
              await api.patch(
                `/api/projects/${encodeURIComponent(project.id)}`,
                { nestedIncus } satisfies UpdateProjectRequest,
              );
              onChanged();
            });
          }}
        />
        Nested Incus: agents can run VMs in the husk
      </label>
      <p className="muted small">
        {NESTED_INCUS_HELP} A change rebuilds the setup template. Turning it off
        keeps the husk size.
        {!isOwner && " Only the project owner can change this setting."}
      </p>
      <ErrorText error={action.error} />
    </div>
  );
}

/** A project's secrets, loaded when the user opens the section. */
function ProjectSecrets({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="secrets"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Secrets</summary>
      {open && (
        <SecretsEditor
          path={`/api/projects/${encodeURIComponent(projectId)}/secrets`}
          about={
            <>
              Values go to <code>~/.env</code> in each husk of this project, and{" "}
              <code>.agents/setup</code> gets them during a template build.
              Anyone you share a thread with can read them in its terminal. A
              change rebuilds the project's template, so the next new husk waits
              for setup.
            </>
          }
        />
      )}
    </details>
  );
}

/**
 * The owner's form to change the project's husk size (#790), with the
 * limits of the New project form. It shows memory in GiB, in steps of
 * 256 MiB, the server's smallest memory.
 */
function EditHuskSize({
  project,
  onChanged,
}: {
  project: Project;
  onChanged: () => void;
}) {
  const [cpus, setCpus] = useState(String(project.huskSize.cpus));
  const [memoryGiB, setMemoryGiB] = useState(
    String(project.huskSize.memoryMiB / 1024),
  );
  const [diskGiB, setDiskGiB] = useState(String(project.huskSize.diskGiB));
  const action = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      await api.patch(`/api/projects/${encodeURIComponent(project.id)}`, {
        huskSize: {
          cpus: Number(cpus),
          memoryMiB: Math.round(Number(memoryGiB) * 1024),
          diskGiB: Number(diskGiB),
        },
      } satisfies UpdateProjectRequest);
      onChanged();
    });
  };
  return (
    <details className="secrets husk-size">
      <summary>Edit husk size</summary>
      <form className="stack" onSubmit={submit}>
        <p className="muted small">
          New husks get the new size. Running husks keep their size until they
          are made again.
        </p>
        <div className="grid">
          <Field label="CPUs">
            <input
              type="number"
              required
              min={1}
              max={64}
              value={cpus}
              onChange={(event) => setCpus(event.target.value)}
            />
          </Field>
          <Field label="Memory (GiB)">
            <input
              type="number"
              required
              min={0.25}
              step={0.25}
              value={memoryGiB}
              onChange={(event) => setMemoryGiB(event.target.value)}
            />
          </Field>
          <Field label="Disk (GiB)">
            <input
              type="number"
              required
              min={1}
              value={diskGiB}
              onChange={(event) => setDiskGiB(event.target.value)}
            />
          </Field>
        </div>
        <ErrorText error={action.error} />
        <div>
          <button type="submit" disabled={action.busy}>
            Save husk size
          </button>
        </div>
      </form>
    </details>
  );
}

/** The owner's form to follow the project's GitHub repo to a new name (#208). */
function RepointProject({
  project,
  onRepointed,
}: {
  project: Project;
  onRepointed: () => void;
}) {
  const [repo, setRepo] = useState("");
  const action = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.run(
      async () => {
        await api.patch(`/api/projects/${encodeURIComponent(project.id)}`, {
          repo,
        } satisfies UpdateProjectRequest);
        setRepo("");
        onRepointed();
      },
      // A repo that moved to another owner is not reachable until that
      // owner installs the GitHub App, as in #208.
      (cause) =>
        cause instanceof ApiError && cause.code === "repo-not-reachable"
          ? "The GitHub App cannot reach this repository. If it moved to another user or organization, install the GitHub App there, then try again."
          : errorText(cause),
    );
  };
  return (
    <details className="secrets">
      <summary>Repository moved or renamed</summary>
      <form className="stack" onSubmit={submit}>
        <p className="muted small">
          If {project.repo} moved or has a new name on GitHub, enter the new
          name. It must be the same GitHub repo. The project keeps its threads,
          and the setup template builds again.
        </p>
        <Field label="New repository name">
          {/* The pattern is RepoSchema's in packages/protocol. */}
          <input
            required
            pattern="[A-Za-z0-9\-]+/[A-Za-z0-9._\-]+"
            title="owner/name"
            placeholder="owner/name"
            value={repo}
            onChange={(event) => setRepo(event.target.value)}
          />
        </Field>
        <ErrorText error={action.error} />
        <div>
          <button type="submit" disabled={action.busy}>
            Re-point
          </button>
        </div>
      </form>
    </details>
  );
}

function NewProject({
  onCreated,
  onCancel,
}: {
  onCreated: () => void;
  onCancel: () => void;
}) {
  const repos = useLoad(
    () => api.get<GithubReposResponse>("/api/github/repos"),
    [],
  );
  // "repo": from a GitHub repo. "none": a project with no repo (#1032).
  const [source, setSource] = useState<"repo" | "none">("repo");
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [size, setSize] = useState(DEFAULT_SIZE);
  const [identity, setIdentity] =
    useState<Project["githubIdentity"]>("creator");
  const [nestedIncus, setNestedIncus] = useState(false);
  const action = useAction();
  const notConnected =
    repos.error !== null && repos.data === undefined && !repos.loading;
  // With no GitHub connection, only a project with no repo is possible.
  const noRepo = source === "none" || notConnected;
  const selected = repos.data?.repos.find((r) => r.repo === repo);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    action.run(async () => {
      // A project with no repo sends no repo, base branch, push identity,
      // or nested Incus: the server refuses them (#1032).
      const body: CreateProjectRequest = noRepo
        ? { name: trimmed, huskSize: size }
        : {
            ...(trimmed ? { name: trimmed } : {}),
            repo,
            ...(baseBranch.trim() ? { baseBranch: baseBranch.trim() } : {}),
            huskSize: size,
            githubIdentity: identity,
            nestedIncus,
          };
      await api.post("/api/projects", body);
      setName("");
      setRepo("");
      setBaseBranch("");
      onCreated();
    });
  };
  const number = (key: keyof HuskSize) => (value: string) =>
    setSize({ ...size, [key]: Number(value) });

  return (
    <section className="panel">
      <h2>New project</h2>
      {notConnected && (
        <p className="notice">
          {repos.error}{" "}
          <Link to="/settings/github">Connect GitHub in settings</Link> to make
          a project from a repo. You can make a project with no repo now.
        </p>
      )}
      <form className="stack" onSubmit={submit}>
        {!notConnected && (
          <fieldset className="radios">
            <legend>Source</legend>
            <label className="check">
              <input
                type="radio"
                name="source"
                checked={source === "repo"}
                onChange={() => setSource("repo")}
              />
              A GitHub repository
            </label>
            <label className="check">
              <input
                type="radio"
                name="source"
                checked={source === "none"}
                onChange={() => setSource("none")}
              />
              No repo: each husk starts with an empty work directory
            </label>
          </fieldset>
        )}
        <Field
          label="Name"
          hint={
            noRepo
              ? "Required for a project with no repo."
              : "Optional. Without a name, the project shows its repo."
          }
        >
          <input
            required={noRepo}
            // Not only spaces: the server trims the name.
            pattern=".*\S.*"
            title="A name with at least one character that is not a space"
            maxLength={MAX_PROJECT_NAME_LENGTH}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        {!noRepo && (
          <Field
            label="Repository"
            hint="Repos that both your GitHub account and the GitHub App reach."
          >
            <select
              required
              value={repo}
              onChange={(event) => setRepo(event.target.value)}
            >
              <option value="">Choose a repository</option>
              {repos.data?.repos.map((r) => (
                <option key={r.repo} value={r.repo}>
                  {r.repo}
                  {r.private ? " (private)" : ""}
                </option>
              ))}
            </select>
          </Field>
        )}
        <div className="grid">
          {!noRepo && (
            <Field
              label="Base branch"
              hint="On GitHub, give it a rule that blocks force-push and deletion, with no bypass for admins."
            >
              <input
                placeholder={selected?.defaultBranch ?? "default branch"}
                value={baseBranch}
                onChange={(event) => setBaseBranch(event.target.value)}
              />
            </Field>
          )}
          <Field label="CPUs">
            <input
              type="number"
              min={1}
              max={64}
              value={size.cpus}
              onChange={(event) => number("cpus")(event.target.value)}
            />
          </Field>
          <Field label="Memory (MiB)">
            <input
              type="number"
              min={256}
              step={256}
              value={size.memoryMiB}
              onChange={(event) => number("memoryMiB")(event.target.value)}
            />
          </Field>
          <Field label="Disk (GiB)">
            <input
              type="number"
              min={1}
              value={size.diskGiB}
              onChange={(event) => number("diskGiB")(event.target.value)}
            />
          </Field>
        </div>
        {!noRepo && (
          <>
            <div>
              <label className="check">
                <input
                  type="checkbox"
                  checked={nestedIncus}
                  onChange={(event) => {
                    setNestedIncus(event.target.checked);
                    // Turning it off keeps the size, as on the server.
                    if (event.target.checked) setSize(nestedSize(size));
                  }}
                />
                Nested Incus: agents can run VMs in the husk
              </label>
              <p className="muted small">{NESTED_INCUS_HELP}</p>
            </div>
            <fieldset className="radios">
              <legend>Push to GitHub as</legend>
              <label className="check">
                <input
                  type="radio"
                  name="identity"
                  checked={identity === "creator"}
                  onChange={() => setIdentity("creator")}
                />
                The thread's creator
              </label>
              <label className="check">
                <input
                  type="radio"
                  name="identity"
                  checked={identity === "bot"}
                  onChange={() => setIdentity("bot")}
                />
                The GitHub App bot
              </label>
            </fieldset>
          </>
        )}
        <ErrorText error={action.error} />
        <div>
          <button type="submit" className="primary" disabled={action.busy}>
            Create project
          </button>{" "}
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
