# SDLC factory kit

This kit installs the SDLC factory into a GitHub repo.
The factory runs a project with Amp agent threads: an orchestrator, authors, reviewers, and investigators, with decision briefs, an auto-decide bar, CI and review gates, a merge queue, and a deploy approval gate.
All project facts go in one file, `factory.json`.
The skills and the install script read that file, so the kit itself has no project names.

## What it installs

| Path in the target repo | What it is |
| --- | --- |
| `.agents/factory.json` | The project facts. Copy `factory.example.json` and fill it in. |
| `.agents/factory/WORKFLOW.md` | The roles and the rules for all threads. `AGENTS.md` @-mentions it, so every thread reads it. |
| `.agents/skills/orchestrating-agent-work` | The orchestrator skill, with `reference/bootstrap.md`. |
| `.agents/skills/implementing-issues` | The author skill. |
| `.agents/skills/investigating-issues` | The investigator skill. |
| `.agents/skills/reviewing-pull-requests` | The reviewer skill, with the smell baseline and `scripts/set-status.sh`. |
| `.agents/skills/code-review` | The two-axis review of local changes, without a pull request. |
| `.github/ISSUE_TEMPLATE/work.md` | The spec template: Goal, Context, Scope, Out of scope, Acceptance criteria, Decided, Open questions. |
| `.github/pull_request_template.md` | `Closes #`, What changed, How it was verified, Follow-ups. |
| `.github/workflows/review-gate.yml` | Gives the merge queue its `review/agent` check. Only if `mergeQueue.enabled` is true. |
| `deploy.workflow` | The deploy approval job. Only if `deploy.enabled` is true. |
| `AGENTS.md`, `CONTRIBUTING.md` | The script adds an "Agent workflow" section if the file has none. |

Amp loads project skills from `.agents/skills/` in every thread on the repo.
A project skill masks a personal or workspace skill with the same name, so the repo's copy wins.

On GitHub, the script makes or updates these settings:

- The labels: `needs-spec`, `optimization`, `researchLabel`, one label for each track, and `extraLabels`.
- Squash merge, auto-merge, and "delete head branches".
- One ruleset on the default branch: no force-push, pull requests with squash merge only, the `requiredChecks` and `review/agent` as required checks, and the merge queue if `mergeQueue.enabled` is true.
- If `deploy.enabled` is true: the environment `deploy.environment`, with `deploy.reviewers` as required reviewers, and deploys only from the default branch.

## Install

You need `bash`, `jq`, and `gh` signed in as an admin of the target repo.

1. Copy `factory.example.json` and fill it in. `examples/holographic-donkey.json` is a full example.
2. Run the script without `--apply`. It changes nothing and prints each file and each GitHub call it would make:

   ```sh
   ./install.sh ../my-repo --config my-factory.json
   ```

3. Read the plan. A line that starts with `KEPT` is a target file that differs from the kit. Compare the two files, and merge them by hand or give `--force`.
4. Run it again with `--apply`. Use `--only files`, `--only labels`, or `--only github` to do one step at a time.
5. Do the steps for a person that the script prints at the end: the status token secret, and the CI workflow.
6. Commit the new files on a branch, and merge them through a pull request.

The script is safe to run again. It keeps files that are the same, and it updates the ruleset with the same name in place.

## The config

| Key | What it sets |
| --- | --- |
| `repo` | `owner/name` of the GitHub repo. |
| `defaultBranch` | The branch the ruleset, the review gate, and the deploy gate use. |
| `decider.name`, `decider.github` | The person who decides specs, priorities, CI and deploy reviews, and deploys. The skills call this person "the user". |
| `writingStyle` | The style for replies, briefs, issues, and reviews. Leave empty for none. |
| `checkCommand` | The command that authors and reviewers run before a pull request. |
| `requiredChecks` | The CI job names that the ruleset requires, in addition to `review/agent`. |
| `statusTokenSecret` | The name of the Amp secret with the token that sets `review/agent`. |
| `planDoc` | The plan document that the orchestrator keeps in step with decisions. |
| `limits.slots` | Issues in progress at one time. An author and its reviewer count as one. |
| `limits.optimizationSlots` | Extra slots only for `optimization` issues. |
| `limits.decidedQueue` | Decided issues that the orchestrator keeps ready for authors. |
| `limits.activeThreads` | The target number of active threads, investigations included. |
| `limits.optimizationIssuesWaiting` | Optimization issues from a search that can wait for a decision at one time. |
| `models.mechanical` | The cheaper model for clearly mechanical work. |
| `tracks[]` | Each track's `label`, `color`, `description`, and `directories`. Reviewers use them to check scope. |
| `restrictedDirectories[]` | A `path` that changes only in an issue with `onlyLabel`. |
| `researchLabel` | The label for investigation issues, such as `spike`. |
| `extraLabels[]` | Other labels to make, each with `name`, `color`, and `description`. |
| `sensitiveAreas[]` | Areas that fail the auto-decide bar and get a deep review. |
| `deepReviewPaths[]` | Paths that always get a deep review. |
| `flakyTestRerun` | A command that runs one test 20 times. Leave empty for none. |
| `mergeQueue.enabled`, `mergeQueue.rulesetName` | Turns on the merge queue and the review gate, and names the ruleset. |
| `deploy.enabled`, `.environment`, `.workflow`, `.runsOn`, `.reviewers` | The deploy approval gate. Your deploy tool must read the approval record of the run. |

## What the kit does not do

- It does not write the CI workflow, because the CI workflow depends on the stack. Its job names go in `requiredChecks`.
- It does not make the status token or the Amp secret. A person makes both.
- It does not install personal preferences, such as how to archive threads or which review skill to prefer. Keep those in your own Amp guidance.
- It does not deploy. The deploy gate only records a person's approval. Your deploy tool reads that approval.

## Make a zip

Run this from the repo root to make a zip of the kit:

```sh
git archive --format=zip -o sdlc-factory.zip HEAD sdlc-factory
```

## Change the kit

Change the skills and templates here, not in a target repo.
Then run `install.sh` with `--force` on each target, and review the diff in a pull request.
