import {
  type BranchRules,
  type BranchRulesResponse,
  type Capacity,
  CreateProjectRequestSchema,
  type CreateProjectResponse,
  type HuskSize,
  type ProjectListResponse,
  type ProjectResponse,
  type ProjectView,
  type UpdateProjectRequest,
  UpdateProjectRequestSchema,
} from "@holographic-donkey/protocol";
import { one, type Row } from "../db.ts";
import type {
  BranchProtection,
  ClassicProtection,
  GUARD_RULES,
} from "../github.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";
import { purgeProjectStore } from "../store.ts";
import { templateView } from "../templates.ts";
import { reachableRepos } from "./github.ts";

const DEFAULT_SIZE = { cpus: 2, memoryMiB: 4096, diskGiB: 20 };
/**
 * The default size with nested Incus on (#422). A full `test:incus` run in a
 * 4 CPU, 6 GiB nested husk peaked at 4678 MiB and 16 to 18 GiB of disk; 8 GiB
 * leaves room for Claude Code.
 */
const NESTED_SIZE = { cpus: 4, memoryMiB: 8192, diskGiB: 30 };

export const toProject = (row: Row): Omit<ProjectView, "template"> => ({
  id: row.id as string,
  name: (row.name as string | null) ?? null,
  repo: (row.repo as string | null) ?? null,
  baseBranch: (row.base_branch as string | null) ?? null,
  huskSize: row.husk_size as HuskSize,
  githubIdentity: row.github_identity as ProjectView["githubIdentity"],
  nestedIncus: row.nested_incus as boolean,
  ownerUserId: row.owner_user_id as string,
  createdAt: new Date(row.created_at as string).toISOString(),
});

/** The API's `Project`, with its template. */
const projectView = async (s: Services, row: Row): Promise<ProjectView> => ({
  ...toProject(row),
  template: await templateView(s.db, row.id as string),
});

/** The user's projects, oldest first: `GET /api/projects` and the MCP tool `list_projects`. */
export async function listProjects(
  s: Services,
  userId: string,
): Promise<ProjectView[]> {
  const rows = await s.db.query(
    "SELECT * FROM projects WHERE owner_user_id = $1 AND deleted_at IS NULL ORDER BY created_at",
    [userId],
  );
  const projects = [];
  for (const row of rows) projects.push(await projectView(s, row));
  return projects;
}

/** The project if the user owns it; otherwise 404, as for a missing one. */
export async function ownedProject(s: Services, userId: string, id: string) {
  const row = await one(
    s.db,
    "SELECT * FROM projects WHERE id = $1 AND owner_user_id = $2 AND deleted_at IS NULL",
    [id, userId],
  );
  if (!row) throw notFound();
  return row;
}

/**
 * Whether GitHub blocks one action for everyone (#295). A ruleset blocks it
 * for everyone if its bypass list is empty, and classic protection does if
 * it applies to admins. A ruleset whose bypass list is unread still counts,
 * as in the ruleset-only check of #43. `bypass` names the rules that block
 * the action but that some actors can bypass.
 */
function guard(
  p: BranchProtection,
  classic: ClassicProtection | null,
  type: (typeof GUARD_RULES)[number],
  allow: "allowForcePushes" | "allowDeletions",
) {
  const ids = new Set(
    p.rules.filter((rule) => rule.type === type).map((rule) => rule.rulesetId),
  );
  const bypass = [...ids].map((id) => p.bypass.get(id) ?? Error("not read"));
  const classicBlocks = classic !== null && !classic[allow];
  const blocked =
    bypass.some((b) => b !== true) || (classicBlocks && classic.enforceAdmins);
  if (blocked) return { blocked, bypass: [] };
  return {
    blocked,
    bypass: [
      ...(bypass.includes(true) ? ["ruleset" as const] : []),
      ...(classicBlocks ? ["classic" as const] : []),
    ],
  };
}

/**
 * Whether GitHub blocks force-push and deletion on the project's base branch
 * for everyone (#43, #295). The server reads the branch's ruleset rules,
 * classic protection, and ruleset bypass lists with the app. `fullCheck` is
 * false if it could read only the rulesets. `unknown` means it could not
 * read the rulesets. Neither means unprotected.
 */
async function branchRules(s: Services, row: Row): Promise<BranchRules> {
  try {
    if (!s.github) throw new Error("No GitHub App is configured.");
    const p = await s.github.branchProtection(
      Number(row.installation_id),
      row.repo as string,
      row.base_branch as string,
    );
    const classic = p.classic instanceof Error ? null : p.classic;
    const forcePush = guard(p, classic, "non_fast_forward", "allowForcePushes");
    const deletion = guard(p, classic, "deletion", "allowDeletions");
    const unread = [p.classic, ...p.bypass.values()].filter(
      (part) => part instanceof Error,
    );
    if (unread.length > 0) {
      s.log.warn("branch protection read only in part", {
        projectId: row.id,
        error: unread[0],
      });
    }
    return {
      status: "read" as const,
      forcePushBlocked: forcePush.blocked,
      deletionBlocked: deletion.blocked,
      forcePushBypass: forcePush.bypass,
      deletionBypass: deletion.bypass,
      fullCheck: unread.length === 0,
    };
  } catch (error) {
    s.log.warn("branch rules not read", { projectId: row.id, error });
    return { status: "unknown" as const };
  }
}

/**
 * Refuses a request that needs a repo, for a project with no repo (#1032):
 * 409 `project-has-no-repo`. `what` names the action, as in "Branch rules".
 */
export function needRepo(row: Row, what: string): void {
  if (row.repo !== null) return;
  throw new HttpError(
    "project-has-no-repo",
    `${what} need a repo, and this project has no repo.`,
  );
}

/** The repo as the user's GitHub connection reaches it, or 403 repo-not-reachable. */
async function reachable(s: Services, userId: string, repo: string) {
  const repos = await reachableRepos(s, userId);
  const found = repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase());
  if (!found) {
    throw new HttpError(
      "repo-not-reachable",
      "Your GitHub connection cannot reach this repo through the app.",
    );
  }
  return found;
}

const SIZE_PARTS = [
  { part: "cpus", unit: "CPUs" },
  { part: "memoryMiB", unit: "MiB of memory" },
  { part: "diskGiB", unit: "GiB of disk" },
] as const;

/** The parts of a size, as `2 CPUs, 4096 MiB of memory, 20 GiB of disk`. */
const sizeText = (size: HuskSize) =>
  SIZE_PARTS.map(({ part, unit }) => `${size[part]} ${unit}`).join(", ");

/**
 * Refuses a husk size that no registered host can hold (#804): 409
 * `husk-size-too-large` when no one host has totals that hold each part
 * (CPUs, memory, and disk), because a husk runs on one host. The totals of
 * a host come from its last capacity report, also for a host that is not
 * connected now. Its free room does not count. For a `nestedIncus` project
 * only hosts of kind `vm` count, as at placement. With no host that counts,
 * each size is accepted. A project keeps its size when a host goes or a
 * smaller host comes later.
 */
async function checkHuskSize(
  s: Services,
  size: HuskSize,
  nestedIncus: boolean,
): Promise<void> {
  const hosts = (
    await s.db.query<{ capacity: Capacity }>(
      `SELECT capacity FROM hosts
       WHERE capacity IS NOT NULL AND ($1 = false OR instance_kind = 'vm')`,
      [nestedIncus],
    )
  ).map((row) => row.capacity);
  if (hosts.length === 0) return;
  const holds = (capacity: Capacity) =>
    SIZE_PARTS.every(({ part }) => size[part] <= capacity[part].total);
  if (hosts.some(holds)) return;
  const kind = nestedIncus ? " vm" : "";
  const largest = Object.fromEntries(
    SIZE_PARTS.map(({ part }) => [
      part,
      Math.max(...hosts.map((capacity) => capacity[part].total)),
    ]),
  ) as HuskSize;
  for (const { part, unit } of SIZE_PARTS) {
    if (size[part] > largest[part]) {
      throw new HttpError(
        "husk-size-too-large",
        `huskSize.${part}: ${size[part]} is more than the largest${kind} host has (${largest[part]} ${unit}).`,
      );
    }
  }
  throw new HttpError(
    "husk-size-too-large",
    `huskSize: no one${kind} host holds the whole size (${sizeText(size)}). The largest${kind} hosts have ${sizeText(largest)}, but not on one host.`,
  );
}

/**
 * Changes a project (#790): `PATCH /api/projects/:id` and the MCP tool
 * `update_project`. Only the owner can change it; another user gets 404,
 * as for a missing project. A field that is not in `input` does not change.
 * A new husk takes the new size, also from a ready setup template, because
 * the spawn sends the size and the host sets it on the copy. A husk that
 * exists keeps its size.
 */
export async function updateProject(
  s: Services,
  userId: string,
  id: string,
  input: UpdateProjectRequest,
): Promise<ProjectView> {
  const row = await ownedProject(s, userId, id);
  if (row.repo === null) return updateNoRepo(s, row, input);
  // A re-point (#208): the same GitHub repo under a new name, or in a
  // new installation. A project from before repo IDs saves its ID here.
  const oldRepo = row.repo as string;
  const moved = input.repo ? await reachable(s, userId, input.repo) : undefined;
  if (
    moved &&
    row.github_repo_id !== null &&
    Number(row.github_repo_id) !== moved.id
  ) {
    throw new HttpError(
      "repo-mismatch",
      `${moved.repo} is another GitHub repo than ${oldRepo}. A project can only follow its own repo to a new name.`,
    );
  }
  const repo = moved?.repo ?? oldRepo;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  // Husks cloned from an earlier name still ask for tokens with it.
  const previous = (row.previous_repos as string[]).filter(
    (name) => !same(name, repo),
  );
  if (!same(oldRepo, repo)) previous.push(oldRepo);
  const nested = input.nestedIncus ?? (row.nested_incus as boolean);
  const nestedChanged = nested !== row.nested_incus;
  // Turning nested Incus on without a size raises each part of the
  // size to at least NESTED_SIZE. Turning it off keeps the size.
  const old = row.husk_size as typeof DEFAULT_SIZE;
  const size =
    input.huskSize ??
    (nestedChanged && nested
      ? {
          cpus: Math.max(old.cpus, NESTED_SIZE.cpus),
          memoryMiB: Math.max(old.memoryMiB, NESTED_SIZE.memoryMiB),
          diskGiB: Math.max(old.diskGiB, NESTED_SIZE.diskGiB),
        }
      : old);
  // A size that the request gives, or the raise for nestedIncus (#804).
  if (input.huskSize || (nestedChanged && nested)) {
    await checkHuskSize(s, size, nested);
  }
  const updated = await one(
    s.db,
    `UPDATE projects SET base_branch = $2, husk_size = $3::text::jsonb, github_identity = $4,
         repo = $5, installation_id = $6, github_repo_id = $7, previous_repos = $8::text::jsonb,
         nested_incus = $9
       WHERE id = $1 RETURNING *`,
    [
      row.id,
      input.baseBranch ?? row.base_branch,
      JSON.stringify(size),
      input.githubIdentity ?? row.github_identity,
      repo,
      moved?.installationId ?? row.installation_id,
      moved?.id ?? row.github_repo_id,
      JSON.stringify(previous),
      nested,
    ],
  );
  if (
    nestedChanged ||
    (moved &&
      (moved.repo !== oldRepo ||
        moved.installationId !== Number(row.installation_id)))
  ) {
    await s.templates.rebuild(row.id as string);
  }
  return projectView(s, updated as Row);
}

/**
 * `updateProject` for a project with no repo (#1032). A repo cannot be added
 * later, and a base branch and nested Incus need a repo, so `repo`,
 * `baseBranch`, and `nestedIncus: true` get 409 `project-has-no-repo`. The
 * other fields change as for a project with a repo. No template build starts.
 */
async function updateNoRepo(
  s: Services,
  row: Row,
  input: UpdateProjectRequest,
): Promise<ProjectView> {
  if (input.repo !== undefined) {
    throw new HttpError(
      "project-has-no-repo",
      "This project has no repo, and a repo cannot be added to it. Make a new project with the repo.",
    );
  }
  if (input.baseBranch !== undefined) {
    throw new HttpError(
      "project-has-no-repo",
      "baseBranch: a base branch needs a repo, and this project has no repo.",
    );
  }
  if (input.nestedIncus === true) {
    throw new HttpError(
      "project-has-no-repo",
      "nestedIncus: nested Incus needs a repo, and this project has no repo.",
    );
  }
  const size = input.huskSize ?? (row.husk_size as HuskSize);
  if (input.huskSize) await checkHuskSize(s, size, false);
  const updated = await one(
    s.db,
    `UPDATE projects SET husk_size = $2::text::jsonb, github_identity = $3
       WHERE id = $1 RETURNING *`,
    [row.id, JSON.stringify(size), input.githubIdentity ?? row.github_identity],
  );
  return projectView(s, updated as Row);
}

/** `POST /api/projects` with no repo (#1032): no GitHub check, no build. */
async function createNoRepo(
  s: Services,
  userId: string,
  name: string,
  huskSize: HuskSize | undefined,
): Promise<CreateProjectResponse> {
  const size = huskSize ?? DEFAULT_SIZE;
  if (huskSize) await checkHuskSize(s, size, false);
  const row = await one(
    s.db,
    `INSERT INTO projects (id, owner_user_id, name, repo, base_branch, husk_size, github_identity, installation_id, created_at, github_repo_id, nested_incus)
     VALUES ($1, $2, $3, NULL, NULL, $4::text::jsonb, 'creator', NULL, $5, NULL, false) RETURNING *`,
    [crypto.randomUUID(), userId, name, JSON.stringify(size), s.now()],
  );
  return { project: await projectView(s, row as Row), branchRules: null };
}

export function projectRoutes(s: Services): Route[] {
  const user = (ctx: unknown) => (ctx as AuthedCtx).auth.user;
  return [
    {
      method: "GET",
      pattern: "/api/projects",
      access: ["active"],
      handler: async (ctx) =>
        json({
          projects: await listProjects(s, user(ctx).id),
        } satisfies ProjectListResponse),
    },
    {
      method: "POST",
      pattern: "/api/projects",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, CreateProjectRequestSchema);
        // The schema makes sure that a create with no repo has a name, and
        // no base branch, GitHub identity, or nested Incus (#1032).
        if (input.repo === undefined) {
          return json(
            await createNoRepo(
              s,
              user(ctx).id,
              input.name as string,
              input.huskSize,
            ),
            201,
          );
        }
        const found = await reachable(s, user(ctx).id, input.repo);
        const nested = input.nestedIncus ?? false;
        const size = input.huskSize ?? (nested ? NESTED_SIZE : DEFAULT_SIZE);
        // A size that the request gives, or the nestedIncus default (#804).
        if (input.huskSize || nested) await checkHuskSize(s, size, nested);
        const row = await one(
          s.db,
          `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity, installation_id, created_at, github_repo_id, nested_incus, name)
           VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [
            crypto.randomUUID(),
            user(ctx).id,
            found.repo,
            input.baseBranch ?? found.defaultBranch,
            JSON.stringify(size),
            input.githubIdentity ?? "creator",
            found.installationId,
            s.now(),
            found.id,
            nested,
            input.name ?? null,
          ],
        );
        await s.templates.projectCreated(row?.id as string);
        return json(
          {
            project: await projectView(s, row as Row),
            branchRules: await branchRules(s, row as Row),
          } satisfies CreateProjectResponse,
          201,
        );
      },
    },
    {
      method: "GET",
      pattern: "/api/projects/:id",
      access: ["active"],
      handler: async (ctx) =>
        json({
          project: await projectView(
            s,
            await ownedProject(s, user(ctx).id, ctx.params.id as string),
          ),
        } satisfies ProjectResponse),
    },
    {
      method: "GET",
      pattern: "/api/projects/:id/branch-rules",
      access: ["active"],
      handler: async (ctx) => {
        const row = await ownedProject(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        needRepo(row, "Branch rules");
        return json({
          branchRules: await branchRules(s, row),
        } satisfies BranchRulesResponse);
      },
    },
    {
      method: "PATCH",
      pattern: "/api/projects/:id",
      access: ["active"],
      handler: async (ctx) =>
        json({
          project: await updateProject(
            s,
            user(ctx).id,
            ctx.params.id as string,
            await body(ctx, UpdateProjectRequestSchema),
          ),
        } satisfies ProjectResponse),
    },
    {
      method: "POST",
      pattern: "/api/projects/:id/rebuild",
      access: ["active"],
      handler: async (ctx) => {
        const row = await ownedProject(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        needRepo(row, "Setup template builds");
        await s.templates.rebuild(row.id as string);
        return json(
          { project: await projectView(s, row) } satisfies ProjectResponse,
          202,
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/projects/:id",
      access: ["active"],
      handler: async (ctx) => {
        const row = await ownedProject(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        await s.db.transaction(async (tx) => {
          // The race (#735): a thread create or an undelete in this project
          // at the same time. Each of them takes the project row FOR SHARE,
          // which conflicts with FOR UPDATE, and refuses a deleted project.
          // So one side waits for the other's commit, and then the check
          // below sees the new thread, or the other side sees deleted_at.
          // Lock order: the thread rows first, then the project row. This
          // delete locks no thread row, so it cannot deadlock with them.
          const locked = await tx.query(
            "SELECT 1 FROM projects WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
            [row.id],
          );
          if (locked.length === 0) throw notFound();
          const threads = await tx.query(
            "SELECT 1 FROM threads WHERE project_id = $1 AND deleted_at IS NULL LIMIT 1",
            [row.id],
          );
          if (threads.length > 0) {
            throw new HttpError(
              "project-has-threads",
              "Delete the project's threads first.",
            );
          }
          // Kept for the usage history of its old threads.
          await tx.query("UPDATE projects SET deleted_at = $2 WHERE id = $1", [
            row.id,
            s.now(),
          ]);
          // The project's store (#773). Each thread is deleted, so each
          // thread scope is empty already: this deletes the project scope.
          await purgeProjectStore(tx, row.id as string);
        });
        s.templates.projectDeleted(row.id as string);
        return noContent();
      },
    },
  ];
}
