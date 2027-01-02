import { expect, test } from "bun:test";
import {
  HARNESS_CAPABILITIES,
  HarnessSchema,
} from "@holographic-donkey/protocol";
import { claudeCodeHarness } from "./claude-code.ts";
import { opencodeHarness } from "./opencode.ts";
import { piHarness } from "./pi.ts";

// #1068: the web takes the capabilities of each harness from
// HARNESS_CAPABILITIES, so each harness in the runner must report the same.
test("each harness in the runner has the capabilities of HARNESS_CAPABILITIES", () => {
  const harnesses = [
    claudeCodeHarness({
      claudePath: "/bin/false",
      cwd: "/tmp",
      anthropicBaseUrl: "http://127.0.0.1:1",
      apiKeyHelper: "helper",
    }),
    opencodeHarness({
      opencodePath: "/bin/false",
      cwd: "/tmp",
      anthropicBaseUrl: "http://127.0.0.1:1",
      modelsPath: "/dev/null",
    }),
    piHarness({
      piPath: "/bin/false",
      cwd: "/tmp",
      anthropicBaseUrl: "http://127.0.0.1:1",
      apiKeyHelper: "helper",
    }),
  ];
  for (const harness of harnesses) {
    const id = HarnessSchema.parse(harness.id);
    expect(HARNESS_CAPABILITIES[id]).not.toBeNull();
    expect<unknown>(harness.capabilities).toEqual(HARNESS_CAPABILITIES[id]);
  }
  // A harness that is in the table must be in the runner, or be null.
  const ids = new Set(harnesses.map((h) => h.id));
  for (const id of HarnessSchema.options) {
    if (!ids.has(id)) expect(HARNESS_CAPABILITIES[id]).toBeNull();
  }
});
