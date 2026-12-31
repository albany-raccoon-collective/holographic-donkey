import {
  type AddPortalRequest,
  type AdminUser,
  type AnthropicCredential,
  type AuthResult,
  type BranchBypass,
  type BranchRules,
  type BranchRulesResponse,
  type CreateProjectRequest,
  type CreateProjectResponse,
  type Effort,
  ENV_VALUE_MAX_BYTES,
  type ErrorBody,
  type ErrorCode,
  type FactorAdded,
  type GithubConnectionResponse,
  type GithubConnectRequest,
  type GithubConnectResponse,
  type GithubEventKind,
  type GithubReposResponse,
  type GithubSubscription,
  type GithubSubscriptionFilter,
  type GithubSubscriptionListResponse,
  type HostInfo,
  type HuskSize,
  type HuskView,
  type HuskViewState,
  type InviteInfo,
  MAX_PINS,
  MAX_PORT,
  MAX_PORTALS,
  type McpTokenView,
  MIN_PORT,
  type ModelChoice,
  type Passkey,
  type Portal,
  type PortalListResponse,
  type PortalResponse,
  type ProjectListResponse,
  type ProjectResponse,
  type ProjectView,
  type AutoUpdateInfo as ProtocolAutoUpdateInfo,
  type Session as ProtocolSession,
  type StoreItemView as ProtocolStoreItemView,
  type StoreKeyInfo as ProtocolStoreKeyInfo,
  type StoreListResult as ProtocolStoreListResult,
  type StoreVersion as ProtocolStoreVersion,
  type StreamFrame as ProtocolStreamFrame,
  type Thread as ProtocolThread,
  type TurnSource as ProtocolTurnSource,
  type TurnWaiting as ProtocolTurnWaiting,
  type PutSecretRequest,
  RESERVED_ENV_NAME_PREFIXES,
  RESERVED_ENV_NAMES,
  type GithubRepo as Repo,
  type SecondFactorStatus,
  type SecretListItem,
  type SecretListResponse,
  type SecretResponse,
  type ServicesView,
  type SessionInfo,
  type SessionStage,
  type StoreDeleteResult,
  type TemplateView,
  type ThreadNotice,
  type Turn,
  type TurnUsage,
  type UpdateProjectRequest,
  type User,
} from "@holographic-donkey/protocol";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

// Types and a client for the browser ↔ thread server API spec on #24
// (https://github.com/albany-raccoon-collective/holographic-donkey/issues/24#issuecomment-7574320717).
//
// The client keeps the CSRF token in memory only. It never reads cookies and
// never puts a token in browser storage: the session lives in the server's
// HttpOnly `__Host-hd_session` cookie.

export type Stage = SessionStage;
export type { AuthResult, User };
/** `GET /api/session`. */
export type SessionResponse = ProtocolSession;
/** The auto-update alert of an admin's session (#770). */
export type AutoUpdateAlert = ProtocolSession["autoUpdate"];
/** Who is logged in, and how far login got. */
export type Session = Pick<ProtocolSession, "user" | "stage">;

export type { Effort, HuskSize, ModelChoice };
/** The API's `Project`, with its newest setup template build. */
export type Project = ProjectView;
export type Template = TemplateView;
export type {
  BranchBypass,
  BranchRules,
  BranchRulesResponse,
  CreateProjectRequest,
  CreateProjectResponse,
  ProjectListResponse,
  ProjectResponse,
  UpdateProjectRequest,
};
/**
 * A protocol type as the web reads it from the server: each enum, such as a
 * model or a husk state, also takes any other string, because a newer server
 * can add a value (#38). The UI shows a fallback text for a value it does not
 * know.
 */
export type Open<T> = T extends string
  ? string extends T
    ? T
    : T | (string & {})
  : T extends readonly (infer U)[]
    ? Open<U>[]
    : T extends object
      ? { [K in keyof T]: Open<T[K]> }
      : T;
/** The tokens billed to a turn's sender. */
export type Usage = TurnUsage;
export type { ThreadNotice };
export type HuskState = Open<HuskViewState>;
export type TurnSource = Open<ProtocolTurnSource>;
export type TurnWaiting = Open<ProtocolTurnWaiting>;
export type Husk = Open<HuskView>;
export type Thread = Open<ProtocolThread>;
/** `status` stays strict: the web drops a turn with a status it does not know. */
export type ApiTurn = Open<Omit<Turn, "status">> & { status: Turn["status"] };
export type {
  AddPortalRequest,
  GithubEventKind,
  GithubSubscription,
  GithubSubscriptionFilter,
  GithubSubscriptionListResponse,
  Passkey,
  Portal,
  PortalListResponse,
  PortalResponse,
  SessionInfo,
};
// The portal limits (#78 D7) come from protocol.
export { MAX_PINS, MAX_PORT, MAX_PORTALS, MIN_PORT };
export type SecondFactors = SecondFactorStatus;
/** The response to adding a TOTP app or a passkey. */
export type { FactorAdded };
export type McpToken = McpTokenView;
export type { AnthropicCredential };
/**
 * A personal or project secret in a list. The API never sends its value.
 * `reserved` is true for a name that became reserved after the server stored
 * the secret; the server never sends such a secret to a husk.
 */
export type SecretInfo = SecretListItem;
/**
 * The object store of a project (#773): `GET /api/projects/:id/store` and
 * `GET /api/projects/:id/store/item`. A newer server can add a value kind.
 */
export type StoreVersion = Open<ProtocolStoreVersion>;
export type StoreKeyInfo = Open<ProtocolStoreKeyInfo>;
export type StoreListResult = Open<ProtocolStoreListResult>;
export type StoreItemView = Open<ProtocolStoreItemView>;
export type {
  AdminUser,
  HostInfo,
  InviteInfo,
  PutSecretRequest,
  SecretListResponse,
  SecretResponse,
  StoreDeleteResult,
};
/**
 * The auto-update state that `hd-setup` pushes into hd-control, as
 * `GET /api/admin/auto-update` returns it. Null: the server cannot read it.
 */
export type AutoUpdateInfo = ProtocolAutoUpdateInfo | null;
export type { Repo };
/** `GET /api/github/connection`. */
export type GithubConnection = GithubConnectionResponse;
export type {
  GithubConnectRequest,
  GithubConnectResponse,
  GithubReposResponse,
};
export type PasskeyRequestOptions = PublicKeyCredentialRequestOptionsJSON;
export type PasskeyCreationOptions = PublicKeyCredentialCreationOptionsJSON;

export type { ServicesView };
/** One text frame on the thread stream WebSocket, as the web reads it. */
export type StreamFrame =
  | Exclude<ProtocolStreamFrame, { type: "turn" | "thread" }>
  | { type: "turn"; turn: ApiTurn }
  | { type: "thread"; thread: Thread };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** The spec's error code, or null when the response had no error body. */
    readonly code: string | null,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
}

const CHANGES_DATA = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class Api {
  private csrfToken: string | null = null;
  /** When the session's recent authentication ends, from the server. */
  private reauthUntil: number | null = null;
  private reauthPending: Promise<boolean> | null = null;
  /**
   * Asks the user to authenticate again after a 403 `reauth-required`.
   * Resolves true when they did, so the request is sent once more.
   */
  onReauthRequired: (() => Promise<boolean>) | null = null;
  /** Called on 401 `unauthenticated`, such as when the session expired. */
  onUnauthenticated: (() => void) | null = null;

  constructor(
    private readonly base = "",
    private readonly fetchFn: (
      url: string,
      init: RequestInit,
    ) => Promise<Response> = (url, init) => fetch(url, init),
  ) {}

  /** Forgets the CSRF token and recent authentication, such as after logout. */
  forgetSession() {
    this.csrfToken = null;
    this.reauthUntil = null;
  }

  get<T>(path: string) {
    return this.request<T>("GET", path);
  }
  post<T>(path: string, body: unknown = {}) {
    return this.request<T>("POST", path, body);
  }
  put<T>(path: string, body?: unknown) {
    return this.request<T>("PUT", path, body);
  }
  patch<T>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, body);
  }
  delete<T = void>(path: string) {
    return this.request<T>("DELETE", path);
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (CHANGES_DATA.has(method)) {
      // With no session, the server checks the token against the
      // `__Host-hd_csrf` cookie that `GET /api/auth/csrf` sets.
      if (this.csrfToken === null) await this.get("/api/auth/csrf");
      headers["X-CSRF-Token"] = this.csrfToken ?? "";
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetchFn(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const data: unknown =
      response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      const error = toApiError(response, data);
      if (error.code === "reauth-required" && !retried) {
        if (await this.reauthenticate()) {
          return this.request<T>(method, path, body, true);
        }
      }
      if (error.code === "unauthenticated") this.onUnauthenticated?.();
      throw error;
    }
    // The session, a login step, and an added second factor give a new CSRF
    // token. The session and a reauth give `reauthUntil`.
    const fields: Partial<Pick<ProtocolSession, "csrfToken" | "reauthUntil">> =
      isRecord(data) ? data : {};
    if (typeof fields.csrfToken === "string") {
      this.csrfToken = fields.csrfToken;
    }
    if ("reauthUntil" in fields) {
      this.reauthUntil =
        typeof fields.reauthUntil === "string"
          ? Date.parse(fields.reauthUntil)
          : null;
    }
    return data as T;
  }

  /**
   * Runs a sensitive action, the ones marked (reauth) in the spec. If the
   * session has no recent authentication, it asks for it first. The server
   * still decides: a 403 `reauth-required` asks again and retries once.
   */
  async sensitive<T>(action: () => Promise<T>): Promise<T> {
    const fresh = this.reauthUntil !== null && this.reauthUntil > Date.now();
    if (!fresh && !(await this.reauthenticate())) {
      throw new ApiError(403, "reauth-required", "Reauthentication cancelled.");
    }
    return action();
  }

  /** Shares one prompt between requests that need it at the same time. */
  private reauthenticate(): Promise<boolean> {
    if (!this.onReauthRequired) return Promise.resolve(false);
    this.reauthPending ??= this.onReauthRequired().finally(() => {
      this.reauthPending = null;
    });
    return this.reauthPending;
  }
}

function toApiError(response: Response, data: unknown): ApiError {
  // A proxy, or a newer server, can send another body, so each field is
  // checked.
  const error: Partial<Record<keyof ErrorBody["error"], unknown>> =
    isRecord(data) && isRecord(data.error) ? data.error : {};
  const header = Number(response.headers.get("Retry-After"));
  const retryAfter =
    typeof error.retryAfterSeconds === "number"
      ? error.retryAfterSeconds
      : Number.isFinite(header) && header > 0
        ? header
        : null;
  return new ApiError(
    response.status,
    typeof error.code === "string" ? error.code : null,
    typeof error.message === "string"
      ? error.message
      : `The server answered ${response.status} ${response.statusText}.`,
    retryAfter,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The client the web UI uses: same origin, the browser's own fetch. */
export const api = new Api();

/** "a, b, or c" */
const orList = (items: readonly string[]) =>
  new Intl.ListFormat("en-US", { type: "disjunction" }).format(items);

const errorTexts: Partial<Record<ErrorCode, string>> = {
  "invalid-credentials": "The username, password, or code is not correct.",
  "username-taken": "That username is taken.",
  "invite-invalid":
    "This invite link does not work. It was used, it expired, or an admin deleted it.",
  "github-not-connected": "Connect GitHub first.",
  "repo-not-reachable": "The GitHub App cannot reach this repository.",
  "project-has-no-repo":
    "This project has no GitHub repository, so this action is not available.",
  "anthropic-credential-missing":
    "Add your Anthropic credential in Account settings before you send a message.",
  "last-second-factor":
    "You cannot remove your last second factor. Add another one first.",
  "invalid-name":
    "A name starts with a letter or _, and has only letters, digits, and _ (128 characters or fewer).",
  "reserved-name": `That name is reserved. Do not use ${orList(RESERVED_ENV_NAMES)}, or a name that starts with ${orList(RESERVED_ENV_NAME_PREFIXES)}.`,
  "invalid-value": `A value must have 1 to ${ENV_VALUE_MAX_BYTES.toLocaleString("en-US")} bytes and no NUL character.`,
  "too-many-secrets": "This scope has 100 secrets. Delete one first.",
  "turn-ended": "This turn already ended.",
  "sender-at-cap":
    "The sender of this message has the maximum number of running turns, so it cannot start now.",
  "turn-active":
    "A turn is queued or running. Wait for it to end, or cancel it, then archive the thread.",
  "not-blocked":
    "This thread has no failed restore now, so there is nothing to start fresh from.",
  "backup-delete-failed":
    "The host did not delete the saved work, so nothing changed. The host can be offline. Try again later.",
  "invalid-port": `A port is a whole number from ${MIN_PORT} to ${MAX_PORT}.`,
  "portal-limit": `This thread has ${MAX_PORTALS} portals, the maximum. Delete one first.`,
  "pin-limit": `You have ${MAX_PINS} pinned threads, the maximum. Unpin one first.`,
  "project-has-threads": "Delete the threads of this project first.",
  "thread-has-subthreads":
    "Subthreads share the husk of this thread. Delete the subthreads first, then delete this thread.",
  "reauth-required": "You must confirm your identity to do this.",
  "user-not-found": "No user has that username.",
  "not-found": "It does not exist, or you do not have access to it.",
  forbidden: "You do not have access to this.",
  "second-factor-required": "Verify your second factor first.",
  unauthenticated: "Your session ended. Log in again.",
};

/**
 * A message for a failed authenticator code. The server rejects a code the
 * account already used in its time window with the same error as a wrong one.
 */
export function totpErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "invalid-credentials") {
    return "That code is not correct, or it was used already. Each code works one time: wait for the next code in your authenticator app, then try again.";
  }
  return errorText(error);
}

/**
 * A message for a failed passkey registration. The server refuses a passkey
 * with `invalid-credentials`, the same code as a wrong password.
 */
export function passkeyErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "invalid-credentials") {
    return "The passkey was not accepted. Try again, or use another passkey.";
  }
  return errorText(error);
}

/** Whether `errorTexts` has a text for a code from the server. */
function hasErrorText(code: string | null): code is ErrorCode {
  return code !== null && Object.hasOwn(errorTexts, code);
}

/** A message for the user about a failed request. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "rate-limited") {
      return error.retryAfterSeconds === null
        ? "Too many attempts. Wait, then try again."
        : `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
    }
    return (
      (hasErrorText(error.code) && errorTexts[error.code]) || error.message
    );
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
