import { MAX_PROJECT_NAME_LENGTH } from "@holographic-donkey/protocol";
import { type FormEvent, useEffect, useState } from "react";
import {
  ApiError,
  api,
  type BranchBypass,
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
  type Thread,
  type UpdateProjectRequest,
  type User,
} from "../api.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import {
  ErrorText,
  Field,
  formatTime,
  projectLabel,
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

export function ProjectsPage({ me }: { me: User }) {
  const projects = useLoad(
    () => api.get<ProjectListResponse>("/api/projects"),
    [],
  );
  const action = useAction();
  const building = projects.data?.projects.some(
    (project) => project.template?.state === "building",
  );
  const { reload } = projects;
  useEffect(() => {
    // The API sends no event when a build ends, so read the projects again.
    if (!building) return;
    const timer = setInterval(reload, BUILD_POLL_MS);
    return () => clearInterval(timer);
  }, [building, reload]);
  return (
    <>
      <h1>Projects</h1>
      <NewProject onCreated={projects.reload} />
      <ErrorText error={projects.error ?? action.error} />
      <ul className="cards">
        {projects.data?.projects.map((project) => (
          <li key={project.id} className="panel">
            <div className="row">
              <strong className="grow">
                {projectLabel(project)}
                {project.name && project.repo !== null && (
                  <span className="muted small"> {project.repo}</span>
                )}
              </strong>
              <button
                type="button"
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    const { thread } = await api.post<{ thread: Thread }>(
                      "/api/threads",
                      { projectId: project.id },
                    );
                    navigate(`/threads/${encodeURIComponent(thread.id)}`);
                  })
                }
              >
                New thread
              </button>
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    await api.delete(
                      `/api/projects/${encodeURIComponent(project.id)}`,
                    );
                    projects.reload();
                  })
                }
              >
                Delete
              </button>
            </div>
            {project.repo === null ? (
              // A project with no repo (#1032) has no base branch, no
              // pushes, no setup template, and no nested Incus.
              <div className="muted">
                No repo: each husk starts with an empty work directory · husk{" "}
                {project.huskSize.cpus} CPUs,{" "}
                {project.huskSize.memoryMiB / 1024} GiB memory,{" "}
                {project.huskSize.diskGiB} GiB disk
              </div>
            ) : (
              <>
                <div className="muted">
                  Base branch <code>{project.baseBranch}</code> · husk{" "}
                  {project.huskSize.cpus} CPUs,{" "}
                  {project.huskSize.memoryMiB / 1024} GiB memory,{" "}
                  {project.huskSize.diskGiB} GiB disk · pushes as{" "}
                  {project.githubIdentity === "creator"
                    ? "the thread's creator"
                    : "the GitHub App bot"}
                </div>
                <BranchRulesWarning project={project} />
                <TemplateStatus
                  project={project}
                  isOwner={project.ownerUserId === me.id}
                  onRebuilt={projects.reload}
                />
                <NestedIncusSetting
                  project={project}
                  isOwner={project.ownerUserId === me.id}
                  onChanged={projects.reload}
                />
              </>
            )}
            <ProjectSecrets projectId={project.id} />
            <p>
              <Link to={`/projects/${encodeURIComponent(project.id)}/store`}>
                Store
              </Link>{" "}
              <span className="muted">
                · the keys that agents keep for this project
              </span>
            </p>
            {project.ownerUserId === me.id && (
              <ProjectIntegrations projectId={project.id} />
            )}
            {project.ownerUserId === me.id && (
              <EditHuskSize project={project} onChanged={projects.reload} />
            )}
            {project.ownerUserId === me.id && project.repo !== null && (
              <RepointProject project={project} onRepointed={projects.reload} />
            )}
          </li>
        ))}
      </ul>
      {projects.data?.projects.length === 0 && (
        <p className="muted">No projects yet.</p>
      )}
    </>
  );
}

/**
 * A warning when GitHub does not block force-push or deletion on the
 * project's base branch, or when the server cannot read its rules (#43).
 * It informs; the project works the same.
 */
function BranchRulesWarning({ project }: { project: Project }) {
  const rules = useLoad(
    () =>
      api.get<BranchRulesResponse>(
        `/api/projects/${encodeURIComponent(project.id)}/branch-rules`,
      ),
    [project.id, project.repo, project.baseBranch],
  ).data?.branchRules;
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

function NewProject({ onCreated }: { onCreated: () => void }) {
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
          </button>
        </div>
      </form>
    </section>
  );
}
