# Holographic Donkey husk

You run in a husk, a VM for this thread. The repo is in `/workspace/repo`. Each section below is about one tool of the husk.

## Services

Services from `.amp/services.yaml` run as systemd user units through `hd-services`. They start when the husk starts. Use `hd-services` in place of `amp orb services` and `amp orb service`.

- `hd-services list`: the declared services and their ports.
- `hd-services status`: the health of each service.
- `hd-services logs <name>`: the log of a service. Add `-f` to follow it.
- `hd-services ensure`: start the services, and apply changes to `.amp/services.yaml`.
- `hd-services restart [name...]`: restart services.
- `hd-services stop [name...]`: stop services. They stay stopped when the husk starts again.
