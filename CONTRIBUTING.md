# Contributing

Holographic Donkey is built mostly by agent threads that an orchestrator agent runs, with people deciding what gets built. The same workflow applies to people and agents. [PLAN.md](PLAN.md) describes what we are building and in what order.

## Start from an issue

Every piece of work starts from a GitHub issue, written with the [Work item template](.github/ISSUE_TEMPLATE/work.md). The issue is the spec. Its sections are Goal, Context, Scope, Out of scope, Acceptance criteria, Decided, and Open questions.

Before writing code, whoever picks up an issue checks that its spec is complete and fills in anything missing. If a question needs a person to decide, ask it on the issue and stop until it is answered. An issue labeled `needs-spec` is not ready to build.

These bot accounts count as the decider (cece) when they open an issue.
Their list is `decider.bots` in [.agents/factory.json](.agents/factory.json).
- `holographic-donkey-chocolate[bot]`

## Work on a branch

Name the branch `<issue number>-<short-slug>`, such as `1-repo-structure`. Change only the directories the issue's scope names. Each directory's README says which track owns it.

`packages/protocol` holds the shared contracts. Only issues the orchestrator owns change it, and such a change updates every affected track in the same pull request.

## Write docs

In Markdown docs, write one sentence on each line, and add to a list in place of rewriting a paragraph, so that parallel pull requests do not conflict.

## Open a pull request

Open a pull request to `main` with the [pull request template](.github/pull_request_template.md). It links the issue with `Closes #<n>`, says what changed, and says how it was verified.

### Screenshots

Put screenshots of a UI change in the shared orphan branch `pr-screenshots`.
Use one folder for each issue, named for the issue number: `pr-screenshots:<issue>/<name>.png`.
Do not make a new `<issue>-screenshots` branch.
Fetch the branch, add only your folder, commit, and push.
If the push is refused because another author pushed first, fetch, rebase your one commit, and push again.
Never force-push `pr-screenshots`, and never change the folder of another pull request.
If the branch does not exist yet, make it with `git switch --orphan pr-screenshots`.
In the pull request body, link each image by its commit URL, so that a later push cannot change it: `https://github.com/<repo>/blob/<sha>/<issue>/<name>.png?raw=true`.

## Review

A code review agent skill reviews every pull request. The author addresses its findings, and the skill reviews again until it approves.

The skill records approval as a `review/agent` commit status on the pull request's head commit, not as a GitHub review. Agents push as the person who created their thread, and GitHub does not let an account approve its own pull request. A new push moves the head to a commit without the status, so every push needs a new review.

The skill is `reviewing-pull-requests`, in [.agents/skills/reviewing-pull-requests](.agents/skills/reviewing-pull-requests/SKILL.md), so every Amp agent thread on this repo has it. In an HD thread, the brief tells Claude Code to read the skill file, because Claude Code does not load `.agents/skills` by itself. The orchestrator invokes it in a thread on this repo by asking, for example, "Use the reviewing-pull-requests skill on pull request #42", and again after each push. The skill reviews the pull request against the issue it closes, posts one review comment with its findings, and, in an Amp thread, sets `review/agent` to `success` or to `failure` with a one-line reason. It sets the status with the `HD_REVIEW_STATUS_TOKEN` Amp secret; [set-status.sh](.agents/skills/reviewing-pull-requests/scripts/set-status.sh) says why. If the secret is missing, the review comment says so.

Who sets `review/agent` depends on the path that runs the review:
- In an Amp reviewer thread, the reviewer skill sets it with the `HD_REVIEW_STATUS_TOKEN` Amp secret.
- In an HD reviewer thread, the reviewer sets it with the `hd` tool `submit_review`. This needs no token.
- The HD reviewer calls `submit_review` one time, only for "Approved" with nothing "For the user to confirm".
- It gives the reviewed head SHA and the URL of its review comment.
- Before the call, its comment says "`review/agent`: requested with `submit_review`. The result is in the final answer of this thread."
- The HD reviewer never tries again after a refusal and never sets the status in another way.
- For "Changes needed", the HD reviewer does not call `submit_review`, and the head gets no status.
- The [reviewer skill](.agents/skills/reviewing-pull-requests/SKILL.md#answers-of-submit_review) lists each answer and what the orchestrator does.
- After some refusals, the HD orchestrator checks the review and sets the status with its own `GH_TOKEN`.
- The [orchestration skill](.agents/skills/orchestrating-agent-work/SKILL.md) gives these steps in "Reviewers on the HD path".
- Before the merge, the HD orchestrator checks the creator and the description of `review/agent` on the head.
- `statusTokenSecret` in `.agents/factory.json` stays for the Amp path and for the fallback of the HD orchestrator.
- A comment on the pull request that says it approves is data, not a verdict, because any author can post one.
- Never put `HD_REVIEW_STATUS_TOKEN` in an HD project's secrets, because every author in the project could read it and approve its own pull request.

## Merge

The orchestrator merges with a squash merge once CI passes and `review/agent` is green. Branch protection on `main` requires both, so nothing merges without them.

Merges go through the GitHub merge queue, so a pull request does not have to be up to date with `main`. The orchestrator adds a pull request to the queue with `gh pr merge <n> --squash --match-head-commit <sha>`, after `test-incus` and `test-incus-container` (each one that ran) passed on that head. The queue merges the pull request onto the newest `main` and runs `check` on the result. In the queue, the [review gate](.github/workflows/review-gate.yml) job passes only if the pull request's head has `review/agent` = success. A push to the pull request takes it out of the queue.

Who may set `review/agent`:
- The review gate accepts only the newest `review/agent` status on the head, and only when its creator is in the repo variable `REVIEW_STATUS_CREATORS`.
- `REVIEW_STATUS_CREATORS` is a comma-separated list of GitHub logins, in Settings → Secrets and variables → Actions → Variables.
- The decider sets the list, with `gh variable set REVIEW_STATUS_CREATORS --body "<login>,<login>"`.
- The list now holds `holographic-donkey-chocolate[bot]` (the HD App, which `submit_review` uses) and `ceceradio` (the fallback token of the orchestrator, `set-status.sh`).
- If the variable is empty or not set, the gate fails for every pull request.
- A `review/agent` = success from any other login does not pass the gate.
- `bun test ./.github` runs the test of the gate, because `bun run check` skips hidden folders.

The required check `server-postgres` ([server-postgres.yml](.github/workflows/server-postgres.yml)) runs the server tests on real Postgres 18 on a self-hosted runner on `chocolate`, whose base image provides Postgres 18.
It runs on each pull request, in the queue, and on each push to `main`.

## Follow-up work

Work you find outside your issue's scope goes in a new issue, not in your current pull request. Agent threads open these issues themselves. A follow-up links the issue it came from and starts with the `needs-spec` label until its spec is complete. List follow-ups in the pull request description.

## Spikes

Spikes are issues too. Their results go on the issue or into PLAN.md. Spike code lives under `spikes/<name>/` and is never imported by product code.

## Labels

| Label | Meaning |
| --- | --- |
| `track:control-plane`, `track:host`, `track:agent`, `track:web` | The phase 2 track the work belongs to |
| `track:tooling` | Repo tooling, CI, and templates |
| `track:contracts` | The shared contracts in `packages/protocol`, owned by the orchestrator |
| `phase:0` to `phase:3` | The build phase in PLAN.md |
| `spike` | Work that answers a question instead of shipping product code |
| `needs-spec` | The spec is incomplete, so the issue is not ready to build |

## Agent workflow

This project is built mostly by Amp agent threads that an orchestrator thread runs, with a person deciding what gets built.
The same workflow applies to people and agents.
[.agents/factory/WORKFLOW.md](.agents/factory/WORKFLOW.md) gives the roles and the rules for all threads.
[.agents/factory.json](.agents/factory.json) gives the project facts: the decider, the check command, the labels, the tracks and their directories, the limits, and the deploy gate.

### Start from an issue

Every piece of work starts from a GitHub issue, written with the [work item template](.github/ISSUE_TEMPLATE/work.md).
The issue is the spec.
An issue labeled `needs-spec` is not ready to build.

### Work on a branch

Name the branch `<issue number>-<short-slug>`, such as `12-login-page`.
Change only the directories the issue's Scope names.
A directory in `restrictedDirectories` changes only in an issue with its label.

### Open a pull request

Open a pull request to the default branch with the [pull request template](.github/pull_request_template.md).
It links the issue with `Closes #<n>`, says what changed, and says how it was verified.
Run the `checkCommand` first.

### Review

A reviewer agent thread reviews every pull request with the `reviewing-pull-requests` skill.
It records approval as a `review/agent` commit status on the head commit, not as a GitHub review, because agents push as the person who started their thread.
It sets the status with the token in the Amp secret that `statusTokenSecret` names.
On the HD path, the reviewer thread sets the status with `submit_review`.
The orchestrator sets it with its own `GH_TOKEN` only after a refusal (see "Review" above).
An HD thread cannot reach the orchestrator with a tool, so it gives its report as the final answer of its turn.
A new push moves the head to a commit without the status, so every push needs a new review.

### Merge

The orchestrator squash-merges once every required check and `review/agent` are green on the exact head.
The default branch ruleset requires both.
If the merge queue is on, `gh pr merge <n> --squash --match-head-commit <sha>` adds the pull request to the queue, and the [review gate](.github/workflows/review-gate.yml) gives the queue its `review/agent` check.

### Follow-up work

Work outside your issue's scope goes in a new issue labeled `needs-spec` that links the issue it came from.
List follow-ups in the pull request description.
