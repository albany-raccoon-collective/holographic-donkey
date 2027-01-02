import {
  type AnthropicCredentialResponse,
  DEFAULT_HARNESS,
  HARNESS_CAPABILITIES,
  type Harness,
  type HarnessCapabilities,
  HarnessSchema,
  type SetThreadHarnessResponse,
  type SwitchCostEstimate,
} from "@holographic-donkey/protocol";
import { useState } from "react";
import { ApiError, api, errorText, type Thread } from "../api.ts";
import { ErrorText, useAction, useLoad } from "../ui.tsx";

/** The name of each harness, in the menu and on the badge (#1068). */
export const HARNESS_NAMES: Record<Harness, string> = {
  "claude-code": "Claude Code",
  opencode: "opencode",
  pi: "pi",
};

/** The text of a harness that the user cannot pick without an API key. */
export const HARNESS_NEEDS_API_KEY_TEXT =
  "Needs an Anthropic API key. Add one in Account.";

/** A known harness, or null for a value from a newer server. */
function knownHarness(harness: string): Harness | null {
  const parsed = HarnessSchema.safeParse(harness);
  return parsed.success ? parsed.data : null;
}

/** The name of a harness. A harness that this page does not know shows as it is. */
export function harnessName(harness: string): string {
  const known = knownHarness(harness);
  return known ? HARNESS_NAMES[known] : harness;
}

/**
 * The capabilities of a harness from `HARNESS_CAPABILITIES`. Null for a
 * harness that the web does not offer, or does not know.
 */
export function harnessCapabilities(
  harness: string,
): HarnessCapabilities | null {
  const known = knownHarness(harness);
  return known ? HARNESS_CAPABILITIES[known] : null;
}

/** The harnesses of the new-thread menu: each one with capabilities. */
export const OFFERED_HARNESSES: Harness[] = HarnessSchema.options.filter(
  (harness) => HARNESS_CAPABILITIES[harness] !== null,
);

/**
 * The `harness` field of `POST /api/threads`. The request has it only for a
 * harness that is not the default.
 */
export function harnessField(harness: Harness): { harness?: Harness } {
  return harness === DEFAULT_HARNESS ? {} : { harness };
}

/**
 * True if the user can pick `harness`. A harness that cannot use a
 * subscription needs an API key. While the credential loads (undefined), the
 * user cannot pick it. The server makes the decision, with
 * `harness-needs-api-key`; this only shows it before the request.
 */
export function harnessAvailable(
  harness: Harness,
  credentialKind: string | null | undefined,
): boolean {
  const capabilities = HARNESS_CAPABILITIES[harness];
  if (!capabilities) return false;
  return capabilities.subscriptionCredential || credentialKind === "api-key";
}

/**
 * The harness choice of a new-thread form: the chosen harness, and the kind
 * of the user's Anthropic credential (null for none, undefined while it
 * loads or if it did not load).
 */
export function useHarnessChoice() {
  const credential = useLoad(
    () => api.get<AnthropicCredentialResponse>("/api/me/anthropic-credential"),
    [],
  );
  const credentialKind =
    credential.data === undefined
      ? undefined
      : (credential.data.credential?.kind ?? null);
  const [harness, setHarness] = useState<Harness>(DEFAULT_HARNESS);
  return { harness, setHarness, credentialKind };
}

/**
 * The harness menu of a new-thread form (#1068). It lists each harness with
 * capabilities. A harness that needs an API key is turned off for a user
 * without one, with a note that says why.
 */
export function HarnessSelect({
  value,
  onChange,
  credentialKind,
  disabled,
  label = "Harness",
}: {
  /** A harness that the menu does not offer, such as `pi`, shows as it is. */
  value: string;
  onChange: (harness: Harness) => void;
  credentialKind: string | null | undefined;
  disabled?: boolean;
  /** The accessible name of the menu. */
  label?: string;
}) {
  const blocked = OFFERED_HARNESSES.filter(
    (harness) => !harnessAvailable(harness, credentialKind),
  );
  return (
    <>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const next = knownHarness(event.target.value);
          if (next) onChange(next);
        }}
      >
        {!(OFFERED_HARNESSES as string[]).includes(value) && (
          <option value={value} disabled>
            {harnessName(value)}
          </option>
        )}
        {OFFERED_HARNESSES.map((harness) => (
          <option
            key={harness}
            value={harness}
            disabled={blocked.includes(harness)}
            title={blocked.includes(harness) ? HARNESS_NEEDS_API_KEY_TEXT : ""}
          >
            {HARNESS_NAMES[harness]}
            {blocked.includes(harness) ? " (needs an API key)" : ""}
          </option>
        ))}
      </select>
      {blocked.length > 0 && credentialKind !== undefined && (
        <span className="muted small" role="note">
          {blocked.map((harness) => HARNESS_NAMES[harness]).join(", ")}:{" "}
          {HARNESS_NEEDS_API_KEY_TEXT}
        </span>
      )}
    </>
  );
}

/**
 * The mark of a thread's harness, on the thread page and in the list. The
 * default harness gets no badge.
 */
export function HarnessBadge({ harness }: { harness: string }) {
  if (harness === DEFAULT_HARNESS) return null;
  const name = harnessName(harness);
  return (
    <span
      className="badge harness"
      title={`Harness: ${name}`}
      data-harness={harness}
    >
      {name}
    </span>
  );
}

/** The text of the cost notice of a harness switch (#1092, #1061 Q4 A). */
export function switchCostText(estimate: SwitchCostEstimate): string {
  return estimate.inputTokens === null
    ? "No estimate is available: this thread has no turn with usage yet. The first turn after the switch is billed to you."
    : `The first turn after the switch reads the transcript again: about ${estimate.inputTokens.toLocaleString("en-US")} input tokens, billed to you.`;
}

/** What a switch loses (#1061). */
export const SWITCH_LOSS_TEXT =
  "The new harness rebuilds the session from the transcript. Earlier thinking is not carried over.";

/** Why the harness menu is off while a turn is queued or running. */
export const SWITCH_BUSY_TEXT =
  "You can change the harness when no turn is queued or running.";

/**
 * The error text of a switch. A 409 of the route, such as `turn-active`,
 * shows the server's text: the shared text of `turn-active` is about an
 * archive.
 */
function serverText(cause: unknown): string {
  return cause instanceof ApiError && cause.status === 409 && cause.message
    ? cause.message
    : errorText(cause);
}

/**
 * The harness control of an existing thread (#1092). It is off while a turn
 * is queued or running (Q4 A). A pick first asks the server for the cost
 * (`dryRun`), and shows it. The harness changes only when the user clicks
 * Switch; Cancel sends nothing. The server makes each decision: a 409, such
 * as `turn-active` or `harness-needs-api-key`, shows its text.
 */
export function HarnessSwitch({
  thread,
  onChanged,
}: {
  thread: Thread;
  onChanged: (thread: Thread) => void;
}) {
  const credential = useLoad(
    () => api.get<AnthropicCredentialResponse>("/api/me/anthropic-credential"),
    [],
  );
  const credentialKind =
    credential.data === undefined
      ? undefined
      : (credential.data.credential?.kind ?? null);
  // The harness that the user picked, and its estimate from the dry run.
  const [pending, setPending] = useState<{
    harness: Harness;
    estimate: SwitchCostEstimate;
  } | null>(null);
  const action = useAction();
  const busy = thread.activeTurnId !== null || thread.turnQueued;
  const path = `/api/threads/${encodeURIComponent(thread.id)}/harness`;
  const ask = (harness: Harness) =>
    action.run(async () => {
      setPending(null);
      if (harness === thread.harness) return;
      const reply = await api.patch<SetThreadHarnessResponse>(path, {
        harness,
        dryRun: true,
      });
      setPending({ harness, estimate: reply.estimate });
    }, serverText);
  const accept = (harness: Harness) =>
    action.run(async () => {
      const reply = await api.patch<SetThreadHarnessResponse>(path, {
        harness,
      });
      setPending(null);
      onChanged(reply.thread);
    }, serverText);
  return (
    <details className="panel harness-panel">
      <summary>Harness: {harnessName(thread.harness)}</summary>
      <div className="row">
        <HarnessSelect
          label="Thread harness"
          value={pending?.harness ?? thread.harness}
          onChange={(harness) => void ask(harness)}
          credentialKind={credentialKind}
          disabled={busy || action.busy}
        />
      </div>
      {busy && (
        <p className="muted small" role="note">
          {SWITCH_BUSY_TEXT}
        </p>
      )}
      {pending && (
        <div
          className="harness-switch-notice"
          role="alertdialog"
          aria-label="Switch harness"
        >
          <p className="notice">
            Switch from {harnessName(thread.harness)} to{" "}
            {HARNESS_NAMES[pending.harness]}? {switchCostText(pending.estimate)}
          </p>
          <p className="muted small">{SWITCH_LOSS_TEXT}</p>
          <div className="row">
            <button
              type="button"
              className="primary small"
              disabled={busy || action.busy}
              onClick={() => void accept(pending.harness)}
            >
              Switch harness
            </button>
            <button
              type="button"
              className="small"
              disabled={action.busy}
              onClick={() => {
                setPending(null);
                action.setError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <ErrorText error={action.error} />
    </details>
  );
}
