# Protocol

The shared contracts every track builds against: TypeScript types and a [Zod](https://zod.dev) validator for every message that crosses a track boundary, plus a fake of each side for tests.

Owned by the **contracts** track (`track:contracts`).
**Only `track:contracts` issues change this package**, and such a change updates every affected track in the same pull request.
Other tracks never edit it on their own; a track that needs a contract change asks the orchestrator.

## Modules

| Module | Covers |
| --- | --- |
| [`host-protocol.ts`](src/host-protocol.ts) | Control plane ↔ host agent over the host agent's outbound WebSocket: `register`, `capacity`, heartbeats, reconnecting without losing jobs; `spawn`, `pause`, `wake`, `stop`, `delete`, `exec`, and `build-template` jobs with idempotent job IDs and results; `templates.prune`, the list of deleted projects whose templates a host deletes (#209); backups at `stop` and restores at `spawn`; husk state reports; `husk.services`, the health report of a husk's `.amp/services.yaml` services (#79); `terminal`, `portal`, and `agent-events` stream channels with credit-based backpressure; the token relay for `apiKeyHelper` and the git credential helper; and `env.request` and `env.response`, which give the host agent a husk's secrets, its portal URL pattern (`portalUrl`), and its thread ID (`threadId`) (#162). Both are null for a template build, and `portalUrl` is null when portals are off. Also `husk.mcp` and `husk.mcp.result`, which carry one JSON-RPC message from a husk to the control plane and its answer back (#368); `husk.mcp` names the turn of the call in `turnId` (#592), and says in `turnIdFrom` whether the husk named it (#616). Also `husk.wake` and `husk.wake.result`, which carry one `hd-wake` call from a husk to the control plane and its answer back, with no running turn (#771). `husk.mcp` names its MCP server in the optional `server` (`McpServerNameSchema`, `huskMcpServer()`), and no `server` means `hd` (#493). |
| [`host-release.ts`](src/host-release.ts) | The response of `GET /hosts/release` (`HOST_RELEASE_ENDPOINT`) on the husk listener, with the host token (#672, #70): `HostRelease`, with the control plane's `commit`, the `runningTurns` on the calling host's husks, and its `registration`. It is outside `PROTOCOL_VERSION`, and a change only adds optional fields. Also `HostAutoUpdateReportSchema`, the strict body of `PUT /hosts/auto-update` (#701, #691): the fields of `AutoUpdateInfoSchema` and `deployedCommit`, with at most 1000 characters in `lastResult` and `failed.reason`. The Admin hosts list gets it in `HostInfo.autoUpdate`. |
| [`env.ts`](src/env.ts) | Secrets in a husk's environment (#80): `HUSK_ENV_PATH` (`/home/husk/.env`), the name and value rules (`EnvNameSchema`, `isReservedEnvName()`, `EnvValueSchema`), and `formatEnvFile()`, which writes `NAME="value"` lines that bash reads with `set -a; . file; set +a`, in shells and in the start scripts of service units (#79). Service units do not use `EnvironmentFile=`. Also the portal URL pattern rules (#162), which `husk.ts` exports again. |
| [`secret-mask.ts`](src/secret-mask.ts) | The shared secret mask (`SecretMask`, `SETUP_OUTPUT_MASK`, `SERVER_MASK`, `maskSkips()`, `valueParts()`) used by the host agent for `.agents/setup` output (#98), by the control plane for turn events (#91) and stored host error text (#299), and by the web UI for its unmasked-value warning. |
| [`husk.ts`](src/husk.ts) | The interfaces inside a husk between the host and agent tracks: the relay socket, the agent runner socket, the shared terminal's tmux socket (`TERMINAL_TMUX_SOCKET`) and session (`TERMINAL_SESSION`), the repo path, the relay's `POST /token` endpoint with its body schemas and status codes, the relay's `POST /mcp` endpoint (`RELAY_MCP_ENDPOINT`) with its body schemas, its size limit (`RELAY_MCP_MAX_BODY_BYTES`, 1 MiB), and its status codes (`relayMcpStatus()`) (#368), the relay's `POST /wake` endpoint (`RELAY_WAKE_ENDPOINT`) for `hd-wake` (`HD_WAKE_PATH`) with its body schemas, its size limit (`RELAY_WAKE_MAX_BODY_BYTES`, 1 MiB), and its status codes (`relayWakeStatus()`, `RELAY_TOO_MANY_REQUESTS_STATUS`) (#771), the `POST /mcp` body with an optional `server` (`RelayMcpBodySchema`, `splitRelayMcpBody()`) (#493), and the files `PORTAL_URL_PATH` and `THREAD_ID_PATH` with the portal URL pattern (`PORTAL_URL_PORT`, `PortalUrlPatternSchema`, `portalUrlFor()`) (#162). |
| [`json-rpc.ts`](src/json-rpc.ts) | JSON-RPC 2.0 requests, notifications, and answers, as MCP sends them (#368). The schemas check only the frame: `params`, `result`, and an error's `data` keep every field. A batch is not accepted. |
| [`agent-events.ts`](src/agent-events.ts) | Agent runner → control plane → browser: `runner.hello` and its answer `runner.accepts`, which lists the optional `turn.start` fields a runner accepts (#336); `turn.resume`, `turn.start`, `turn.stop`, and `turn.ack` to the runner; `turn.started`, sequenced `turn.event`, `turn.dropped`, and `turn.ended` back (#305). `turn.start` carries the sender's `model`: one of the `ModelChoiceSchema` aliases (`opus`, `sonnet`, `haiku`), or null for Claude Code's own default. `turn.start` also carries an optional `effort`: one of the `EffortSchema` levels (`low`, `medium`, `high`, `xhigh`, `max`), or absent for Claude Code's own default (#329). `turn.start` also carries an optional `integrations`: the `IntegrationNameSchema` names (`amp`, `notion`, `discord`) that the sender can use in the turn (#493). `turn.start` also carries the turn's `ghToken` (#264), or null: a GitHub token with issues and pull requests write and contents read for the project's repo only, which the runner sets as `GH_TOKEN` for that turn's Claude Code only. Claude Code stream-json events are typed only as far as the web UI needs; unknown event and content block types pass through unchanged. |
| [`browser-api.ts`](src/browser-api.ts) | Browser ↔ control plane, stage 1 (#38): the API's `User`, `TurnUsage`, `TurnSource` (a person turn has the path `{ kind: "person", via: "web" }` or `{ kind: "person", via: "mcp", tokenId, tokenName }` in `PersonTurnSource`, and the older `"person"` is a turn with an unknown path (#939); `McpTokenNameSchema` refuses a name with `MCP_TOKEN_PREFIX` (`hd_mcp_`) in it, also in `CreateMcpTokenRequestSchema`), `Turn` (with `hopCount`, and the `TurnWaiting` reason `husk`: another turn runs in the same husk (#611)), `HuskView` (with a required `kind`, the `InstanceKind` of the husk's host (#56 D8), and the optional `hostOnline` and `hostOfflineSince` (#761): whether the husk's host is connected to the control plane, and since when it is not, always together, absent from an older server, and with no host name or address), `ThreadNotice` (with a required `kind`), `Thread` (with `depth`, with `pinned` and `pinnedAt` for the user who lists the threads (#784), and with `kind` and `huskThreadId` (#611): a `subthread` shares the husk of the thread `huskThreadId` and always has a `parentThreadId`, and a `thread` has its own husk and a null `huskThreadId`), and `ServicesView`; the thread stream's `StreamFrame`; the thread terminal's `TerminalServerFrame`; and the request bodies of the thread routes (`CreateThreadRequestSchema`, `RenameThreadRequestSchema`, `AddMemberRequestSchema`, `SendMessageRequestSchema`, `SendNowRequestSchema`), and the input of the MCP tool `start_subthread` (`StartSubthreadToolInputSchema`, with an optional `parentThreadId` (#788)). Also `MAX_PINS` (20) and `PIN_THREAD_STATUS` (204) of `PUT` and `DELETE /api/threads/:id/pin` (#784), which have no body. The response schemas are strict. The server checks its views against the types at compile time and parses them with the schemas only in its tests. The web UI builds loose parsers from them, so that a newer server can add a field. The request schemas are not strict: the server drops a field that it does not know. `HuskViewState` still has `pending`, which the server never sends (#624). |
| [`browser-api-auth.ts`](src/browser-api-auth.ts) | Browser ↔ control plane, stage 3 (#627): `ErrorCode` (with `thread-has-subthreads`, 409: a delete of a thread whose husk subthreads share (#611)) and the error body `ErrorBody`; the password limits `MIN_PASSWORD_LENGTH` and `MAX_PASSWORD_LENGTH` with `passwordLengthProblem`, which the server and the web both use (#625); `SessionStage` and `GET /api/session`'s `Session`; the responses and request bodies of the login, reauth, invite, second-factor (`Passkey`, `SecondFactorStatus`, `FactorAdded`), account (`SessionInfo`, `AnthropicCredential`, the default model and effort, usage), MCP token (`McpTokenView`, `MCP_TOKEN_EXPIRY_DAYS`), and admin (`AdminUser`, `HostInfo`, `AutoUpdateInfo`, `InviteInfo`) routes. Also the admin route `POST /api/admin/hosts/:id/forget` and the admin MCP tool `forget_host` (#1006): `ForgetHostRequestSchema` (an empty body), `ForgetHostResponseSchema` and `ForgetHostToolResultSchema` (`{ husks, turns }`, the counts of husks that became deleted and turns that failed), `ForgetHostToolInputSchema` (`{ hostId }`), the 409 error code `host-connected`, and the turn reason and notice text `FORGOT_HOST_MESSAGE` with the notice kind `HOST_FORGOTTEN_KIND`. These are outside `PROTOCOL_VERSION`. The WebAuthn options and responses are loose objects: `@simplewebauthn` gives their shape. Strict response schemas, as in stage 1. |
| [`browser-api-integrations.ts`](src/browser-api-integrations.ts) | Browser ↔ control plane, the integration routes (#495, #976) of `apps/server/API.md` "Integrations": `UserIntegrationName` (`notion`, `amp`), `GrantState` (`not-connected`, `connected`, `needs-sign-in`), the view `IntegrationView`, and the responses `IntegrationListResponse` (`GET /api/integrations`), `IntegrationConnectResponse` (`POST /api/me/integrations/:name/connect`), and `ProjectIntegrationsResponse` (`GET` and `PUT /api/projects/:id/integrations`), with `ProjectIntegration` (`name`, `write`). `PutProjectIntegrationsSchema` is the strict body of the `PUT`, with each name only one time. No schema has a field for a grant, a token, or a client secret. The rules of `browser-api.ts` apply to the responses. |
| [`browser-api-projects.ts`](src/browser-api-projects.ts) | Browser ↔ control plane, stage 2 (#626): the API's `ProjectView` (not the host job's `Project`) with its `TemplateView`, `BranchRules`, the GitHub connection and repos, `Portal` with `MAX_PORTALS`, `MIN_PORT`, and `MAX_PORT`, `GithubSubscription` with `GithubEventKind` (with `pr.pushed`, `deploy.waiting`, and `deploy.completed` (#771), and `status.changed` for commit statuses (#925)), the `ci` mode `GithubCiMode` (`each-run`, the default, or `settled`) in the subscribe request and the optional `ci` of the view (#925), and `githubSubscriptionGetsKind()`, which says that a subscription gets each kind in its `kinds` and no other (the #925 alias, where `ci.completed` also got `status.changed`, ended with version 21, #993), and the secret views `SecretInfo` and `SecretListItem`; a response schema for each route of these areas; and their request bodies (`CreateProjectRequestSchema`, `UpdateProjectRequestSchema`, `GithubConnectRequestSchema`, `AddPortalRequestSchema`, `SubscribeGithubRequestSchema`, `PutSecretRequestSchema`). The rules of `browser-api.ts` apply. The server checks a portal's port and a secret's value itself, so that their errors keep the codes `invalid-port` and `invalid-value`, and the error never shows the value. |
| [`browser-api-peers.ts`](src/browser-api-peers.ts) | Browser ↔ control plane, HD peers (#675, #705): `PEER_TOKEN_PREFIX` (`hd_peer_`), `PeerMode` (`off`, `reply-only`, `open`), `PeerName` (1 to 64 letters, digits, `-`, and `_`), the views `PeerView` (with its linked `threadIds` and the `PeerTokenView`) and `PeerMessageView` (with no text), and the request and response schemas of `GET` and `POST /api/peers`, `PATCH /api/peers/:id`, `POST /api/peers/:id/token`, and `GET /api/peers/:id/messages`. `DELETE /api/peers/:id` has no body. The rules of `browser-api.ts` apply. A peer turn has the `TurnSource` `{ kind: "peer", peerId, inReplyTo }` from `browser-api.ts`. |
| [`ci-rerun.ts`](src/ci-rerun.ts) | The MCP tool `rerun_failed_jobs` (#940): its strict input (`RerunFailedJobsToolInputSchema`, with only `runId`, a positive whole number, `WorkflowRunIdSchema`), so that a call cannot name a repo or a job, and its result (`RerunFailedJobsResultSchema`: `runId`, `repo`, the new `attempt`, and `rerunsLeft`); the limit `RERUN_FAILED_JOBS_LIMIT` (2 reruns for each run, from all threads together); `RERUN_FAILED_CONCLUSIONS` (`failure`, `timed_out`), the only conclusions of a `completed` run that permit a rerun; the notice kind `RERUN_FAILED_JOBS_NOTICE_KIND` and its text `rerunFailedJobsNotice()`, which the server posts on the calling thread for each rerun; and `RERUN_FAILED_JOBS_ERROR_CODES`, with the `ErrorCode` values `run-not-in-project-repo` (404), `run-not-failed`, `rerun-limit`, and `github-permission` (409) of `browser-api-auth.ts`. The server runs only the failed jobs, only in the repo of the calling thread's project, with the GitHub App token. |
| [`projects.ts`](src/projects.ts) | The project record, turn tokens and their claims, and GitHub token requests and responses. |
| [`wakes.ts`](src/wakes.ts) | Wakes (#771): the `notify` input of `start_thread`, `start_subthread`, and `send_message` (`NotifySchema`, `NOTIFY_FIELDS`); the inputs of `subscribe_threads` (with `includeSubthreads`, default false, which also covers each subthread of a watched thread, also a later one (#924)), `unsubscribe_threads`, `schedule_wakeup` (with exactly one of `inSeconds`, `at`, and `idleFor`: an idle wakeup, whose `fireAt` moves to now plus `idleFor` each time another wake of the thread is queued or a turn of the thread starts, and which fires at most once (#942)), `cancel_wakeup`, and `list_wakeups`; the views `ThreadSubscription` (with the optional `includeSubthreads` (#924)) and `PendingWakeup` (with the optional `idleFor` of an idle wakeup (#942)), the results `ThreadSubscriptionList` (`subscribe_threads`), `UnsubscribeThreadsResult` (`unsubscribe_threads`), `PendingWakeupResult` (`schedule_wakeup` and `cancel_wakeup`), and `PendingWakeupList` (`list_wakeups`), which `Thread` has as the optional `threadSubscriptions` and `pendingWakeups` in a read of one thread; the wake turn sources (`turn-ended`, `timer`, `husk`), which `TurnSource` has as `{ kind: "wake", ... }`; the limits (`WAKE_TEXT_MAX_CHARS`, `WAKE_MAX_LINES`, `MAX_PENDING_WAKEUPS`, `WAKEUP_MIN_SECONDS`, `WAKEUP_MAX_SECONDS`, `HUSK_WAKES_PER_HOUR`, `HUSK_WAKE_MAX_TEXT`, `MAX_WATCH_THREADS`, `THREAD_SUBSCRIPTION_DEFAULT_EXPIRY_DAYS`, `THREAD_SUBSCRIPTION_MAX_EXPIRY_DAYS`); and the decided header texts (`turnEndedWakeHeader()`, `HUSK_WAKE_HEADER`), `wakeDroppedLine()`, and `cutWakeText()`. The `hd-wake` path is in `husk.ts` (`RELAY_WAKE_ENDPOINT`, `RelayWakeRequestSchema`, `relayWakeStatus()`) and in `host-protocol.ts` (`husk.wake`, `husk.wake.result`). |
| [`store.ts`](src/store.ts) | The object store for husks (#773): the inputs of the MCP tools `store_put`, `store_get`, `store_list`, and `store_delete`, with the scopes `thread` and `project` (`StoreScopeSchema`), the key and prefix rules (`StoreKeySchema`, `StorePrefixSchema`), and `ifVersion` (`0` in a put: the key must not exist); the views `StoreWriter`, `StoreVersion`, `StoreKeyInfo`, and `StoreUsage`; the results of each tool; `STORE_TOOL_ERROR_CODES`, with the error codes `store-value-too-large` (413) and `store-full` (409) of `browser-api-auth.ts`; the limits (`STORE_MAX_VALUE_BYTES`, `STORE_MAX_KEYS_PER_PROJECT`, `STORE_MAX_BYTES_PER_PROJECT`, `STORE_MAX_VERSIONS`, `STORE_KEY_MAX_CHARS`); `STORE_GET_MAX_BYTES`, the largest piece of a value in one `store_get`, which reads a value in pieces with `offset` and `nextOffset`; the pages of `store_list`, with `after` and `nextAfter` (#773, part 2); `STORE_DATA_NOTE`; and the queries and the `StoreItemView` of the web routes `GET /api/projects/:id/store`, `GET /api/projects/:id/store/item`, and `DELETE /api/projects/:id/store/item`. |
| [`versioning.ts`](src/versioning.ts) | `PROTOCOL_VERSION`, sent in `register`, and the check the control plane uses to reject an incompatible host agent with a message that says which version it needs. |
| [`wire.ts`](src/wire.ts) | Framing: JSON text frames for control messages; binary frames for stream data, starting with the channel ID as a 4-byte big-endian integer. Also `StreamChannel` and an in-memory transport pair for tests. |

## Fakes and fixtures

| Export | For | What it does |
| --- | --- | --- |
| `FakeHostAgent` | Control plane track | Registers with the `instanceKind` option in `register` (default `"vm"`), reports capacity, runs each job ID once, keeps husk state in memory, asks in every `spawn` (after `creating`) for a `github` `read` token for the project's repo, as the real host agent does to clone, and fails the spawn with `internal` and the refusal message if the control plane refuses (#64), sends unanswered token requests again after each `register.accepted`, answers `build-template` jobs (with a failure and its reason, if a test asks), keeps a backup at each `stop` (`backup` sets its size, or `null`), restores it once for a `spawn` with `restoreFrom`, removes it at `delete` unless `keepBackup` (also for a husk it no longer has), and, with `templates`, fails a `spawn` from a template it does not have with `no-template`. `failRestore` fails the restore step of a `spawn` that has a backup with `restore-failed`, leaves the husk `failed`, and keeps the backup. `fail` fails any job before it runs, such as a `wake` with `no-capacity`, and `capacity` can be a function, which the fake reads again after each `stop` and `delete`, serves stream channels (echo by default), and sends token requests. `requestTurnToken(huskId, turnId?)` and `requestGithubToken(huskId, request, turnId?)` send `token.request` with `turnId` only when a test gives one (#616). `requestEnv(huskId)` sends `env.request` as the real host agent does in a `spawn`, `wake`, or `build-template` job; the fake never sends it on its own. `reportServices(huskId, report)` sends `husk.services` with the report a test gives; the fake never sends it on its own. `terminalSizes` holds the size of each open `terminal` channel: the size in `stream.open`, then each `terminal.resize`. The entry goes when the channel closes. A resize for any other channel changes nothing. `closeStream(channelId, reason)` closes a channel from the host side, as before a husk pauses. `templatePrunes` holds the `deletedProjectIds` of each `templates.prune`, oldest first; the fake deletes no template. `sendWake(huskId, body)` sends `husk.wake` with a new `wakeId` and resolves with the `response` of `husk.wake.result`; it resends unanswered ones after each `register.accepted`, with the same `wakeId`, and never sends `husk.wake` on its own (#771). `callMcp(huskId, turnId, message, turnIdFrom?, server?)` sends `husk.mcp` with the `turnId` a test gives, and `turnIdFrom` `host` unless the test gives `husk`, and the `server` a test gives, unchanged, or no `server` (#493), and resolves with the `response` of `husk.mcp.result`; the fake sends unanswered ones again after each `register.accepted`, with the same `requestId` and `turnId`, and never sends `husk.mcp` on its own. |
| `FakeControlPlane` | Host track | Accepts host agents, rejects incompatible versions, sends heartbeats (`heartbeats: false` turns them off), sends jobs, including `build-template`, and resends unfinished ones after a reconnect, records results, state reports, and services reports (`servicesReports`), opens stream channels, sends `terminal.resize` for a channel it opened (`resizeTerminal`; the fake does not check the channel's kind), sends `templates.prune` when a test calls `pruneTemplates` (never on its own), answers token requests (for a build job's ID, only with the build token rule below), answers `env.request` with the answer a test gives in `env` (default: no entries, and `portalUrl` and `threadId` null), and answers `husk.mcp` with the answer a test gives in `mcp`, or with no answer if it gives undefined (default: a notification is accepted, and a request gets the JSON-RPC error -32601). `mcpRequests` holds every `husk.mcp` it got, also repeats. It answers `husk.wake` with the answer a test gives in `wake`, or with no answer if it gives undefined (default: queued in the turn `wake-turn-<wakeId>`), and `wakeRequests` holds every `husk.wake` it got, also repeats (#771). |
| `FakeAgentRunner` | Control plane and agent tracks | Follows the turn rules on an `agent-events` channel without Claude Code: starts each turn ID once and records its `model` in `models`, its `effort` in `efforts`, its `ghToken` in `ghTokens`, and its `integrations` in `integrations`, keeps running turns alive for `detachTimeoutMs` when the channel closes, buffers sequenced `turn.event` lines up to `eventBufferMaxBytes`, replays missed events and `turn.dropped` gaps on `turn.resume`, and cleans up on `turn.ack`. It answers `runner.hello` with `runner.accepts` and the fields in `turnStartFields` (default: all of `TURN_START_OPTIONAL_FIELDS`), and ignores a `turn.start` with an optional field it does not accept, recording its turn ID in `refusedStarts`. With `turnStartFields: null`, it acts as an older runner: it sends no `runner.accepts` and accepts no optional field. |
| `recordedAgentEvents` | Web UI track | One thread, two users, three turns: a tool call, a resumed turn, and a turn that fails on a rejected credential. Every Claude Code event comes from the [spike #3 results](https://github.com/albany-raccoon-collective/holographic-donkey/issues/3#issuecomment-7572670134). |
| `servicesReportExamples` | Control plane and web UI tracks | `husk.services` reports: one service in each state, a config error, and no services. |
| `streamJsonExamples` | Agent and web UI tracks | Each stream-json example from the #3 results, as printed there. |
| `peerExamples` | Control plane, web UI, and agent tracks | The deploy agent as a `reply-only` peer with a linked thread and a token, a new `off` peer with no token, one `from-peer` and one `to-peer` message view, and the `peer` turn source. No example has a token value. |

The two fakes talk only through encoded frames, so connect them with `createTransportPair()` or put a real WebSocket behind the `Transport` interface.

## Rules both sides follow

- A host agent's first message on every connection, including reconnects, is `register`, listing every husk it has.
- A host agent runs each job ID at most once.
  A repeated job ID gets the stored result, or the result once the running job finishes.
  It resends results until the control plane sends `job.ack`, and keeps each job ID for `JOB_ID_RETENTION_MS` (24 hours) after the ack, across host agent restarts, so it persists them.
- After `register.accepted`, the control plane resends every job it has no result for.
- Only the control plane sends `build-template`, as it sends every job.
  A failed build's error message says why it failed.
  The job carries the project's `secretsVersion`, a counter and not a value, and the template's name includes it.
- In a `build-template` job, the host agent sends `token.request` with the build job's ID in `huskId`.
  The control plane answers only `github` with `read` for the project's repo, only while the job runs, and only to the host it sent the job to.
  Other requests get `repo-not-allowed` or `no-active-turn`.
- Only the control plane sends `templates.prune`: after `register.accepted` with every deleted project, and to each connected host when a project is deleted.
  It is a message, not a job, so it has no result and no `job.ack`.
  It holds 0 to 10000 project UUIDs.
  The host agent deletes the templates of the named projects only, never a template because its project is missing from the list.
  A repeated message does the same thing again.
  The host agent logs a failed delete, and the next `templates.prune` tries again.
- A `spawn` fails with `no-template` if its template does not exist on the host, or the host agent made it from another base VM.
  The control plane then builds a new template.
- `stop` runs in this order: back up the husk to the host's state directory, stop the VM, then shrink its quota to 256 MiB and 1 CPU.
  The output gives the backup's size and the parts dropped to stay under the size limit, or `null` for no backup.
  `wake` sets the size back before the VM starts, and fails with `no-capacity` if the project has no room.
- A `spawn` or `wake` that fails with `no-capacity` because the host has its planned number of awake husks (#408) has `reason: "awake-limit"` on its `JobError` (#419).
  Then only a pause of a running husk makes room.
  A `no-capacity` without a reason is a plain no-capacity.
- `delete` removes the husk's backup unless `keepBackup` is true.
  Without `keepBackup`, it also removes the backup of a husk that no longer exists, and succeeds, so a thread delete after a lifecycle delete leaves no backup.
  A `spawn` with `restoreFrom` restores that husk's backup after the clone, deletes it, and reports `restored`.
  With no backup, the spawn succeeds with `restored: false`.
  If the restore step fails, the spawn fails with `restore-failed`, the husk stays `failed`, and the host keeps the backup, so the control plane can retry with a new husk ID.
  Other spawn failures keep their codes.
- `restoreFrom` is a `HuskIdSchema` ID (letters, digits, `-`, and `_`), and the control plane sends only the ID of an earlier husk of the same thread.
  The host agent names each backup file from a hash of the husk ID, in one backups directory, and never uses the ID as a path.
- **Secret values never travel in a job.**
  Redis keeps jobs and results for a day, and the control plane resends jobs after each reconnect.
  The host agent asks for a husk's entries with `env.request` in a `spawn` job (after the clone) and in a `wake` job (before the VM starts), and writes `HUSK_ENV_PATH` with `formatEnvFile()`.
  In a `build-template` job, `huskId` holds the build job's ID, and the answer has only the project's secrets.
  A value never goes in a job result, a log, an audit row, an error message, or a process's arguments.
- `env.request` is not a kind of `token.request`, so the relay never forwards it, and code in a husk cannot ask for secrets.
  The control plane answers only for a husk on the calling host.
- The control plane refuses and never sends reserved names (`isReservedEnvName()`).
  The host agent and the agent runner skip them too, as a second check.
- Stream channels do not survive a dropped connection.
  Only the control plane opens them, and it never reuses a channel ID on a connection; a host agent closes an open for a used ID.
  Each direction starts with a 256 KiB window and a receiver grants more with `stream.credit`.
- Only the control plane sends `terminal.resize`, and only for an open `terminal` channel.
  A host agent ignores a resize for any other channel.
- The host agent attaches a `terminal` channel as the `husk` user to `session` on the tmux socket `TERMINAL_TMUX_SOCKET`.
  A session name is 1 to 32 letters, digits, `-`, and `_`, because tmux reads `:` and `.` in a target as window and pane separators.
  `cols` is 1 to 1000 and `rows` is 1 to 500, in the open and in `terminal.resize`.
  `huskId` in every `stream.open` is a `HuskIdSchema` ID.
- A host agent closes a `terminal` channel with a reason when the attached process ends, and before the husk pauses (`HUSK_PAUSED_REASON`), stops (`HUSK_STOPPED_REASON`), or is deleted.
- `StreamChannel.close()` discards data still waiting for credit.
  Close from `onDrain` to deliver everything first.
- Turn survival across a server restart (#305): the runner keeps running turns alive for up to 5 minutes (`AGENT_EVENTS_DETACH_TIMEOUT_MS`) when the `agent-events` channel closes, and stops and fails them with `AGENT_EVENTS_CLOSED_REASON` if no channel reopens in time.
  The runner assigns a 1-based `seq` to each `turn.event` and stores events on the husk's disk up to `TURN_EVENT_BUFFER_MAX_BYTES` (64 MiB) per turn, keeping the newest events and the outcome if the cap is exceeded.
  On each new `agent-events` channel, the control plane sends `turn.resume` with each running turn's last stored `seq`; the runner replays missed events (and `turn.dropped` for any gap), then `turn.ended` if already ended, and streams live events.
  A resent `turn.start` for an unacked ended turn gets its `turn.ended` again; for a running turn it starts nothing.
  The runner saves a turn's ID before starting Claude Code, each `turn.event` before sending it, and its outcome before sending `turn.ended`, and deletes stored events on `turn.ack`.
  A turn running when its process ended fails with `RUNNER_RESTARTED_REASON` on restart while keeping its stored events on disk until `turn.ack`; a pause is not a stop.
  The control plane fails turns on a deleted husk with `HUSK_DELETED_REASON`.
  The control plane drops duplicate `turn.started` and `turn.event` messages, forwards only the first `turn.ended` per turn ID to browsers, surfaces `turn.dropped` as a thread notice, and sends `turn.ack` for every stored outcome.
- Optional `turn.start` fields (#336): an agent runner refuses a `turn.start` with a field it does not know, and a husk keeps the runner it was made with.
  **Every new optional `turn.start` field must be added to `TURN_START_OPTIONAL_FIELDS`**, so that it is part of the `runner.accepts` report; a test fails if the list and `TurnStartSchema` differ.
  On each new `agent-events` channel, the control plane sends `runner.hello` before `turn.resume`.
  A runner answers with `runner.accepts` before it handles the next line, and sends `runner.accepts` at no other time, because an older control plane closes the channel on a line it cannot parse.
  An older runner ignores `runner.hello`, as it ignores every line it cannot parse.
  The control plane counts a runner with no `runner.accepts` after `RUNNER_ACCEPTS_TIMEOUT_MS` (5 seconds) as one that accepts no optional field, and sends each `turn.start` through `withAcceptedFields`.
  A late `runner.accepts` still counts for the next `turn.start`.
  The control plane ignores field names it does not know in the report.
  Parse runner lines with `AgentRunnerOutputLineSchema`, which adds `runner.accepts` to the turn messages of `AgentRunnerOutputSchema`.
  `PROTOCOL_VERSION` does not change for this, because the host agent relays `agent-events` bytes and does not read them.
- A husk is untrusted, so a `husk.services` report carries no URL.
  Each service gives only `portal: { title, description? } | null`, and the control plane builds every portal URL.
  The control plane accepts the report only for a husk on the sending host.
- In a `spawn` job, the host agent asks for a `github` `read` token for the project's repo before the clone, while the husk is `creating`.
  If the control plane refuses it, the spawn fails.
- The host agent fills in `huskId` on token requests itself, so a husk cannot ask for another husk's tokens.
- Calls that name their turn (#616, decision 3A of #608): a husk can name the turn of a `POST /token` or `POST /mcp` call in the request header `RELAY_TURN_ID_HEADER` (`x-hd-turn-id`).
  This replaces the #592 rule that the host agent never takes the turn ID from the husk.
  The header is optional, a request may have it at most once, and its value must be an `Id`.
  Read it with `parseRelayTurnIdHeader`, from each value of the header as the request had it, not from values that an HTTP library joined with commas.
  The relay answers a request with a header that is not valid with `RELAY_BAD_REQUEST_STATUS` (400).
  The relay body never has `turnId`, and the schemas refuse one.
  The host agent copies the header value into `turnId` of `token.request` (for `turn` and `github`) or of `husk.mcp`, and sends `turnIdFrom: "husk"` in `husk.mcp`.
  The server checks that the named turn is running in that husk, and else answers `no-active-turn`.
  The check binds a call to the husk, not to a process in it. So a turn in a husk can name another running turn of the same husk. That turn's sender can be a different user, because a subthread gets its parent's members (decision 3A of #608).
  Husks keep the runner and helpers they were made with, so an older husk sends no header for a long time.
  The fallback rule for a call that names no turn: it gets the answer of #592 only while exactly one turn runs in the husk.
  With two or more running turns, a `turn` token request or a `husk.mcp` call that names no turn gets `no-active-turn`.
  A `github` request that names no turn, such as `git push` from the terminal, is still served while any turn of the husk runs, because every thread in a husk has one creator (decision 2A of #608).
  The runner of #619 sets `HD_TURN_ID` for every turn, with or without `turnIdEnv` in its `turn.start`.
  `turnIdEnv: true` is an optional field in `TURN_START_OPTIONAL_FIELDS`, and a runner that lists it in `runner.accepts` tells the control plane that it sets `HD_TURN_ID`, so it can run turns at the same time.
  The control plane runs a second turn at the same time in a husk only when that husk's runner accepts `turnIdEnv` (#617).
  An `Id` has no control characters (U+0000 to U+001F and U+007F), so a turn ID can go into `HD_TURN_ID` and the header `x-hd-turn-id` (#659).
  `PROTOCOL_VERSION` is 17 for this, because `token.request` and `husk.mcp` changed.
- The host's instance kind (#56 D7): `register` has a required `instanceKind`, `"vm"` or `"container"` (`InstanceKindSchema`).
  The host admin sets it for each host, and it does not change during a connection.
  `PROTOCOL_VERSION` is 18 for this.
  An older host agent sends `register` with no `instanceKind`, so the control plane reads `protocolVersion` with `peekRegisterVersion` before the strict decode, and sends `register.rejected` with `incompatible-protocol` to a version that is not its own.
- MCP calls from a husk (#368): the relay's `POST /mcp` takes one JSON-RPC request or notification, at most `RELAY_MCP_MAX_BODY_BYTES` (1 MiB).
  The relay answers a larger body with 413, and a body that is not one JSON-RPC message, such as a batch, with 400.
  The body has no `huskId`, and the schema refuses one.
  The host agent fills in `huskId` in `husk.mcp` itself, so a husk cannot act as another husk.
  The host agent also fills in `turnId`: the value of `x-hd-turn-id` when the husk sent one (#616), with `turnIdFrom: "husk"`.
  Else it is the turn that ran in the husk when the host agent got the call from the relay (#592), with `turnIdFrom: "host"`.
  The host agent knows that turn from the `turn.start` it sent.
  A turn stops being the running turn when the host agent sees its `turn.ended`.
  When the husk named no turn and no turn runs in the husk, the host agent sends no `husk.mcp`, and answers the relay itself with `no-active-turn` (403).
  The relay body has no `turnId`, and the schema refuses one.
  A resend after a reconnect keeps the first `turnId`.
  The host agent sends the message on unchanged, and the relay gives back the `response` of `husk.mcp.result` unchanged.
  A request gets `answer`, the JSON-RPC answer with the request's `id`, and a notification gets `accepted: true`.
  Both have status 200, also when the answer holds a tool error or a JSON-RPC error.
  `no-active-turn` gets 403, and `unavailable` gets 503.
  The host agent answers `unavailable` when it cannot reach the control plane before its timeout.
  Until then, it keeps the call and sends it again after a reconnect.
  The control plane runs the call as the sender of turn `turnId`, and answers only for a husk on the calling host.
  The control plane answers `no-active-turn` when `turnId` is not a running turn of that husk, so a call never runs as the sender of a later turn (#592).
  It also answers `no-active-turn` for `turnIdFrom: "host"` while two or more turns run in that husk (#616).
  The host agent sends an unanswered `husk.mcp` again after each `register.accepted`, as it does for `token.request`.
  A call that starts a thread or sends a message carries an ID that the caller makes, so a repeat does the work only once.
- Wakes from a husk (#771, W6): `hd-wake` calls the relay's `POST /wake` with `{ text, threadId? }`, at most `RELAY_WAKE_MAX_BODY_BYTES` (1 MiB).
  The relay answers a larger body with 413, and a body that is not valid with 400.
  The body has no `huskId`, `wakeId`, or `turnId`, and the schema refuses each of them.
  The host agent fills in `huskId` in `husk.wake` itself, so a husk cannot wake the threads of another husk.
  The host agent makes a `wakeId` for each `POST /wake`.
  A wake needs no running turn, so a process that outlives its turn can send one.
  `threadId` (`hd-wake --thread <id>`) must be a subthread of the same husk; null wakes the husk's own thread.
  The relay gives back the `response` of `husk.wake.result` unchanged: `{ ok: true, turnId }` with 200, `not-allowed` and `dropped` with 403, `rate-limited` (more than `HUSK_WAKES_PER_HOUR` in an hour) with 429, and `unavailable` with 503.
  The host agent sends an unanswered `husk.wake` again after each `register.accepted`, with the same `requestId` and `wakeId`.
  The control plane queues at most one wake for each `wakeId`, and answers a repeat as it answered the first.
  The host agent answers `unavailable` when it cannot reach the control plane before its timeout, and then drops the wake: it never sends it after a later reconnect.
  `PROTOCOL_VERSION` is 19 for this, because `husk.wake` and `husk.wake.result` are new.
- MCP server names and integrations (#493, #491 I1 A1): one `husk.mcp` path serves the HD tools and the integrations.
  `McpServerNameSchema` is `"hd" | "amp" | "notion" | "discord"`, and `IntegrationNameSchema` is the same list without `"hd"`.
  `husk.mcp` has an optional `server`. No `server` means `"hd"` (`DEFAULT_MCP_SERVER`), so the HD tools work as before. Read it with `huskMcpServer()`.
  An unknown `server` fails schema parsing.
  `server` is not a Zod default, so the `HuskMcp` type keeps it optional, and a host agent that does not send it still compiles.
  `RelayMcpBodySchema` is the `POST /mcp` body with an optional top-level `server` next to the JSON-RPC fields. `splitRelayMcpBody()` gives `server` (`"hd"` when absent) and `message`, the JSON-RPC message without `server`.
  `RelayMcpRequestSchema` does not change, and refuses `server`. A host agent that puts the raw body into `message` must keep it, because `HuskMcpSchema` refuses a `message` with `server`, and the control plane closes the host connection on a frame that it refuses.
  A host agent that reads the body with `RelayMcpBodySchema` sends `server` in `husk.mcp` and only the JSON-RPC message in `message`.
  `husk.mcp.result` does not change.
  `turn.start` has the optional field `integrations`, in `TURN_START_OPTIONAL_FIELDS`: the integrations that the sender can use in this turn, each name at most one time, and never `"hd"`, because the HD tools are always there. Absent means none.
  `PROTOCOL_VERSION` is 20 for this, because `husk.mcp` changed.
- The permission `gh` of a GitHub token request (#993, for the `gh` wrapper of #269): `GithubTokenRequestSchema.permission` is `"read" | "write" | "gh"`, so the relay body and `token.request` accept `gh`.
  A `gh` token is for a running turn only, with the same scope and identity as the turn's `GH_TOKEN` (#264, #755).
  Until #269 adds its path, the control plane answers `gh` with `unavailable`.
  An older control plane refuses a `token.request` with `gh` as a frame that it cannot decode, and closes the host connection.
  `PROTOCOL_VERSION` is 21 for this, because `token.request` accepts `gh`. An older control plane then refuses the new host agent at `register`, so a `gh` frame never gets to it.
  The #925 alias ended with version 21: a subscription with `ci.completed` no longer gets `status.changed`, and `CI_COMPLETED_GETS_STATUS_LAST_PROTOCOL_VERSION` is removed.
- Turn tokens are opaque random strings (`hdt_` and 43 base64url characters) that the control plane looks up.
  They are not JWTs.
- A peer token starts with `hd_peer_` (`PEER_TOKEN_PREFIX`), and the control plane keeps only its hash (#675).
  It works only on `/mcp`, and only for the peer tools: `peer_receive`, `peer_ack`, `peer_reply`, and `peer_send`.
  It never gets another tool, such as `list_threads`, `read_events`, `start_thread`, or `send_message`, and a personal MCP token never gets the peer tools.
  Its value is only in the response of `POST /api/peers/:id/token` (`CreatePeerTokenResponseSchema`), one time. No other schema has a field for the value or the hash.

## Importing this package

Import it by name, not by relative path:

```ts
import { AgentEventSchema } from "@holographic-donkey/protocol";
```

Add `"@holographic-donkey/protocol": "workspace:*"` to the `dependencies` in your package's `package.json`, and run `bun install`.
Bun links the package only into packages that list it.
