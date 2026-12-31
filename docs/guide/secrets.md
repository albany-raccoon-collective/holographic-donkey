# Secrets

A secret is a named value, such as an API key, that a husk gets as an environment variable.
HD stores each value encrypted and never shows it again after you save it.
A secret never leaves its husk, and it never goes into a log.

## What it is

A secret has a name and a value.
There are two scopes:

- **Personal secrets** belong to you. They go to the husks of the threads that you create.
- **Project secrets** belong to a project. They go to each husk of the project. Only the project's owner can see their names and change them.

When a personal secret and a project secret have the same name, the husk gets the personal value.

### How a husk gets them

1. At each spawn and wake of a husk, the host agent asks the server for the husk's secrets.
2. The server gives the project's secrets and the personal secrets of the thread's creator.
3. The host agent writes them to `/home/husk/.env` in the husk, with mode 0600.
4. The shells of the husk user load this file, through `/etc/bash.bashrc` and `/etc/profile.d`.

A subthread runs in the husk of its parent thread, so it gets the same secrets.
A change reaches a husk only at its next spawn or wake.

The setup script `.agents/setup` gets only the project's secrets, never personal secrets.
Each change of a project secret makes the project's setup templates out of date.
The server then builds them again, and the next new husk waits for the new build.

### What HD does to keep values safe

- The server encrypts each value at rest. The API gives only names and update times.
- The audit log records `secret.changed` and `secret.removed` with the scope and the name, never the value.
- Before the server stores a turn event, it replaces each secret value with `[secret]`.
- The server also masks secret values in stored host error text, such as a failed template build's reason.

The mask does not hide everything:

- It skips a value, or a line of a value, that is shorter than 8 characters or is a common word.
- It does not find a changed copy of a value, such as a value in base64.
- It does not mask the terminal or portals.

Every member of a thread can read the creator's personal secrets and the project's secrets through the terminal.
Share a thread only with people you trust with these secrets.

## How to use it

### In the web UI

For personal secrets, open **Settings › Account**, then go to **Secrets**.
For project secrets, open **Projects**, then open the project, and open **Secrets** on its page.

1. In **Name**, type the name, such as `NPM_TOKEN`.
2. In **Value**, type the value. For a value with more than one line, select **Multi-line value**.
3. Click **Save**. If your last authentication is not recent, HD asks you to authenticate again first.

After the save, the page shows "Its value is not shown again."
To change a value, click **Replace** next to the name, then type the new value.
To remove a secret, click **Delete**.
If a value is too short or is a common word, the page warns you that turn events do not hide it.

### With MCP tools

The `hd` MCP server has no secret tools.
An agent cannot read or change secrets through MCP.
In the husk, an agent reads a secret from its shell environment or from `~/.env`.

The HTTP routes are `GET /api/me/secrets`, `PUT` and `DELETE /api/me/secrets/:name`, and the same routes under `/api/projects/:id/secrets`.
Each `PUT` and `DELETE` needs a recent login (reauth).

## Limits

- A name starts with a letter or `_`, then has up to 127 letters, digits, or `_`.
- Some names are reserved, such as `HOME`, `PATH`, and names that start with `HD_`, `ANTHROPIC_`, or `CLAUDE_`. The server refuses them with `reserved-name`.
- A secret whose name became reserved after you saved it does not go to husks. You can only delete it.
- A value has 1 to 65,536 bytes of UTF-8, with no NUL byte. Newlines are allowed.
- A scope has at most 100 secrets (`too-many-secrets`).
- A husk gets at most 1 MiB of secrets: the sum of the bytes of each name and value. Over this limit, the husk starts with no secrets, and the thread gets a notice.
- If the project's secrets are over 1 MiB, a template build fails before `.agents/setup` runs.
- The store is not for secrets. Refer to [The store](store.md).

## Related

- [Projects and members](projects-and-members.md)
- [Visibility and sharing](visibility-and-sharing.md)
- [Threads and husks](threads-and-husks.md)
- [HTTP API: Secrets](../../apps/server/API.md#secrets)

## Source files

- `apps/server/src/secrets.ts`: storage, limits, the answer to a husk, and the 1 MiB cap
- `apps/server/src/routes/secrets.ts`: personal and project secret routes
- `packages/protocol/src/env.ts`: name and value rules, reserved names, size limits
- `packages/protocol/src/secret-mask.ts`: the mask of turn events
- `apps/server/src/turns.ts`: masks turn events before it stores them
- `apps/host-agent/src/husk-files.ts`: writes the env file in the husk
- `husk/husk-env.sh`: loads the env file in husk shells
- `apps/web/src/pages/secrets.tsx`: the secrets editor
- `apps/web/src/pages/account.tsx`: personal secrets in Settings › Account
- `apps/web/src/pages/projects.tsx`: project secrets on the Projects page
- `apps/server/API.md`: the Secrets section
