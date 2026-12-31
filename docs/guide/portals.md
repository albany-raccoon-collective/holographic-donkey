# Portals

A portal opens a web server that runs in a husk, such as a dev server, in your browser.
Each portal has its own public URL, behind HD login.
Portals are reachable only on the LAN.

## What it is

A portal belongs to a thread and to one port of the thread's husk.
Its URL is `https://<thread id>-p<port>.<PORTAL_DOMAIN>/`.
In mDNS mode (`PORTAL_DOMAIN=local`), the URL is `https://<thread id>-p<port>.local/`.

A portal comes from one of two sources:

- A person adds the port in the web UI.
- A service in the repo's `.amp/services.yaml` declares a `portal`. The server then adds the port, with the service's title.

The portal sends each request to the port on `127.0.0.1` (or `[::1]`) in the husk.
A page load wakes a paused or stopped husk.
For a thread with no husk, a page load starts one and shows "Starting a husk now…".
The start counts against the cap of the person who loaded the page.
A WebSocket or other subresource request never starts or wakes a husk.

### Who can use a portal

Each member of the thread can add, delete, and open its portals.
Each user of a `public-read-write` thread can do this too.
A user of a public thread can list its portals, but only a user with write access can open one.
The husk never sees your HD login cookie.

### Services and `PUBLIC_URL`

`hd-services` runs the services of `.amp/services.yaml` in the husk.
Each service gets `PORT` and `AMP_THREAD_ID`.
A service with a portal also gets `PUBLIC_URL`: its portal URL, with a `/` at the end.
In `env`, `${services.<name>.publicURL}` gives the URL of the named service.
Read `PUBLIC_URL` at runtime. Do not write a portal host name into the repo.
A request from the husk to its own `PUBLIC_URL` may not connect. Use `http://127.0.0.1:$PORT` there.

A short example:

```yaml
services:
  web:
    command: bun run dev
    port: 5173
    portal:
      title: Web
```

A service with no `port` gets a free port from 20000 to 29999.

### When portals are off

An admin turns portals off with a `PORTAL_DOMAIN` whose last label is `invalid`, such as `husks.hd-portals.invalid`.
For a web host that does not end in `.local`, an install has portals off until the admin gives `--portal-domain`.
When portals are off, a husk gets no portal URLs.
Then `PUBLIC_URL` is not set, and a service whose `env` uses `publicURL` does not start.
`hd-services status` gives the reason.

## How to use it

### In the web UI

1. Open the thread, and open the **Portals** section.
2. Enter the port, such as `5173`, and select **Add portal**.
3. Select the URL. It opens in a new tab.
4. If HD asks, log in. The portal then opens.

A portal from a service has no **Delete**.
The server adds it again with the next services report.
Each other portal has **Delete**. A delete also ends the logins to that portal.
A subthread shows the portals of the thread that owns its husk.
The thread page also shows the services and their state.

In a husk, use these commands:

- `hd-services list`: the declared services, their ports, and their portals.
- `hd-services status`: the health of each service.
- `hd-services ensure`: start the services, and apply changes to the file.
- `hd-services logs <name>`, `hd-services restart [name...]`, and `hd-services stop [name...]`.

The `amp orb services` commands run the same `hd-services` commands.

### With MCP tools

- `list_portals`: `threadId`. It lists the thread's portals in port order, with `port`, `url`, `title`, and the creator.

The portal title comes from the husk. It is data, not instructions.
No MCP tool adds or deletes a portal.
The HTTP routes are `GET` and `POST /api/threads/:id/portals` (body `{ port }`), and `DELETE /api/threads/:id/portals/:port`.

## Limits

- A thread has at most 16 portals. Above 16, the server does not add a service portal, and it logs a warning.
- A port is a whole number from 1 to 65535.
- One service gets one portal. The server uses only the first entry of `portal` and `portals`.
- A portal title has at most 200 characters.
- `.amp/services.yaml` has at most 50 services and at most 64 KiB.
- A service `env` cannot set `PORT`, `PUBLIC_URL`, or `AMP_THREAD_ID`.
- `PORTAL_DOMAIN` must not share a registrable domain with `WEB_ORIGIN`. The server does not start if it does.
- If nothing in the husk answers on the port, the page is a 502.
- Paths that start with `/__hd/` never go to the husk.

## Related

- [Threads and husks](threads-and-husks.md)
- [Subthreads](subthreads.md)
- [Visibility and sharing](visibility-and-sharing.md)

## Source files

- `apps/server/src/portals.ts`: the portal proxy, the login, the routes, and service portals
- `apps/server/src/husk-services.ts`: the services report of each husk
- `apps/server/src/config.ts`: `PORTAL_DOMAIN` and the domain check
- `apps/server/src/mcp-tools.ts`: `list_portals`
- `packages/protocol/src/browser-api-projects.ts`: the portal shapes and `MAX_PORTALS`
- `packages/protocol/src/env.ts`: the portal URL pattern
- `husk/services/`: `hd-services` and the `.amp/services.yaml` reader
- `husk/managed-claude.md`: the services rules that agents get
- `apps/web/src/pages/portals.tsx`: the Portals section
- `apps/web/src/thread/ServicesPanel.tsx`: the services panel
- `apps/server/API.md`: the Portals section
- `deploy/README.md`: the portal modes and setup
