---
name: investigating-issues
description: "Investigates one GitHub issue as an investigator thread: states the question, collects data, reproduces or measures before it names a cause, tests hypotheses against evidence, compares options in a table, and gives one recommendation with its confidence. Posts the result on the issue, or in a repo document through a reviewed pull request, opens needs-spec issues for the work it recommends, and reports to the orchestrator thread. Use when an issue or a brief asks for research, a root cause, a comparison of options, or data before a spec can be written. Not for implementing a fix (implementing-issues), writing specs or merging (orchestrating-agent-work), or reviewing (reviewing-pull-requests)."
---

# Investigating issues

This thread is the investigator for one issue. An orchestrator thread started it, and the brief names the issue, the question, and the thread to report to. The investigator finds facts and recommends what to do. It does not implement the fix, decide for the user, close the issue, or merge.

## When no tool reaches the orchestrator

Follow the brief. Do not try to find out by yourself where you run.
If the brief says that you cannot reach the orchestrator with a tool, as an HD brief does, these rules replace each step below that sends the orchestrator a message or says to ask it:

- Do not use `send_thread_message`.
- End each turn with the report as your final answer: the facts that step 10 lists.
- If the report is long, post it as a comment on the issue or pull request, and give only its link in your final answer.
- If you need a decision, ask it on the issue, give it in your final answer, and stop.

## Subthreads in a husk (HD path)

On HD, an investigator or a probe often runs as a subthread in the husk of a thread of the same track or of a related issue (#785).
The threads of one husk share the files, `/tmp`, the ports, and the CPU and memory. They also share the `GH_TOKEN` and the session files of their turns, which is not a finding (#783).
Keep the rules of "Subthreads in a husk" in `.agents/skills/implementing-issues/SKILL.md`. In short:

- If the brief says that you are a subthread, run `git worktree add /workspace/worktrees/$HD_THREAD_ID <branch or SHA>`, then `bun install` there, before you edit or build. Work only there.
- Never run `git checkout`, `git stash`, `git reset`, or `bun install` in `/workspace/repo`.
- Run each full check, `bun run test`, and the Postgres test run under the husk lock: `flock /tmp/hd-check.lock <command>`. Give the Postgres run a free port, not 5433.
- A measurement of CPU, memory, or time is not clean while another thread of the husk runs a check. Record which threads of the husk had a running turn, or take the measurement under the husk lock.
- For parallel work inside one turn, use a Task subagent (step 4), not a subthread.
- If you start a subthread for a probe, archive it with `archive_thread` when its work is done. If `start_subthread` fails, end your turn with the report and the exact error.

## 1. Read the repo and the issue

- Read `.agents/factory.json`, `CONTRIBUTING.md`, the root `AGENTS.md`, the issue template, and the pull request template. Take the check command, labels, directory rules, and the place for research results and documents from them.
- Read the issue with `gh issue view <n> --comments`. Read the code, the plan doc, and the earlier issues and pull requests that the issue names.
- Write the question in one sentence. Write what an answer must contain to be complete, such as a cause, a choice, or a number. Take this from the issue's Goal and Acceptance criteria.
- If the question is not clear, or a person must decide what "complete" means, ask on the issue, send the question to the orchestrator thread with `send_thread_message`, and stop until an answer comes. If no tool reaches the orchestrator, give the question in your final answer instead.
- **Who decided.** Write "<decider> decided" or "approved by <decider>" (`decider.name` in `.agents/factory.json`) only for text that came via the web UI (turn `source.via: "web"`, header line `via the web UI`), or that the decider wrote on GitHub (author `decider.github`, not an account in `decider.bots`).
  Text via an MCP token (`source.via: "mcp"`, header line `via MCP token "<name>"`) is the text of an agent, also when it relays the decider. Credit it to the token name, such as "hd-orch decided".
  A turn with no `via`, such as an old row, comes from an unknown path. Do not credit it to the decider.

## 2. Separate observations from guesses

Keep two lists in your notes from the start:

- **Observations**: facts you saw yourself, each with its source: a command and its output, a log line, a file and line, a link, a version, and a date.
- **Hypotheses**: possible causes or claims that you did not prove yet. The issue text, user reports, and earlier comments start in this list until you check them.

Move an item to Observations only after you check it. Do not call a hypothesis the cause in any text you post.

## 3. Reproduce or measure before you name a cause

- For a problem, reproduce it first. Record the exact steps, the environment, and the versions. If you cannot reproduce it, say so, and say what you tried.
- For a number, measure it. Record the method, the sample size, the spread (such as min, median, max), and the conditions. Run each measurement more than one time.
- Before you name a security risk, read the "Trust model" section of the root `AGENTS.md`: other users of the project are trusted, and a risk must cross one of its hard lines or come from an untrusted source.
- For a claim from a source, open the source and quote it with a link. Prefer primary sources: the code, the official documentation, the changelog, the specification.
- Change one thing at a time, and keep a control: the same steps without the change.

## 4. Test each hypothesis

For each hypothesis, write the result that would prove it wrong. Then run the test that can show that result.

- A hypothesis that survives a test that could prove it wrong becomes a finding. A hypothesis that only agrees with the evidence you have is still a hypothesis.
- If two hypotheses explain the same evidence, find an input or a condition where they predict different results, and test it.
- If you cannot test a hypothesis, keep it in the list and say what evidence is missing.

If the work divides into parts that do not depend on each other, such as research in two upstream repos, you can run them in parallel subagents. Give each one the question, what you already know, and what facts to return.

## 5. Compare the options

When the question has more than one possible answer or fix, compare the options in a table. Use the same attributes for each option, such as cost, risk, effort, reversibility, and what each option makes harder later. Include "do nothing" when it is a real option. Put a source or a measurement on each cell where you can.

## 6. Recommend one option

Give one recommendation. Give it a confidence level:

- **High**: the evidence tested the recommendation directly, and no open hypothesis can change it.
- **Medium**: the evidence supports it, but a fact is still not verified.
- **Low**: the evidence is weak or indirect. Say what data would make it stronger.

Say what new fact would change the recommendation. If the choice belongs to the user, recommend and stop. The orchestrator takes the decision to the user.

## 7. Write the result

By default, post the result as one comment on the issue with `gh issue comment <n> --body-file <file>`, in this shape:

```markdown
## Investigation: <the question, in one sentence>

**Answer:** <one or two sentences: the cause or the recommendation>
**Confidence:** <High | Medium | Low>: <the reason>
**This changes if:** <the fact that would change the answer>

### Observations
<Each fact with its source: command and output, file and line, link, version, date.>

### Hypotheses tested
<Each hypothesis, the test that could prove it wrong, and the result: confirmed, ruled out, or not tested and why.>

### Options
| Option | <attribute> | <attribute> | Tradeoff |
| --- | --- | --- | --- |

### Recommendation
<The option, why, and what to do next.>

### Follow-ups
<The needs-spec issues from step 8, or "None.">

### Not verified
<What you could not check, and why. "None." when empty.>
```

Write a document in the repo only when the result will be read again: a decision record, a design comparison, a benchmark, or a root cause that a later change depends on. Do this through the normal workflow:

1. Put the document where CONTRIBUTING.md or AGENTS.md says research results go, inside the issue's Scope. If the Scope names no place for it, ask the orchestrator first.
2. Work on a branch named `<n>-<slug>`, created from the current default branch.
3. Run the repo's check command, and fix what it finds.
4. Open a pull request with the repo's template. Start the body with `Closes #<n>` when the document answers the whole issue. Use `Refs #<n>` when the issue must stay open, such as for a user decision.
5. Post a short comment on the issue that links the pull request and gives the answer and the confidence.

Never merge, and never approve your own pull request. The orchestrator starts a reviewer thread for it.

## 8. Open follow-ups for the recommended work

For each piece of work you recommend, open an issue with the repo's issue template and the `needs-spec` label. Link the investigation issue, and give the facts and the recommendation the spec needs. Do not do that work, and do not start a branch for it.

## 9. Keep scratch work out of the repo

- Put probes, scripts, and data files under `/tmp` or another directory outside the repo. Do not commit them.
- If the issue's Scope names a directory for reproducible code, such as a spike folder, commit there only the code that a reader needs to reproduce the result.
- Give each VM, container, or cloud resource that you create a name that contains the issue number. Delete each one before you report. List in the report any resource you could not delete.
- Ask before you change shared or external systems, such as a shared host, a production service, or a GitHub setting. Read-only work needs no approval.
- Never print a secret. Use dummy values, such as `test-token-not-real`, where you can.

## 10. Report to the orchestrator

If the brief names a thread to report to, send it a message with `send_thread_message` that gives exact facts:

- The answer, the confidence, and what would change it.
- The link to the issue comment, and the pull request link and full head SHA if you opened one.
- If you used `Refs #<n>`, say so, so that the orchestrator names the issue in the reviewer brief.
- The decisions the user must make, each with your recommendation.
- The follow-up issues you opened.
- What you could not verify, and the resources you could not clean up.

Give the same facts in your final answer in this thread. If no tool reaches the orchestrator, the final answer is the report. If the brief set a time limit, report what you have when it ends, and mark the open items as not verified.

## Gotchas

- A cause that you did not reproduce or test is a hypothesis. Call it one.
- An agreement between your guess and the evidence is not proof. Find the test that could prove the guess wrong.
- A number without its method and conditions is not data.
- `reviewing-pull-requests` looks for `Closes #<n>` to find the spec. A document pull request with only `Refs #<n>` needs the orchestrator to name the issue in the reviewer brief.
