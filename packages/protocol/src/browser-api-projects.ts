import { z } from "zod";
import {
  GithubIdentityKindSchema,
  HuskSizeSchema,
  IdSchema,
  RepoSchema,
  TimestampSchema,
} from "./projects.ts";

// The browser ↔ control plane API, stage 2 (#626): projects, setup
// templates, GitHub, portals, GitHub subscriptions, and secrets.
// `apps/server/API.md` describes each shape. As in stage 1 (`browser-api.ts`),
// the response schemas are strict, the server checks its responses against
// the types at compile time only, and its tests parse them with these
// schemas. The request schemas are `z.object`, not strict: the server drops a
// field that it does not know.

// Projects and setup templates.

/** The state of a project's newest setup template build. */
export const TemplateStateSchema = z.enum(["building", "ready", "failed"]);
export type TemplateState = z.infer<typeof TemplateStateSchema>;

/** The API's `Project.template`: the project's newest build on any host. */
export const TemplateViewSchema = z.strictObject({
  state: TemplateStateSchema,
  /** The base branch commit of the build. */
  commit: z.string().nullable(),
  builtAt: TimestampSchema.nullable(),
  /** Why the build failed. */
  reason: z.string().nullable(),
});
export type TemplateView = z.infer<typeof TemplateViewSchema>;

/**
 * The API's `Project`. It is not the host job's `Project` in `projects.ts`,
 * which has no owner, creation time, or template.
 */
export const ProjectViewSchema = z.strictObject({
  id: IdSchema,
  /**
   * The name that the creator gave (#1032), or null. The web UI, the sidebar,
   * and `list_projects` show it where they show the repo, and show the repo
   * when it is null.
   */
  name: z.string().nullable(),
  /** The GitHub repo as `owner/name`, or null for a project with no repo (#1032). */
  repo: z.string().nullable(),
  /** The base branch, or null for a project with no repo (#1032). */
  baseBranch: z.string().nullable(),
  huskSize: HuskSizeSchema,
  githubIdentity: GithubIdentityKindSchema,
  /** The template installs Incus, so husks can launch VMs (#422). */
  nestedIncus: z.boolean(),
  ownerUserId: IdSchema,
  createdAt: TimestampSchema,
  /** The project's newest setup template build. Null until the first build starts. */
  template: TemplateViewSchema.nullable(),
});
export type ProjectView = z.infer<typeof ProjectViewSchema>;

/** `ruleset`: a ruleset with a bypass list. `classic`: classic protection that does not apply to admins. */
export const BranchBypassSchema = z.enum(["ruleset", "classic"]);
export type BranchBypass = z.infer<typeof BranchBypassSchema>;

/**
 * Whether GitHub blocks force-push and deletion on a project's base branch
 * for everyone (#43, #295). `unknown`: the server could not read the
 * branch's rules. Neither means unprotected.
 */
export const BranchRulesSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("read"),
    forcePushBlocked: z.boolean(),
    deletionBlocked: z.boolean(),
    /** The rules that block force-push but that some actors can bypass. */
    forcePushBypass: z.array(BranchBypassSchema),
    deletionBypass: z.array(BranchBypassSchema),
    /**
     * False if the server could not read classic protection or a ruleset's
     * bypass list, so the result is from the rulesets only.
     */
    fullCheck: z.boolean(),
  }),
  z.strictObject({ status: z.literal("unknown") }),
]);
export type BranchRules = z.infer<typeof BranchRulesSchema>;

/** `GET /api/projects`, oldest first. */
export const ProjectListResponseSchema = z.strictObject({
  projects: z.array(ProjectViewSchema),
});
export type ProjectListResponse = z.infer<typeof ProjectListResponseSchema>;

/** `GET`, `PATCH`, and `POST .../rebuild` of `/api/projects/:id`. */
export const ProjectResponseSchema = z.strictObject({
  project: ProjectViewSchema,
});
export type ProjectResponse = z.infer<typeof ProjectResponseSchema>;

/**
 * `POST /api/projects`. `branchRules` is null for a project with no repo
 * (#1032), because it has no base branch.
 */
export const CreateProjectResponseSchema = z.strictObject({
  project: ProjectViewSchema,
  branchRules: BranchRulesSchema.nullable(),
});
export type CreateProjectResponse = z.infer<typeof CreateProjectResponseSchema>;

/**
 * `GET /api/projects/:id/branch-rules`. A project with no repo gets the
 * error `project-has-no-repo` (#1032).
 */
export const BranchRulesResponseSchema = z.strictObject({
  branchRules: BranchRulesSchema,
});
export type BranchRulesResponse = z.infer<typeof BranchRulesResponseSchema>;

/** A branch name in a project request. */
export const BranchNameSchema = z.string().min(1).max(255);

/** The most characters in a project name (#1032). */
export const MAX_PROJECT_NAME_LENGTH = 100;

/** A project name: 1 to `MAX_PROJECT_NAME_LENGTH` characters after trim. */
export const ProjectNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_PROJECT_NAME_LENGTH);

/**
 * `POST /api/projects`. Without `baseBranch`, the repo's default branch.
 * Without `huskSize`, the default size, or a larger one with `nestedIncus`.
 * Without `repo`, the project has no repo (#1032): `name` is then required,
 * and `baseBranch`, `githubIdentity`, and `nestedIncus: true` are an error,
 * because they need a repo. With `repo`, `name` is optional.
 */
export const CreateProjectRequestSchema = z
  .object({
    name: ProjectNameSchema.optional(),
    repo: RepoSchema.optional(),
    baseBranch: BranchNameSchema.optional(),
    huskSize: HuskSizeSchema.optional(),
    githubIdentity: GithubIdentityKindSchema.optional(),
    nestedIncus: z.boolean().optional(),
  })
  .superRefine((input, ctx) => {
    if (input.repo !== undefined) return;
    if (input.name === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "a project with no repo needs a name",
      });
    }
    for (const key of ["baseBranch", "githubIdentity"] as const) {
      if (input[key] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} needs a repo`,
        });
      }
    }
    if (input.nestedIncus === true) {
      ctx.addIssue({
        code: "custom",
        path: ["nestedIncus"],
        message: "nestedIncus needs a repo",
      });
    }
  });
export type CreateProjectRequest = z.input<typeof CreateProjectRequestSchema>;

/**
 * `PATCH /api/projects/:id`. A field that is not sent does not change. For a
 * project with no repo (#1032), the server refuses `repo` with
 * `project-has-no-repo`, because a repo cannot be added later, and refuses
 * `nestedIncus: true`.
 */
export const UpdateProjectRequestSchema = z.object({
  repo: RepoSchema.optional(),
  baseBranch: BranchNameSchema.optional(),
  huskSize: HuskSizeSchema.optional(),
  githubIdentity: GithubIdentityKindSchema.optional(),
  nestedIncus: z.boolean().optional(),
});
export type UpdateProjectRequest = z.input<typeof UpdateProjectRequestSchema>;

/**
 * The input of the MCP tool `update_project` (#790): the project, and the
 * fields of `PATCH /api/projects/:id` that the tool can change. Only
 * `huskSize` for now. A field that is not sent does not change. Another
 * field, such as `repo`, is an error, not a field that the tool drops.
 */
export const UpdateProjectToolInputSchema = z.strictObject({
  projectId: z.string().min(1).max(128),
  huskSize: UpdateProjectRequestSchema.shape.huskSize,
});
export type UpdateProjectToolInput = z.input<
  typeof UpdateProjectToolInputSchema
>;

// GitHub.

/** The user's GitHub connection. */
export const GithubConnectionSchema = z.strictObject({
  login: z.string(),
  connectedAt: TimestampSchema,
});
export type GithubConnection = z.infer<typeof GithubConnectionSchema>;

/** `GET /api/github/connection`. */
export const GithubConnectionResponseSchema = z.strictObject({
  /** Null: the user did not connect GitHub. */
  connection: GithubConnectionSchema.nullable(),
  /** Null when the server has no GitHub App. */
  installUrl: z.string().nullable(),
});
export type GithubConnectionResponse = z.infer<
  typeof GithubConnectionResponseSchema
>;

/** `POST /api/github/connect`. The body is an empty object. */
export const GithubConnectRequestSchema = z.object({});
export type GithubConnectRequest = z.input<typeof GithubConnectRequestSchema>;

/** `POST /api/github/connect`: the GitHub page that the browser opens. */
export const GithubConnectResponseSchema = z.strictObject({ url: z.string() });
export type GithubConnectResponse = z.infer<typeof GithubConnectResponseSchema>;

/** A repo that the user's GitHub connection reaches through the app. */
export const GithubRepoSchema = z.strictObject({
  repo: z.string(),
  private: z.boolean(),
  defaultBranch: z.string(),
});
export type GithubRepo = z.infer<typeof GithubRepoSchema>;

/** `GET /api/github/repos`. */
export const GithubReposResponseSchema = z.strictObject({
  repos: z.array(GithubRepoSchema),
});
export type GithubReposResponse = z.infer<typeof GithubReposResponseSchema>;

// Portals (#78 D7).

/** The most portals in one thread. */
export const MAX_PORTALS = 16;
/** The lowest port that a portal can use. */
export const MIN_PORT = 1;
/** The highest port that a portal can use. */
export const MAX_PORT = 65535;

/** A port that a portal can use. */
export const PortalPortSchema = z.int().min(MIN_PORT).max(MAX_PORT);

/** A port of the thread's husk that members open at `url`. */
export const PortalSchema = z.strictObject({
  port: PortalPortSchema,
  url: z.string(),
  /** The title of the service on the port, from the untrusted husk (#161). */
  title: z.string().nullable(),
  /** The ID of the user who added the portal, or null if a service did. */
  createdBy: IdSchema.nullable(),
  createdAt: TimestampSchema,
});
export type Portal = z.infer<typeof PortalSchema>;

/** `GET /api/threads/:id/portals`. */
export const PortalListResponseSchema = z.strictObject({
  portals: z.array(PortalSchema),
});
export type PortalListResponse = z.infer<typeof PortalListResponseSchema>;

/** `POST /api/threads/:id/portals`. */
export const PortalResponseSchema = z.strictObject({ portal: PortalSchema });
export type PortalResponse = z.infer<typeof PortalResponseSchema>;

/**
 * `POST /api/threads/:id/portals`. The server checks `port` itself, so that
 * a bad port gets `invalid-port`, not `invalid-request`.
 */
export const AddPortalRequestSchema = z.object({ port: PortalPortSchema });
export type AddPortalRequest = z.input<typeof AddPortalRequestSchema>;

// GitHub subscriptions (#579).

/**
 * The kinds of GitHub events that a thread can subscribe to. `pr.pushed`: a
 * new head SHA on an open pull request. `deploy.waiting`: a deployment that
 * waits for approval in the deploy environment. `deploy.completed`: a
 * deployment that ended, with its outcome in the text (#771).
 * `ci.completed`: a workflow run that ended (see `GithubCiModeSchema`).
 * `status.changed`: a commit status, such as `review/agent`, that got a new
 * state (#925). Before #925, `ci.completed` also covered commit statuses; up
 * to `PROTOCOL_VERSION` 20 it still did (#993).
 */
export const GithubEventKindSchema = z.enum([
  "issue.opened",
  "issue.closed",
  "issue.comment",
  "pr.opened",
  "pr.closed",
  "pr.merged",
  "pr.review",
  "pr.review_comment",
  "ci.completed",
  "pr.pushed",
  "deploy.waiting",
  "deploy.completed",
  "status.changed",
]);
export type GithubEventKind = z.infer<typeof GithubEventKindSchema>;

/**
 * True if a subscription with `kinds` gets an event of kind `kind`: `kinds`
 * has `kind`. The #925 alias, where `ci.completed` also got `status.changed`,
 * ended with `PROTOCOL_VERSION` 21 (#993): add `status.changed` to `kinds`
 * for commit statuses such as `review/agent`.
 */
export function githubSubscriptionGetsKind(
  kinds: readonly GithubEventKind[],
  kind: GithubEventKind,
): boolean {
  return kinds.includes(kind);
}

/**
 * When a subscription gets `ci.completed` for a head SHA (#925). It has an
 * effect only on `ci.completed`.
 * - `each-run` (the default, as before #925): one event for each workflow run
 *   that ends.
 * - `settled`: one event for a head when no workflow run of that head is
 *   pending, and one more event for each later run of that head that fails.
 *   Commit statuses do not count: they are `status.changed`.
 */
export const GithubCiModeSchema = z.enum(["each-run", "settled"]);
export type GithubCiMode = z.infer<typeof GithubCiModeSchema>;

/**
 * The urgent kinds of a subscription that gives no `urgentKinds` (#1108).
 * While a turn of the thread is queued or running, a batch of GitHub events
 * waits for the turn end. Only a batch with an event of an urgent kind goes
 * as its own turn after `MAX_BATCH_WAIT_MS` (5 minutes) of the server.
 */
export const DEFAULT_URGENT_GITHUB_KINDS: readonly GithubEventKind[] = [
  "deploy.waiting",
];

/** A subscription ends this many days after it starts, by default. */
export const GITHUB_SUBSCRIPTION_DEFAULT_EXPIRY_DAYS = 7;
/** The longest time that a subscription can have. */
export const GITHUB_SUBSCRIPTION_MAX_EXPIRY_DAYS = 30;

/** The events of a subscription: all of the repo, one issue or pull request, or one branch. */
export const GithubSubscriptionFilterSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("repo") }),
  z.strictObject({ type: z.literal("number"), number: z.int().min(1) }),
  z.strictObject({
    type: z.literal("branch"),
    branch: z.string().min(1).max(255),
  }),
]);
export type GithubSubscriptionFilter = z.infer<
  typeof GithubSubscriptionFilterSchema
>;

/** Why a subscription ended. */
export const GithubSubscriptionEndReasonSchema = z.enum([
  "unsubscribed",
  "expired",
  "closed",
  "archived",
  "deleted",
  "left",
]);
export type GithubSubscriptionEndReason = z.infer<
  typeof GithubSubscriptionEndReasonSchema
>;

/** A thread's subscription to GitHub events of its project repo. */
export const GithubSubscriptionSchema = z.strictObject({
  id: IdSchema,
  threadId: IdSchema,
  /** The sender of each event message. */
  subscriberUserId: IdSchema,
  repo: z.string(),
  kinds: z.array(GithubEventKindSchema),
  filter: GithubSubscriptionFilterSchema,
  includeOutsideAuthors: z.boolean(),
  /** The `ci` mode (#925). A server without #925 does not send it: absent is `each-run`. */
  ci: GithubCiModeSchema.optional(),
  /**
   * The urgent kinds (#1108). A server without #1108 does not send it:
   * absent is `DEFAULT_URGENT_GITHUB_KINDS`.
   */
  urgentKinds: z.array(GithubEventKindSchema).optional(),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  endedAt: TimestampSchema.nullable(),
  endReason: GithubSubscriptionEndReasonSchema.nullable(),
});
export type GithubSubscription = z.infer<typeof GithubSubscriptionSchema>;

/** `GET /api/threads/:id/github-subscriptions`: the active subscriptions. */
export const GithubSubscriptionListResponseSchema = z.strictObject({
  subscriptions: z.array(GithubSubscriptionSchema),
});
export type GithubSubscriptionListResponse = z.infer<
  typeof GithubSubscriptionListResponseSchema
>;

/** `POST` and `DELETE` of a thread's GitHub subscription. */
export const GithubSubscriptionResponseSchema = z.strictObject({
  subscription: GithubSubscriptionSchema,
});
export type GithubSubscriptionResponse = z.infer<
  typeof GithubSubscriptionResponseSchema
>;

/**
 * True if each kind in `urgentKinds` is also in `kinds` (#1108). An absent
 * `urgentKinds` is valid: it is `DEFAULT_URGENT_GITHUB_KINDS`.
 */
export function urgentGithubKindsValid(value: {
  kinds: readonly GithubEventKind[];
  urgentKinds?: readonly GithubEventKind[] | undefined;
}): boolean {
  return (value.urgentKinds ?? []).every((kind) => value.kinds.includes(kind));
}

/** The issue of a subscribe request with an urgent kind that is not in `kinds`. */
export const URGENT_GITHUB_KINDS_ISSUE = {
  message: "each kind in urgentKinds must also be in kinds",
  path: ["urgentKinds"],
};

/**
 * `POST /api/threads/:id/github-subscriptions`. The MCP tool
 * `subscribe_github` uses the same fields and check. `urgentKinds` (#1108):
 * the kinds whose batch goes as its own turn after 5 minutes while a turn of
 * the thread is queued or running. Each one must also be in `kinds`. Absent
 * is `DEFAULT_URGENT_GITHUB_KINDS`; `[]` makes no kind urgent.
 */
export const SubscribeGithubRequestSchema = z
  .object({
    kinds: z
      .array(GithubEventKindSchema)
      .min(1)
      .max(GithubEventKindSchema.options.length),
    filter: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("repo") }),
        z.object({ type: z.literal("number"), number: z.int().min(1) }),
        z.object({
          type: z.literal("branch"),
          branch: z.string().min(1).max(255),
        }),
      ])
      .default({ type: "repo" }),
    includeOutsideAuthors: z.boolean().default(false),
    ci: GithubCiModeSchema.default("each-run"),
    urgentKinds: z
      .array(GithubEventKindSchema)
      .max(GithubEventKindSchema.options.length)
      .optional(),
    expiresInDays: z
      .int()
      .min(1)
      .max(GITHUB_SUBSCRIPTION_MAX_EXPIRY_DAYS)
      .default(GITHUB_SUBSCRIPTION_DEFAULT_EXPIRY_DAYS),
  })
  .refine(urgentGithubKindsValid, URGENT_GITHUB_KINDS_ISSUE);
export type SubscribeGithubRequest = z.input<
  typeof SubscribeGithubRequestSchema
>;

// Secrets (#80). The API never sends a secret's value.

/** A personal or project secret, as `PUT` answers it. */
export const SecretInfoSchema = z.strictObject({
  name: z.string(),
  updatedAt: TimestampSchema,
});
export type SecretInfo = z.infer<typeof SecretInfoSchema>;

/**
 * A secret in a list. `reserved` is true for a name that became reserved
 * after the server stored the secret (#119). The server never sends such a
 * secret to a husk.
 */
export const SecretListItemSchema = SecretInfoSchema.extend({
  reserved: z.boolean(),
});
export type SecretListItem = z.infer<typeof SecretListItemSchema>;

/** `GET /api/me/secrets` and `GET /api/projects/:id/secrets`. */
export const SecretListResponseSchema = z.strictObject({
  secrets: z.array(SecretListItemSchema),
});
export type SecretListResponse = z.infer<typeof SecretListResponseSchema>;

/** `PUT /api/me/secrets/:name` and `PUT /api/projects/:id/secrets/:name`. */
export const SecretResponseSchema = z.strictObject({
  secret: SecretInfoSchema,
});
export type SecretResponse = z.infer<typeof SecretResponseSchema>;

/**
 * `PUT /api/me/secrets/:name` and `PUT /api/projects/:id/secrets/:name`.
 * `value` follows `EnvValueSchema` in `env.ts`. The server checks it itself,
 * so that its error never shows the value.
 */
export const PutSecretRequestSchema = z.object({ value: z.string() });
export type PutSecretRequest = z.input<typeof PutSecretRequestSchema>;
