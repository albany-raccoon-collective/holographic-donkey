import { useEffect, useState } from "react";
import { api, type Thread } from "../api.ts";
import { ErrorText, useAction } from "../ui.tsx";

/**
 * Thread pins (#784): a pin is for the reader only, and the sidebar shows
 * the pinned threads in its Pinned section, newest pin first.
 */

/** The path of the reader's pin of a thread. */
export const pinPath = (threadId: string) =>
  `/api/threads/${encodeURIComponent(threadId)}/pin`;

/**
 * The pinned threads, newest pin first. A deleted thread is never pinned in
 * the list: the server does not list it, and the Deleted section has it.
 */
export function pinnedThreads(threads: Thread[]): Thread[] {
  return threads
    .filter((t) => t.pinned && !t.deletedAt)
    .sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""));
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
