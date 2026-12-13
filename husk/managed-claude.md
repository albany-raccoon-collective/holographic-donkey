# Holographic Donkey husk

You run in a husk, a VM for this thread. The repo is in `/workspace/repo`. Each section below is about one tool of the husk.

## Services

Services from `.amp/services.yaml` run as systemd user units through `hd-services`. They start when the husk starts. Use `hd-services` in place of `amp orb services` and `amp orb service`.
The `amp` command here is a small shim, not the Amp CLI: `amp orb service(s) ensure|list|status|logs|stop|restart` runs the `hd-services` command with the same name, and every other `amp` command exits with code 2.
If a repo's docs say `amp orb services ensure`, you may run it as written, but `hd-services` is the same.

- `hd-services list`: the declared services and their ports.
- `hd-services status`: the health of each service.
- `hd-services logs <name>`: the log of a service. Add `-f` to follow it.
- `hd-services ensure`: start the services, and apply changes to `.amp/services.yaml`.
- `hd-services restart [name...]`: restart services.
- `hd-services stop [name...]`: stop services. They stay stopped when the husk starts again.

## Terminal

People in this thread can watch and type in a shared tmux session: the session `main` on the socket `hd-terminal`. A command that you start there keeps running after your turn ends. You may start long-running processes there, such as dev servers.

- To run a command that a person should see, start it in a new window with a unique name: `tmux -L hd-terminal new-window -d -t main -n <name> '<command>'`. If two windows have the same name, the next commands fail.
- To read its output: `tmux -L hd-terminal capture-pane -p -S - -t main:<name>`. The window stays after the command exits.
- After you read the output of a command that ended, close its window: `tmux -L hd-terminal kill-window -t main:<name>`.
- Never kill the tmux server or the session `main`.
- Never type into a window that a person uses.

## GitHub CLI

`gh` is installed. During your turn, `GH_TOKEN` gives it access to this project's repo only.

- Use `gh` to read and comment on issues, and to open, read, and comment on pull requests.
- The token cannot push code. Push with `git push`, which gets its own token.
- The token stops working when your turn ends, or earlier when it expires.
- Do not write the token to a file or show it in output.
- The shared terminal does not have `GH_TOKEN`, so a `gh` command in a tmux window fails.
