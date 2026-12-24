import {
  type AnthropicCredentialResponse,
  type ChangePasswordRequest,
  type CreateMcpTokenRequest,
  type CreateMcpTokenResponse,
  type DefaultEffortResponse,
  type DefaultModelResponse,
  MCP_TOKEN_DEFAULT_EXPIRY_DAYS,
  MCP_TOKEN_EXPIRY_DAYS,
  type McpTokenListResponse,
  type PutAnthropicCredentialRequest,
  type PutDefaultEffortRequest,
  type PutDefaultModelRequest,
  type PutDefaultModelResponse,
  type SessionListResponse,
  type UsageResponse,
  type UsageThreadState,
} from "@holographic-donkey/protocol";
import { type FormEvent, useState } from "react";
import {
  type AnthropicCredential,
  api,
  type Effort,
  type McpToken,
  type ModelChoice,
  type Usage,
} from "../api.ts";
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  passwordLengthProblem,
} from "../limits.ts";
import { Link } from "../router.tsx";
import {
  EffortSelect,
  ErrorText,
  Field,
  formatTime,
  formatTokens,
  ModelSelect,
  maskedCredential,
  useAction,
  useLoad,
} from "../ui.tsx";
import { SecretsEditor } from "./secrets.tsx";

/**
 * Settings › Account: Anthropic credential, default model and effort, personal
 * secrets, usage, sessions, and password.
 */
export function AccountPage({ onLoggedOut }: { onLoggedOut: () => void }) {
  return (
    <>
      <h1>Account</h1>
      <CredentialPanel />
      <DefaultModelPanel />
      <DefaultEffortPanel />
      <section className="panel">
        <h2>Secrets</h2>
        <SecretsEditor
          path="/api/me/secrets"
          about={
            <>
              Values go to <code>~/.env</code> in the husks of threads you
              create. Anyone you share a thread with can read them in its
              terminal. Changes reach a husk the next time it starts or wakes.
            </>
          }
        />
      </section>
      <UsagePanel />
      <SessionsPanel onLoggedOut={onLoggedOut} />
      <McpTokensPanel />
      <PasswordPanel />
    </>
  );
}

function CredentialPanel() {
  const current = useLoad(
    () => api.get<AnthropicCredentialResponse>("/api/me/anthropic-credential"),
    [],
  );
  const [kind, setKind] = useState<AnthropicCredential["kind"]>("api-key");
  const [value, setValue] = useState("");
  const action = useAction();
  const credential = current.data?.credential ?? null;

  const save = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      await api.sensitive(() =>
        api.put<AnthropicCredentialResponse>("/api/me/anthropic-credential", {
          kind,
          value: value.trim(),
        } satisfies PutAnthropicCredentialRequest),
      );
      // The value is never shown again, so drop it from the page too.
      setValue("");
      current.reload();
    });
  };
  return (
    <section className="panel">
      <h2>Anthropic credential</h2>
      <p className="muted">
        Turns you send run with this credential and are billed to it. It is
        stored encrypted and never shown again; only its last 4 characters are.
      </p>
      <ErrorText error={current.error} />
      {credential ? (
        <div className="row">
          <span>
            {credential.kind === "api-key" ? "API key" : "Subscription token"}{" "}
            <code>{maskedCredential(credential.last4)}</code>
          </span>
          <span className="muted">
            updated {formatTime(credential.updatedAt)}
          </span>
          <button
            type="button"
            className="danger"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                await api.sensitive(() =>
                  api.delete("/api/me/anthropic-credential"),
                );
                current.reload();
              })
            }
          >
            Remove
          </button>
        </div>
      ) : (
        current.data && <p className="notice">No credential yet.</p>
      )}
      <form className="row wrap" onSubmit={save}>
        <select
          aria-label="Credential kind"
          value={kind}
          onChange={(event) =>
            setKind(event.target.value as AnthropicCredential["kind"])
          }
        >
          <option value="api-key">API key</option>
          <option value="subscription">Subscription token</option>
        </select>
        <input
          className="grow"
          type="password"
          autoComplete="off"
          aria-label="Credential value"
          placeholder={credential ? "Replace with a new value" : "sk-ant-…"}
          required
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <button type="submit" className="primary" disabled={action.busy}>
          Save
        </button>
      </form>
      <ErrorText error={action.error} />
    </section>
  );
}

function DefaultModelPanel() {
  const current = useLoad(
    () => api.get<DefaultModelResponse>("/api/me/default-model"),
    [],
  );
  const action = useAction();
  const change = (defaultModel: ModelChoice | null) =>
    action.run(async () => {
      await api.put<PutDefaultModelResponse>("/api/me/default-model", {
        defaultModel,
      } satisfies PutDefaultModelRequest);
      current.reload();
    });
  return (
    <section className="panel">
      <h2>Default model</h2>
      <p className="muted">
        The model menu next to the message box starts at this model. Claude Code
        default is Claude Code's own choice. Turns already queued keep their
        model.
      </p>
      <ErrorText error={current.error ?? action.error} />
      {current.data && (
        <ModelSelect
          label="Default model"
          value={current.data.defaultModel}
          observedDefault={current.data.observedDefaultModel ?? null}
          disabled={action.busy}
          onChange={(model) => model !== undefined && change(model)}
        />
      )}
    </section>
  );
}

function DefaultEffortPanel() {
  const current = useLoad(
    () => api.get<DefaultEffortResponse>("/api/me/default-effort"),
    [],
  );
  const action = useAction();
  const change = (defaultEffort: Effort | null) =>
    action.run(async () => {
      await api.put<DefaultEffortResponse>("/api/me/default-effort", {
        defaultEffort,
      } satisfies PutDefaultEffortRequest);
      current.reload();
    });
  return (
    <section className="panel">
      <h2>Default effort</h2>
      <p className="muted">
        The effort menu next to the message box starts at this effort. A higher
        effort thinks longer and uses more tokens. Claude Code default is Claude
        Code's own choice. Turns already queued keep their effort.
      </p>
      <ErrorText error={current.error ?? action.error} />
      {current.data && (
        <EffortSelect
          label="Default effort"
          value={current.data.defaultEffort}
          disabled={action.busy}
          onChange={(effort) => effort !== undefined && change(effort)}
        />
      )}
    </section>
  );
}

function totalTokens(usage: Usage) {
  return (
    usage.inputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens
  );
}

/** The mark of a usage row's thread (#717). An open thread has none. */
const usageStateLabels: Partial<Record<UsageThreadState, string>> = {
  archived: "Archived",
  deleted: "Deleted",
  left: "Left",
};

function UsagePanel() {
  const usage = useLoad(() => api.get<UsageResponse>("/api/me/usage"), []);
  if (usage.error) return <ErrorText error={usage.error} />;
  if (!usage.data) return null;
  const mine = usage.data;
  return (
    <section className="panel">
      <h2>Your usage</h2>
      <p className="muted">Tokens of the turns you sent, billed to you.</p>
      <table>
        <thead>
          <tr>
            <th>Thread</th>
            <th className="num">Input</th>
            <th className="num">Output</th>
          </tr>
        </thead>
        <tbody>
          {mine.byThread.map((row) => (
            <tr key={row.threadId}>
              <td>
                {/* A thread that the user left gets 404, so it has no link. The title is text. */}
                {row.state === "left" ? (
                  row.title
                ) : (
                  <Link to={`/threads/${encodeURIComponent(row.threadId)}`}>
                    {row.title}
                  </Link>
                )}
                {usageStateLabels[row.state] && (
                  <span className={`badge usage-${row.state}`}>
                    {usageStateLabels[row.state]}
                  </span>
                )}
              </td>
              <td className="num">{formatTokens(totalTokens(row.usage))}</td>
              <td className="num">{formatTokens(row.usage.outputTokens)}</td>
            </tr>
          ))}
          <tr className="total">
            <td>Total</td>
            <td className="num">{formatTokens(totalTokens(mine.total))}</td>
            <td className="num">{formatTokens(mine.total.outputTokens)}</td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function SessionsPanel({ onLoggedOut }: { onLoggedOut: () => void }) {
  const list = useLoad(
    () => api.get<SessionListResponse>("/api/me/sessions"),
    [],
  );
  const action = useAction();
  return (
    <section className="panel">
      <h2>Sessions</h2>
      <p className="muted">
        Each browser where you are logged in. Revoke any you do not know.
      </p>
      <ErrorText error={list.error ?? action.error} />
      <ul className="list">
        {list.data?.sessions.map((session) => (
          <li key={session.id}>
            <div>
              <strong>{describeAgent(session.userAgent)}</strong>
              {session.current && <span className="badge">This browser</span>}
              <div className="muted">
                {session.ip} · logged in {formatTime(session.createdAt)} · last
                used {formatTime(session.lastUsedAt)} · expires{" "}
                {formatTime(session.expiresAt)}
              </div>
            </div>
            <button
              type="button"
              className="danger"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  await api.delete(
                    `/api/me/sessions/${encodeURIComponent(session.id)}`,
                  );
                  if (session.current) onLoggedOut();
                  else list.reload();
                })
              }
            >
              {session.current ? "Log out" : "Revoke"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const MCP_SCOPES: Record<McpToken["scope"], string> = {
  read: "Read threads",
  send: "Read threads, start threads, send messages, and cancel turns",
};

/**
 * Personal MCP tokens (#510). The server returns a token's value only in the
 * create response, so the value lives only in this panel's state.
 */
/** The lifetimes that the server takes for a new token. */
type ExpiryDays = (typeof MCP_TOKEN_EXPIRY_DAYS)[number];

function McpTokensPanel() {
  const list = useLoad(
    () => api.get<McpTokenListResponse>("/api/me/mcp-tokens"),
    [],
  );
  const [form, setForm] = useState({
    name: "",
    scope: "read" as McpToken["scope"],
    expiresInDays: MCP_TOKEN_DEFAULT_EXPIRY_DAYS as ExpiryDays,
  });
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState<"value" | "read" | "command" | null>(
    null,
  );
  const action = useAction();

  const create = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const { value } = await api.sensitive(() =>
        api.post<CreateMcpTokenResponse>("/api/me/mcp-tokens", {
          ...form,
          name: form.name.trim(),
        } satisfies CreateMcpTokenRequest),
      );
      setCreated(value);
      setCopied(null);
      setForm({ ...form, name: "" });
      list.reload();
    });
  };
  const copy = (text: string, which: "value" | "read" | "command") =>
    navigator.clipboard.writeText(text).then(() => setCopied(which));
  // The token never goes into a command, so it stays out of the shell history.
  const readCommand = "read -rs HD_MCP_TOKEN";
  const command = `claude mcp add --transport http hd ${window.location.origin}/mcp --header "Authorization: Bearer $HD_MCP_TOKEN"`;

  return (
    <section className="panel">
      <h2>MCP tokens</h2>
      <p className="muted">
        A token lets an MCP client, such as Claude Code, use this server as you.
        Revoke any token you do not use.
      </p>
      <ErrorText error={list.error ?? action.error} />
      {created && (
        <div className="invite-new">
          <p>
            <strong>Copy this token now.</strong> The page cannot show it again.
          </p>
          <div className="row">
            <input
              className="grow mono"
              readOnly
              aria-label="New token"
              value={created}
              onFocus={(event) => event.target.select()}
            />
            <button type="button" onClick={() => copy(created, "value")}>
              {copied === "value" ? "Copied" : "Copy"}
            </button>
          </div>
          <p>To add it to Claude Code, run these two steps in your shell.</p>
          <p>
            1. Run this command, then paste the token at the hidden prompt and
            press Enter:
          </p>
          <pre>{readCommand}</pre>
          <div className="row">
            <button type="button" onClick={() => copy(readCommand, "read")}>
              {copied === "read" ? "Copied" : "Copy read command"}
            </button>
          </div>
          <p>2. Run this command:</p>
          <pre>{command}</pre>
          <div className="row">
            <button type="button" onClick={() => copy(command, "command")}>
              {copied === "command" ? "Copied" : "Copy command"}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => setCreated(null)}
            >
              Done
            </button>
          </div>
        </div>
      )}
      {list.data?.tokens.length === 0 && (
        <p className="notice">No MCP tokens yet.</p>
      )}
      <ul className="list">
        {list.data?.tokens.map((token) => (
          <li key={token.id}>
            <div>
              <strong>{token.name}</strong>
              {token.expired && <span className="badge">Expired</span>}
              <div className="muted">
                {MCP_SCOPES[token.scope]} · created{" "}
                {formatTime(token.createdAt)} ·{" "}
                {token.expired ? "expired" : "expires"}{" "}
                {formatTime(token.expiresAt)} · last used{" "}
                {formatTime(token.lastUsedAt)}
              </div>
            </div>
            {!token.expired && (
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={() => {
                  if (
                    !confirm(
                      `Revoke the token "${token.name}"? Clients that use it stop working.`,
                    )
                  ) {
                    return;
                  }
                  action.run(async () => {
                    await api.sensitive(() =>
                      api.delete(
                        `/api/me/mcp-tokens/${encodeURIComponent(token.id)}`,
                      ),
                    );
                    list.reload();
                  });
                }}
              >
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
      <form className="stack narrow" onSubmit={create}>
        <h3>New token</h3>
        <Field label="Name" hint="Such as Work laptop.">
          <input
            required
            maxLength={64}
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
          />
        </Field>
        <Field label="Scope">
          <select
            value={form.scope}
            onChange={(event) =>
              setForm({
                ...form,
                scope: event.target.value as McpToken["scope"],
              })
            }
          >
            <option value="read">{MCP_SCOPES.read}</option>
            <option value="send">{MCP_SCOPES.send}</option>
          </select>
        </Field>
        <Field label="Expires after">
          <select
            value={form.expiresInDays}
            onChange={(event) =>
              setForm({
                ...form,
                expiresInDays: Number(event.target.value) as ExpiryDays,
              })
            }
          >
            {MCP_TOKEN_EXPIRY_DAYS.map((days) => (
              <option key={days} value={days}>
                {days} days
              </option>
            ))}
          </select>
        </Field>
        <button type="submit" className="primary" disabled={action.busy}>
          Create token
        </button>
      </form>
    </section>
  );
}

/** A short name for a User-Agent, such as "Chrome on macOS". */
function describeAgent(agent: string): string {
  const browser =
    [
      ["Edg/", "Edge"],
      ["Firefox/", "Firefox"],
      ["Chrome/", "Chrome"],
      ["Safari/", "Safari"],
    ].find(([token]) => token && agent.includes(token))?.[1] ?? "Browser";
  const os =
    [
      ["Mac OS X", "macOS"],
      ["iPhone", "iOS"],
      ["Android", "Android"],
      ["Windows", "Windows"],
      ["Linux", "Linux"],
    ].find(([token]) => token && agent.includes(token))?.[1] ?? "";
  return os ? `${browser} on ${os}` : browser;
}

function PasswordPanel() {
  const [form, setForm] = useState({ current: "", next: "", confirm: "" });
  const [done, setDone] = useState(false);
  const action = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setDone(false);
    if (form.next !== form.confirm) {
      action.setError("The two new passwords are different.");
      return;
    }
    const lengthProblem = passwordLengthProblem(form.next);
    if (lengthProblem) {
      action.setError(lengthProblem);
      return;
    }
    action.run(async () => {
      await api.put("/api/me/password", {
        currentPassword: form.current,
        newPassword: form.next,
      } satisfies ChangePasswordRequest);
      setForm({ current: "", next: "", confirm: "" });
      setDone(true);
    });
  };
  return (
    <section className="panel">
      <h2>Password</h2>
      <form className="stack narrow" onSubmit={submit}>
        <Field label="Current password">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={form.current}
            onChange={(event) =>
              setForm({ ...form, current: event.target.value })
            }
          />
        </Field>
        <Field
          label="New password"
          hint={`${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`}
        >
          <input
            type="password"
            autoComplete="new-password"
            required
            value={form.next}
            onChange={(event) => setForm({ ...form, next: event.target.value })}
          />
        </Field>
        <Field label="New password again">
          <input
            type="password"
            autoComplete="new-password"
            required
            value={form.confirm}
            onChange={(event) =>
              setForm({ ...form, confirm: event.target.value })
            }
          />
        </Field>
        <ErrorText error={action.error} />
        {done && (
          <p className="ok" role="status">
            Password changed. Your other sessions are logged out.
          </p>
        )}
        <button type="submit" className="primary" disabled={action.busy}>
          Change password
        </button>
      </form>
    </section>
  );
}
