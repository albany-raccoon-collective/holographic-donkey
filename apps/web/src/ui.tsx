import {
  type DependencyList,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import {
  type Effort,
  errorText,
  type ModelChoice,
  type Project,
  type Thread,
} from "./api.ts";

export type Loaded<T> = {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
};

/** The label of a project with no name and no repo. */
export const NO_REPO_LABEL = "No repo";

/**
 * The label of a project (#1032): its name, else its repo. A project with no
 * repo always has a name, so the last fallback shows only for bad data.
 */
export const projectLabel = (project: Pick<Project, "name" | "repo">) =>
  project.name ?? project.repo ?? NO_REPO_LABEL;

/**
 * The label of a thread's project (#1077): the project's name, else its
 * repo, as `projectLabel` gives it.
 */
export const threadProjectLabel = (
  thread: Pick<Thread, "projectName" | "repo">,
) => projectLabel({ name: thread.projectName, repo: thread.repo });

/** Loads data when `deps` change, and again on `reload()`. */
export function useLoad<T>(
  load: () => Promise<T>,
  deps: DependencyList,
): Loaded<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [version, setVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller lists what `load` uses in `deps`.
  useEffect(() => {
    let live = true;
    setLoading(true);
    load().then(
      (value) => {
        if (!live) return;
        setData(value);
        setError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!live) return;
        setError(errorText(cause));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [...deps, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  return { data, error, loading, reload };
}

/** Runs one user action at a time and keeps its error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async (
      action: () => Promise<void>,
      describe: (cause: unknown) => string = errorText,
    ) => {
      setBusy(true);
      setError(null);
      try {
        await action();
      } catch (cause) {
        setError(describe(cause));
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  return { busy, error, run, setError };
}

export function ErrorText({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return (
    <p className="error" role="alert">
      {error}
    </p>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: `children` is the input, inside the label.
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

export function formatTime(iso: string | null): string {
  if (iso === null) return "never";
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * A time before `now` as a relative text, such as "5 minutes ago". A time in
 * the future, as from a clock that is ahead, shows as "just now".
 */
export function formatAgo(atMs: number, now: number): string {
  const minutes = Math.floor((now - atMs) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return plural(hours, "hour");
  return plural(Math.floor(hours / 24), "day");
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

/** Shows a credential the way the API returns it: the last 4 characters. */
export function maskedCredential(last4: string): string {
  return `•••• ${last4}`;
}

/** The label of each model a sender can choose. */
const modelNames: Record<ModelChoice, string> = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

/**
 * A model's label. null is Claude Code's own default. A model that this page
 * does not know, such as one from a newer server, gets a fallback text.
 */
export function modelLabel(model: ModelChoice | (string & {}) | null): string {
  if (model === null) return "Claude Code default";
  return Object.hasOwn(modelNames, model)
    ? modelNames[model as ModelChoice]
    : "Unknown model";
}

/**
 * The label of "Claude Code default" in a model menu. `observed` is the model
 * ID that the default last ran, such as `claude-sonnet-5-5`; the label shows
 * its alias if it has one, else the ID. null means not known yet.
 */
export function defaultModelLabel(observed: string | null): string {
  if (observed === null) return "Claude Code default";
  const alias = /^claude-(?:.*-)?(opus|sonnet|haiku)(?:-|$)/.exec(
    observed,
  )?.[1];
  const name = alias ? modelNames[alias as ModelChoice] : observed;
  return `Claude Code default (${name})`;
}

/** The label of each effort a sender can choose. */
const effortNames: Record<Effort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** The option for a value that is not known yet, such as a default that did not load. */
const UNKNOWN = "unknown";

/**
 * A menu of `choices` and "Claude Code default", which is Claude Code's own
 * choice (null). While `value` is undefined, the menu shows "Your default", so
 * it never shows "Claude Code default" for a value it does not know.
 */
function DefaultableSelect<T extends string>({
  label,
  value,
  disabled,
  onChange,
  names,
  defaultLabel = "Claude Code default",
  choices = Object.keys(names) as T[],
  showDefault = true,
}: {
  label: string;
  value: T | null | undefined;
  disabled?: boolean;
  onChange: (value: T | null | undefined) => void;
  names: Record<T, string>;
  defaultLabel?: string;
  /** The values that the menu lists, in this order. All of `names` if absent. */
  choices?: T[];
  /** False hides the option of the default (null). */
  showDefault?: boolean;
}) {
  return (
    <select
      aria-label={label}
      value={value === undefined ? UNKNOWN : (value ?? "")}
      disabled={disabled}
      onChange={(event) => {
        const next = event.target.value;
        if (next === UNKNOWN) onChange(undefined);
        else onChange(next === "" ? null : (next as T));
      }}
    >
      {value === undefined && <option value={UNKNOWN}>Your default</option>}
      {showDefault && <option value="">{defaultLabel}</option>}
      {choices.map((choice) => (
        <option key={choice} value={choice}>
          {names[choice]}
        </option>
      ))}
    </select>
  );
}

type SelectProps<T> = {
  label: string;
  value: T | null | undefined;
  disabled?: boolean;
  onChange: (value: T | null | undefined) => void;
};

/**
 * A menu of the models. See `DefaultableSelect`. `observedDefault` names the
 * model of "Claude Code default"; see `defaultModelLabel`.
 */
export function ModelSelect({
  observedDefault,
  ...props
}: SelectProps<ModelChoice> & { observedDefault: string | null }) {
  return (
    <DefaultableSelect
      {...props}
      names={modelNames}
      defaultLabel={defaultModelLabel(observedDefault)}
    />
  );
}

/**
 * A menu of the Claude Code `--effort` levels. See `DefaultableSelect`.
 * `choices` lists only the efforts of a harness (#1068): the menu then has
 * those efforts and "Your default", and no "Claude Code default".
 */
export function EffortSelect({
  choices,
  ...props
}: SelectProps<Effort> & { choices?: Effort[] }) {
  return (
    <DefaultableSelect
      {...props}
      names={effortNames}
      {...(choices ? { choices, showDefault: false } : {})}
    />
  );
}
