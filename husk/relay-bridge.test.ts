import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// relay-bridge.mjs removes only its own socket when its stdin ends (#801).

const dir = mkdtempSync(join(tmpdir(), "relay-bridge-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bridge = join(import.meta.dir, "relay-bridge.mjs");

function start(socket: string) {
  return Bun.spawn(["node", bridge, socket, "husk"], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "inherit",
  });
}

/** Waits until `socket` is a socket that is not `notIno`, and gives its inode. */
async function listening(socket: string, notIno?: number): Promise<number> {
  const end = Date.now() + 5000;
  for (;;) {
    try {
      const stat = statSync(socket);
      if (stat.isSocket() && stat.ino !== notIno) return stat.ino;
    } catch {
      // Not there yet.
    }
    if (Date.now() > end) throw new Error(`no new socket at ${socket}`);
    await Bun.sleep(10);
  }
}

test("a bridge whose stdin ends after a newer bridge listens on its path leaves the newer socket", async () => {
  const socket = join(dir, "relay.sock");
  const first = start(socket);
  const firstIno = await listening(socket);
  const second = start(socket);
  const secondIno = await listening(socket, firstIno);
  await first.stdin.end();
  expect(await first.exited).toBe(0);
  expect(existsSync(socket)).toBe(true);
  expect(statSync(socket).ino).toBe(secondIno);
  // The newer bridge still removes its own socket when its stdin ends.
  await second.stdin.end();
  expect(await second.exited).toBe(0);
  expect(existsSync(socket)).toBe(false);
});
