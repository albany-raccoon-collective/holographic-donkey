import { beforeEach, describe, expect, test } from "bun:test";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
  unmount,
} from "../test-dom.tsx";
import {
  GithubPage,
  githubAppSetupPrompt,
  isGithubUrl,
  ProjectsPage,
} from "./projects.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
  history.replaceState(null, "", "/settings/github");
});

async function openGithubPage(installUrl: string | null) {
  net.answer("GET /api/github/connection", {
    status: 200,
    body: { connection: null, installUrl },
  });
  const page = await render(<GithubPage />);
  await settle();
  return page;
}

describe("Settings › GitHub", () => {
  test("with no GitHub App, disables Connect GitHub and shows the reason and the setup prompt", async () => {
    const page = await openGithubPage(null);
    expect(button(page, "Connect GitHub").disabled).toBe(true);
    expect(page.textContent).toContain("This server has no GitHub App yet");
    expect(page.querySelectorAll("a")).toHaveLength(0);
    const prompt = page.querySelector("pre")?.textContent ?? "";
    expect(prompt).toBe(githubAppSetupPrompt("http://localhost"));

    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    try {
      await step(() => button(page, "Copy prompt").click());
      expect(copied).toBe(prompt);
      expect(button(page, "Copied")).toBeDefined();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("tells the user to copy the prompt by hand if the copy fails", async () => {
    const page = await openGithubPage(null);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    try {
      await step(() => button(page, "Copy prompt").click());
      await settle();
      expect(page.querySelector('[role="status"]')?.textContent).toBe(
        "The copy did not work. Select the prompt and copy it by hand.",
      );
      expect(button(page, "Copy prompt")).toBeDefined();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("links to the GitHub App install page on github.com", async () => {
    const url = "https://github.com/apps/hd/installations/new";
    const page = await openGithubPage(url);
    const links = page.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(url);
    expect(page.textContent).not.toContain("no GitHub App");
    expect(page.querySelector("pre")).toBeNull();
    expect(button(page, "Connect GitHub").disabled).toBe(false);
  });

  test("shows the server's message when connect answers 409", async () => {
    const page = await openGithubPage(
      "https://github.com/apps/hd/installations/new",
    );
    net.answer("POST /api/github/connect", {
      status: 409,
      body: {
        error: {
          code: "github-not-connected",
          message: "No GitHub App is configured.",
        },
      },
    });
    await step(() => button(page, "Connect GitHub").click());
    await settle();
    const alert = page.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("No GitHub App is configured.");
  });

  test("shows no install link for a URL that is not on github.com", async () => {
    const page = await openGithubPage("https://github.test/apps/hd");
    expect(page.querySelectorAll("a")).toHaveLength(0);
    expect(page.textContent).not.toContain("no GitHub App");
  });
});

describe("githubAppSetupPrompt", () => {
  // The values that apps/server uses: the callback route in routes/github.ts,
  // repoPermissions in github.ts, and the variables in config.ts.
  test("names the server's URLs, permissions, and variables", () => {
    const prompt = githubAppSetupPrompt("https://hd.example.lan");
    for (const part of [
      "Homepage URL: https://hd.example.lan\n",
      "Callback URL: https://hd.example.lan/api/github/callback\n",
      "The server has no webhook URL.",
      'select "Any account"',
      "Expire user authorization tokens: on or off.",
      "Contents: Read and write.",
      "Issues: Read and write.",
      "Issues: Read and write lets husks use gh for issues and comments.",
      "Pull requests: Read and write.",
      "Commit statuses: Read and write.",
      "Commit statuses: Read and write lets the server set review/agent for submit_review",
      "Until then, submit_review gets status-not-allowed.",
      "Administration: Read-only.",
      "Administration: Read-only lets the server read classic branch protection and ruleset bypass lists",
      "GITHUB_APP_ID:",
      "GITHUB_APP_SLUG:",
      "GITHUB_APP_CLIENT_ID:",
      "GITHUB_APP_CLIENT_SECRET:",
      "GITHUB_APP_PRIVATE_KEY_FILE:",
      "WEB_ORIGIN must be https://hd.example.lan.",
    ]) {
      expect(prompt).toContain(part);
    }
  });
});

describe("isGithubUrl", () => {
  test("accepts only https://github.com/ URLs", () => {
    expect(isGithubUrl(null)).toBe(false);
    expect(isGithubUrl("https://github.com/apps/hd")).toBe(true);
    expect(isGithubUrl("https://github.com.evil.test/")).toBe(false);
    expect(isGithubUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("project template", () => {
  const project = (ownerUserId: string, nestedIncus = false) => ({
    id: "proj-1",
    repo: "owner/repo",
    baseBranch: "main",
    huskSize: nestedIncus
      ? { cpus: 4, memoryMiB: 8192, diskGiB: 30 }
      : { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    githubIdentity: "creator",
    nestedIncus,
    ownerUserId,
    createdAt: "2026-12-10T00:00:00Z",
    template: {
      state: "failed",
      commit: "9f3c2a1b7e6d5c4b",
      builtAt: "2026-12-10T00:00:00Z",
      reason: "setup exited with code 1",
    },
  });
  const me = {
    id: "user-alice",
    username: "alice",
    displayName: "Alice",
    isAdmin: false,
  };

  async function openProjects(
    ownerUserId: string,
    nestedIncus = false,
    template?: Record<string, unknown>,
  ) {
    net.answer("GET /api/projects", {
      status: 200,
      body: {
        projects: [
          {
            ...project(ownerUserId, nestedIncus),
            ...(template && { template }),
          },
        ],
      },
    });
    net.answer("GET /api/github/repos", {
      status: 200,
      body: {
        repos: [{ repo: "owner/repo", private: false, defaultBranch: "main" }],
      },
    });
    const page = await render(<ProjectsPage me={me} />);
    await settle();
    return page;
  }

  test("each project card links to its Store page (#773)", async () => {
    const page = await openProjects(me.id);
    const link = [...page.querySelectorAll("a")].find(
      (a) => a.textContent === "Store",
    );
    expect(link?.getAttribute("href")).toBe("/projects/proj-1/store");
  });

  test("shows a failed build with its reason, and the owner rebuilds", async () => {
    const page = await openProjects(me.id);
    expect(page.textContent).toContain("Failed at commit 9f3c2a1");
    expect(page.textContent).toContain("New husks start without setup");
    expect(page.querySelector(".template-reason")?.textContent).toBe(
      "setup exited with code 1",
    );
    net.answer("POST /api/projects/proj-1/rebuild", {
      status: 202,
      body: { project: project(me.id) },
    });
    await step(() => button(page, "Rebuild").click());
    await settle();
    expect(net.sent("POST /api/projects/proj-1/rebuild")).toHaveLength(1);
  });

  test("with nested Incus on, a failed build says that new husks do not start (#437)", async () => {
    const page = await openProjects(me.id, true);
    expect(page.textContent).toContain(
      "New husks do not start until a build succeeds",
    );
    expect(page.textContent).not.toContain("start without setup");
  });

  test("an unknown template state shows a neutral text, not Failed (#636)", async () => {
    const page = await openProjects(me.id, false, {
      state: "paused",
      commit: "9f3c2a1b7e6d5c4b",
      builtAt: "2026-12-10T00:00:00Z",
    });
    expect(page.textContent).toContain("State unknown.");
    expect(page.textContent).not.toContain("Failed");
  });

  test("has no rebuild button for a user who is not the owner", async () => {
    const page = await openProjects("user-bob");
    expect(() => button(page, "Rebuild")).toThrow();
  });

  test("the owner re-points the project, and a refused re-point says why", async () => {
    const page = await openProjects(me.id);
    const input = page.querySelector(
      'input[placeholder="owner/name"]',
    ) as HTMLInputElement;
    const refuse = async (code: string, message: string) => {
      net.answer("PATCH /api/projects/proj-1", {
        status: code === "repo-mismatch" ? 409 : 403,
        body: { error: { code, message } },
      });
      await step(() => typeInto(input, "owner/other"));
      await step(() => button(page, "Re-point").click());
      await settle();
      return page.querySelector('[role="alert"]')?.textContent;
    };
    // The server's message names both repos.
    const mismatch =
      "owner/other is another GitHub repo than owner/repo. A project can only follow its own repo to a new name.";
    expect(await refuse("repo-mismatch", mismatch)).toBe(mismatch);
    // A repo that moved to another owner needs the GitHub App there.
    expect(
      await refuse(
        "repo-not-reachable",
        "Your GitHub connection cannot reach this repo through the app.",
      ),
    ).toBe(
      "The GitHub App cannot reach this repository. If it moved to another user or organization, install the GitHub App there, then try again.",
    );

    net.answer("PATCH /api/projects/proj-1", {
      status: 200,
      body: { project: { ...project(me.id), repo: "owner/new-name" } },
    });
    net.answer("GET /api/projects", {
      status: 200,
      body: { projects: [{ ...project(me.id), repo: "owner/new-name" }] },
    });
    await step(() => typeInto(input, "owner/new-name"));
    await step(() => button(page, "Re-point").click());
    await settle();
    expect(net.sent("PATCH /api/projects/proj-1").map((r) => r.body)).toEqual([
      { repo: "owner/other" },
      { repo: "owner/other" },
      { repo: "owner/new-name" },
    ]);
    expect(page.querySelector('[role="alert"]')).toBeNull();
    expect(input.value).toBe("");
    expect(page.querySelector("strong")?.textContent).toBe("owner/new-name");
  });

  describe("base branch rules (#43)", () => {
    const withRules = async (branchRules: Record<string, unknown>) => {
      net.answer("GET /api/projects/proj-1/branch-rules", {
        status: 200,
        body: {
          branchRules:
            branchRules.status === "read"
              ? {
                  forcePushBypass: [],
                  deletionBypass: [],
                  fullCheck: true,
                  ...branchRules,
                }
              : branchRules,
        },
      });
      const page = await openProjects(me.id);
      await settle();
      return page.querySelector(".branch-warning")?.textContent ?? null;
    };

    test("shows no warning when force-push and deletion are blocked", async () => {
      expect(
        await withRules({
          status: "read",
          forcePushBlocked: true,
          deletionBlocked: true,
        }),
      ).toBeNull();
    });

    test("an unknown status shows a fallback text and does not throw (#636)", async () => {
      expect(await withRules({ status: "stale" })).toContain(
        "Base branch rules status unknown",
      );
    });

    test("names what GitHub does not block", async () => {
      expect(
        await withRules({
          status: "read",
          forcePushBlocked: false,
          deletionBlocked: true,
        }),
      ).toContain("GitHub does not block force-push on main for everyone.");
      net = resetNetwork();
      expect(
        await withRules({
          status: "read",
          forcePushBlocked: true,
          deletionBlocked: false,
        }),
      ).toContain("GitHub does not block deletion on main for everyone.");
      net = resetNetwork();
      expect(
        await withRules({
          status: "read",
          forcePushBlocked: false,
          deletionBlocked: false,
        }),
      ).toContain(
        "GitHub does not block force-push or deletion on main for everyone.",
      );
    });

    test("names each bypass (#295)", async () => {
      const text = await withRules({
        status: "read",
        forcePushBlocked: false,
        deletionBlocked: false,
        forcePushBypass: ["ruleset"],
        deletionBypass: ["classic"],
      });
      expect(text).toContain(
        "People or apps on its bypass list can bypass the ruleset that blocks force-push.",
      );
      expect(text).toContain(
        "Admins can bypass the classic branch protection that blocks deletion, because it does not include administrators.",
      );
      expect(text).not.toContain("ruleset that blocks deletion");
      net = resetNetwork();
      const both = await withRules({
        status: "read",
        forcePushBlocked: false,
        deletionBlocked: false,
        forcePushBypass: ["ruleset"],
        deletionBypass: ["ruleset"],
      });
      expect(both).toContain(
        "People or apps on its bypass list can bypass the ruleset that blocks force-push and deletion.",
      );
    });

    test("says that classic protection and bypass lists were not checked, and never says not protected (#295)", async () => {
      for (const blocked of [false, true]) {
        net = resetNetwork();
        const text = await withRules({
          status: "read",
          forcePushBlocked: blocked,
          deletionBlocked: blocked,
          fullCheck: false,
        });
        expect(text).toContain(
          "the server could not check classic branch protection and ruleset bypass lists",
        );
        expect(text).toContain("Administration: Read-only");
        expect(text).toContain(
          blocked
            ? "the rules that the server read block force-push and deletion on main"
            : "the rules that the server read do not block force-push or deletion on main",
        );
        expect(text).not.toContain("not protected");
      }
      const link =
        document.querySelector<HTMLAnchorElement>(".branch-warning a");
      expect(link?.href).toContain("deploy/README.md");
    });

    test("says the rules are unknown, not unprotected, when the server cannot read them", async () => {
      const text = await withRules({ status: "unknown" });
      expect(text).toContain("could not read the GitHub rules of main");
      expect(text).not.toContain("not protected");
    });
  });

  describe("nested Incus (#423)", () => {
    const toggle = (page: Element) =>
      page.querySelector(
        '.nested-incus input[type="checkbox"]',
      ) as HTMLInputElement;

    test("the owner turns it on and off, and the toggle shows the server's value", async () => {
      const page = await openProjects(me.id);
      expect(toggle(page).checked).toBe(false);
      expect(toggle(page).disabled).toBe(false);
      expect(page.textContent).toContain("restricted Incus project");
      expect(page.textContent).not.toContain("Only the project owner");

      net.answer("PATCH /api/projects/proj-1", {
        status: 200,
        body: { project: project(me.id, true) },
      });
      net.answer("GET /api/projects", {
        status: 200,
        body: { projects: [project(me.id, true)] },
      });
      await step(() => toggle(page).click());
      await settle();
      expect(toggle(page).checked).toBe(true);
      expect(page.textContent).toContain("4 CPUs, 8 GiB memory, 30 GiB disk");

      // A refused change keeps the server's value.
      net.answer("PATCH /api/projects/proj-1", {
        status: 500,
        body: { error: { code: "internal", message: "It broke." } },
      });
      await step(() => toggle(page).click());
      await settle();
      expect(toggle(page).checked).toBe(true);
      expect(page.querySelector('[role="alert"]')?.textContent).toBe(
        "It broke.",
      );

      // The page sends no size, so the server keeps it on the way off.
      expect(net.sent("PATCH /api/projects/proj-1").map((r) => r.body)).toEqual(
        [{ nestedIncus: true }, { nestedIncus: false }],
      );
    });

    test("a user who is not the owner sees the value but cannot change it", async () => {
      const page = await openProjects("user-bob", true);
      expect(toggle(page).checked).toBe(true);
      expect(toggle(page).disabled).toBe(true);
      expect(page.textContent).toContain(
        "Only the project owner can change this setting.",
      );
    });

    test("New project sends the setting and at least the nested husk size", async () => {
      const page = await openProjects(me.id);
      const form = page.querySelector("form") as HTMLFormElement;
      const select = form.querySelector("select") as HTMLSelectElement;
      await step(() => {
        select.value = "owner/repo";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const [cpus, memory, disk] = [
        ...form.querySelectorAll('input[type="number"]'),
      ] as HTMLInputElement[];
      // A part above the nested size stays.
      await step(() => typeInto(memory as HTMLInputElement, "16384"));
      const check = form.querySelector(
        'input[type="checkbox"]',
      ) as HTMLInputElement;
      await step(() => check.click());
      expect([cpus?.value, memory?.value, disk?.value]).toEqual([
        "4",
        "16384",
        "30",
      ]);
      net.answer("POST /api/projects", {
        status: 201,
        body: { project: project(me.id, true) },
      });
      await step(() => button(form, "Create project").click());
      await settle();
      // Turning it off keeps the size.
      await step(() => check.click());
      expect(cpus?.value).toBe("4");
      expect(net.sent("POST /api/projects").map((r) => r.body)).toEqual([
        {
          repo: "owner/repo",
          huskSize: { cpus: 4, memoryMiB: 16384, diskGiB: 30 },
          githubIdentity: "creator",
          nestedIncus: true,
        },
      ]);
    });
  });

  describe("edit husk size (#790)", () => {
    const sizeForm = (page: Element) =>
      page.querySelector(".husk-size form") as HTMLFormElement;
    const inputs = (page: Element) =>
      [
        ...sizeForm(page).querySelectorAll('input[type="number"]'),
      ] as HTMLInputElement[];

    test("the owner sends PATCH with the new size, and the page shows it", async () => {
      const page = await openProjects(me.id);
      expect(page.textContent).toContain("Edit husk size");
      expect(page.textContent).toContain(
        "New husks get the new size. Running husks keep their size until they are made again.",
      );
      const [cpus, memory, disk] = inputs(page) as [
        HTMLInputElement,
        HTMLInputElement,
        HTMLInputElement,
      ];
      expect([cpus.value, memory.value, disk.value]).toEqual(["2", "4", "20"]);
      // The limits of the New project form, with memory in GiB.
      expect([cpus.min, cpus.max, memory.min, memory.step, disk.min]).toEqual([
        "1",
        "64",
        "0.25",
        "0.25",
        "1",
      ]);

      // A refused change shows the server's error.
      net.answer("PATCH /api/projects/proj-1", {
        status: 400,
        body: { error: { code: "invalid-request", message: "Too small." } },
      });
      await step(() => typeInto(cpus, "8"));
      await step(() => typeInto(memory, "16.5"));
      await step(() => typeInto(disk, "40"));
      await step(() => button(page, "Save husk size").click());
      await settle();
      expect(page.querySelector('[role="alert"]')?.textContent).toBe(
        "Too small.",
      );

      const big = {
        ...project(me.id),
        huskSize: { cpus: 8, memoryMiB: 16896, diskGiB: 40 },
      };
      net.answer("PATCH /api/projects/proj-1", {
        status: 200,
        body: { project: big },
      });
      net.answer("GET /api/projects", {
        status: 200,
        body: { projects: [big] },
      });
      await step(() => button(page, "Save husk size").click());
      await settle();
      expect(net.sent("PATCH /api/projects/proj-1").map((r) => r.body)).toEqual(
        [
          { huskSize: { cpus: 8, memoryMiB: 16896, diskGiB: 40 } },
          { huskSize: { cpus: 8, memoryMiB: 16896, diskGiB: 40 } },
        ],
      );
      expect(page.querySelector('[role="alert"]')).toBeNull();
      expect(page.textContent).toContain(
        "8 CPUs, 16.5 GiB memory, 40 GiB disk",
      );
    });

    test("a user who is not the owner has no control", async () => {
      const page = await openProjects("user-bob");
      expect(page.textContent).not.toContain("Edit husk size");
      expect(() => button(page, "Save husk size")).toThrow();
    });
  });

  test("the owner gets the project's integrations, and another user does not (#497)", async () => {
    net.answer("GET /api/projects/proj-1/integrations", {
      status: 200,
      body: { integrations: [{ name: "notion", write: false }] },
    });
    net.answer("GET /api/integrations", {
      status: 200,
      body: {
        integrations: [
          {
            name: "notion",
            available: true,
            state: "not-connected",
            connectedAt: null,
            lastUsedAt: null,
          },
        ],
      },
    });
    const owner = await openProjects(me.id);
    const section = owner.querySelector(
      "details.project-integrations",
    ) as HTMLDetailsElement;
    expect(section.querySelector("summary")?.textContent).toBe("Integrations");
    await step(() => {
      section.open = true;
      section.dispatchEvent(new Event("toggle"));
    });
    await settle();
    expect(net.sent("GET /api/projects/proj-1/integrations")).toHaveLength(1);
    expect(
      owner.querySelector('[aria-label="Project integration Notion"]'),
    ).not.toBeNull();
    await unmount();

    net = resetNetwork();
    const other = await openProjects("user-bob");
    expect(other.querySelector(".project-integrations")).toBeNull();
    expect(net.sent("GET /api/projects/proj-1/integrations")).toHaveLength(0);
    expect(net.calls.filter((c) => c.path.includes("/discord/"))).toEqual([]);
  });

  test("has no re-point control for a user who is not the owner", async () => {
    const page = await openProjects("user-bob");
    expect(page.textContent).not.toContain("Repository moved or renamed");
    expect(() => button(page, "Re-point")).toThrow();
  });

  describe("a project with no repo (#1032)", () => {
    const noRepo = {
      ...project(me.id),
      name: "Scratch",
      repo: null,
      baseBranch: null,
      template: null,
    };

    async function openNoRepo(ownerUserId = me.id, connected = true) {
      net.answer("GET /api/projects", {
        status: 200,
        body: { projects: [{ ...noRepo, ownerUserId }] },
      });
      net.answer(
        "GET /api/github/repos",
        connected
          ? {
              status: 200,
              body: {
                repos: [
                  { repo: "owner/repo", private: false, defaultBranch: "main" },
                ],
              },
            }
          : {
              status: 409,
              body: {
                error: {
                  code: "github-not-connected",
                  message: "Connect GitHub first.",
                },
              },
            },
      );
      const page = await render(<ProjectsPage me={me} />);
      await settle();
      return page;
    }

    const card = (page: Element) =>
      page.querySelector("ul.cards > li") as HTMLElement;

    test("the card shows the name, and hides the panels that need a repo", async () => {
      const page = await openNoRepo();
      const item = card(page);
      expect(item.querySelector("strong")?.textContent).toBe("Scratch");
      expect(item.textContent).toContain(
        "No repo: each husk starts with an empty work directory",
      );
      expect(item.textContent).toContain("2 CPUs, 4 GiB memory, 20 GiB disk");
      expect(item.textContent).not.toContain("Base branch");
      expect(item.textContent).not.toContain("pushes as");
      expect(item.textContent).not.toContain("Setup template");
      expect(item.textContent).not.toContain("Repository moved or renamed");
      expect(item.querySelector(".nested-incus")).toBeNull();
      expect(item.querySelector(".branch-warning")).toBeNull();
      expect(() => button(item, "Rebuild")).toThrow();
      expect(() => button(item, "Re-point")).toThrow();
      // The panels that need no repo stay.
      expect(item.textContent).toContain("Edit husk size");
      expect(item.textContent).toContain("Store");
      // The page asks GitHub for nothing about this project.
      expect(net.sent("GET /api/projects/proj-1/branch-rules")).toHaveLength(0);
    });

    test("a project with a repo and a name shows the name and the repo", async () => {
      net.answer("GET /api/projects", {
        status: 200,
        body: { projects: [{ ...project(me.id), name: "Main app" }] },
      });
      const page = await render(<ProjectsPage me={me} />);
      await settle();
      expect(card(page).querySelector("strong")?.textContent).toBe(
        "Main app owner/repo",
      );
      expect(card(page).textContent).toContain("Base branch main");
    });

    test("New project with No repo sends only the name and the size", async () => {
      const page = await openNoRepo();
      const form = page.querySelector("form") as HTMLFormElement;
      const radio = (label: string) =>
        [...form.querySelectorAll("label.check")]
          .find((l) => l.textContent?.startsWith(label))
          ?.querySelector("input") as HTMLInputElement;
      const nameInput = () =>
        [...form.querySelectorAll("label")]
          .find((l) => l.textContent?.startsWith("Name"))
          ?.querySelector("input") as HTMLInputElement;
      // With a repo, the name is optional.
      expect(nameInput().required).toBe(false);
      await step(() => radio("No repo").click());
      expect(nameInput().required).toBe(true);
      expect(nameInput().maxLength).toBe(100);
      expect(form.querySelector("select")).toBeNull();
      expect(form.textContent).not.toContain("Base branch");
      expect(form.textContent).not.toContain("Push to GitHub as");
      expect(form.textContent).not.toContain("Nested Incus");
      expect(form.querySelector('input[type="checkbox"]')).toBeNull();

      await step(() => typeInto(nameInput(), "  Scratch  "));
      net.answer("POST /api/projects", {
        status: 201,
        body: { project: noRepo, branchRules: null },
      });
      await step(() => button(form, "Create project").click());
      await settle();
      expect(net.sent("POST /api/projects").map((r) => r.body)).toEqual([
        {
          name: "Scratch",
          huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
        },
      ]);
      expect(nameInput().value).toBe("");
    });

    test("with no GitHub connection, the form makes a project with no repo", async () => {
      const page = await openNoRepo(me.id, false);
      expect(page.querySelector(".notice")?.textContent).toContain(
        "You can make a project with no repo now.",
      );
      const form = page.querySelector("form") as HTMLFormElement;
      expect(form).not.toBeNull();
      expect(form.textContent).not.toContain("Source");
      expect(form.querySelector("select")).toBeNull();
      const input = form.querySelector("input:not([type])") as HTMLInputElement;
      expect(input.required).toBe(true);
      await step(() => typeInto(input, "Notes"));
      net.answer("POST /api/projects", {
        status: 201,
        body: { project: noRepo, branchRules: null },
      });
      await step(() => button(form, "Create project").click());
      await settle();
      expect(net.sent("POST /api/projects").map((r) => r.body)).toEqual([
        {
          name: "Notes",
          huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
        },
      ]);
    });

    test("New project with a repo and a name sends the name, and with no name sends none", async () => {
      const page = await openProjects(me.id);
      const form = page.querySelector("form") as HTMLFormElement;
      const select = form.querySelector("select") as HTMLSelectElement;
      await step(() => {
        select.value = "owner/repo";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const input = form.querySelector("input:not([type])") as HTMLInputElement;
      await step(() => typeInto(input, "Main app"));
      net.answer("POST /api/projects", {
        status: 201,
        body: { project: project(me.id) },
      });
      await step(() => button(form, "Create project").click());
      await settle();
      expect(net.sent("POST /api/projects").map((r) => r.body)).toEqual([
        {
          name: "Main app",
          repo: "owner/repo",
          huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
          githubIdentity: "creator",
          nestedIncus: false,
        },
      ]);
    });
  });
});
