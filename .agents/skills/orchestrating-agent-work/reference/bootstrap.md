# Bootstrapping the workflow in a new repo

Read this when the repo has no `.agents/factory.json`, or no CONTRIBUTING.md that describes the issue, branch, review, and merge workflow. Write it up as the project's first issue, get the user's approval, and have an author thread do it.

The SDLC factory kit installs most of it. Its README says how: fill in `factory.json`, run `install.sh <repo dir> --config factory.json` to see the plan, then run it again with `--apply`. Project-specific names go in `factory.json`, never in the skills.

The repo needs these files:

- `.agents/factory.json`: the project facts that the skills read.
- `.agents/factory/WORKFLOW.md`: the roles and the rules for all threads. The root `AGENTS.md` @-mentions it, so every thread reads it.
- `.agents/skills/`: the five factory skills.
- `CONTRIBUTING.md`: work starts from an issue; the issue is the spec; branches are named `<n>-<slug>`; a change touches only the directories in the issue's Scope; pull requests say `Closes #<n>` and use the template; the reviewing agent sets the `review/agent` commit status; the orchestrator squash-merges when CI and `review/agent` are green; follow-ups are new `needs-spec` issues. The kit adds a section with these rules if the file has none.
- `AGENTS.md`: the check command to run before a pull request, the directory layout and which track or area owns each directory, and any directory that only some issues may change.
- `.github/ISSUE_TEMPLATE/work.md`: the sections Goal, Context, Scope, Out of scope, Acceptance criteria, Decided, Open questions, with the `needs-spec` label as default.
- `.github/pull_request_template.md`: `Closes #`, What changed, How it was verified, Follow-ups.
- A CI workflow that runs the check command on every pull request, in the merge queue, and on every push to the default branch. The kit does not write it, because it depends on the stack. Its job names go in `requiredChecks`.
- `.github/workflows/review-gate.yml` if the repo uses a merge queue, and `deploy.workflow` if the repo has a deploy gate.
- The labels: `needs-spec`, `optimization`, the research label, one label for each track, and `extraLabels`.

These steps need the user, because an agent cannot do them or should not:

- Create a fine-grained GitHub token for this repo with only "Commit statuses: write", and store it as an Amp secret with the name `statusTokenSecret`. Amp's own GitHub token gets a 403 from the statuses API.
- For an orchestrator on the HD path, give its own `GH_TOKEN` the "Commit statuses: write" permission, because it sets `review/agent` itself when the server refuses a `submit_review` call of the reviewer. Do not put the status token in the HD project's secrets.
- Run `install.sh --apply` for the GitHub settings, or approve the plan that it prints. It changes the default branch ruleset, the merge settings, and the deploy environment.
