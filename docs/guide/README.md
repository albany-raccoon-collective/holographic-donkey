# User guide

This guide tells HD users and admins what each feature does, how to use it, and its limits.
Each page has a "Source files" list at its end. When a pull request changes a user-visible feature, it also updates the page of that feature.
`guide.test.ts` makes sure that each page has this list and that each listed path exists.

For the architecture, read [PLAN.md](../../PLAN.md). For the HTTP API, read [apps/server/API.md](../../apps/server/API.md). For operator steps, read [deploy/README.md](../../deploy/README.md).

## Pages

- [Threads and husks](threads-and-husks.md): start a thread, its husk, and pause, restore, and delete.
- [Subthreads](subthreads.md): more threads in the husk of one thread.
- [Projects and members](projects-and-members.md): a project, its repo, its members, and its settings.
- [Visibility and sharing](visibility-and-sharing.md): who can read and write a thread.
- [Integrations](integrations.md): Notion, Amp, and Discord.
- [Peers](peers.md): Claude Code sessions outside HD that threads can send to.
- [Portals](portals.md): public URLs for services that run in a husk.
- [The store](store.md): a key-value store for threads.
- [Secrets](secrets.md): secret values that a husk gets.
- [MCP tokens and the hd tools](mcp-tokens.md): the `hd` MCP server and its tokens.
- [Wakes and subscriptions](wakes-and-subscriptions.md): wakeups, `hd-wake`, GitHub subscriptions, and thread subscriptions.
- [Deploy and auto-update](deploy-and-auto-update.md): how a new version gets to the server and the hosts.
