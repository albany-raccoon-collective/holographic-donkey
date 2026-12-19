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
A new push moves the head to a commit without the status, so every push needs a new review.

### Merge

The orchestrator squash-merges once every required check and `review/agent` are green on the exact head.
The default branch ruleset requires both.
If the merge queue is on, `gh pr merge <n> --squash --match-head-commit <sha>` adds the pull request to the queue, and the [review gate](.github/workflows/review-gate.yml) gives the queue its `review/agent` check.

### Follow-up work

Work outside your issue's scope goes in a new issue labeled `needs-spec` that links the issue it came from.
List follow-ups in the pull request description.
