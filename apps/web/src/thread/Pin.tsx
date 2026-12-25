import { useEffect, useState } from "react";
import { api, type Thread } from "../api.ts";
import type { Family, FamilyNode } from "../threadGroups.ts";
import { ErrorText, useAction } from "../ui.tsx";

/**
 * Thread pins (#784): a pin is for the reader only, and the sidebar shows
 * the pinned threads in its Pinned section, newest pin first.
 */

/** The path of the reader's pin of a thread. */
export const pinPath = (threadId: string) =>
  `/api/threads/${encodeURIComponent(threadId)}/pin`;

/** The newest pin of a thread in the group, or null if none is pinned. */
function newestPin(node: FamilyNode): string | null {
  let newest = node.thread.pinned ? (node.thread.pinnedAt ?? "") : null;
  for (const child of node.children) {
    const pin = newestPin(child);
    if (pin !== null && (newest === null || pin > newest)) newest = pin;
  }
  return newest;
}

/**
 * The groups (#782) in Pinned, newest pin first (#784). A pinned thread
 * brings its whole group: its top thread and all the subthreads. A deleted
 * thread is never pinned in the list: the server does not list it, and the
 * Deleted section has it.
 */
export function pinnedFamilies(groups: Family[]): Family[] {
  return groups
    .map((family) => ({ family, pin: newestPin(family.top) }))
    .filter((g): g is { family: Family; pin: string } => g.pin !== null)
    .sort((a, b) => b.pin.localeCompare(a.pin))
    .map((g) => g.family);
}

/**
 * The Pin / Unpin control. `pinned` is the state from the thread list. A
 * click shows the new state at once, until the next list has it, and then
 * calls `onChanged`, which loads the list again. `compact` is the icon of a
 * sidebar row; else it is a text button, as on the thread page.
 */
export function PinButton({
  thread,
  pinned,
  onChanged,
  compact = false,
}: {
  thread: Pick<Thread, "id" | "title">;
  pinned: boolean;
  onChanged: () => void;
  compact?: boolean;
}) {
  const action = useAction();
  const [shown, setShown] = useState(pinned);
  useEffect(() => setShown(pinned), [pinned]);
  const label = `${shown ? "Unpin" : "Pin"} ${thread.title}`;
  const toggle = () =>
    action.run(async () => {
      const next = !shown;
      if (next) await api.put(pinPath(thread.id));
      else await api.delete(pinPath(thread.id));
      setShown(next);
      onChanged();
    });
  return (
    <>
      <button
        type="button"
        className={
          compact
            ? `pin-button${shown ? " pinned" : ""}`
            : `small${shown ? " pinned" : ""}`
        }
        aria-label={compact ? label : undefined}
        title={compact ? label : undefined}
        disabled={action.busy}
        onClick={toggle}
      >
        {compact ? <PinIcon /> : shown ? "Unpin" : "Pin"}
      </button>
      {action.error && (
        <div className={compact ? "pin-error" : undefined}>
          <ErrorText error={action.error} />
        </div>
      )}
    </>
  );
}

function PinIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 1h6l-1 5 3 3v1H9v5l-1 1-1-1v-5H3V9l3-3z" />
    </svg>
  );
}
