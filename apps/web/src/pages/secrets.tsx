import {
  MIN_MASKED_LENGTH,
  maskSkips,
  valueParts,
} from "@holographic-donkey/protocol";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import {
  api,
  type PutSecretRequest,
  type SecretInfo,
  type SecretListResponse,
  type SecretResponse,
} from "../api.ts";
import { ErrorText, Field, formatTime, useAction, useLoad } from "../ui.tsx";

/**
 * Lists the secrets at `path` (`/api/me/secrets` or
 * `/api/projects/:id/secrets`) by name, and adds, replaces, and deletes them.
 * The API never sends a value, and the page drops a value once it is saved.
 * A secret with a name that became reserved after it was stored (#119) has a
 * mark and only a Delete button, because the server refuses a new value.
 * A value that turn events do not mask (#91) gets a warning, but it saves.
 */
export function SecretsEditor({
  path,
  about,
}: {
  path: string;
  about: ReactNode;
}) {
  const list = useLoad(() => api.get<SecretListResponse>(path), [path]);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [multiline, setMultiline] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const valueInput = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const action = useAction();
  const secrets = list.data?.secrets ?? [];
  // A blank line of a value holds nothing, so it gets no warning.
  const unmasked =
    value !== "" &&
    valueParts(value).some(
      (part) => maskSkips(part) && (part === value || part.trim() !== ""),
    );
  const secretPath = (secret: string) =>
    `${path}/${encodeURIComponent(secret)}`;

  const save = (event: FormEvent) => {
    event.preventDefault();
    setSaved(null);
    const target = name.trim();
    action.run(async () => {
      await api.sensitive(() =>
        api.put<SecretResponse>(secretPath(target), {
          value,
        } satisfies PutSecretRequest),
      );
      // The value is never shown again, so drop it from the page too.
      setValue("");
      setName("");
      setSaved(target);
      list.reload();
    });
  };
  // A password field has one line, so a value with newlines cannot stay in it.
  const toggleMultiline = (on: boolean) => {
    setMultiline(on);
    if (!on && value.includes("\n")) setValue("");
  };
  const replace = (secret: string) => {
    setSaved(null);
    setName(secret);
    setValue("");
    valueInput.current?.focus();
  };
  const remove = (secret: string) => {
    setSaved(null);
    action.run(async () => {
      await api.sensitive(() => api.delete(secretPath(secret)));
      list.reload();
    });
  };

  return (
    <>
      <p className="notice">{about}</p>
      <ErrorText error={list.error} />
      {secrets.length > 0 && (
        <ul className="list">
          {secrets.map((secret) => (
            <li key={secret.name}>
              <div>
                <code>{secret.name}</code>
                <div className="muted">
                  updated {formatTime(secret.updatedAt)}
                </div>
                {secret.reserved && (
                  <div className="notice">
                    Not sent to husks: this name is reserved.
                  </div>
                )}
              </div>
              <div className="row">
                {!secret.reserved && (
                  <button
                    type="button"
                    className="small"
                    disabled={action.busy}
                    onClick={() => replace(secret.name)}
                  >
                    Replace
                  </button>
                )}
                <button
                  type="button"
                  className="danger small"
                  disabled={action.busy}
                  onClick={() => remove(secret.name)}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {list.data && secrets.length === 0 && (
        <p className="muted">No secrets yet.</p>
      )}
      <form className="row wrap bottom" onSubmit={save}>
        <Field label="Name">
          <input
            autoComplete="off"
            spellCheck={false}
            placeholder="NPM_TOKEN"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="Value">
          {multiline ? (
            <textarea
              ref={valueInput}
              className="masked"
              rows={5}
              autoComplete="off"
              spellCheck={false}
              required
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          ) : (
            <input
              ref={valueInput}
              type="password"
              autoComplete="off"
              required
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
        </Field>
        <label className="check">
          <input
            type="checkbox"
            checked={multiline}
            onChange={(event) => toggleMultiline(event.target.checked)}
          />
          Multi-line value
        </label>
        <button type="submit" className="primary" disabled={action.busy}>
          Save
        </button>
      </form>
      {unmasked && (
        <p className="notice" role="note">
          This value, or a line of it, is shorter than {MIN_MASKED_LENGTH}{" "}
          characters or is a common word. It saves, but turn events do not hide
          it, so thread members can see it in the timeline.
        </p>
      )}
      <ErrorText error={action.error} />
      {saved && (
        <p className="ok" role="status">
          Saved {saved}. Its value is not shown again.
        </p>
      )}
    </>
  );
}
