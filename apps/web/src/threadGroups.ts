import type { Thread } from "./api.ts";

/** The sidebar sections of the thread list, in the order the sidebar shows them. */
export const SECTIONS = [
  "Your turn",
  "Active",
  "Inactive",
  "Archived",
] as const;
export type Section = (typeof SECTIONS)[number];

/** The state of one thread, as the sidebar showed it before #782. */
export function threadState(t: Thread): Section {
  return t.archivedAt
    ? "Archived"
    : t.activeTurnId || t.turnQueued
      ? "Active"
      : t.yourTurn
        ? "Your turn"
        : "Inactive";
}

/** A thread of a group, with the threads it started under it (#782). */
export type FamilyNode = { thread: Thread; children: FamilyNode[] };

/** A top thread and all its subthreads at any depth, in one section (#782). */
export type Family = { section: Section; top: FamilyNode; size: number };

/**
 * The section of a group (#782): Your turn if one thread is your turn, else
 * Active if one thread is active, else Inactive if one thread is not
 * archived, else Archived.
 */
export function familySection(threads: Thread[]): Section {
  const states = new Set(threads.map(threadState));
  if (states.has("Your turn")) return "Your turn";
  if (states.has("Active")) return "Active";
  if (states.has("Inactive")) return "Inactive";
  return "Archived";
}

/**
 * Puts the threads in groups (#782). A thread whose parent is not in the
 * list is the top of its own group. The groups keep the server's newest-first
 * order by the newest thread of the group, and in a group each thread comes
 * before the threads it started, which keep the server's order.
 */
export function families(threads: Thread[]): Family[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const nodes = new Map<string, FamilyNode>(
    threads.map((t) => [t.id, { thread: t, children: [] }]),
  );
  // The top of each thread's group. A loop of parents cannot come from the
  // server, but if it does, each thread whose walk loops is the top of its own
  // group, so no thread is lost.
  const topOf = (t: Thread): Thread => {
    const seen = new Set<string>();
    let at = t;
    for (;;) {
      seen.add(at.id);
      const parent =
        at.parentThreadId === null ? undefined : byId.get(at.parentThreadId);
      if (!parent) return at;
      if (seen.has(parent.id)) return t;
      at = parent;
    }
  };
  const tops = new Set(threads.map((t) => topOf(t).id));
  for (const t of threads) {
    if (tops.has(t.id) || t.parentThreadId === null) continue;
    nodes.get(t.parentThreadId)?.children.push(nodes.get(t.id) as FamilyNode);
  }
  const members = new Map<string, Thread[]>();
  const order: string[] = [];
  for (const t of threads) {
    const top = topOf(t).id;
    const list = members.get(top);
    if (list) list.push(t);
    else {
      members.set(top, [t]);
      order.push(top);
    }
  }
  return order.map((id) => {
    const list = members.get(id) ?? [];
    return {
      section: familySection(list),
      top: nodes.get(id) as FamilyNode,
      size: list.length,
    };
  });
}
