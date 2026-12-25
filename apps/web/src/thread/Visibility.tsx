import { ThreadVisibilitySchema } from "@holographic-donkey/protocol";
import { useState } from "react";
import { api, type Thread } from "../api.ts";
import { ErrorText, useAction } from "../ui.tsx";

/**
 * Thread visibility (#718): the levels, their warnings, the mark on a public
 * thread, and the control of the creator.
 */

/** The levels in the order of the menu, from the protocol. */
export const VISIBILITY_LEVELS = ThreadVisibilitySchema.options;
export type VisibilityLevel = (typeof VISIBILITY_LEVELS)[number];

export const VISIBILITY_LABELS: Record<VisibilityLevel, string> = {
  private: "Private",
  "public-read": "Public (read)",
  "public-read-write": "Public (read and write)",
};

/** The warning for both public levels. */
export const PUBLIC_READ_WARNING =
  "All users of this HD can read this thread's history, including tool output.";
/** The added warning for `public-read-write` (#745). */
export const PUBLIC_WRITE_WARNING =
  "All users can send to this thread and use its husk, which holds your secrets and the project's secrets. Their turns act on GitHub as themselves.";

const isLevel = (value: string): value is VisibilityLevel =>
  (VISIBILITY_LEVELS as readonly string[]).includes(value);

/**
 * True when each user can read the thread. A level that this page does not
 * know, such as one from a newer server, counts as public, so the page never
 * hides a mark that it should show.
 */
export const isPublic = (visibility: string) => visibility !== "private";

/**
 * True when the reader can write to the thread: a member, or any user of a
 * `public-read-write` thread. A level that this page does not know is
 * read-only for a user who is not a member.
 */
export const canWrite = (thread: Pick<Thread, "member" | "visibility">) =>
  thread.member || thread.visibility === "public-read-write";

/** The mark on a public thread, in the sidebar and on the thread page. */
export function PublicBadge({ visibility }: { visibility: string }) {
  if (!isPublic(visibility)) return null;
  const label = isLevel(visibility)
    ? VISIBILITY_LABELS[visibility]
    : "Public (level unknown)";
  return (
    <span className="badge public" title={label} data-visibility={visibility}>
      {visibility === "public-read-write" ? "Public (write)" : "Public"}
    </span>
  );
}

/** The warnings for a level: none for `private`. */
export function VisibilityWarnings({ visibility }: { visibility: string }) {
  if (!isPublic(visibility)) return null;
  return (
    <div className="visibility-warning" role="note">
      <p className="notice">{PUBLIC_READ_WARNING}</p>
      {visibility === "public-read-write" && (
        <p className="notice">{PUBLIC_WRITE_WARNING}</p>
      )}
    </div>
  );
}

/**
 * A menu of the levels, the warnings of the chosen level, and Save. The save
 * needs recent authentication, so it can show the reauth prompt. Used for a
 * thread and for the install default on the Admin page.
 */
export function VisibilityForm({
  current,
  label,
  onSave,
  disabled = false,
}: {
  current: string;
  /** The accessible name of the menu. */
  label: string;
  onSave: (level: VisibilityLevel) => Promise<void>;
  disabled?: boolean;
}) {
  const [chosen, setChosen] = useState<VisibilityLevel | null>(null);
  const action = useAction();
  // A level that this page does not know shows as no choice until the user
  // picks one.
  const value = chosen ?? (isLevel(current) ? current : "");
  const changed = chosen !== null && chosen !== current;
  return (
    <form
      className="visibility-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!chosen || !changed) return;
        void action.run(async () => {
          await api.sensitive(() => onSave(chosen));
          setChosen(null);
        });
      }}
    >
      <div className="row">
        <select
          aria-label={label}
          value={value}
          disabled={disabled || action.busy}
          onChange={(event) => {
            const next = event.target.value;
            if (isLevel(next)) setChosen(next);
          }}
        >
          {!isLevel(current) && chosen === null && (
            <option value="">Unknown level</option>
          )}
          {VISIBILITY_LEVELS.map((level) => (
            <option key={level} value={level}>
              {VISIBILITY_LABELS[level]}
            </option>
          ))}
        </select>
        <button type="submit" disabled={disabled || action.busy || !changed}>
          Save
        </button>
      </div>
      <VisibilityWarnings visibility={value || current} />
      <ErrorText error={action.error} />
    </form>
  );
}

/**
 * The thread's visibility. The creator changes it with `PATCH
 * /api/threads/:id/visibility`. Each other reader sees the level only. A
 * subthread takes the level of the thread that owns its husk.
 */
export function VisibilityPanel({
  thread,
  isCreator,
  readOnly,
  onChanged,
}: {
  thread: Thread;
  isCreator: boolean;
  /** A deleted thread (#717): its visibility cannot change. */
  readOnly: boolean;
  onChanged: (thread: Thread) => void;
}) {
  const subthread = thread.huskThreadId !== null;
  const label = isLevel(thread.visibility)
    ? VISIBILITY_LABELS[thread.visibility]
    : "Unknown level";
  return (
    <details className="panel visibility">
      <summary>
        Visibility: {label}
        <PublicBadge visibility={thread.visibility} />
      </summary>
      {isCreator && !readOnly && !subthread ? (
        <VisibilityForm
          current={thread.visibility}
          label="Thread visibility"
          onSave={async (visibility) => {
            const reply = await api.patch<{ thread: Thread }>(
              `/api/threads/${encodeURIComponent(thread.id)}/visibility`,
              { visibility },
            );
            onChanged(reply.thread);
          }}
        />
      ) : (
        <>
          <p className="muted small">
            {subthread
              ? "A subthread takes the visibility of the thread that owns its husk."
              : "Only the creator of this thread can change its visibility."}
          </p>
          <VisibilityWarnings visibility={thread.visibility} />
        </>
      )}
    </details>
  );
}
