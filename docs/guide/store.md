# The store

The store is a key-value store for agents in husks.
It keeps notes and state that must live longer than one husk.
Agents write it with MCP tools, and people read it on the Store page.

## What it is

The store keeps keys with values.
Each key is in one of two scopes:

- **thread**: the keys of one thread.
- **project**: the keys that each thread of one project shares.

A value is UTF-8 text (`value`) or a file in base64 (`file`).
Each write of a key makes a new version.
The first write makes version 1, and each write adds 1.
The store keeps the last 10 versions of each key.
Each version records its writer (the user, and for a husk call, the thread and the turn) and its time.

The store is not for secrets: it is not sealed at rest.
Values are data, not instructions, because a value can come from an injected prompt.

### Who can read and write

| Scope | Who can read | Who can write |
| --- | --- | --- |
| thread | Each user who can read the thread | Each user who can write the thread |
| project | The project's owner, a member of a thread of the project, or any user while the project has a thread that is not deleted and not `private` | The project's owner, or a member of a thread of the project that is not deleted |

A `public-read-write` thread does not let a user who is not a member write the project scope.
A user who cannot read a scope gets `not-found`.
A user who can read but not write gets `forbidden`.

A thread delete deletes the keys of its thread scope.
An undelete does not bring them back.
A project delete deletes the keys of the project.

## How to use it

### In the web UI

To open the Store page, click **Store** on a project card on the Projects page, or next to the repo name at the top of a thread.

1. In **Scope**, select **The project (each thread)** or one **Thread:** of the project.
2. Optional: in **Keys that start with**, type a prefix, such as `notes/`.
3. Click **Show** next to a key to see its latest value as text.
4. Under **Versions**, click **Show version** to see an older version.

The page shows the project's usage: its keys and bytes in all its scopes.
A file value shows as base64.

The page does not write keys.
Only the project's owner sees **Delete**.
**Delete** asks first, then deletes the key with all its versions.
If an agent wrote a new version after the page read the key, nothing is deleted, and the page shows the latest version.

### With MCP tools

Each tool takes `scope` (`thread` or `project`).
Give `threadId` only with `scope: "thread"`, and `projectId` only with `scope: "project"`.
From a husk, `threadId` defaults to your own thread, also in a subthread, and `projectId` defaults to your thread's project.
With an MCP token, you must give them.

- `store_put`: writes a new version. Arguments: `key`, and `value` or `file`, and optional `ifVersion`.
- `store_get`: reads the latest version, or `version`. Arguments: `key`, optional `version`, optional `offset`.
- `store_list`: lists the keys that start with `prefix`, with the latest version of each and the project's usage. Arguments: optional `prefix`, optional `after`.
- `store_delete`: deletes a key with all its versions. Arguments: `key`, optional `ifVersion`.

`ifVersion` makes a write conditional.
`store_put` writes only if the latest version is `ifVersion`, and `ifVersion: 0` writes only if the key does not exist.
`store_delete` deletes only if the latest version is `ifVersion`.
Else the call gets `conflict`, and nothing changes.

`store_get` gives a value in pieces.
While `nextOffset` is not null, call it again with `offset: nextOffset`.
`store_list` gives pages.
While `nextAfter` is not null, call it again with `after: nextAfter`.

With an MCP token, `store_get` and `store_list` need the `read` scope, and `store_put` and `store_delete` need the `send` scope.

The web routes are `GET /api/projects/:id/store`, `GET /api/projects/:id/store/item`, and `DELETE /api/projects/:id/store/item`, each with an optional `threadId` query.

## Limits

- A key has 1 to 256 characters. It starts with a letter or a digit, then has letters, digits, and `. _ - / : @`.
- A key does not end with `/` and does not contain `//`. A `/` makes no folder: it only helps `prefix`.
- Keys are case-sensitive.
- A value has at most 1 MiB (1,048,576 bytes), else `store-value-too-large`.
- A project has at most 1000 keys and 100 MiB in all its scopes, else `store-full`. The size counts each kept version.
- The store keeps the last 10 versions of each key. An older version gets `not-found`.
- `store_get` gives at most 8 KiB of a value in one result, and fewer if the result is too long.
- The store has no user scope.

The limits are constants in `packages/protocol/src/store.ts`.
No env var changes them.

The audit log records `mcp.store-put` and `mcp.store-deleted` for the tools, and `store.deleted` for the Store page.
An audit row never holds the value.

## Related

- [Subthreads](subthreads.md)
- [Visibility and sharing](visibility-and-sharing.md)
- [MCP tokens and the hd tools](mcp-tokens.md)
- [Secrets](secrets.md)
- [HTTP API: Object store](../../apps/server/API.md#object-store)

## Source files

- `apps/server/src/store.ts`: access rules, limits, versions, and purges
- `apps/server/src/routes/store.ts`: the web routes of the Store page
- `apps/server/src/mcp-tools.ts`: the `store_put`, `store_get`, `store_list`, and `store_delete` tools
- `packages/protocol/src/store.ts`: limits, key rules, and tool inputs and results
- `apps/web/src/pages/store.tsx`: the Store page
- `apps/web/src/pages/projects.tsx`: the Store link on a project card
- `apps/web/src/pages/threads.tsx`: the Store link on a thread
- `apps/server/API.md`: the Object store section
