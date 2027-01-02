# Web

The React web UI: the sidebar with the threads, live agent output, reply box, terminal, services and portals panels, sharing, login, connecting GitHub, and creating projects.

Owned by the **web UI** track (`track:web`).
See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## Run it

`bun run dev` in this directory builds the UI and serves it on port 5173 with an in-memory fake of the [browser API spec](https://github.com/albany-raccoon-collective/holographic-donkey/issues/24#issuecomment-7574320717).
The server sends the spec's strict Content-Security-Policy, so an inline script or inline style fails here too.
Like the real server, the fake accepts requests that change data only from `WEB_ORIGIN`, which defaults to `http://localhost:5173`.
Set it to the URL in the browser when a proxy is in front of the server.

The fake has three accounts, each with the password `periwinkle-notes-2026`:

| Username | Has |
| --- | --- |
| `alice` | Admin, an authenticator app and a passkey, GitHub, an Anthropic credential, a project with the secret `NPM_TOKEN`, the secret `PS1` with a name that became reserved after it was stored, and a ready setup template, a project whose template build failed, the recorded thread shared with Bob ("Codeword notes", with five seed portals on ports 4321, 5173, 6006, 8080, and 20417), and one thread for each husk lifecycle state |
| `bob` | An authenticator app and an Anthropic credential, no GitHub, and a cap of 1 running turn. His turn on "Bob's long refactor" runs until someone cancels it, so his turn on "Bob's docs pass" waits for the cap. |
| `carol` | No second factor, so login goes to setup |

The fake accepts any 6-digit authenticator code except `000000`, one time in each 30 seconds.
"Connect GitHub" goes to a github.com URL, as with the real server.
Set `GITHUB_APP=off` to act as a server with no GitHub App, so the fake sends `installUrl: null` and answers "Connect GitHub" with the server's 409 `github-not-connected`.
To finish the connection, open `/dev/github-approve` in the same browser; it plays the part of GitHub's approve page.
`POST /dev/expire-reauth` ends the recent authentication of every session, to try the reauthentication prompt.
`/dev/events` replays the recorded agent events without logging in.
A message with the word "markdown" gets a streamed Markdown reply with each element, a long code line, and hostile HTML and links (#486).

Alice's threads show the husk lifecycle (#81): "Tidy the README" is paused, "Try a Bun upgrade" is stopped and is deleted in less than 3 days, "Speed up the tests" has a new husk that could not restore the earlier one, and the turn on "Find the flaky test" waits for room.
The host of "Tidy the README" is offline since 25 minutes before the dev server started, so its thread page shows the host status (#761).
The fake also archives "Try a Bun upgrade", so the sidebar shows it under Archived (#460).
No thread is pinned at the start. To see Pinned (#784), use a row's pin icon (it shows on hover) or Pin on the thread page; the fake keeps each user's pins until the dev server stops.
A pin of the subthread "Review the parser split" brings its whole group into Pinned (#782).
The creator of a thread can rename it from the thread header (#473).
Each member of a thread can switch its harness in the Harness panel (#1092). Alice has an API key, so she can switch to opencode; Bob has a subscription, so the fake answers 409 `harness-needs-api-key`, as the server does.
The husk of "Bob's long refactor" is on a container host, so its thread page shows "Container" and the note about the shared kernel (#56 D8, #759); every other husk is on a VM host.
Each sidebar group collapses from its heading, and Archived starts collapsed (#609).
The sidebar shows each subthread under its parent, and puts the whole group in one section by the state of all its threads (#782), so "Review the parser split" is under "Codeword notes".
Like the server, the fake trims the new title and refuses one that is empty or over 200 characters.
The fake's one connected host, `chocolate`, has no free CPU, so that turn waits until someone cancels it.
The Admin page lists it next to `vanilla`, a host that is not connected (#60).
The Admin page also shows a failed auto-update (#67).
Each host that is not connected has Forget host (#1006): the first forget of `strawberry` answers 2 husks and 1 turn, and the next one 0 and 0. The first forget of `vanilla` gets 409 `host-connected`, as if it connected meanwhile, and then `vanilla` is connected. The fake changes no thread.
Set `AUTO_UPDATE=on` to see auto-update on with no failure, or `AUTO_UPDATE=unknown` for a server that cannot read the status.
The hosts `strawberry` and `mint` are there only for the auto-update of each host (#703): `chocolate` has a new report, `vanilla` has none, `strawberry` has a report that is 2 hours old, and `mint` has a failure with HTML in its text, which shows as text.
A failed restore blocks "Port the parser to Rust" (#132), so each new message fails at once.
Its first Start fresh gets 502 `backup-delete-failed`, as if the backup's host is offline.
The next one works, clears the block, and posts a notice in the thread.
Retry restore (#740) clears the block at once, keeps the saved work, and posts a notice.
Delete husk answers at once and shows "Deleting husk…" for 8 seconds, then "Husk deleted" (#780).
A new project, or a rebuild of `alice-kim/notes`, builds a template for 20 seconds.
In that time, a message on a thread of the project waits for the template.
To try a re-point (#208), open "Repository moved or renamed" on `alice-kim/notes` and enter `alice-kim/notebook`, the same GitHub repo under a new name.
The base branch rules (#43) of `ceceradio/holographic-donkey` block force-push and deletion, so it has no warning; `alice-kim/notes` blocks deletion for everyone, but its ruleset that blocks force-push has a bypass list (#295); and the server cannot read the rules of a new project.
The fake lists both names in New project, but GitHub lists only the current name after a rename.
Any other repo gets `repo-mismatch` or `repo-not-reachable`, as from the server.

The Terminal tab connects to a fake terminal socket with a small shell that echoes input.
`colors` prints colored text, `seq N` prints N lines, `size` prints the size the fake got, and `pause` closes the socket with 4410 "The husk paused." and pauses the husk.
On a thread with no husk, such as "Fix the CI cache", the tab first shows "Starting a husk now…" for 4 seconds.
On a paused or stopped husk it shows "Waking the husk…" for 1 second.

Alice's default model is Sonnet, and her first turn on "Codeword notes" ran with Opus.
Bob and Carol have no default model, so the model menu starts at "Claude Code default", which is Claude Code's own choice (#220).
Bob's model menus show "Claude Code default (Sonnet)", as if his last turn with Claude Code's default ran Sonnet; Alice's show "Claude Code default" alone until she sends a turn with it (#386).
On the Account page, Alice has two MCP tokens (#510): "Work laptop" is live, and "Old notes reader" expired 3 days ago, so it shows "Expired" and has no Revoke.
Bob and Carol have no MCP tokens.
On the Peers page (#709), Alice has the peer "chocolate-deploy" in mode Reply only, with a live token, linked to "Codeword notes" and "Run the husk smoke test", and four messages in its log.
"Run the husk smoke test" has one turn from that peer, so it has the mark "From peer chocolate-deploy (outside HD)".
Bob and Carol have no peers.
Settings › Integrations (#497): Alice has Notion connected and used 2 hours ago, Bob's Notion sign-in ended, so it shows "Needs sign-in again", and Carol has no grant.
Amp is "Not available yet" for each user, as on the server until #979.
Connect needs reauthentication, then goes to `/dev/integration-approve`, which plays the part of the integration's sign-in page and sends the browser back with the result "connected"; add `&deny=1` to its URL for "denied".
To see the other results, open `/settings/integrations?integration=notion&result=denied` or `result=failed`.
The Integrations section of the `ceceradio/holographic-donkey` project page has Notion on in read-only mode; `alice-kim/notes` has no integration on.
Admin › Integrations (`/admin/integrations`, linked from Admin) starts with the Discord bot "HD Helper" set; Remove makes it "Not set" until the dev server stops or an admin sets a token again.
The fake keeps no token: any token is accepted, except a token with the word `bad`, which gets Discord's refusal.
The Discord link page (`/settings/integrations/discord`, #1048) accepts each good code, except a code that starts with `0`, which gets the server's refusal. No user has a link at the start.
The Discord router on Admin › Integrations starts off, with no router thread. The first Turn on makes the thread "Discord router" in the first project, with the admin as its creator and payer. Bob has no Admin page, so only Alice can turn it on.
The Discord allowlist of `ceceradio/holographic-donkey` has `#general` (`1310000000000000001`).
The fake also knows `#agents` (`1310000000000000002`), the announcement channel `#releases` (`1310000000000000003`), and the voice channel `1310000000000000004`, which the server refuses; any other ID is refused as unknown.
Alice's default effort is High, and Bob and Carol have none, so their effort menu starts at "Claude Code default" (#225).

The Services panel (#79) shows the husk's services report from the stream.
"Codeword notes" has one service in each state, "Speed up the tests" has a `.amp/services.yaml` with an error, and "Bob's long refactor" has no services.
"Tidy the README" has a paused husk that kept its last report, so its panel starts with "The husk is not running. This is the last report."
The other threads have no report yet, so they show no panel.
On "Codeword notes", the Portals panel (#230) has three portals that services added, one with a title of almost 200 characters, and two that members added.
The services on ports 5173, 6006, and 20417 declare a portal, so their rows say "Comes from the service" and have no Delete (#237).
The service portal on port 4321 has no service in the report, so its row keeps Delete.
On "Codeword notes", the GitHub subscriptions panel (#580) lists two active subscriptions, one of Alice and one of Bob, and leaves out a third that expired.
Its fourth turn is a message from Bob's subscription, so it has the mark "From GitHub", and its event text has HTML that shows as text.
"Watch the parser review" has one wake turn of each kind (#771): a turn end of "Review the parser split", whose mark links to that thread, a timer, and `hd-wake`.
Each wake turn has the mark "Wake" and its header as the first line of its text.
Its Pending wakeups panel lists two wakeups that the fake never fires, one with HTML in its text that shows as text.
The agent of "Codeword notes" started "Split the notes parser" and sent its first message, so that thread shows "Started by" and its message links to "Codeword notes" (#372).
"Codeword notes" lists it under "Started threads".
Its fifth turn comes from "Bob's private plan", which Alice is not in, so Alice sees only "From another thread", and Bob sees the link and the title.
That thread also started "Bob's plan follow-up", which Bob shared with Alice, so Alice sees "Started by another thread" there.
The fake counts the depth of each thread from its parents, so both started threads show "Depth 1" (#600).
Thread visibility (#718): Alice's "Tidy the README" is `public-read`, so Bob finds it under Public in the sidebar.
Bob's "Bob's API notes" is `public-read` and "Bob's open whiteboard" is `public-read-write`, and Alice is in neither.
Alice can only read the first: it has no composer, no terminal, and no portals.
She can send to the second, and then she is a member.
The creator changes the visibility in the Visibility panel of the thread page, with reauthentication.
The Admin page sets the visibility of new threads, which starts at `private`.
The agent of "Codeword notes" also started the subthread "Review the parser split", which shares its husk, so the subthread has the "Subthread" mark, its page says "Shares the husk of Codeword notes", and its portals are those of "Codeword notes" (#615).
The turns of one husk run one at a time, so a message on the subthread while a turn of "Codeword notes" runs waits for the husk.
A delete of "Codeword notes" gets 409 `thread-has-subthreads` until the subthread is deleted.
Alice deleted "Draft the release notes", which she shared with Bob, 2 days ago (#717).
It is in the sidebar's Deleted section, which starts collapsed and loads its threads only when it opens.
Its page shows the history read-only, with no composer and no husk actions, and only Alice sees Undelete.
Like the server, the fake keeps a deleted thread, and each write to it gets 409 `thread-deleted`.
A deleted subthread cannot be undeleted, so the fake answers its Undelete with the server's message.
The Store page of `ceceradio/holographic-donkey` (#773), from Store on its project page, has two keys in the project scope: `notes/plan.md` with three versions and HTML in its text, which shows as text, and the file `logo.bin`, which shows as base64. The scope "Thread: Codeword notes" has `state.json`.
Bob is a member of "Codeword notes", so he reads the store at `/projects/proj-1/store`, but he gets no Delete, and the fake answers his delete with 403, as the server does.
Each thread page has a link "Store" next to the repo name (#859), so Bob gets to the page from "Codeword notes", and the page takes the repo name from that thread.
Alice left "Bob's old spike" after she sent a turn there, so her Usage panel names it with the mark "Left" and no link.

`bun run build` writes the production files to `dist/`.

## Layout

| Path | Holds |
| --- | --- |
| `src/Shell.tsx` | The sidebar: the sticky Pinned section first (#784), then the threads in the groups Your turn, Active, Inactive, and Archived (#460), the Public section (#718), the Deleted section (#717), the other pages, and the menu button at phone width (#451) |
| `src/threadGroups.ts` | The groups of a top thread and its subthreads, and the section of each group (#782) |
| `src/api.ts` | The API client: the CSRF token in memory, the reauthentication prompt and retry, and error texts |
| `src/thread/timeline.ts` | Turns agent events, each checked with `AgentEventSchema`, into the turns the thread view shows |
| `src/thread/useThreadStream.tsx` | The thread stream WebSocket, with reconnects from the last `seq` |
| `src/pages/` | The screens, and `secrets.tsx`, the secrets editor that Account settings and each project page share |
| `src/thread/terminalSocket.ts` | The terminal WebSocket: input, output, resize frames, and the texts for each wait and close |
| `src/thread/GithubSubscriptionsPanel.tsx` | The thread's GitHub subscriptions, each with Remove (#580) |
| `src/thread/SourceMark.tsx` | The mark on a message that a person did not write, such as "From GitHub" (#580) or "From another thread" (#372) |
| `src/pages/store.tsx` | The project Store page, `/projects/:id/store` (#773): the keys of the project scope or of one thread's scope, with the project's usage; a value and its versions as text; and Delete, which asks first, for the project's owner only |
| `src/pages/integrations.tsx` | Settings › Integrations (#497): each integration's state, Connect and Disconnect with reauthentication, and the callback result; and the Integrations section of a project page, for its owner |
| `src/pages/peers.tsx` | Settings › Peers (#709): each peer's mode, linked threads, allowed senders, token, and message log |
| `src/SearchPicker.tsx` | A search field that adds items to a chosen list, an ARIA combobox with at most 20 options (#884); Settings › Peers uses it for the linked threads |
| `src/peerNames.ts` | The names of the reader's own peers, for the "From peer" mark, from one `GET /api/peers` |
| `src/thread/Pin.tsx` | The Pin / Unpin control of a sidebar row and of the thread page, and the groups in Pinned, newest pin first (#784) |
| `src/thread/ThreadFamily.tsx` | "Started by" and "Started threads" of a thread, from the reader's own thread list (#372); the "Subthread" mark of a subthread, and its "Shares the husk of" line (#615) |
| `src/thread/TerminalTab.tsx` | The Terminal tab: xterm.js with the WebGL renderer, or a message if the browser has no WebGL 2 |
| `dev/fake-api.ts` | The fake API, for the dev server and the tests |
| `dev/fake-terminal.ts` | The fake terminal socket, for the dev server |

`src/pages/secrets.tsx` imports `maskSkips` from `@holographic-donkey/protocol`, so its warning about values that turn events do not mask uses the shared mask's rule (#91, #299).
