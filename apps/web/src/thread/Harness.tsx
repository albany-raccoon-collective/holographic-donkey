import {
  type AnthropicCredentialResponse,
  DEFAULT_HARNESS,
  HARNESS_CAPABILITIES,
  type Harness,
  type HarnessCapabilities,
  HarnessSchema,
} from "@holographic-donkey/protocol";
import { useState } from "react";
import { api } from "../api.ts";
import { useLoad } from "../ui.tsx";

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
}: {
  value: Harness;
  onChange: (harness: Harness) => void;
  credentialKind: string | null | undefined;
  disabled?: boolean;
}) {
  const blocked = OFFERED_HARNESSES.filter(
    (harness) => !harnessAvailable(harness, credentialKind),
  );
  return (
    <>
      <select
        aria-label="Harness"
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const next = knownHarness(event.target.value);
          if (next) onChange(next);
        }}
      >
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
