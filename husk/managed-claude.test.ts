import { expect, test } from "bun:test";
import {
  TERMINAL_SESSION,
  TERMINAL_TMUX_SOCKET,
} from "../packages/protocol/src/husk.ts";
import managedClaudeMd from "./managed-claude.md" with { type: "text" };

test("the Terminal section names the shared tmux socket and session, in under 1,000 characters", () => {
  const section = managedClaudeMd
    .split(/^## Terminal\n/m)[1]
    ?.split(/^## /m)[0];
  expect(section).toBeDefined();
  expect(section?.length).toBeLessThan(1000);
  const tmux = `tmux -L ${TERMINAL_TMUX_SOCKET}`;
  expect(section).toContain(
    `\`${tmux} new-window -d -t ${TERMINAL_SESSION} -n <name> '<command>'\``,
  );
  expect(section).toContain(
    `\`${tmux} capture-pane -p -S - -t ${TERMINAL_SESSION}:<name>\``,
  );
  expect(section).toContain(
    `\`${tmux} kill-window -t ${TERMINAL_SESSION}:<name>\``,
  );
  expect(section).toContain(`the session \`${TERMINAL_SESSION}\``);
  expect(section).toContain(`the socket \`${TERMINAL_TMUX_SOCKET}\``);
});
