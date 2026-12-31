# Projects and members

A project connects HD to one GitHub repo, or to no repo.
Each thread belongs to one project, and each thread has its own members.
This page tells you how to make a project, change its settings, and share its threads.

## What it is

A project has one owner: the user who made it.
It holds these settings:

- **Name**: an optional label of 1 to 100 characters. The web UI and `list_projects` show the name, and show the repo when there is no name. A project with no repo must have a name.
- **Repository**: the GitHub repo, as `owner/name`, or no repo.
- **Base branch**: the branch that the setup template builds from. The default is the repo's default branch.
- **Husk size**: CPUs, memory in MiB, and disk in GiB for each new husk. The default is 2 CPUs, 4096 MiB, and 20 GiB.
- **GitHub identity**: the GitHub account that `gh` and git use in the husk. `creator` (the default) uses the GitHub connection of the thread's creator. `bot` uses the GitHub App bot.
- **Nested Incus**: when it is on, agents can run VMs in the husk. Then the default size is 4 CPUs, 8192 MiB, and 30 GiB.

Each host keeps a **setup template** of each project.
A template is a stopped VM after the repo's `.agents/setup` script ran.
A new husk copies the newest ready template on its host.
If the newest build failed, a new husk starts without setup.
With nested Incus on, a new husk does not start until a build succeeds.

The server builds a template again when the base branch moves, when nested Incus changes, when the repo is re-pointed, and when a project secret changes.

### A project with no repo

A project with no repo is for work that needs no repo, such as a short research task, a one-off script, or a thread that uses only integrations.

- You do not need a GitHub connection to make it.
- It has no base branch, no GitHub identity, no setup template, and no nested Incus.
- Each husk starts from the base image with an empty `/workspace/repo`. The husk gets no GitHub token.
- Backup, restore, pause, stop, and delete work as for other husks.
- You cannot add a repo to it later.
- The actions that need a repo refuse it with the error `project-has-no-repo`: base branch rules, **Rebuild**, a re-point, `submit_review`, `subscribe_github`, and `rerun_failed_jobs`.
- In the sidebar, on the thread page, and on the **Peers** page, a thread of this project shows the project name.
- A thread of a project with a repo shows the project name, or the repo if the project has no name.

### Roles

There are no project members.
Only the owner sees the project on the Projects page, changes it, and starts threads in it.

Each thread has members.
The thread's creator is always a member.

| Who | What they can do |
| --- | --- |
| Project owner | Change and delete the project, start threads, delete keys on the Store page, set project secrets. |
| Thread creator | Add and remove members, rename the thread, delete the thread, change its visibility. |
| Thread member | Read the thread, send messages, cancel turns, leave the thread. |

Each member's turns are billed to that member's own Anthropic credential.
Members can read the creator's personal secrets and the project's secrets through the terminal.
Share a thread only with people you trust with these secrets.

## How to use it

### In the web UI

1. Connect GitHub in **Settings › GitHub**.
2. Open **Projects**.
3. In **New project**, under **Source**, select **A GitHub repository**.
4. Choose a **Repository**. The list shows the repos that both your GitHub account and the GitHub App reach.
5. Optional: enter a **Name**.
6. Optional: set **Base branch**, **CPUs**, **Memory (MiB)**, and **Disk (GiB)**.
7. Optional: select **Nested Incus: agents can run VMs in the husk**.
8. Under **Push to GitHub as**, select **The thread's creator** or **The GitHub App bot**.
9. Click **Create project**.

To make a project with no repo:

1. Open **Projects**.
2. In **New project**, under **Source**, select **No repo**. With no GitHub connection, the form shows no **Source**, and makes a project with no repo.
3. Enter a **Name**.
4. Optional: set **CPUs**, **Memory (MiB)**, and **Disk (GiB)**.
5. Click **Create project**.

Each project card shows its settings, the base branch rules, and the setup template state.
The card of a project with no repo shows only its husk size, and has no **Rebuild**, no nested Incus setting, and no **Repository moved or renamed**.
On a project card, you can:

- Click **New thread** to start a thread.
- Click **Rebuild** to build the setup template again at the head of the base branch.
- Open **Edit husk size**, set the size, and click **Save husk size**.
- Open **Repository moved or renamed**, enter the new name, and click **Re-point**. It must be the same GitHub repo.
- Open **Secrets** to set project secrets. Refer to [Secrets](secrets.md).
- Click **Store** to read the project's store. Refer to [The store](store.md).
- Click **Delete** to delete the project. You must delete its threads first.

If GitHub does not block force-push and deletion on the base branch, the card shows a warning.
Add a repository ruleset on GitHub that blocks them, with no bypass list.

To share a thread, open the thread, then open **Members**.
Type a username and click **Share**.
To remove a member, click **Remove**.
To leave a thread, click **Leave**.

### With MCP tools

- `list_projects`: lists your projects with the ID, name, repo, base branch, husk size, and template state of each. A project with no repo has null as repo and base branch.
- `update_project`: changes the husk size of a project that you own. Arguments: `projectId`, `huskSize` (`{ cpus, memoryMiB, diskGiB }`).
- `start_thread`: starts a thread in a project that you own. Arguments: `projectId`, `text`, `turnId`, and optional `title`.

The HTTP routes are `GET` and `POST /api/projects`, and `GET`, `PATCH`, and `DELETE /api/projects/:id`.
For a project with no repo, `POST /api/projects` gets `name` and no `repo`, `baseBranch`, `githubIdentity`, or `nestedIncus: true`.
`PATCH` can also change `repo`, `baseBranch`, `githubIdentity`, and `nestedIncus`.
`POST /api/projects/:id/rebuild` builds the template again.
Members use `POST /api/threads/:id/members` with `{ username }` and `DELETE /api/threads/:id/members/:userId`.

## Limits

- The smallest husk size is 1 CPU, 256 MiB of memory, and 1 GiB of disk. The sizes are whole numbers.
- One registered host must hold the whole size. Else the server refuses it with `husk-size-too-large`. For a nested Incus project, only hosts of kind `vm` count.
- A new size applies only to new husks. A husk that exists keeps its size until it is made again.
- Turning nested Incus on raises each part of the size to at least 4 CPUs, 8192 MiB, and 30 GiB. Turning it off keeps the size.
- You cannot delete a project that has threads that are not deleted (`project-has-threads`).
- The server reads the base branch every `BASE_BRANCH_POLL_MINUTES` minutes (default 5). It reads only projects with a thread that was used in the last 7 days.
- A template build fails after `BUILD_TIMEOUT_MINUTES` minutes (default 60).
- A project cannot have more than one owner, and the owner cannot change.
- A project with no repo cannot get a repo later.

## Related

- [Threads and husks](threads-and-husks.md)
- [Visibility and sharing](visibility-and-sharing.md)
- [Secrets](secrets.md)
- [The store](store.md)
- [Integrations](integrations.md)
- [HTTP API: Projects](../../apps/server/API.md#projects)

## Source files

- `apps/server/src/routes/projects.ts`: project routes, defaults, husk size check, delete
- `apps/server/src/templates.ts`: setup template builds and the base branch poll
- `apps/server/src/config.ts`: `BASE_BRANCH_POLL_MINUTES` and `BUILD_TIMEOUT_MINUTES`
- `apps/server/src/routes/threads.ts`: thread members routes and creator-only rules
- `apps/server/src/mcp-tools.ts`: `list_projects`, `update_project`, and `start_thread`
- `packages/protocol/src/projects.ts`: project view and husk size schema
- `packages/protocol/src/browser-api-projects.ts`: project requests and `update_project` input
- `apps/web/src/pages/projects.tsx`: the Projects page
- `apps/web/src/pages/threads.tsx`: the Members panel of a thread
- `apps/server/API.md`: the Projects section
