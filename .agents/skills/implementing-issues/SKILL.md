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
- The orchestrator relays the review findings to you, and you give the new head SHA and one line for each finding in your final answer.

## 1. Read the repo and the issue

- Read `.agents/factory.json`, `CONTRIBUTING.md`, the root `AGENTS.md`, the pull request template, and the README or AGENTS.md of each directory in scope. Take the check command, labels, and directory rules from them.
- Read the issue with `gh issue view <n> --comments`. Check that Goal, Scope, Acceptance criteria, and Open questions are complete and do not contradict each other or the code.
- If a question needs a person to decide, ask it as an issue comment, send it to the orchestrator thread with `send_thread_message`, and stop work until an answer comes. If no tool reaches the orchestrator, give the question in your final answer instead (see "When no tool reaches the orchestrator"). Fill in gaps you can answer from the code yourself, and say so in the pull request.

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
