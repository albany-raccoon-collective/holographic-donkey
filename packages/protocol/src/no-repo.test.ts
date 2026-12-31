import { describe, expect, test } from "bun:test";
import { ErrorCodeSchema } from "./browser-api-auth.ts";
import {
  CreateProjectRequestSchema,
  CreateProjectResponseSchema,
  MAX_PROJECT_NAME_LENGTH,
  type ProjectView,
  ProjectViewSchema,
} from "./browser-api-projects.ts";
import { RERUN_FAILED_JOBS_ERROR_CODES } from "./ci-rerun.ts";
import {
  BuildTemplateJobSchema,
  SpawnJobSchema,
  TokenErrorSchema,
  TokenResponseSchema,
} from "./host-protocol.ts";
import { relayTokenStatus } from "./husk.ts";
import { ProjectSchema } from "./projects.ts";
import { PROTOCOL_VERSION } from "./versioning.ts";

// Projects with no repo (#1032, part 1): the contracts.

const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator",
  nestedIncus: false,
} as const;
const noRepo = { ...project, repo: null, baseBranch: null };

const view: ProjectView = {
  id: "project-1",
  name: null,
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator",
  nestedIncus: false,
  ownerUserId: "user-1",
  createdAt: "2026-12-31T00:00:00.000Z",
  template: null,
};

test("PROTOCOL_VERSION is 23: 22 made the host job's project able to have no repo", () => {
  expect(PROTOCOL_VERSION).toBe(23);
});

describe("the host job's project", () => {
  test("a project with a repo parses as before", () => {
    expect(ProjectSchema.parse(project)).toEqual(project);
  });

  test("a project with no repo has a null repo and a null base branch", () => {
    expect(ProjectSchema.parse(noRepo)).toEqual(noRepo);
    const spawn = {
      kind: "spawn" as const,
      huskId: "husk-1",
      project: noRepo,
      template: "husk-base",
      size: project.huskSize,
      gpus: 0,
    };
    expect(SpawnJobSchema.parse(spawn)).toEqual(spawn);
    const build = {
      kind: "build-template" as const,
      project: noRepo,
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      secretsVersion: 0,
    };
    expect(BuildTemplateJobSchema.parse(build)).toEqual(build);
  });

  test("refuses one null of repo and baseBranch, a missing one, and a bad repo", () => {
    for (const bad of [
      { ...project, repo: null },
      { ...project, baseBranch: null },
      { ...project, baseBranch: "" },
      { ...project, repo: "not a repo" },
      { ...project, repo: "" },
    ]) {
      expect(ProjectSchema.safeParse(bad).success).toBe(false);
    }
    const { repo: _, ...noRepoKey } = noRepo;
    expect(ProjectSchema.safeParse(noRepoKey).success).toBe(false);
    const { baseBranch: __, ...noBranchKey } = noRepo;
    expect(ProjectSchema.safeParse(noBranchKey).success).toBe(false);
  });
});

describe("the project view", () => {
  test("a project with a repo and no name parses", () => {
    expect(ProjectViewSchema.parse(view)).toEqual(view);
  });

  test("a project can have a name, and no repo and no base branch", () => {
    const named = { ...view, name: "Scratch" };
    expect(ProjectViewSchema.parse(named)).toEqual(named);
    const plain = { ...view, name: "Scratch", repo: null, baseBranch: null };
    expect(ProjectViewSchema.parse(plain)).toEqual(plain);
  });

  test("name, repo, and baseBranch are keys of the strict view", () => {
    for (const key of ["name", "repo", "baseBranch"] as const) {
      const { [key]: _, ...without } = view;
      expect(ProjectViewSchema.safeParse(without).success).toBe(false);
    }
  });

  test("the create response has null branch rules for a project with no repo", () => {
    const plain = { ...view, name: "Scratch", repo: null, baseBranch: null };
    const response = { project: plain, branchRules: null };
    expect(CreateProjectResponseSchema.parse(response)).toEqual(response);
    const read = {
      project: view,
      branchRules: {
        status: "read" as const,
        forcePushBlocked: true,
        deletionBlocked: true,
        forcePushBypass: [],
        deletionBypass: [],
        fullCheck: true,
      },
    };
    expect(CreateProjectResponseSchema.parse(read)).toEqual(read);
    expect(
      CreateProjectResponseSchema.safeParse({ project: view }).success,
    ).toBe(false);
  });
});

describe("POST /api/projects", () => {
  test("a create with a repo parses as before, with or without a name", () => {
    const full = {
      repo: "ceceradio/holographic-donkey",
      baseBranch: "main",
      huskSize: project.huskSize,
      githubIdentity: "bot",
      nestedIncus: true,
    } as const;
    expect(CreateProjectRequestSchema.parse(full)).toEqual(full);
    expect(
      CreateProjectRequestSchema.parse({ ...full, name: "  HD  " }),
    ).toEqual({ ...full, name: "HD" });
    expect(CreateProjectRequestSchema.parse({ repo: full.repo })).toEqual({
      repo: full.repo,
    });
  });

  test("a create with no repo needs a name, and takes a size and nestedIncus false", () => {
    expect(CreateProjectRequestSchema.parse({ name: "Scratch" })).toEqual({
      name: "Scratch",
    });
    const sized = {
      name: "Scratch",
      huskSize: project.huskSize,
      nestedIncus: false,
    };
    expect(CreateProjectRequestSchema.parse(sized)).toEqual(sized);
    const result = CreateProjectRequestSchema.safeParse({});
    expect(result.error?.issues.map((i) => i.path)).toEqual([["name"]]);
  });

  test("a create with no repo refuses baseBranch, githubIdentity, and nestedIncus true", () => {
    for (const [key, value] of [
      ["baseBranch", "main"],
      ["githubIdentity", "creator"],
      ["nestedIncus", true],
    ] as const) {
      const result = CreateProjectRequestSchema.safeParse({
        name: "Scratch",
        [key]: value,
      });
      expect(result.error?.issues.map((i) => i.path)).toEqual([[key]]);
      expect(
        CreateProjectRequestSchema.safeParse({
          name: "Scratch",
          repo: "ceceradio/holographic-donkey",
          [key]: value,
        }).success,
      ).toBe(true);
    }
  });

  test("refuses an empty, a blank, or a long name, also with a repo", () => {
    for (const name of ["", "   ", "x".repeat(MAX_PROJECT_NAME_LENGTH + 1)]) {
      expect(CreateProjectRequestSchema.safeParse({ name }).success).toBe(
        false,
      );
      expect(
        CreateProjectRequestSchema.safeParse({
          name,
          repo: "ceceradio/holographic-donkey",
        }).success,
      ).toBe(false);
    }
    const longest = "x".repeat(MAX_PROJECT_NAME_LENGTH);
    expect(CreateProjectRequestSchema.parse({ name: longest })).toEqual({
      name: longest,
    });
  });
});

describe("the error code project-has-no-repo", () => {
  test("is an ErrorCode and a rerun_failed_jobs code", () => {
    expect(ErrorCodeSchema.parse("project-has-no-repo")).toBe(
      "project-has-no-repo",
    );
    expect(RERUN_FAILED_JOBS_ERROR_CODES as readonly string[]).toContain(
      "project-has-no-repo",
    );
  });

  test("is a token error, and the relay answers it with 403", () => {
    const error = { code: "project-has-no-repo", message: "no repo" } as const;
    expect(TokenErrorSchema.parse(error)).toEqual(error);
    const response = {
      type: "token.response",
      requestId: "r-1",
      response: { ok: false, error },
    } as const;
    expect(TokenResponseSchema.parse(response)).toEqual(response);
    expect(relayTokenStatus({ ok: false, error })).toBe(403);
  });
});
