import { describe, expect, test } from "bun:test";
import {
  type ServicesReport,
  servicesReportExamples,
} from "@holographic-donkey/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { ServicesPanel } from "./ServicesPanel.tsx";

const updatedAt = "2026-12-12T15:05:00.000Z";

function render(report: ServicesReport) {
  const markup = renderToStaticMarkup(
    <ServicesPanel services={{ ...report, updatedAt }} />,
  );
  // One string per service row, by name.
  const rows = new Map(
    markup
      .split("<tr data-service=")
      .slice(1)
      .map((row) => [row.slice(1, row.indexOf('"', 1)), row] as const),
  );
  return { markup, rows };
}

describe("ServicesPanel", () => {
  test("shows nothing before the first report", () => {
    expect(renderToStaticMarkup(<ServicesPanel services={null} />)).toBe("");
  });

  test("shows each service's state, port, restarts, and message", () => {
    const { markup, rows } = render(servicesReportExamples.everyState);
    expect([...rows.keys()]).toEqual([
      "web",
      "api",
      "worker",
      "docs",
      "db-admin",
    ]);
    const cells = (name: string) =>
      [...(rows.get(name) ?? "").matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) =>
        (m[1] ?? "").replace(/<[^>]+>/g, ""),
      );
    expect(cells("web")).toEqual([
      "webPortal: App (The Vite dev server)",
      "Ready",
      "5173",
      "0",
      "",
    ]);
    expect(cells("api")).toEqual(["api", "Starting", "3000", "1", ""]);
    expect(cells("worker")).toEqual([
      "worker",
      "Failed",
      "None",
      "10",
      "The command exited with status 3.",
    ]);
    expect(cells("docs")).toEqual([
      "docsPortal: Docs",
      "Stopped",
      "20417",
      "0",
      "",
    ]);
    expect(cells("db-admin")).toEqual([
      "db-admin",
      "Unhealthy",
      "8080",
      "0",
      "GET /healthz returned 503 three times in a row.",
    ]);
    // Each state has its own class, so each has its own color.
    for (const state of ["ready", "starting", "failed", "stopped", "unhealthy"])
      expect(markup).toContain(`service-state service-${state}`);
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain("has no services");
  });

  test("puts the full text of a long portal title in its tooltip", () => {
    const [web] = servicesReportExamples.everyState.services;
    if (!web) throw new Error("no web service");
    const title = `Storybook <design-system> ${"x".repeat(170)}`;
    const { rows } = render({
      configError: null,
      services: [{ ...web, portal: { title, description: "Docs & demos" } }],
    });
    // The CSS cuts the line with an ellipsis, so the markup has all of it.
    const full = `Portal: Storybook &lt;design-system&gt; ${"x".repeat(170)} (Docs &amp; demos)`;
    expect(rows.get("web")).toContain(
      `<div class="service-portal muted small" title="${full}">${full}</div>`,
    );
  });

  test("shows a config error, and not the no-services text", () => {
    const { markup, rows } = render(servicesReportExamples.configError);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(
      ".amp/services.yaml: services.Web: expected up to 32 lowercase letters, digits, and -",
    );
    expect(markup).not.toContain("has no services");
    expect(rows.size).toBe(0);
  });

  test("shows a config error above the services the husk still reports", () => {
    const [web] = servicesReportExamples.everyState.services;
    if (!web) throw new Error("no web service");
    const { markup, rows } = render({
      configError: "bad YAML",
      services: [web],
    });
    expect(markup).toContain("bad YAML");
    expect([...rows.keys()]).toEqual(["web"]);
  });

  test("says when the repo has no services", () => {
    const { markup, rows } = render(servicesReportExamples.none);
    expect(markup).toContain("This repo has no services.");
    expect(rows.size).toBe(0);
    expect(markup).not.toContain("<table");
  });
});
