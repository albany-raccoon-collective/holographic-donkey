import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BranchRulesResponseSchema,
  CreateProjectResponseSchema,
  GithubConnectionResponseSchema,
  GithubConnectResponseSchema,
  GithubEventKindSchema,
  GithubReposResponseSchema,
  GithubSubscriptionListResponseSchema,
  GithubSubscriptionResponseSchema,
  PortalListResponseSchema,
  PortalResponseSchema,
  ProjectListResponseSchema,
  ProjectResponseSchema,
  ProjectViewSchema,
  SecretListResponseSchema,
  SecretResponseSchema,
} from "@holographic-donkey/protocol";
import type { z } from "zod";
import { GITHUB_EVENT_KINDS } from "./github-events.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  type Harness,
  readyTemplate,
  startServer,
} from "./test/harness.ts";

// The responses of the project, template, GitHub, portal, GitHub
// subscription, and secret routes parse with the shared strict schemas
// (#626). A missing or an extra field fails the parse.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

async function connectGithub(user: ActiveUser, login: string) {
  h.github.reach.set(login, [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  expect(start.status).toBe(200);
  GithubConnectResponseSchema.parse(start.body);
  const state = new URL(start.body.url).searchParams.get("state") as string;
  const back = await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  expect(back.headers.get("location")).toBe("/settings/github?connected=1");
}

/** Parses a reply body with a schema, after a check of its status. */
function parsed<T extends z.ZodType>(
  reply: { status: number; body: unknown },
  status: number,
  schema: T,
): z.output<T> {
  expect(reply.status).toBe(status);
  return schema.parse(reply.body);
}

describe("API shapes, stage 2 (#626)", () => {
  test("project, template, and GitHub responses parse with the shared strict schemas", async () => {
    const alice = await activeUser(h, "alice");
    const none = parsed(
      await alice.client.req("GET", "/api/github/connection"),
      200,
      GithubConnectionResponseSchema,
    );
    expect(none.connection).toBeNull();
    await connectGithub(alice, "alice-gh");
    const connected = parsed(
      await alice.client.req("GET", "/api/github/connection"),
      200,
      GithubConnectionResponseSchema,
    );
    expect(connected.connection?.login).toBe("alice-gh");
    expect(connected.installUrl).toBe(h.github.installUrl);
    const repos = parsed(
      await alice.client.req("GET", "/api/github/repos"),
      200,
      GithubReposResponseSchema,
    );
    expect(repos.repos).toEqual([
      { repo: REPO, private: true, defaultBranch: "main" },
    ]);

    const created = parsed(
      await alice.client.req("POST", "/api/projects", { repo: REPO }),
      201,
      CreateProjectResponseSchema,
    );
    expect(created.branchRules?.status).toBe("read");
    // No host is connected, so no build started yet.
    expect(created.project.template).toBeNull();
    const id = created.project.id;

    // A ready build has a commit and a build time.
    await addHost(h, "host-1");
    const templateId = await readyTemplate(h, id, "host-1");
    const one = parsed(
      await alice.client.req("GET", `/api/projects/${id}`),
      200,
      ProjectResponseSchema,
    );
    expect(one.project.template?.state).toBe("ready");
    expect(one.project.template?.builtAt).toBeString();
    await h.db.query(
      "UPDATE templates SET state = 'failed', reason = 'setup failed' WHERE id = $1",
      [templateId],
    );
    const failed = parsed(
      await alice.client.req("GET", `/api/projects/${id}`),
      200,
      ProjectResponseSchema,
    );
    expect(failed.project.template?.reason).toBe("setup failed");

    const list = parsed(
      await alice.client.req("GET", "/api/projects"),
      200,
      ProjectListResponseSchema,
    );
    expect(list.projects.map((p) => p.id)).toEqual([id]);
    parsed(
      await alice.client.req("PATCH", `/api/projects/${id}`, {
        baseBranch: "dev",
      }),
      200,
      ProjectResponseSchema,
    );
    parsed(
      await alice.client.req("POST", `/api/projects/${id}/rebuild`, {}),
      202,
      ProjectResponseSchema,
    );
    const read = parsed(
      await alice.client.req("GET", `/api/projects/${id}/branch-rules`),
      200,
      BranchRulesResponseSchema,
    );
    expect(read.branchRules.status).toBe("read");
    h.github.rules.set(REPO, new Error("not read"));
    const unknown = parsed(
      await alice.client.req("GET", `/api/projects/${id}/branch-rules`),
      200,
      BranchRulesResponseSchema,
    );
    expect(unknown.branchRules).toEqual({ status: "unknown" });

    // Strict: the project view has each field of the schema, and no other.
    const project = (await alice.client.req("GET", `/api/projects/${id}`)).body
      .project;
    expect(Object.keys(project).sort()).toEqual(
      Object.keys(ProjectViewSchema.shape).sort(),
    );
    for (const key of Object.keys(project)) {
      const { [key]: _, ...without } = project;
      expect(ProjectViewSchema.safeParse(without).success).toBe(false);
    }
    expect(ProjectViewSchema.safeParse({ ...project, extra: 1 }).success).toBe(
      false,
    );
  });

  test("a create with no repo parses with the shared strict schemas (#1032)", async () => {
    const alice = await activeUser(h, "alice");
    const created = parsed(
      await alice.client.req("POST", "/api/projects", { name: "Scratch" }),
      201,
      CreateProjectResponseSchema,
    );
    expect(created.branchRules).toBeNull();
    expect(created.project).toMatchObject({
      name: "Scratch",
      repo: null,
      baseBranch: null,
    });
    const list = parsed(
      await alice.client.req("GET", "/api/projects"),
      200,
      ProjectListResponseSchema,
    );
    expect(list.projects).toEqual([created.project]);
    // A project with a repo and a name keeps the name.
    await connectGithub(alice, "alice-gh");
    const named = parsed(
      await alice.client.req("POST", "/api/projects", {
        repo: REPO,
        name: "HD",
      }),
      201,
      CreateProjectResponseSchema,
    );
    expect(named.project).toMatchObject({
      name: "HD",
      repo: REPO,
      baseBranch: "main",
    });
  });

  test("portal, GitHub subscription, and secret responses parse with the shared strict schemas", async () => {
    const alice = await activeUser(h, "alice");
    await connectGithub(alice, "alice-gh");
    // The subscriber needs an Anthropic credential.
    await alice.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-test-token-not-real-0001",
    });
    const project = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    const projectId = project.body.project.id as string;
    const thread = await alice.client.req("POST", "/api/threads", {
      projectId,
      title: "Shapes",
    });
    const threadId = thread.body.thread.id as string;

    const portals = `/api/threads/${threadId}/portals`;
    const added = parsed(
      await alice.client.req("POST", portals, { port: 3000 }),
      201,
      PortalResponseSchema,
    );
    expect(added.portal.createdBy).toBe(alice.id);
    parsed(
      await alice.client.req("POST", portals, { port: 3000 }),
      200,
      PortalResponseSchema,
    );
    const portalList = parsed(
      await alice.client.req("GET", portals),
      200,
      PortalListResponseSchema,
    );
    expect(portalList.portals.map((p) => p.port)).toEqual([3000]);
    // The server checks the port itself, as before #626.
    const bad = await alice.client.req("POST", portals, { port: 70000 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid-port");

    const subscriptions = `/api/threads/${threadId}/github-subscriptions`;
    const subscribed = parsed(
      await alice.client.req("POST", subscriptions, {
        kinds: ["pr.opened", "ci.completed"],
        filter: { type: "branch", branch: "dev" },
      }),
      201,
      GithubSubscriptionResponseSchema,
    );
    parsed(
      await alice.client.req("POST", subscriptions, {
        kinds: ["issue.comment"],
        filter: { type: "number", number: 7 },
      }),
      201,
      GithubSubscriptionResponseSchema,
    );
    const subscriptionList = parsed(
      await alice.client.req("GET", subscriptions),
      200,
      GithubSubscriptionListResponseSchema,
    );
    expect(subscriptionList.subscriptions).toHaveLength(2);
    const ended = parsed(
      await alice.client.req(
        "DELETE",
        `${subscriptions}/${subscribed.subscription.id}`,
      ),
      200,
      GithubSubscriptionResponseSchema,
    );
    expect(ended.subscription.endReason).toBe("unsubscribed");
    expect(ended.subscription.endedAt).toBeString();
    // The store and the API have the same event kinds.
    expect([...GithubEventKindSchema.options]).toEqual([...GITHUB_EVENT_KINDS]);

    for (const base of [
      "/api/me/secrets",
      `/api/projects/${projectId}/secrets`,
    ]) {
      const put = parsed(
        await alice.client.req("PUT", `${base}/API_KEY`, { value: "x-1" }),
        200,
        SecretResponseSchema,
      );
      expect(put.secret.name).toBe("API_KEY");
      const secrets = parsed(
        await alice.client.req("GET", base),
        200,
        SecretListResponseSchema,
      );
      expect(secrets.secrets.map((s) => [s.name, s.reserved])).toEqual([
        ["API_KEY", false],
      ]);
    }
  });
});
