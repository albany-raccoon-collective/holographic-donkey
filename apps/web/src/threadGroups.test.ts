import { describe, expect, test } from "bun:test";
import type { Thread } from "./api.ts";
import { threadFixture } from "./test-fixtures.ts";
import {
  type FamilyNode,
  families,
  familySection,
  threadState,
} from "./threadGroups.ts";

const t = (id: string, change: Partial<Thread> = {}) =>
  threadFixture({ id, title: id, ...change });
const sub = (id: string, parent: string, change: Partial<Thread> = {}) =>
  t(id, {
    parentThreadId: parent,
    depth: 1,
    kind: "subthread",
    huskThreadId: parent,
    ...change,
  });

const mine = { yourTurn: true };
const running = { activeTurnId: "turn-1" };
const queued = { turnQueued: true };
const archived = { archivedAt: "2026-12-11T00:00:00Z" };

/** A group as the ids of its rows, each indented by two spaces for each level. */
function rows(node: FamilyNode, level = 0): string[] {
  return [
    `${"  ".repeat(level)}${node.thread.id}`,
    ...node.children.flatMap((c) => rows(c, level + 1)),
  ];
}

const shape = (threads: Thread[]) =>
  families(threads).map((f) => [f.section, rows(f.top), f.size]);

describe("the state of one thread does not change (#460)", () => {
  test.each([
    [{}, "Inactive"],
    [mine, "Your turn"],
    [running, "Active"],
    [queued, "Active"],
    [{ ...running, ...mine }, "Active"],
    [{ ...archived, ...mine }, "Archived"],
    [{ ...archived, ...running }, "Archived"],
  ] as const)("%p is %s", (change, section) => {
    expect(threadState(t("a", change))).toBe(section);
  });
});

describe("the section of a group (#782)", () => {
  test("your turn beats active", () => {
    expect(familySection([t("a", running), t("b", mine)])).toBe("Your turn");
    // An archived thread is Archived, as before, so its your turn does not
    // count.
    expect(
      familySection([t("a", running), t("b", { ...archived, ...mine })]),
    ).toBe("Active");
  });

  test("active beats inactive, and a queued turn counts as active", () => {
    expect(familySection([t("a"), t("b", running)])).toBe("Active");
    expect(familySection([t("a"), t("b", queued)])).toBe("Active");
  });

  test("inactive needs one thread that is not archived", () => {
    expect(familySection([t("a", archived), t("b")])).toBe("Inactive");
    expect(familySection([t("a"), t("b", archived)])).toBe("Inactive");
  });

  test("all archived is Archived", () => {
    expect(familySection([t("a", archived), t("b", archived)])).toBe(
      "Archived",
    );
  });

  test("a thread alone keeps the section of its own state", () => {
    expect(shape([t("a", mine)])).toEqual([["Your turn", ["a"], 1]]);
    expect(shape([t("a", archived)])).toEqual([["Archived", ["a"], 1]]);
  });

  test("the state of a subthread moves its parent's whole group", () => {
    expect(shape([sub("s", "p", mine), t("p", archived)])).toEqual([
      ["Your turn", ["p", "  s"], 2],
    ]);
  });
});

describe("the groups (#782)", () => {
  test("a subthread is in the group of its parent, and the parent is first", () => {
    expect(shape([sub("s1", "p"), t("other"), sub("s2", "p"), t("p")])).toEqual(
      [
        ["Inactive", ["p", "  s1", "  s2"], 3],
        ["Inactive", ["other"], 1],
      ],
    );
  });

  test("groups keep the server's order by their newest thread", () => {
    // The server sends the newest first: s is newer than a, and a than p.
    expect(shape([sub("s", "p"), t("a"), t("p")]).map((f) => f[1])).toEqual([
      ["p", "  s"],
      ["a"],
    ]);
  });

  test("nested subthreads are under their own parent, at any depth", () => {
    expect(
      shape([
        sub("c2", "c1", { depth: 2 }),
        sub("b", "top"),
        t("top"),
        sub("d", "c2", { depth: 3 }),
        sub("c1", "top"),
      ]),
    ).toEqual([["Inactive", ["top", "  b", "  c1", "    c2", "      d"], 5]]);
  });

  test("a child thread that is not a subthread is in the group too", () => {
    expect(
      shape([t("child", { parentThreadId: "p", depth: 1 }), t("p")]),
    ).toEqual([["Inactive", ["p", "  child"], 2]]);
  });

  test("a subthread whose parent is not in the list is the top of its own group", () => {
    expect(shape([sub("s", "gone"), sub("s2", "s", { depth: 2 })])).toEqual([
      ["Inactive", ["s", "  s2"], 2],
    ]);
  });

  test("a loop of parents loses no thread", () => {
    const got = families([sub("a", "b"), sub("b", "a")]);
    expect(got.flatMap((f) => rows(f.top))).toEqual(["a", "b"]);
  });
});
