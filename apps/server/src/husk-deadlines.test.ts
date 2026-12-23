import { expect, test } from "bun:test";
import { DEFAULT_LIFECYCLE } from "./config.ts";
import { idleDeadlines } from "./husks.ts";

// idleDeadlines for archived husks (#667), with no server.

const T = Date.parse("2026-12-23T00:00:00.000Z");
const at = (ms: number) => new Date(T + ms).toISOString();
const husk = (state: string, archivedMs?: number) => ({
  state,
  last_work_at: at(0),
  last_interaction_at: at(-1_000),
  husk_archived_at: archivedMs === undefined ? null : at(archivedMs),
});
const settings = {
  ...DEFAULT_LIFECYCLE,
  stopAfterMs: 60_000,
  archivedDeleteAfterMs: 10_000,
  deleteAfterMs: 100_000,
};

test("an archived husk is deleted archivedDeleteAfterMs after the later of its last use and its archive, and stops no later", () => {
  expect(idleDeadlines(husk("paused"), settings)).toEqual({
    stopsAt: T + 60_000,
    deletesAt: T + 100_000,
  });
  // The stop comes first, at the delete time, so it writes the backup.
  expect(idleDeadlines(husk("paused", -5_000), settings)).toEqual({
    stopsAt: T + 10_000,
    deletesAt: T + 10_000,
  });
  expect(idleDeadlines(husk("stopped", 20_000), settings)).toEqual({
    stopsAt: null,
    deletesAt: T + 30_000,
  });
  // Never later than the normal deadline.
  expect(idleDeadlines(husk("stopped", 95_000), settings)).toEqual({
    stopsAt: null,
    deletesAt: T + 100_000,
  });
  expect(idleDeadlines(husk("running", 0), settings)).toEqual({
    stopsAt: null,
    deletesAt: null,
  });
});
