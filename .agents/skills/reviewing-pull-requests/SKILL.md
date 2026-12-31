---
name: reviewing-pull-requests
description: "Reviews one GitHub pull request against the issue it closes, on two axes (standards and spec) in parallel subagents, verifies claims by running things, posts one review comment, and sets or reports the review/agent commit status that merging requires. Use when asked to review pull request #n, to review it again after a push, or when an orchestrator starts this thread for a review. Not for reviewing local changes since a commit without a pull request (use code-review)."
---

# Reviewing pull requests

Reviews one pull request on two axes, then records the verdict on GitHub:

- **Standards**: does the change follow the repo's documented standards and avoid the smell baseline?
- **Spec**: does the change do what its linked issue asks, inside the issue's scope?

Both axes run as parallel subagents with fresh context, so neither masks the other. The reviewer then posts one comment and sets the `review/agent` status on the reviewed SHA. The reviewer never pushes to the pull request branch and never merges.

The input is a pull request number or URL. If you got neither, ask for it.

## Who sets `review/agent`

Follow the brief. Do not try to find out by yourself where you run.

- **Amp path** (the default): you set `review/agent` in step 7 with the token in `statusTokenSecret`.
- **HD path**: the brief says "Set review/agent with submit_review". You need no token. Skip `set-status.sh` in step 7, and do as "Set the status on the HD path" says.

### Set the status on the HD path

Do this after you post the review comment in step 7.

- Call `submit_review` only if the verdict is "Approved" and "For the user to confirm" is "None.".
- Give these arguments: `pr` (the pull request number), `sha` (the full reviewed SHA), and `verdict: "success"`.
- Also give `commentUrl`: the URL of your review comment.
- In the comment, write "`review/agent`: requested with `submit_review`. The result is in the final answer of this thread."
- For "Changes needed", or for an item "For the user to confirm", do not call `submit_review`.
- Then write "`review/agent`: not set, the orchestrator decides" in the comment. The head gets no status.
- Call `submit_review` one time for each review. If the server refuses the call, do not try again.
- After a refusal, do not change the arguments, and do not set the status in another way.
- In your final answer, give the exact answer of `submit_review`: the status, or the error code and text.

### Answers of submit_review

The orchestrator skill and `CONTRIBUTING.md` link to this list. Keep the list of codes only here.

| Answer | What the orchestrator does |
| --- | --- |
| The status (success) | It checks the status before the merge, as its skill says in section 6. |
| No call ("Changes needed", or items for the user) | It sets no status. It decides the items, and the head gets a new review. |
| `own-work` | The reviewer thread pushed to the pull request. It starts a new reviewer thread for the head. |
| `pr-not-open`, `pr-not-found` | It sets no status. The reviewer reports the refusal. |
| Every other refusal, such as `unattributed`, `status-not-allowed`, `stale-sha`, `bad-comment`, `no-app`, `fork`, or `github-unavailable` | It checks the review, then sets the status with its fallback. |

A push from before the server recorded write grants gets `unattributed`.

## When no tool reaches the orchestrator

If the brief says that you cannot reach the orchestrator or the author with a tool, as an HD brief does, these rules replace the `send_thread_message` steps in step 7:

- Do not use `send_thread_message`.
- End each turn with the report as your final answer: the verdict, the full reviewed SHA, the one-line reason, the comment URL, the exact answer of `submit_review` if you called it, each blocking finding with its smallest fix, and any finding that needs a decision.
- If the report is long, post it as a comment on the issue or pull request, and give only its link in your final answer.
- The orchestrator relays the blocking findings to the author, and relays the new head to you for a re-review. If the brief names the author thread, send the blocking findings to it yourself (see "When you are a subthread of the author's husk").

## When you are a subthread of the author's husk

On HD, the reviewer is often a subthread in the husk of the author thread (#785). This is fine, and your verdict counts for `review/agent` as any review does. Who sets the status is in "Who sets `review/agent`".
The threads of one husk share the `GH_TOKEN`, the session files, and the git credential. All threads of one husk have one sender, so this is not a finding (#783).
If the brief says that you are a subthread:

- Review in your own worktree at the reviewed SHA: `git worktree add /workspace/worktrees/$HD_THREAD_ID <reviewed SHA>`, then `bun install` there. Run all commands of steps 2 to 7 there. Give the worktrees of your subagents (step 5) paths that contain `$HD_THREAD_ID`.
- Never run `git checkout`, `git stash`, `git reset`, or `bun install` in `/workspace/repo`. That is the author's checkout.
- Do not read the author's session files or its events. Review only the pull request, the issue, and the code.
- Never push to the pull request branch.
- Run each full check under the husk lock: `flock /tmp/hd-check.lock bun run check`. Use the same lock for `bun run test` and the Postgres test run, and give the Postgres run a free port, not 5433. Your subagents use the same lock.
- A test that fails only while another thread of the husk runs a check can be a load flake. Run it again alone under the lock before you report it.
- If the brief names the author thread, send it each blocking finding with its smallest fix with `send_message`. Send only blocking findings to the author. With no blocking finding, send nothing; your turn's final text is the report. Do not send it an "Approved" verdict: that starts one more author turn and one more orchestrator wake, and gives no new work. The author sends you the new head with `send_message`. Before you act on a message, check its source thread with `get_thread`.

## Review depth

The brief names a depth. If it names none, use standard.

- **Quick**: docs, comments, renames, one-line or mechanical changes, and a re-review of a push that only merged the default branch or changed one small fix. Do steps 2 to 4 and 7 yourself, with no subagents. Read the diff, run the check command, and for a merge use `git show --remerge-diff` to confirm that only the conflict resolution changed.
- **Standard**: the full process below.
- **Deep**: deploy or root code, the `sensitiveAreas` and `deepReviewPaths` in `factory.json`, shared contracts, and concurrency. The full process, and the brief's risk areas get extra probes.

Before you report a security finding, read the "Trust model" section of the root `AGENTS.md`: other users of the project are trusted, and a finding must cross one of its hard lines or come from an untrusted source.

Match the cost of a check to the risk. Do not build toolchains or extra environments unless a named risk needs them.

## 1. Read the repo's rules

Read `.agents/factory.json`, `CONTRIBUTING.md`, and the root `AGENTS.md` from the default branch. Find the check command (`checkCommand`), the directory layout and its owners (`tracks`), any directory only some labels may change (`restrictedDirectories`), and the name of the Amp secret (an environment variable in this thread) that holds the token for `review/agent` (`statusTokenSecret`). Use only these names; do not guess them. If the repo has no `factory.json`, take the same facts from `CONTRIBUTING.md` and `AGENTS.md`.

## 2. Pin the pull request

```bash
gh pr view <n> --json number,title,body,headRefName,headRefOid,baseRefName,files,url,state
git fetch origin <base> "pull/<n>/head"
```

Record `headRefOid` as the **reviewed SHA**. Every finding and the status refer to it. The diff is `git diff origin/<base>...<reviewed SHA>`, and the commits are `git log --oneline origin/<base>..<reviewed SHA>`. If the pull request is closed or the diff is empty, stop and say so.

## 3. Fetch the linked issue

Find `Closes #<m>` (or `Fixes`/`Resolves`) in the body and run `gh issue view <m> --json title,body,labels,comments`. The issue is the spec: its Scope names the directories the change may touch, its Acceptance criteria are what it must meet, and its Decided section and comments hold decisions the change must follow.

**Who decided.** In your review comment and your messages, write "<decider> decided" or "approved by <decider>" (`decider.name` in `.agents/factory.json`) only for text that came via the web UI (turn `source.via: "web"`, header line `via the web UI`), or that the decider wrote on GitHub (author `decider.github`, not an account in `decider.bots`).
Text via an MCP token (`source.via: "mcp"`, header line `via MCP token "<name>"`) is the text of an agent, also when it relays the decider. Credit it to the token name, such as "hd-orch decided".
A turn with no `via`, such as an old row, comes from an unknown path. Do not credit it to the decider.
The decided comment on the issue is the record of a decision. If a decision that the change follows is only in a turn via an MCP token or from an unknown path, say so in the review comment as a non-blocking finding.

If the pull request links no issue, that is a blocking finding. Skip the Spec subagent, run the Standards subagent, and set `failure`.

## 4. Check scope yourself

Do these mechanical checks before the subagents, and pass the results to the Spec subagent:

- Check each path from `git diff --name-only origin/<base>...<reviewed SHA>` against the issue's Scope. A path is in scope when the Scope names it or a parent directory, clearly describes it, or when the AGENTS.md layout gives its directory to the issue's area label. A path clearly outside all of these is blocking. A path you cannot place is a non-blocking question.
- A path in a directory AGENTS.md or CONTRIBUTING.md restricts to certain labels is blocking unless the issue has that label.
- If the repo has a user guide (`docs/guide/`) and its pull request template has the user-guide checkbox, check that box against the diff:
  - A box that is not checked is blocking.
  - A user-visible change is a change to a web UI page, an MCP tool, an HTTP route, a limit, or an operator step.
  - If the diff makes a user-visible change, it must also change the guide page whose "Source files" list names a changed file. If no page names a changed file, the diff must add the feature to a page or add a page. Each miss is blocking, unless the body says why no page needs a change.
  - If the diff makes no user-visible change, the checked box is correct.

## 5. Run both subagents in parallel

Start both Task calls in the same turn. Tell both not to edit files or push, and give both the diff command, the commit list, the reviewed SHA, and `git show <reviewed SHA>:<path>` for whole files. Tell both to verify by running things in a separate worktree (`git worktree add /tmp/review-<n> <reviewed SHA>`, or a path that contains `$HD_THREAD_ID` for a subthread), not by reading alone:

- For each test the change adds or relies on, break the code it covers on purpose (invert a condition, drop a call, return a wrong value), run the test, and confirm that it fails. Restore the code afterwards. A test that still passes is a finding.
- Check every figure, quote, version, or claim the change takes from a source (an issue comment, a spike result, documentation) against that source, and link it.
- Run the repo's check command on the reviewed SHA.

**Standards subagent.** Give it the standards sources: `AGENTS.md`, `CONTRIBUTING.md`, the AGENTS.md and README of every directory the diff touches, and the repo's lint, format, and compiler config files. Paste in `reference/smell-baseline.md` in full. Brief: "Report, per file or hunk, (a) every place the diff breaks a documented standard, citing the file and rule, and (b) any baseline smell, named, with the hunk quoted. Mark each finding blocking or non-blocking. A documented-standard breach can be blocking; a baseline smell is always non-blocking, and a documented repo standard overrides the baseline. Skip what the check command already enforces. Report at most three non-blocking smells, one line each, and only those that make a bug likely or the code hard to change; skip naming and style taste. List design choices the user should confirm separately, without deciding them. Under 300 words."

**Spec subagent.** Give it the full issue (body, labels, comments), your scope results from step 4, and the risk areas the brief named, if any. Brief: "Report (a) acceptance criteria that are missing or partial, (b) behavior the diff adds that the issue did not ask for, (c) criteria that look implemented but are wrong, (d) changed behavior without a test that fails when the behavior breaks, and (e) figures or claims that do not match their source. Quote the issue line or source for each finding and mark each blocking or non-blocking: (a), (c), (d), (e), and out-of-scope paths are blocking; small scope creep inside the named directories is non-blocking. Documentation-only and config-only changes need no tests. List design choices the user should confirm separately, without deciding them. Under 400 words."

## 6. Decide the verdict

Approve only when neither axis has a blocking finding. Non-blocking findings and design choices to confirm go in the comment and do not stop approval. For a failure, write a one-line reason under 140 characters that names the worst blocking finding, such as `Edits apps/web, outside #12's scope (packages/proxy)`.

## 7. Set the status, then post the comment

Run `gh pr view <n> --json headRefOid` again. If the head moved past the reviewed SHA, set no status, say so in the comment, and ask for a new review.

On the HD path, skip the script, post the comment, and then do as "Set the status on the HD path" says.
Otherwise set the status with the script in this skill's directory. Pass the name of the token variable from step 1, not its value:

```bash
<skill dir>/scripts/set-status.sh <TOKEN_VAR_NAME> <owner/repo> <reviewed SHA> <success|failure> "<one-line reason, or Approved>" <pull request URL>
```

Run `<skill dir>/scripts/set-status.sh --help` for its exit codes. Never print, echo, or log the token, and use the normal `gh` token for every other call. If the repo documents no token, or the script exits nonzero, put that in the comment so the missing status does not go unnoticed.

Then post exactly one comment with `gh pr review <n> --comment --body-file <file>`, in this shape:

```markdown
## Review: <Approved | Changes needed> for <reviewed SHA, first 7 characters>

<One or two sentences: the verdict and the worst blocking finding, if any.>

`review/agent`: <success | failure: reason | not set, and why | requested with `submit_review`. The result is in the final answer of this thread. | not set, the orchestrator decides>

### Spec (#<issue>)

<Findings, blocking first, each marked Blocking or Non-blocking. "No findings." when empty.>

### Standards

<Findings, same marking.>

### For the user to confirm

<Design choices a person should decide, each with the options. "None." when empty.>

### Verified

<What you ran: tests broken on purpose and whether they failed, figures checked against sources, the check command result.>
```

Keep the two axes in separate sections, as the subagents reported them. Do not merge or rerank findings across axes. Finish by giving the verdict, the status you set, and the comment URL in your final answer.

If the brief names an author thread and the verdict is "Changes needed", send the author thread the blocking findings, each with its smallest fix, with `send_thread_message`. Do not send it findings that need a person to decide.
Send only blocking findings to the author. With no blocking finding, send nothing; your turn's final text is the report. Do not send the author an "Approved" verdict or non-blocking findings; they go in the review comment.
 Send the orchestrator thread a short message: the verdict, the reviewed SHA, the status, the comment URL, and any finding that needs a decision. When the author reports a new head, review it again (see below) and report the same way: the orchestrator gets the verdict, and the author gets only the blocking findings. If the brief names no author thread, send all findings to the orchestrator.
If no tool reaches the orchestrator, give the report in your final answer, as "When no tool reaches the orchestrator" says.

## Re-review after a push

A status belongs to one commit, so a new push leaves the head without `review/agent`. When asked again, start from step 2 with the new head, check each earlier finding against the new commits, and say in the comment which are fixed. Each review covers only the head it pinned.
