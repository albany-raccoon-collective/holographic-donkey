# Holographic Donkey

Holographic Donkey is an open-source control plane that runs Claude Code agent threads in sandboxes called husks: Incus VMs on your own LAN hosts.
Several people share threads from a web UI, follow the agent's work, open a shared terminal, and reach dev servers inside a husk through authenticated links.
Each person's own Anthropic credentials pay for the turns they start.

## Status

Early.
Nothing here is usable yet, so there is nothing to install.

## Protect each project's base branch

Agents in a project push to its GitHub repo, so GitHub must keep them off the base branch.
Give each project's base branch a GitHub rule that blocks force-push and deletion, with no bypass for admins.
A repository ruleset that targets the branch, with "Restrict deletions" and "Block force pushes" on and an empty bypass list, does this.
Classic branch protection does it only with "Do not allow bypassing the above settings" (include administrators) on, but the server's check cannot see classic protection, so use a ruleset.
The server reads the branch's rules when a project is created and when the Projects page opens, and the web UI shows a warning if force-push or deletion is not blocked, or if it cannot read the rules.
The warning does not block the project.

## Learn more

- [PLAN.md](PLAN.md) describes the architecture, the decisions behind it, and the build order.
- [CONTRIBUTING.md](CONTRIBUTING.md) explains how work is specified, built, reviewed, and merged.

## Licence

Apache-2.0.
See [LICENSE](LICENSE).
