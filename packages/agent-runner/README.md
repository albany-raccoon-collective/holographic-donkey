# Agent runner

Runs Claude Code headless inside a husk: starts it with stream-json in and out, passes it each message, streams its events back, and resumes the session after a wake.

Owned by the **agent** track (`track:agent`).
See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## In the husk

`husk/agent-runner.service` starts `src/main.ts` (installed as `/usr/local/bin/hd-agent-runner`) as the `hd-runner` user, with only `CAP_SETUID`, `CAP_SETGID`, and `CAP_SETPCAP`, and with `NoNewPrivileges`.
The unit's file system is read-only (`ProtectSystem=strict`, `ProtectHome=read-only`) except `/workspace/repo`, `/home/husk`, `/tmp`, the runner's state directory, and the unit's own cgroup, because the runner could become uid 0 with `CAP_SETUID`.
The unit also has only pseudo devices in `/dev` (`PrivateDevices`).
`/proc/sys` is read-only (`ProtectKernelTunables`), and so are other cgroups (`ProtectControlGroups`).
In a husk, `ProtectKernelTunables` does not make sysfs read-only, so `ReadOnlyPaths=` names each top-level sysfs directory, such as `/sys/block`, `/sys/devices`, and `/sys/fs`.
Claude Code runs in the same unit, so the same rules apply to it.
The unit has `Delegate=yes`, so `hd-runner` owns its cgroup and can put each turn in a child cgroup.
`husk/agent-runner.socket` makes `/run/holographic-donkey/agent-runner.sock`, owned by `hd-runner` with mode 0600, and passes it to the runner as fd 3, because `/run/holographic-donkey` is root:root 0755.
Without that socket, `main.ts` exits with an error; it never makes a socket itself.
Tests start the runner on a path socket through `src/test/run-runner.ts`.
The turn log is in `/var/lib/hd-runner`, mode 0700.
The runner starts Claude Code as `husk` through `setpriv`, which clears every capability set, including the bounding set, and sets `no_new_privs`, so code that agents write cannot reach the socket or the log.
The host agent connects to it, and each connection is one `agent-events` channel of newline-delimited JSON (issue #25's in-husk interface).
A new connection replaces the old one.

| Variable | Default |
| --- | --- |
| `HD_MODEL_PROXY_URL` | Required. Claude Code's `ANTHROPIC_BASE_URL`: the model proxy on the control plane's `HUSK_LISTEN` port, such as `http://<control plane>:<HUSK_LISTEN port>/model`, not the web origin. |
| `HD_AGENT_RUNNER_STATE_DIR` | `/var/lib/hd-runner` |
| `HD_CLAUDE_PATH` | `claude` (pin Claude Code 2.1.337). `agent-runner.service` sets `/usr/bin/claude` (#238). |
| `HD_WORKSPACE` | `/workspace/repo` |
| `HD_CLAUDE_USER` | `husk`. It must not be the runner's own user. |
| `HD_API_KEY_HELPER` | `/usr/local/bin/hd-api-key-helper` (`husk/api-key-helper.sh`) |
| `HD_CLAUDE_EXTRA_ARGS` | `--permission-mode bypassPermissions` |

## Harnesses

A harness is the CLI that runs the turns of a thread (#1035, #1064).
`src/harness.ts` has the `Harness` interface: `plan()` gives the command, the argv, the env, the stdin text, and the files of one turn; `translate()` gives the `TranscriptEvent`s of one output line; `outcome()` gives the turn outcome; `sessionPaths()` gives the folders that a backup keeps.
`src/claude-code.ts` is the process harness `claude-code`: everything below about Claude Code's argv, the stream-json parse, and the outcome is in it.
`src/opencode.ts` is the server harness `opencode` (#1066): see [opencode](#opencode).
`src/pi.ts` is the process harness `pi` (#1069): see [pi](#pi).
The runner keeps what all harnesses share: `setpriv`, the env file, `PATH`, the cgroup, the turn log, the replay, `turn.dropped`, and the `turn.*` channel.
The runner picks the harness with `turnHarness()`: no `harness` is `claude-code`.
A turn whose harness the runner does not have ends at once as `failed`, and no process starts.
The runner sends each `turn.event` in the `events` shape (#1147): the `translate()` result of one harness line, under one `seq`.
A line that gives no event sends no `turn.event` and takes no `seq`.
A line that gives more than `TRANSCRIPT_EVENTS_MAX` events sends only the first `TRANSCRIPT_EVENTS_MAX`, and the runner logs the count, with no text.
The control plane removes the start of a secret at each cut of these events before it masks them (#1140, `apps/server/src/cut-mask.ts`).
The runner does not write the `files` of a plan yet: a plan with files fails the turn as a start failure.
A plan with `endStdin` gets its stdin closed after the runner wrote `stdin`, for a harness that reads stdin to its end, such as pi.
A `ServerHarness` (`kind: "server"`, #1066) runs many turns on one long-lived process for each husk.
It gives `serverPlan()` (the command, the argv, the env, the URL, and the auth header of the server), `connect()` (the health check and the event stream), `runTurn()` (one turn on the server, with a sink for its events and its outcome, and a handle with `abort()` and `settled`), and `disconnect()`.
The runner starts the server, gets each turn's token, and keeps the stop and the restart rules.

## opencode

The `opencode` harness (#1035 Q4 B, #1066) runs `opencode serve` 1.19.6 (`HD_OPENCODE_PATH`, default `/usr/bin/opencode`).
The runner lists it in `runner.accepts` only when that file exists, so a husk from a base image before #1065 does not offer it.
Its capabilities (`OPENCODE_CAPABILITIES`) are `subscriptionCredential: false`, `nativeMcp: true`, `projectMcpJson: true`, `worktreeSubagents: false`, `textDeltas: true`, and the efforts `high`, `xhigh`, and `max`.

- **The process.** The runner starts one server for each husk when the first `opencode` turn comes, as `husk` through `setpriv`, in its own child cgroup (`server-<uuid>`), with `serve --hostname 127.0.0.1 --port <port>` on a free loopback port that the runner picks.
  opencode 1.19.6 has no Unix socket, so the server has Basic auth with a random `OPENCODE_SERVER_PASSWORD` for each start, and the runner sends it on each request.
  The server's environment has no credential variable, no `HD_TURN_ID`, and no `HD_THREAD_ID`, because it is not the process of one turn, and no env file entries.
  It gets `PATH` as a Claude Code turn does.
  The runner drops its stdout and stderr, because they can hold a value.
  If the server exits, each turn on it fails with "opencode exited while the turn ran (…)", and the next `opencode` turn starts a new server.
  If its event stream ends, the runner stops it in the same way.
- **The config.** The config is inline in `OPENCODE_CONFIG_CONTENT` (`opencodeConfig()`), so the runner writes no config file: `permission: "allow"`, only the `anthropic` provider, with `baseURL` at `<HD_MODEL_PROXY_URL>/v1` and the placeholder key `OPENCODE_PLACEHOLDER_KEY`, which the proxy refuses, the `hd` MCP server as a `local` server that runs `/usr/local/bin/hd-mcp`, the runner's plugin, `autoupdate: false`, `share: "disabled"`, and `agent.title.disable`.
  The husk's managed config `/etc/opencode/opencode.json` (#1065) also has `agent.title.disable`.
  With it, opencode 1.19.6 makes no title request (#1035 Q8): one turn makes only its own model requests, as `bun run test:opencode` checks.
  `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_MODELS_FETCH`, and `OPENCODE_DISABLE_LSP_DOWNLOAD` are `1`, and `OPENCODE_MODELS_PATH` is the catalog of the husk build.
  The runner removes the `OPENCODE_*` names that could load another config or give a credential (`OPENCODE_UNSET_ENV`).
- **The turn token.** For each turn, the runner gets the turn token from `apiKeyHelper` as `husk`, with the turn's `HD_TURN_ID`, as for a seed turn.
  It writes one JSON line with the session ID, the turn ID, the thread ID, the token, and the env file entries to the server's stdin, which only the runner holds, and a line that ends it when the turn ends.
  The plugin (`src/opencode-plugin.ts`) keeps these in memory, and its `chat.headers` hook sets `x-api-key` to the token of the request's session, or of its parent session for a subagent.
  A session with no turn keeps the placeholder key.
  The token is never in argv, a file, a log, or an event.
  The runner writes the plugin to a new folder of its own user in the tmpdir (mode 0755, the file 0644), so `husk` can read it but not change it.
- **Tools.** The plugin's `shell.env` hook gives each shell command the turn's `HD_TURN_ID`, `HD_THREAD_ID`, and env file entries, so `gh`, the git credential helper, `hd-wake`, and `hd-mcp call` work for the turn, and an empty `OPENCODE_SERVER_PASSWORD`.
  The MCP servers start with the server, so they get no `HD_TURN_ID`.
  The plugin's `tool.execute.before` hook adds the reserved argument `_hdTurnId` with the turn ID to each call of an MCP tool of `hd` and the integrations (`hd_*`, `amp_*`, `notion_*`, `discord_*`), for a session with a turn or whose parent session has one (#1177).
  It removes a `_hdTurnId` that the model gave, and it changes the `args` object in place, because opencode 1.19.6 sends that object to the MCP server.
  `hd-mcp` removes the argument and names the turn in `x-hd-turn-id`, so two turns that run at the same time each name their own turn.
  opencode 1.19.6 cannot set MCP `_meta` from a plugin: it sends only the tool name and the arguments.
  The transcript's `tool.call` input of an MCP tool has no `_hdTurnId`.
  For each integration of a turn (#494), the runner adds a `local` MCP server `hd-mcp --server <name>` with `POST /mcp`, once for each server.
  Each prompt has a `tools` map that turns off `question` (it waits for an answer that no one gives) and the tools of each integration that the turn does not have (`opencodeToolsOff()`).
- **The repo's `.mcp.json`** (#1156, `src/opencode-mcp-json.ts`). At each turn start, after the integrations, the runner reads `<cwd>/.mcp.json` and adds each server of `mcpServers` with `POST /mcp`, once for each server, as for the integrations.
  A stdio entry (no `type`, or `stdio`, with `command`) becomes `{ type: "local", command: [command, ...args], environment: env, enabled: true }`, and the runner adds an empty `OPENCODE_SERVER_PASSWORD` to `environment`, as `shell.env` does.
  An `http` or `sse` entry with `url` becomes `{ type: "remote", url, headers, oauth: false, enabled: true }`.
  `${VAR}` and `${VAR:-default}` in `command`, `args`, `env`, `url`, and `headers` expand as in Claude Code from the server's environment (`HarnessServer.env`) and the turn's env file entries, but not `OPENCODE_SERVER_PASSWORD`. An unset `VAR` with no default is empty.
  The runner skips a name that is `hd` or an integration name, or starts with one plus `_`, in opencode's form of a tool name (each character outside `[A-Za-z0-9_-]` is `_`, in any case), so no repo tool gets `_hdTurnId`. It also skips an entry that does not map, and an entry that `POST /mcp` refuses; the turn goes on.
  The first turn of a session gets one `notice` for each skipped entry with its name and the reason, at most 20, and one `notice` for a file that is not JSON with an `mcpServers` object. A notice or a log line never has a value of an entry.
  The runner opens the file with `O_NOFOLLOW` and `O_NONBLOCK`, and reads only a regular file of at most 1 MiB, because its user can read files that `husk` cannot.
  A changed entry takes effect at the next start of the server.
- **Model and effort.** The model alias maps to a full ID in `OPENCODE_MODELS` (`opus` → `claude-opus-5-5`, `sonnet` → `claude-sonnet-5-5`, `haiku` → `claude-haiku-5-5`), and no model is `sonnet`.
  The effort maps to a variant in `OPENCODE_VARIANTS`: `high` to `high`, `xhigh` and `max` to `max`, and a lower effort to no variant.
- **The session.** A turn with `resumeSessionId` uses that session, and fails if opencode does not have it; a turn without it makes a new session with `POST /session`.
  The first event of each turn is a `session` event with the session ID, which the control plane stores as for Claude Code.
  `sessionPaths()` is `~/.local/share/opencode`, the folder of the `opencode` backup part (#1065).
  A seed turn of opencode rebuilds the session with `opencode import` (#1089): see [Seed turns](#seed-turns).
  A handoff summary from an opencode session runs on the husk's server (#1187): see [Seed turns](#seed-turns).
- **Events.** The runner reads `GET /event` and sends the events of the turn's session and its subagent sessions through `OpencodeTurnEvents` (`src/opencode-events.ts`), one `turn.event` for each SSE event that gives transcript events: `message.part.delta` as `part.delta`, a finished text or reasoning part as `text` or `thinking`, a tool part as `tool.call` and then `tool.result`, `step-finish` as `step`, a compaction part and `session.compacted` as `compaction`, a `retry` status as `retry`, the user's text as `prompt`, and other parts as `raw`.
  A subagent's events have the `task` call as `parentCallId`.
  Of an error, the `result` keeps the name, the message, the HTTP status, and the Anthropic error kind, not the response headers or body.
- **Outcome.** When the root session goes idle after it was busy, the runner sends a `result` with the last text and the sum of the step usages, and ends the turn: `failed` with the error of a `session.error` or of the assistant message, else `completed`.
- **Stop.** `turn.stop` ends the turn at once and calls `POST /session/:id/abort`.
  If the session is not idle after 5 s (`killGraceMs`), the runner stops the server: SIGTERM, then `cgroup.kill` of its cgroup after the grace time.
  This also ends the other turns on that server.
- **Tests.** `src/opencode.test.ts` runs the harness against a fake `opencode serve` (`src/test/fake-opencode.ts`) that loads the real plugin, and `src/opencode-events.test.ts` checks the translation.
  `HD_TEST_OPENCODE=1 bun run test:opencode` (`src/real-opencode.ts`) runs real opencode 1.19.6 through the model proxy, `husk/api-key-helper.sh`, and a fake Anthropic server with a dummy API key for each sender; without the flag it prints `skipped`.
  Run it in a husk before a bump of opencode.

## pi

The `pi` harness (#1035, #1069) runs pi 0.73.1 (`HD_PI_PATH`, default `/usr/bin/pi`), one process for each turn, as for Claude Code.
The runner lists it in `runner.accepts` only when that file exists, so a husk from a base image before #1065 does not offer it.
Its capabilities (`PI_CAPABILITIES`, the `pi` entry of `HARNESS_CAPABILITIES`) are `subscriptionCredential: false`, `nativeMcp: false`, `projectMcpJson: false`, `worktreeSubagents: false`, `textDeltas: true`, and the efforts `low`, `medium`, `high`, and `xhigh`.

What pi can do in HD:

- Run a turn with the pi tools `read`, `bash`, `edit`, and `write`, with text and thinking deltas in the timeline.
- Resume its session in the next turn of the thread.
- Rebuild its session from the thread's transcript at a switch of the harness (#1090): see [Seed turns](#seed-turns).
- Call the HD tools and the tools of the turn's integrations with `hd-mcp call` in its `bash` tool.

What pi cannot do in HD:

- Use a Claude subscription: a pi thread needs an Anthropic API key (#1035 Q1). The model proxy refuses a subscription credential with `harness-needs-api-key`.
- Load MCP servers: pi has no MCP, so it does not load the repo's `.mcp.json`. The first turn of a thread in a repo with a `.mcp.json` gets the notice "This harness does not load .mcp.json.".
- Run subagents in their own worktree.
- Use the effort `max`: pi 0.73.1 has no level above `xhigh`.

- **The process.** The plan runs `/bin/sh -c PI_START_SCRIPT` as `husk`, which then runs `pi -p --mode json --provider anthropic --model <full ID> --session-dir <session folder> [--thinking <level>] --append-system-prompt … --append-system-prompt …`, with the message on stdin (`endStdin`).
  The environment has `PI_OFFLINE=1` (no update check, no telemetry, no downloads), `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0`, and the turn's `HD_TURN_ID` and `HD_THREAD_ID`.
  The runner removes the credential variables, as for the other harnesses, and `PI_UNSET_ENV`: `ANTHROPIC_OAUTH_TOKEN`, which pi uses in place of the `apiKey` of `models.json`, and `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `PI_PACKAGE_DIR`, and `PI_SHARE_VIEWER_URL`.
  A stop is as for Claude Code: SIGTERM to the process group, then `cgroup.kill` after the grace time.
- **The model and the key.** The start step writes `~/.pi/agent/models.json` again before each turn (`piModelsJson()`): a new file with mode 0600, then a rename, so a change by the agent does not stay.
  pi 0.73.1 has no flag or environment value for the path of `models.json` alone (`PI_CODING_AGENT_DIR` also moves the sessions and `auth.json`), so the runner writes the default path.
  `providers.anthropic.baseUrl` is the model proxy (`HD_MODEL_PROXY_URL`), and `apiKey` is `!<apiKeyHelper>`: pi runs the helper again for each model request and sends its stdout, the turn token, as `x-api-key`.
  No key, token, or subscription login goes into a file, argv, a log, or an event.
  If the write fails, the step prints the start line `models-failed`, pi does not start, and the turn fails with "The agent runner could not write the pi models.json.".
  A key in `~/.pi/agent/auth.json` wins over `models.json` in pi. The runner does not read or change that file, and the model proxy refuses such a key, because it is not a turn token.
- **The session.** The first line of pi is the session header, and the runner sends its `id` in the `session` event, which the control plane stores.
  pi keeps a session in `~/.pi/agent/sessions/--<cwd with each / as ->--/<timestamp>_<id>.jsonl` (`piSessionDir()`).
  For a turn with `resumeSessionId`, the start step finds that file by the ID and passes its path with `--session`: pi 0.73.1 asks a question for a bare ID of another folder, also with `-p`.
  An ID with a character other than a hex digit or `-` is not looked up.
  With no file, the step prints the start line `session-missing`, pi starts a new session, and the turn gets the notice "The agent runner did not find the pi session file of this thread, so pi starts a new session.".
  `sessionPaths()` is `~/.pi/agent/sessions`, the folder of the `pi-session` backup part (#1065).
- **HD tools** (#1035 Q5 A). pi has no MCP. The runner appends `/etc/pi/AGENTS.md` (#1065; pi reads the text of a path that exists) and the fixed paragraph `piToolsParagraph()` to the system prompt with `--append-system-prompt`.
  The paragraph tells the agent to call the HD tools with `hd-mcp call <tool> '<json arguments>'`, and the tools of an integration with `hd-mcp --server <name> call <tool> '<json arguments>'`, for the integrations of the turn only.
  `hd-mcp` takes the turn from `HD_TURN_ID`.
- **Model and effort.** The model alias maps to a full ID in `PI_MODELS`, the same as `OPENCODE_MODELS`, and no model is `sonnet`.
  The effort maps to a pi thinking level in `PI_THINKING`: `low`, `medium`, `high`, and `xhigh` to the same level. No effort gives no `--thinking`, which is pi's default.
  pi 0.73.1 does not know these model IDs, so it prints a warning on stderr and uses a custom model ID with the settings of its Anthropic provider.
- **Events.** `PiTurnEvents` (`src/pi-events.ts`) maps each JSONL line: the session header as `session`; a user `message_end` as `prompt`; `text_delta` and `thinking_delta` as `part.delta`; an assistant `message_end` as `text`, `thinking`, and `tool.call` for each block, then `step` with the usage and the stop reason; `tool_execution_end` as `tool.result` (an image keeps only its type); `auto_retry_*` and `compaction_*` as `notice`; `agent_end` as `result`.
  The lifecycle events (`agent_start`, `turn_*`, `message_start`, `tool_execution_start`, `tool_execution_update`, `queue_update`) give no event, and another type gives `raw`.
  A line that is not JSON, or has no `type`, is dropped, and the log line has no content.
  A start line (`hd_start`) counts only before the session header.
- **Outcome.** pi exits 0 also when each model call failed, so the outcome comes from the last assistant message, never from the exit code.
  A `stopReason` of `error` fails with "pi ended the turn with an error (HTTP <status>): <message>", from `errorMessage`; `aborted` fails with "pi aborted the turn.".
  An `errorMessage` with the text of `harnessNeedsApiKeyMessage("pi")` fails with that text.
  A turn with no assistant message fails. A process that ends before `agent_end` fails with "pi exited before it finished the turn (…)".
- **Tests.** `src/pi.test.ts` runs the harness against a fake pi (`src/test/fake-pi.ts`) that prints pi JSONL.
  `HD_PI_PATH=/usr/bin/pi bun run test:pi` (`src/real-pi.ts`) runs real pi 0.73.1 through the model proxy, `husk/api-key-helper.sh`, and a fake Anthropic server with a dummy API key: a turn with text and one `bash` call, a resume by path, and a turn that the proxy refuses with `harness-needs-api-key`. Without `HD_PI_PATH` it prints `skipped`.
  Run it in a husk before a bump of pi.

## Seed turns

A seed turn (#1061, #1086, #1088) has `seed` in `turn.start`: the runner rebuilds a new session of the turn's harness from the thread's HD transcript, then runs the turn in it.
The runner lists `seed` in `turnStartFields` of `runner.accepts`.
With a seed, the runner ignores `resumeSessionId` and resumes the new session.

- **The turn token.** The runner runs `apiKeyHelper` as Claude Code's user, through `setpriv`, with `HD_TURN_ID` and `HD_THREAD_ID`, because the relay socket belongs to `husk` (mode 0600).
  The helper's environment has no credential variables, and the runner drops its stderr.
  The token stays in the runner's memory: it goes only into the `Authorization: Bearer` header, never into argv, a file, a diagnostic, or an event.
- **The transcript.** The runner reads `GET /runner/transcript` (`TRANSCRIPT_ENDPOINT`) page by page, on the origin of `HD_MODEL_PROXY_URL`, which is the control plane's husk listener.
  It follows no redirect, so the token cannot go to another origin.
  Each page must parse with `TranscriptPageSchema`; a page that does not move forward, or more than 256 MiB of pages, fails the turn.
  Each turn of the transcript starts with its `seq` 0 `prompt` item, the turn's text (#1142).
- **The session file.** `Harness.seed()` gives the new session ID and its files, and the runner writes each file as Claude Code's user, mode 0600, and never over a file that exists (`set -C`).
  For `claude-code`, `src/claude-code-seed.ts` writes one JSONL line for each message in `~/.claude/projects/<cwd>/<id>.jsonl`, the minimal format of #1061 H2.
  The first user text is a note of HD: the old harness, and that earlier thinking is not carried over.
  The file holds only transcript content: no thinking block (#1061 Q2 A), no usage, no session ID of the old harness, and no `raw` or `notice` event.
  A tool call whose `toolKind` has a Claude Code tool (`shell` → `Bash`, `read` → `Read`, `write` → `Write`, `edit` → `Edit`), and whose input maps to that tool's input names, stays a `tool_use`; every other call, and a call with no result, becomes assistant text with its result (Q3 A).
  Claude Code 2.1.337 in a husk has no `Grep` or `Glob` tool, so a `search` call becomes text.
  After the last `compaction` with a `summary`, the file has the summary and the events after it.
  A subagent's events are left out: its parent's tool call and result stay.
- **The opencode import (#1089).** For `opencode`, `src/opencode-seed.ts` writes the messages of the same rules as the export JSON of `opencode export` 1.19.6 (#1061 O1), in `~/.cache/hd-opencode-seed/<session id>.json`, outside the folder that a backup keeps.
  A mapped call is a `tool` part with its result or error: `shell` → `bash`, `read` → `read`, `write` → `write`, `edit` → `edit`, with opencode's input names (`filePath`, `oldString`, `newString`, `replaceAll`); every other call, and a call with no result, becomes assistant text.
  The export has no `reasoning` part.
  Each ID is new, with opencode's prefix (`ses_`, `msg_`, `prt_`), its time, and 14 random characters (about 83 random bits), so it is not in opencode's database yet: `opencode import` overwrites a session with the same ID, and skips a message or part with the same ID with no error (#1061 O2).
  Each message and part has a time before the seed, in order, because opencode orders messages by `time.created` and parts by ID, and a new prompt must come after them.
  `HarnessSeed.run` then runs `opencode import <file>` as `husk` in the working directory, and removes the file, also when the import fails.
  The import gets the environment of a server with no turn: no credential variable, no `HD_TURN_ID`, no env file entries, and an inline config with no MCP server and no plugin.
  A running server reads the imported session from the database, so the runner does not stop it.
  If the import does not exit with 0, the turn fails.
- **The pi session file (#1090).** For `pi`, `src/pi-seed.ts` writes the messages of the same rules as a pi 0.73.1 session file (JSONL, session version 3), in pi's session folder (`piSessionDir()`), as `<time>_<session id>.jsonl`.
  The start step of the turn then finds that file by the new session ID and passes its path with `--session`, as for a resume.
  The first line is the session header; each other line is a `message` entry, with its parent the entry before it.
  A mapped call is a `toolCall` block of an assistant message, then a `toolResult` message: `shell` → `bash`, `read` → `read`, `write` → `write`, `edit` → `edit`, with pi's input names (`path`, and `edits` with one `oldText` and `newText`).
  pi's `edit` has no "replace all", so an edit with it becomes text, as every other call and a call with no result do.
  The file has no `thinking` block, and each usage is 0.
  The session ID is a new random UUID, and each entry ID is 8 new random hex digits that no other entry of the file has, as pi makes them; pi checks each ID that it adds later against the IDs of the file.
  The header and each entry have a time before the seed, 1 ms apart, in order.
  The file is only in the session folder, which the `pi-session` backup part keeps, and pi appends the turn to it.
- **Handoff summary (#1061 Q1 D, #1091).** When a rebuild cannot work, the runner uses a handoff summary: the pages are over `seedTranscriptMaxBytes` (256 MiB), the writer throws, or the rebuilt session is over `seedMaxTokens`, as `estimateTokens()` counts it (one token for each 4 bytes of the files).
  The default `seedMaxTokens` is `seedMaxTokensFor(harness, model)` (#1169): the context size of the turn's model alias and harness in `CONTEXT_SIZE_TOKENS`, minus 50 000 tokens for the new turn. A null or unknown model gets 150 000.
  Over `seedTranscriptMaxBytes`, the runner reads the rest of the pages, but keeps only the last `session` event of each harness.
  The runner runs one handoff turn in the old harness (`seed.fromHarness`), with `--resume` of the last `session` of that harness in the transcript, and the fixed prompt `HANDOFF_PROMPT`.
  The handoff turn has no tools and no MCP servers (`HarnessTurnContext.noTools`): for Claude Code, `NO_TOOLS_FLAGS` (`--tools=`, `--strict-mcp-config`, and an empty `--mcp-config`), no `hd` server, and no `enableAllProjectMcpServers`, so also no server of the repo's `.mcp.json`.
  This is because it reads the old transcript, which can hold text from repos and tools, and its events do not go to the control plane.
  `src/claude-code-seed-contract.test.ts` checks these flags with the pinned Claude Code.
  For pi (#1090), the handoff turn runs pi in the old session with `PI_NO_TOOLS_FLAGS`: `--no-tools` (pi 0.73.1 then sends no tool, also none of an extension), `--no-extensions`, and `--no-skills`, and without the HD tools paragraph.
  The runner closes its stdin after the prompt (`endStdin`), as for a normal pi turn.
  `src/pi-seed-contract.test.ts` checks with the pinned pi that the handoff request has no tools and has the seed turn's token.
  For opencode (#1187), the handoff turn runs on the husk's server, in the old session, with `ServerTurnInput.noTools`: the prompt names the agent `hd-handoff` (`OPENCODE_HANDOFF_AGENT`) of the inline config, and the turn adds no MCP server.
  That agent has `permission: {"*": "deny"}`, so opencode 1.19.6 removes each tool from the model request when it makes the request: the built-in tools, the MCP tools (also of a server that a turn added later with `POST /mcp`), and the MCP resource tools.
  The request then has no `tools`.
  The prompt has no `tools` map, because opencode keeps that map as the session's permission for the next turns.
  The MCP servers of the server keep running for other turns, but the handoff turn cannot call them.
  The runner gets the seed turn's token from `apiKeyHelper` and gives it to the plugin for the old session, as for a normal turn, and the plugin forgets it when the handoff turn ends.
  If the server is not running, the runner starts it. If the server exits during the handoff turn, the turn fails.
  It has the same model, effort, and env file as the turn. The runner reads the env file one time.
  The handoff turn is a part of the seed turn: it has the seed turn's `HD_TURN_ID` and `HD_THREAD_ID`, and no credential variable, so `apiKeyHelper` gives it only the seed turn's token, and the model proxy bills it to the seed turn's sender.
  The last text of the handoff turn (at most `TRANSCRIPT_SUMMARY_MAX_BYTES`) becomes a `compaction` summary, and `Harness.seed()` rebuilds the new session from only that summary.
  The runner then sends one `turn.event` with a `notice` (`handoffNotice()`) as `seq` 1, so the timeline can say that the handoff ran, and the turn's own events follow from `seq` 2.
  The runner adds the usage of the handoff turn's `result` to the usage of the turn's first `result` event (`addUsage()`), so the turn's usage counts the handoff turn.
  A `turn.stop` during the handoff turn kills it, and the turn does not start.
  For opencode, the runner aborts the session, and stops the server if the session does not stop in `killGraceMs`.
- **Failures.** If the token, a page, or the write fails, or the handoff summary fails, the turn fails with the reason "The agent runner could not rebuild the session from the thread's transcript: …", and no harness process starts.
  The reason has no value in it.
  A `turn.stop` during the seed ends the turn, and the harness does not start.
- **Tests.** `src/seed.test.ts` runs seed turns with the fake Claude Code and a fake control plane (`src/test/fake-control-plane.ts`), also the handoff summary.
  `src/claude-code-seed-contract.test.ts` runs a seed turn with the pinned Claude Code and a fake model server (`src/test/fake-anthropic.ts`), and checks the request: the messages, no thinking, and the mapped tool calls.
  `src/opencode-handoff.test.ts` runs the handoff summary from a session of the fake opencode.
  `src/opencode-handoff-contract.test.ts` runs a normal turn with MCP tools and then a handoff on one server of the pinned opencode (`HD_OPENCODE_PATH`, else skipped), and checks that the handoff request has no tools and has the seed turn's token.
  `src/opencode-seed-contract.test.ts` runs a normal turn and then a seed turn on one server of the pinned opencode (`HD_OPENCODE_PATH`, else skipped), and checks the request after the import, and that the session of the first turn did not change.
  It needs Claude Code 2.1.337 as `HD_CLAUDE_PATH` or `claude` on PATH, else it prints `skipped`.
  `src/pi-seed-contract.test.ts` runs a normal turn and then a seed turn with the pinned pi (`HD_PI_PATH`, else skipped), and checks the request after the seed, that the session file of the first turn did not change, and that the transcript is only in the seeded file.

## Turns

For each new `turn.start`, the runner saves the turn ID to disk, starts `claude -p --input-format stream-json --output-format stream-json --verbose --thinking-display summarized --settings {"apiKeyHelper": ..., "enableAllProjectMcpServers": true}`, with `--mcp-config=<JSON>` (one stdio server, `hd`, that runs `/usr/local/bin/hd-mcp`, #369, and no `--strict-mcp-config`, so the repo's `.mcp.json` still loads), with `--model <model>` when the turn's `model` is not null, `--effort <level>` when the turn has an `effort`, and `--resume <resumeSessionId>` when set, and writes the message to its stdin.
For each name in the turn's `integrations` (#494), the `--mcp-config` JSON also has one stdio server `<name>` that runs `/usr/local/bin/hd-mcp --server <name>`, after `hd`. A turn without `integrations`, or with an empty list, gets `MCP_CONFIG` itself, the same arguments as before #494.
The config is inline, so the runner writes no file. It holds no credential: the control plane uses the sender's grant for each call.
`enableAllProjectMcpServers` approves the servers of the repo's `.mcp.json`, so they load with no approval prompt (#783).
In one run by hand, Claude Code 2.1.337 in `-p` mode also loaded them without it (#783); no test checks this. The setting keeps them loaded if a later version asks for approval.
Claude Code 2.1.337 loads the repo's `AGENTS.md` only when the repo has no `CLAUDE.md`, so the managed `CLAUDE.md` imports `/workspace/repo/AGENTS.md` (#783).
`bun run test:claude` checks both cases: a turn with no `CLAUDE.md` and no import loads `AGENTS.md` by itself, and a turn with a `CLAUDE.md` gets it through the import. It also checks a project MCP server's tool and a skill of this repo through `.claude/skills`.
The `--model` comes after `HD_CLAUDE_EXTRA_ARGS`, so the turn's model wins, and each turn of a resumed session can use a different model.
The `--effort` also comes after `HD_CLAUDE_EXTRA_ARGS`, on every turn, because Claude Code does not keep the effort on `--resume` (#225).
The runner removes `CLAUDE_CODE_EFFORT_LEVEL` from Claude Code's environment, because that variable wins over `--effort`.
The runner answers each `runner.hello` with `runner.accepts` and `["effort", "turnIdEnv", "integrations", "harness"]`, the optional `turn.start` fields it uses (#336), and `harnesses: [{ id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES }]` (#1064).
It sends `turn.started`, then each stream-json line that matches `ClaudeCodeEventSchema` as a sequenced `turn.event` (`seq` starting at 1), unchanged.
The runner writes each `turn.event` to `<stateDir>/events/` (capped at 64 MiB per turn, keeping the newest events) before sending it, and deletes the turn's event files after `turn.ack`.
The `system/init` event carries the session ID for the next turn's `--resume`.
After `result` it closes stdin.
When the process exits, it saves the outcome to disk and sends `turn.ended`: `completed`, or `failed` if `result.is_error` is true or the process exited without a result.

It follows the turn rules in `packages/protocol/src/agent-events.ts`: when the channel closes, running turns stay alive for up to 5 minutes (`AGENT_EVENTS_DETACH_TIMEOUT_MS`), a new channel sends `turn.resume` to replay missed events (and `turn.dropped` gaps) and unacked outcomes, and a seen turn ID starts nothing.

`turn.stop` and a detach timeout send SIGTERM to Claude Code's process group, so Claude Code can stop its tools.
After 5 s, the runner writes `cgroup.kill` in the turn's cgroup, which kills every process left in it, even after Claude Code itself exited.
In the husk, each turn runs in its own child cgroup of the runner's cgroup, so this also kills a tool that started a new session or process group, such as a Bash tool, and a turn whose Claude Code hangs.
A tool that outlives a turn that ended by itself keeps running in its cgroup until the unit stops.
Without a cgroup, as in the tests that do not run under systemd, the runner sends SIGKILL to Claude Code's process group instead, which does not reach a tool in a new session.

A command that Claude Code starts in a window of the shared tmux session (socket `TERMINAL_TMUX_SOCKET`, session `TERMINAL_SESSION`) is in the terminal unit's cgroup, not the turn's, so `turn.stop` does not kill it (#77, question 5).
The Terminal section of the managed `CLAUDE.md` (`husk/managed-claude.md`) tells Claude Code about this session, so the runner adds no system prompt.
It tells Claude Code to give each command window a unique name, to read the output with `capture-pane -p -S -`, and to close the window with `kill-window` afterwards.
It also allows long-running processes, such as dev servers, in this session (#214; this replaces #59).

The runner sets `HD_THREAD_ID` to the turn's `threadId` in Claude Code's environment for each turn (#612), so an agent in a shared husk can make its worktree at `/workspace/worktrees/<thread-id>`.
The runner makes no worktree itself.
It replaces any `HD_THREAD_ID` in the runner's own environment, and the env file cannot set it, because `HD_*` names are reserved.

The runner sets `HD_TURN_ID` to the turn's `turnId` in Claude Code's environment for each turn (#619), so `apiKeyHelper` can name its turn in the relay header `x-hd-turn-id` (#616).
It sets it also when `turn.start` has no `turnIdEnv`, and it replaces any `HD_TURN_ID` in the runner's own environment.
The runner lists `turnIdEnv` in `runner.accepts`, which tells the control plane that the husk can run two turns at the same time (#617).

Claude Code never gets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN`; it gets only the turn token from `apiKeyHelper`.

The runner ignores the `ghToken` of `turn.start` (#1003), so the turn's `gh` token never goes into Claude Code's environment, its arguments, or the turn log.
The husk's `gh` wrapper gets the turn's token from the relay for each command (#269).
A `GH_TOKEN` secret in the env file stays as it is, as for every other secret.

## Secrets

At each turn start, before Claude Code starts, the runner reads `/home/husk/.env` (`HUSK_ENV_PATH`, written by the host agent at each spawn and wake, #80) and adds its entries to Claude Code's environment.
Thus a change to the file reaches the next turn without a runner restart, and the tools, hooks, and MCP servers that Claude Code starts get the values too, also `${NAME}` in `.mcp.json`.

- The runner reads the file as `husk`, through `setpriv` and `head`, because the file is `husk:husk` 0600.
  As `hd-runner` it cannot open the file, and a symbolic link in the file's place must not read the runner's own files.
- The read is asynchronous, with a 5 s deadline in the runner (`envFileTimeoutMs`).
  A `husk` process can block the read, for example with a FIFO, or stop the helper with `SIGSTOP`.
  At the deadline, the turn starts without the file, and the runner kills the helper's process group through `kill` as `husk`, because the runner cannot signal another user's processes.
  During the read the turn is "starting": a `turn.stop` or a closed channel ends it, kills the helper, and Claude Code does not start.
- `src/env-file.ts` parses the text in TypeScript; bash does not source it.
  It accepts only the format that `formatEnvFile()` writes (#80 D3), and for such a file it gives the same values as bash.
  If one line does not parse, the turn gets no entries from the file, not the lines before the error.
- The runner skips reserved names (`isReservedEnvName()`), such as `ANTHROPIC_*`, `CLAUDE_*`, `HD_*`, and `HOME`.
  Its own values (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `HOME`) are reserved names, so the file cannot change them, and the credential variables are removed.
- Only a process that already runs as `husk`, with no capabilities, gets the entries.
  `setpriv` and the cgroup wrapper run with the runner's capabilities, so they get only the runner's own environment: an entry such as `LD_PRELOAD` must not reach them.
  After `setpriv`, a `perl` step (`perl-base` is an essential Ubuntu package) reads the entries as `NAME`, NUL, value, NUL pairs on fd 3 (a pipe, never arguments), puts each in `%ENV`, closes fd 3, and runs `exec` on Claude Code.
  It does not use shell assignments: in bash, a value such as `a[$(cmd)]` for `RANDOM` or `OPTIND` runs `cmd`, and `SHELLOPTS` can end the shell.
  Each value reaches Claude Code exactly, also for these names.
- If the file is missing, cannot be read in time, is more than 32 MiB, is not UTF-8, or does not parse, the turn starts without it, and the runner writes one diagnostic line with the path and the reason, such as a line number.
  Diagnostics never contain a value.
  They can contain the names of skipped reserved entries.

## PATH

Tools that `.agents/setup` installs in `husk`'s home, such as Bun in `~/.bun/bin`, are often on `PATH` only in `~/.bashrc`.
Claude Code's Bash tool runs non-interactive shells, which do not read it, and the runner itself has systemd's `PATH` (#226).

- At each turn start, the runner reads `/etc/holographic-donkey/agent-path` (`AGENT_PATH_FILE`), which the host agent records from a login shell of `husk` at each template build.
  The file is root's, so the runner reads it itself, and only if it is a regular file.
- If the file is missing or not valid (`parseAgentPath()`: absolute folders separated by `:`, no control characters, at most 8192 characters), Claude Code gets the runner's `PATH` and then `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, and `~/go/bin` in `husk`'s home.
  The runner writes one diagnostic line with the reason.
- The `PATH` goes to Claude Code as an entry on fd 3 of the `perl` step, after `setpriv`, like the env file's entries.
  The runner finds `setpriv`, `sh`, and `perl` with its own `PATH`, so a `husk` folder in the recorded `PATH` cannot choose a program that runs with the runner's capabilities.
  `PATH` is a reserved name, so the env file cannot change it.

## Real Claude Code test

```sh
HD_CLAUDE_PATH=/path/to/claude bun run test:claude   # in this directory
```

It runs three turns from two senders, each with `model` in `turn.start` (`HD_TEST_CLAUDE_MODEL`, default `haiku`) and a check that the `system` init event reports that model, a turn that checks that the Bash tool, an MCP server, and `${NAME}` in `.mcp.json` get a value from the env file, two turns in new sessions that check how `AGENTS.md` loads, checks of the `system` init event for a project MCP server's tool, the `hd` and `notion` servers of `--mcp-config` (turn 1 has `integrations: ["notion"]`, #494), and a skill of this repo, a `turn.stop`, and a turn whose sender's credential Anthropic rejects, through the model proxy and `husk/api-key-helper.sh`, with Claude Code 2.1.337 and the subscription token in `HD_TEST_CLAUDE_OAUTH_TOKEN`.
Without that variable it prints `skipped`.
CI does not run it.
