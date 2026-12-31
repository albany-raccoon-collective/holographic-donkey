# Visibility and sharing

Each thread has members and a visibility level.
Together they set who can read the thread, who can send to it, and who can use its husk.
Pins let each user keep threads at the top of their own sidebar.

## What it is

Members:

- The creator of a thread is always a member, and cannot be removed.
- Members can read the thread, send messages, cancel turns, archive it, and use its terminal and portals.
- Each member's turns are billed to that member's own Anthropic credential.
- Only the creator can add or remove other members, rename the thread, change its visibility, delete it, or delete its husk.
- A member can leave a thread, but not a deleted thread.
- The husk gets the creator's personal secrets and the project's secrets. Members can read them through the terminal.

Visibility levels:

| Level | Label in the web UI | Who can do what |
| --- | --- | --- |
| `private` | Private | Only members. Other users get "not found", as for a missing thread. |
| `public-read` | Public (read) | Each user of this HD can read the history, including tool output. Only members can write. |
| `public-read-write` | Public (read and write) | Each user can do what a member can do: send, cancel, archive, the terminal, the portals, and GitHub subscriptions. |

- A user who sends a message to a `public-read-write` thread, or subscribes it to GitHub events, becomes a member.
- On a `public-read-write` thread of a project whose GitHub identity is "creator", a turn of another user acts on GitHub as that user.
- A subthread always has the visibility of the thread that owns its husk.
- A new thread takes the install default at creation. Existing threads keep their level when the default changes.
- A deleted thread is readable only by its members at the delete, also when it was public.
- An admin gets no extra access to threads.
- When a level gets stricter, the server closes the open connections of users who are not members and that the new level does not allow.
- A user who only reads a public thread does not keep its husk awake.

Pins:

- A pin is a view preference for one user only. No other user sees it.
- Any user who can read a thread can pin it, also a public thread of another user.
- Pinned threads show in the **Pinned** section at the top of the sidebar, newest pin first.
- An archived thread keeps its pin. A delete keeps the pin, so an undelete shows it again.

## How to use it

### In the web UI

- **Add a member**: on the thread page, open **Members**, type a username, and click **Share**. Only the creator sees this form.
  If you have personal or project secrets, a warning tells you that members can read them through the terminal.
- **Remove a member**: the creator clicks **Remove** next to a member. A member clicks **Leave** to leave.
- **Change the visibility**: the creator opens **Visibility**, chooses a level, and clicks **Save**.
  The save asks you to confirm your login again if it was not recent.
  For each public level, the form shows a warning. For `public-read-write`, it also warns that each user can use the husk and its secrets.
- **Find public threads**: open the **Public** section of the sidebar. It lists the public threads of other users.
  A thread that you only read shows a note: when you send a message, you become a member.
- **Pin a thread**: click **Pin** in the thread header or the pin icon in the sidebar. Click **Unpin** to remove it.
- **Set the install default** (admin): on the **Admin** page, use **Default thread visibility** and click **Save**.

### With MCP tools

- `set_thread_visibility`: `threadId` and `visibility` (`private` or `public-read`). Creator only.
  - It cannot set `public-read-write`: that gets `forbidden`. Set it in the web UI.
  - An agent in a husk cannot call it. Use an MCP token.
  - A subthread gets `conflict`: change its owner thread. A deleted thread gets `thread-deleted`.
- `list_threads` with `public: true`: the public threads that you are not a member of.
- `get_thread`: `member` is false when you only read a public thread.
- `send_message` to a `public-read-write` thread makes you a member. To a `public-read` thread that you are not a member of, it gets `forbidden`.
- No MCP tool adds or removes members, and no MCP tool reads or changes a pin.

The HTTP routes:

- `PATCH /api/threads/:id/visibility`: change the level. It needs recent authentication.
- `POST /api/threads/:id/members` and `DELETE /api/threads/:id/members/:userId`: add and remove members.
- `PUT /api/threads/:id/pin` and `DELETE /api/threads/:id/pin`: pin and unpin.
- `GET /api/admin/thread-visibility` and `PUT /api/admin/thread-visibility`: the install default (admin).

## Limits

- A user has at most 20 pins (`MAX_PINS`). A new pin over it gets `pin-limit`.
  A pin of a deleted thread, or of a thread that you can no longer read, does not count.
- The install default is `private` until an admin changes it. Each thread made before visibility levels existed is `private`.
- Peer channels keep the member rules: the owner of a peer must be a member of each thread that the peer links or sends to. A public level does not change this.
- Visibility does not change billing: each turn is billed to its sender.

## Related

- [Threads and husks](threads-and-husks.md): the thread page and its buttons.
- [Subthreads](subthreads.md): a subthread takes the visibility of its owner.
- [Secrets](secrets.md): what a husk gets, and who can read it.
- [Peers](peers.md): sends from outside HD.

## Source files

- `apps/server/src/thread-access.ts`: who can read and write a thread, and the visibility of a new thread
- `apps/server/src/routes/threads.ts`: visibility, member, and pin routes
- `apps/server/src/routes/admin.ts`: the install default visibility
- `apps/server/src/mcp-tools.ts`: `set_thread_visibility` and the `public` option of `list_threads`
- `packages/protocol/src/browser-api.ts`: `MAX_PINS` and the list query
- `apps/web/src/thread/Visibility.tsx`: the visibility labels, warnings, and form
- `apps/web/src/thread/Pin.tsx`: the pin control
- `apps/web/src/pages/threads.tsx`: the Members panel and the thread page
- `apps/web/src/pages/admin.tsx`: the Default thread visibility panel
- `apps/web/src/Shell.tsx`: the Pinned and Public sidebar sections
- `apps/server/API.md`: thread visibility, deleted threads, and pins
