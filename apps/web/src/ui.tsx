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

/** The models a sender can choose. null is Claude Code's own default. */
const modelLabels: [ModelChoice | null, string][] = [
  [null, "Default"],
  ["opus", "Opus"],
  ["sonnet", "Sonnet"],
  ["haiku", "Haiku"],
];

export function modelLabel(model: ModelChoice | null): string {
  return modelLabels.find(([value]) => value === model)?.[1] ?? model ?? "";
}

/** The model a turn ran with, for the turn header. */
export function turnModelLabel(model: ModelChoice | null): string {
  return model === null ? "Default model" : modelLabel(model);
}

/** A menu of the models. "Default" is Claude Code's own choice. */
export function ModelSelect({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: ModelChoice | null;
  disabled?: boolean;
  onChange: (model: ModelChoice | null) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value ?? ""}
      disabled={disabled}
      onChange={(event) =>
        onChange((event.target.value || null) as ModelChoice | null)
      }
    >
      {modelLabels.map(([model, text]) => (
        <option key={text} value={model ?? ""}>
          {text}
        </option>
      ))}
    </select>
  );
}
