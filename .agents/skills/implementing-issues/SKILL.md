---
name: implementing-issues
description: "Implements one GitHub issue as an author thread: checks the spec, works on the issue's branch inside its scoped directories, runs the repo's checks, opens a pull request that closes the issue, and reports the SHA and CI result to the orchestrator thread. Use when a brief says to implement, build, or fix issue #n, when an orchestrator starts this thread for an issue, or when it relays review findings on that pull request. Not for writing specs or merging (orchestrating-agent-work) or reviewing (reviewing-pull-requests)."
---

# Implementing issues

This thread is the author for one issue. An orchestrator thread started it, and the brief names the issue, the branch, the directories this thread may change, and the thread to report to. The author never merges.

## When no tool reaches the orchestrator

Follow the brief. Do not try to find out by yourself where you run.
If the brief says that you cannot reach the orchestrator with a tool, as an HD brief does, these rules replace each step below that sends the orchestrator or the reviewer a message, or says to tell the orchestrator and wait:

- Do not use `send_thread_message`.
- End each turn with the report as your final answer: the facts that step 5 lists.
- If the report is long, post it as a comment on the issue or pull request, and give only its link in your final answer.
- If you need a decision, ask it on the issue, give it in your final answer, and stop.
- If `gh pr checks` fails, do not wait for CI. Write "CI not readable" in the report. The orchestrator reads CI.
- The orchestrator or your reviewer subthread sends you only the blocking review findings, and you give the new head SHA and one line for each finding in your final answer.

## Subthreads in a husk (HD path)

On HD, more than one thread can run in one husk: the owner thread and its subthreads (#785).
These threads share the files, `/tmp`, the ports, the services, and the CPU and memory of the husk.
They also share the `GH_TOKEN` and the session files of their turns. All threads of one husk have one sender, so this is not a finding (#783).
Keep these rules in each thread of a husk:

- **Your worktree.** If the brief says that you are a subthread, then before you edit a file, run `git worktree add /workspace/worktrees/$HD_THREAD_ID <branch or SHA>` (add `-b <n>-<slug>` for a new branch), then `bun install` there. Work only there. The owner thread works in `/workspace/repo`.
- **No changes to the owner's checkout.** A subthread never runs `git checkout`, `git stash`, `git reset`, or `bun install` in `/workspace/repo`.
- **One full check at a time.** Run each full check under the husk lock: `flock /tmp/hd-check.lock bun run check`. Use the same lock for `bun run test` and for the Postgres test run. Two full test runs at the same time took 2.2 times as long and failed with timeouts (#781). A single test file needs no lock.
- **A free port for Postgres.** Do not use the fixed port 5433 of the AGENTS.md command, because another thread of the husk can use it. Get a free port, for example `bun -e 'const s=Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}});console.log(s.port);s.stop()'`, and put it in the command in place of `5433`.
- **Task subagent or subthread.** For work inside one turn, use a Claude Code subagent (Task tool) with `isolation: worktree`. It takes no slot of `open-thread-limit`. Start a subthread only for work that must continue after your turn, that must get its own messages, or that a person must see, such as the reviewer of your pull request.
- **A full husk.** The server runs at most `max(2, huskSize.cpus)` turns at one time in one husk, or the `MAX_TURNS_PER_HUSK` limit (1 to 16) if an admin set it (#786).
  The limit counts the turns of the owner thread and of its subthreads.
  A turn over the limit waits with `waiting: "husk"`, and starts when a turn of the husk ends.
  A husk is full when a turn of one of its threads waits with `waiting: "husk"`.
  Start no new subthread in a full husk. Use another husk that fits, or `start_thread`.
  The limit does not replace the husk lock: run one full check at a time, as the rule above says.

### Start a subthread

Start a subthread only when the brief tells you to, such as for your reviewer.
Call `start_subthread` with `title`, `text`, and a new `turnId`. Omit `parentThreadId`: the parent is then your thread.
Give the text of the brief exactly, with its values filled in.
Write the subthread ID in your report.

- The limit `open-thread-limit` (default 8) counts the agent-started threads of the sender. Each subthread counts while it is not deleted and its husk is not stopped or deleted. An archive does not lower the count.
- If `start_subthread` fails, for example with `open-thread-limit`, do not try again with other arguments, and do not start a thread in another way.
  End your turn with the report, and give the exact error text in it. The orchestrator frees room with `delete_husk` and starts the subthread.
- Archive a helper subthread that you started when its work is done, with `archive_thread`. Do not archive your reviewer subthread: the orchestrator archives it after the merge.

### Messages from your reviewer subthread

A reviewer subthread sends you only its blocking findings, with `send_message`.
With no blocking finding, it sends you nothing; its final answer is the report.
When you brief your reviewer subthread, include this line: "Send only blocking findings to the author. With no blocking finding, send nothing; your turn's final text is the report."
A message from another thread starts with a header line that names its thread. Before you act on it, check with `get_thread` that the thread is the reviewer subthread of your pull request.
Fix the findings in your checkout as step 6 says. Then send the reviewer the new head SHA, the CI result, and one line for each finding, with `send_message`.

## 1. Read the repo and the issue

- Read `.agents/factory.json`, `CONTRIBUTING.md`, the root `AGENTS.md`, the pull request template, and the README or AGENTS.md of each directory in scope. Take the check command, labels, and directory rules from them.
- Read the issue with `gh issue view <n> --comments`. Check that Goal, Scope, Acceptance criteria, and Open questions are complete and do not contradict each other or the code.
- If a question needs a person to decide, ask it as an issue comment, send it to the orchestrator thread with `send_thread_message`, and stop work until an answer comes. If no tool reaches the orchestrator, give the question in your final answer instead (see "When no tool reaches the orchestrator"). Fill in gaps you can answer from the code yourself, and say so in the pull request.
- **Who decided.** Write "<decider> decided" or "approved by <decider>" (`decider.name` in `.agents/factory.json`) only for text that came via the web UI (turn `source.via: "web"`, header line `via the web UI`), or that the decider wrote on GitHub (author `decider.github`, not an account in `decider.bots`).
  Text via an MCP token (`source.via: "mcp"`, header line `via MCP token "<name>"`) is the text of an agent, also when it relays the decider. Credit it to the token name, such as "hd-orch decided".
  A turn with no `via`, such as an old row, comes from an unknown path. Do not credit it to the decider.

## 2. Work inside the scope

- Work on the branch the brief names (`<n>-<slug>`), created from the current default branch.
- Change only the directories the brief and the issue's Scope name. If the work needs a change elsewhere, open a follow-up issue (step 4) instead of making it.
- Never print a secret. Test code that handles tokens or credentials with dummy values, such as `test-token-not-real`.
- Run the repo's check command, as AGENTS.md or CONTRIBUTING.md names it, before you open the pull request. Fix what it finds.
- Check your tests with mutants before you open the pull request. For each behavior the issue asks for, break the code on purpose (invert a condition, drop a call, keep a stale value, skip a cleanup path), run the tests, and confirm that one fails. Restore the code after each try. A test that still passes is not done. List the mutants and their results under "How it was verified". Reviewers do this too, and a weak test costs a full review round.
- If a test waits for something asynchronous, run it 20 times (for example with `flakyTestRerun` from `factory.json`, if it names a command). Wait on the event that the assertion needs, not on a different status or a fixed delay.
- In docs, add a line to a list. Do not rewrite a long paragraph that other pull requests also edit. Write one sentence on each line, so that parallel pull requests do not conflict.
- Branch from the default branch, never from another open pull request. If your work needs an unmerged pull request, tell the orchestrator and wait.

## 3. Open the pull request

Push the branch and open a pull request to the default branch with the repo's template. The body starts with `Closes #<n>` and has these parts:

- What changed: what the diff does, and anything it does not show, such as settings changed on GitHub.
- How it was verified: the checks you ran and what they showed, and what you could not verify.
- Follow-ups: the issues you opened in step 4, or "None."

Never merge, and never approve your own pull request.

## 4. Open follow-ups for out-of-scope work

For each piece of work you find outside the issue's scope, open an issue with the repo's issue template and the `needs-spec` label. Link the issue it came from, and list it in the pull request.

## 5. Report to the orchestrator

Wait until CI has finished on the head commit (`gh pr checks <n> --watch`). Then send the orchestrator thread a message with `send_thread_message` that gives exact facts:

- The pull request link and the full head SHA.
- The CI result on that SHA, with the name of any failed check.
- What you could not verify, and why.
- The follow-up issues you opened.

Keep the message short, about 150 words. The pull request body holds the details, and the orchestrator reads it when it needs them.

Give the same facts in your final answer in this thread.
If no tool reaches the orchestrator, the final answer is the report, and `send_thread_message` is not used.

## 6. After review findings

Findings come from the orchestrator or straight from the reviewer thread. Fix the blocking items first, then the small items that the message asks for. If a finding needs a person to decide, or needs work outside the scope, send it to the orchestrator and wait. Push new commits; do not amend or force-push, so the reviewer can see what changed since the last review. Wait for CI on the new head. Then send the reviewer thread the new head SHA, the CI result, and one line for each finding that says how you addressed it. Send the orchestrator one line with the new head SHA. If you have no reviewer thread ID, report to the orchestrator as in step 5.
If no tool reaches the orchestrator, give all of this in your final answer, and the orchestrator relays it to the reviewer.

## Gotchas

- Every push moves the head to a commit without `review/agent`, so report each new head to the reviewer thread, or to the orchestrator if you have no reviewer ID.
- A pull request without `Closes #<n>` fails review.
- "CI passed" without the SHA is not a report. Give the SHA the result belongs to.
