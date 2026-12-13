import { ModelChoiceSchema } from "@holographic-donkey/protocol";
import {
  type DependencyList,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import { errorText, type ModelChoice } from "./api.ts";

export type Loaded<T> = {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
};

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

/** A model's label. null is Claude Code's own default. */
export function modelLabel(model: ModelChoice | null): string {
  return model === null ? "Claude Code default" : modelNames[model];
}

/** The option for a value that is not known yet, such as a default that did not load. */
const UNKNOWN = "unknown";

/**
 * A menu of the models. "Claude Code default" is Claude Code's own choice. While `value`
 * is undefined, the menu shows "Your default", so it never shows "Claude Code
 * default" for a model it does not know.
 */
export function ModelSelect({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: ModelChoice | null | undefined;
  disabled?: boolean;
  onChange: (model: ModelChoice | null | undefined) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value === undefined ? UNKNOWN : (value ?? "")}
      disabled={disabled}
      onChange={(event) => {
        const next = event.target.value;
        if (next === UNKNOWN) onChange(undefined);
        else onChange(next === "" ? null : ModelChoiceSchema.parse(next));
      }}
    >
      {value === undefined && <option value={UNKNOWN}>Your default</option>}
      <option value="">{modelLabel(null)}</option>
      {ModelChoiceSchema.options.map((model) => (
        <option key={model} value={model}>
          {modelNames[model]}
        </option>
      ))}
    </select>
  );
}
