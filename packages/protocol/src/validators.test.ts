import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import {
  AgentRunnerInputSchema,
  AgentRunnerOutputLineSchema,
  AgentRunnerOutputSchema,
  EffortSchema,
  type RunnerAccepts,
  RunnerAcceptsSchema,
  RunnerHelloSchema,
  RunnerTurnEventSchema,
  TURN_START_OPTIONAL_FIELDS,
  TurnAckSchema,
  TurnDroppedSchema,
  TurnEndedSchema,
  TurnEventSchema,
  TurnResumeSchema,
  type TurnStart,
  TurnStartedSchema,
  TurnStartSchema,
  TurnStopSchema,
  withAcceptedFields,
} from "./agent-events.ts";
import { servicesReportExamples } from "./fixtures.ts";
import {
  CapacityMessageSchema,
  ControlPlaneMessageSchema,
  EnvRequestSchema,
  EnvResponseSchema,
  HeartbeatSchema,
  HostMessageSchema,
  HuskServicesReportSchema,
  HuskStateReportSchema,
  JobAckSchema,
  JobMessageSchema,
  JobResultMessageSchema,
  RegisterAcceptedSchema,
  RegisterRejectedSchema,
  RegisterSchema,
  ServiceNameSchema,
  ServicesReportSchema,
  StreamCloseSchema,
  StreamCreditSchema,
  StreamOpenSchema,
  TemplatesPruneSchema,
  TerminalResizeSchema,
  TokenRequestSchema,
  TokenResponseSchema,
} from "./host-protocol.ts";
import {
  PortalUrlPatternSchema,
  portalUrlFor,
  RelayTokenRequestSchema,
  RelayTokenResponseSchema,
  relayTokenStatus,
} from "./husk.ts";
import {
  GithubTokenRequestSchema,
  GithubTokenResponseSchema,
  generateTurnToken,
  IdSchema,
  ProjectSchema,
  TurnTokenClaimsSchema,
  TurnTokenResponseSchema,
  TurnTokenSchema,
} from "./projects.ts";
import {
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  encodeStreamFrame,
  ProtocolError,
} from "./wire.ts";

const at = "2026-12-10T02:15:54.498Z";
const token = generateTurnToken();
const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator",
  nestedIncus: false,
};

// Each message with one valid example and one malformed copy of it. Every
// malformed example breaks one thing a sender could plausibly get wrong.
const cases: [string, z.ZodType, unknown, unknown][] = [
  // Host protocol: connection
  [
    "register",
    RegisterSchema,
    {
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.1.0",
      protocolVersion: 1,
      instanceKind: "vm",
      husks: [{ huskId: "husk-1", state: "paused" }],
    },
    {
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.1.0",
      protocolVersion: "1",
      instanceKind: "vm",
      husks: [],
    },
  ],
  [
    "register.accepted",
    RegisterAcceptedSchema,
    { type: "register.accepted", heartbeatIntervalMs: 10000 },
    { type: "register.accepted" },
  ],
  [
    "register.rejected",
    RegisterRejectedSchema,
    {
      type: "register.rejected",
      reason: "incompatible-protocol",
      message: "needs version 1",
      requiredProtocolVersion: 1,
    },
    { type: "register.rejected", reason: "too old", message: "no" },
  ],
  [
    "heartbeat",
    HeartbeatSchema,
    { type: "heartbeat", sentAt: at },
    { type: "heartbeat", sentAt: "yesterday" },
  ],
  [
    "capacity",
    CapacityMessageSchema,
    {
      type: "capacity",
      capacity: {
        cpus: { total: 16, free: 12 },
        memoryMiB: { total: 63488, free: 40000 },
        diskGiB: { total: 50, free: 30 },
        gpus: [{ id: "0000:06:00.0", model: "RTX 3060", free: true }],
      },
    },
    {
      type: "capacity",
      capacity: {
        cpus: { total: 16, free: 12 },
        memoryMiB: { total: 63488, free: 40000 },
        diskGiB: { total: 50, free: 30 },
      },
    },
  ],
  // Host protocol: jobs
  [
    "job (spawn)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-1",
      job: {
        kind: "spawn",
        huskId: "husk-1",
        project,
        template: "template-project-1",
        size: project.huskSize,
        gpus: 0,
      },
    },
    {
      type: "job",
      job: {
        kind: "spawn",
        huskId: "husk-1",
        project,
        template: "t",
        size: project.huskSize,
        gpus: 0,
      },
    },
  ],
  [
    "job (pause)",
    JobMessageSchema,
    { type: "job", jobId: "job-2", job: { kind: "pause", huskId: "husk-1" } },
    { type: "job", jobId: "job-2", job: { kind: "pause" } },
  ],
  [
    "job (wake)",
    JobMessageSchema,
    { type: "job", jobId: "job-3", job: { kind: "wake", huskId: "husk-1" } },
    { type: "job", jobId: "job-3", job: { kind: "resume", huskId: "husk-1" } },
  ],
  [
    "job (delete)",
    JobMessageSchema,
    { type: "job", jobId: "job-4", job: { kind: "delete", huskId: "husk-1" } },
    { type: "job", jobId: "", job: { kind: "delete", huskId: "husk-1" } },
  ],
  [
    "job (spawn with restoreFrom)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-7",
      job: {
        kind: "spawn",
        huskId: "husk-2",
        project,
        template: "template-project-1",
        size: project.huskSize,
        gpus: 0,
        restoreFrom: "husk-1",
      },
    },
    {
      type: "job",
      jobId: "job-7",
      job: {
        kind: "spawn",
        huskId: "husk-2",
        project,
        template: "template-project-1",
        size: project.huskSize,
        gpus: 0,
        restoreFrom: "",
      },
    },
  ],
  [
    "job (stop)",
    JobMessageSchema,
    { type: "job", jobId: "job-8", job: { kind: "stop", huskId: "husk-1" } },
    { type: "job", jobId: "job-8", job: { kind: "stop" } },
  ],
  [
    "job (delete with keepBackup)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-9",
      job: { kind: "delete", huskId: "husk-1", keepBackup: true },
    },
    {
      type: "job",
      jobId: "job-9",
      job: { kind: "delete", huskId: "husk-1", keepBackup: "yes" },
    },
  ],
  [
    "job.result (spawn)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: true,
        output: { kind: "spawn", huskId: "husk-2", restored: true },
      },
    },
    {
      type: "job.result",
      jobId: "job-7",
      result: { ok: true, output: { kind: "spawn", huskId: "husk-2" } },
    },
  ],
  [
    "job.result (stop)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-8",
      result: {
        ok: true,
        output: {
          kind: "stop",
          huskId: "husk-1",
          backup: { bytes: 52_428_800, dropped: ["untracked"] },
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-8",
      result: { ok: true, output: { kind: "stop", huskId: "husk-1" } },
    },
  ],
  [
    "job.result (stop without a backup)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-8",
      result: {
        ok: true,
        output: { kind: "stop", huskId: "husk-1", backup: null },
      },
    },
    {
      type: "job.result",
      jobId: "job-8",
      result: {
        ok: true,
        output: {
          kind: "stop",
          huskId: "husk-1",
          backup: { bytes: -1, dropped: [] },
        },
      },
    },
  ],
  [
    "job.result (no-template)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: {
          code: "no-template",
          message: "template tpl-1a2b3c4d was made from another husk-base",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: { code: "template-missing", message: "no template" },
      },
    },
  ],
  [
    "job.result (no-capacity at the awake limit)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: {
          code: "no-capacity",
          message: "The host has its planned number of awake husks (2).",
          reason: "awake-limit",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: {
          code: "no-capacity",
          message: "The host has its planned number of awake husks (2).",
          reason: "awake",
        },
      },
    },
  ],
  [
    "job.result (plain no-capacity)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: { code: "no-capacity", message: "the project has no room" },
      },
    },
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: {
          code: "no-capacity",
          message: "the project has no room",
          reason: null,
        },
      },
    },
  ],
  [
    "job.result (restore-failed)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-9",
      result: {
        ok: false,
        error: {
          code: "restore-failed",
          message: "the restore failed in the husk: git fetch origin failed",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-9",
      result: {
        ok: false,
        error: { code: "restore-failed", message: "" },
      },
    },
  ],
  [
    "job (exec)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-5",
      job: {
        kind: "exec",
        huskId: "husk-1",
        command: ["git", "status"],
        cwd: "/root/repo",
      },
    },
    {
      type: "job",
      jobId: "job-5",
      job: { kind: "exec", huskId: "husk-1", command: "git status" },
    },
  ],
  [
    "job (build-template)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 0,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "main",
        secretsVersion: 0,
      },
    },
  ],
  [
    "job (build-template without a secrets version)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 3,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: { kind: "build-template", project, baseCommit: "a".repeat(40) },
    },
  ],
  [
    "job (build-template with a negative secrets version)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 1,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: -1,
      },
    },
  ],
  [
    "job (build-template with a fractional secrets version)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 1,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 1.5,
      },
    },
  ],
  [
    "job.result (build-template)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-6",
      result: {
        ok: true,
        output: { kind: "build-template", template: "template-project-1" },
      },
    },
    {
      type: "job.result",
      jobId: "job-6",
      result: { ok: true, output: { kind: "build-template" } },
    },
  ],
  [
    "job.result (failed build-template)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-6",
      result: {
        ok: false,
        error: {
          code: "internal",
          message: ".agents/setup failed with exit code 1",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-6",
      result: { ok: false, error: { code: "internal", message: "" } },
    },
  ],
  [
    "job.result",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-5",
      result: {
        ok: true,
        output: {
          kind: "exec",
          huskId: "husk-1",
          exitCode: 0,
          stdout: "",
          stderr: "",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-5",
      result: { ok: false, output: { kind: "pause", huskId: "husk-1" } },
    },
  ],
  [
    "job.ack",
    JobAckSchema,
    { type: "job.ack", jobId: "job-5" },
    { type: "job.ack", jobId: 5 },
  ],
  // Host protocol: husk state
  [
    "husk.state",
    HuskStateReportSchema,
    {
      type: "husk.state",
      huskId: "husk-1",
      state: "failed",
      reason: "disk full",
      at,
    },
    { type: "husk.state", huskId: "husk-1", state: "failed", at },
  ],
  [
    "husk.services",
    HuskServicesReportSchema,
    {
      type: "husk.services",
      huskId: "husk-1",
      ...servicesReportExamples.everyState,
      at,
    },
    { type: "husk.services", huskId: "husk-1", services: [], at },
  ],
  // Host protocol: streams
  [
    "stream.open (terminal)",
    StreamOpenSchema,
    {
      type: "stream.open",
      kind: "terminal",
      channelId: 1,
      huskId: "husk-1",
      session: "dev",
      cols: 80,
      rows: 24,
    },
    {
      type: "stream.open",
      kind: "terminal",
      channelId: 1,
      huskId: "husk-1",
      session: "dev",
    },
  ],
  [
    "stream.open (portal)",
    StreamOpenSchema,
    {
      type: "stream.open",
      kind: "portal",
      channelId: 2,
      huskId: "husk-1",
      port: 3000,
    },
    {
      type: "stream.open",
      kind: "portal",
      channelId: 2,
      huskId: "husk-1",
      port: 70000,
    },
  ],
  [
    "stream.open (agent-events)",
    StreamOpenSchema,
    {
      type: "stream.open",
      kind: "agent-events",
      channelId: 3,
      huskId: "husk-1",
    },
    {
      type: "stream.open",
      kind: "agent-events",
      channelId: 0,
      huskId: "husk-1",
    },
  ],
  [
    "stream.close",
    StreamCloseSchema,
    { type: "stream.close", channelId: 1, reason: "husk paused" },
    { type: "stream.close", channelId: 1.5 },
  ],
  [
    "stream.credit",
    StreamCreditSchema,
    { type: "stream.credit", channelId: 1, bytes: 4096 },
    { type: "stream.credit", channelId: 1, bytes: -4096 },
  ],
  [
    "terminal.resize",
    TerminalResizeSchema,
    { type: "terminal.resize", channelId: 1, cols: 120, rows: 40 },
    { type: "terminal.resize", channelId: 1, cols: 0, rows: 40 },
  ],
  [
    "templates.prune",
    TemplatesPruneSchema,
    {
      type: "templates.prune",
      deletedProjectIds: ["5cc8df94-6a1f-4c2e-9b3d-2f0e8a7c1d45"],
    },
    { type: "templates.prune", deletedProjectIds: ["project-1"] },
  ],
  // Host protocol: token relay
  [
    "token.request (turn)",
    TokenRequestSchema,
    {
      type: "token.request",
      requestId: "r1",
      huskId: "husk-1",
      request: { kind: "turn" },
    },
    { type: "token.request", requestId: "r1", request: { kind: "turn" } },
  ],
  [
    "token.request (turn) naming its turn (#616)",
    TokenRequestSchema,
    {
      type: "token.request",
      requestId: "r1",
      huskId: "husk-1",
      request: { kind: "turn", turnId: "turn-1" },
    },
    {
      type: "token.request",
      requestId: "r1",
      huskId: "husk-1",
      request: { kind: "turn", turnId: "" },
    },
  ],
  [
    "token.request (github) naming its turn (#616)",
    TokenRequestSchema,
    {
      type: "token.request",
      requestId: "r2",
      huskId: "husk-1",
      request: {
        kind: "github",
        repo: "ceceradio/holographic-donkey",
        permission: "write",
        turnId: "turn-1",
      },
    },
    {
      type: "token.request",
      requestId: "r2",
      huskId: "husk-1",
      request: {
        kind: "github",
        repo: "ceceradio/holographic-donkey",
        permission: "write",
        turnId: "t".repeat(129),
      },
    },
  ],
  [
    "token.request (github)",
    TokenRequestSchema,
    {
      type: "token.request",
      requestId: "r2",
      huskId: "husk-1",
      request: {
        kind: "github",
        repo: "ceceradio/holographic-donkey",
        permission: "write",
      },
    },
    {
      type: "token.request",
      requestId: "r2",
      huskId: "husk-1",
      request: {
        kind: "github",
        repo: "holographic-donkey",
        permission: "write",
      },
    },
  ],
  [
    "token.response",
    TokenResponseSchema,
    {
      type: "token.response",
      requestId: "r1",
      response: { ok: true, kind: "turn", token, expiresAt: at },
    },
    {
      type: "token.response",
      requestId: "r1",
      response: {
        ok: true,
        kind: "turn",
        token: "sk-ant-api03-real-key",
        expiresAt: at,
      },
    },
  ],
  // Agent events
  [
    "turn.start",
    TurnStartSchema,
    {
      type: "turn.start",
      threadId: "thread-1",
      turnId: "turn-1",
      senderUserId: "user-alice",
      text: "Fix the login bug",
      resumeSessionId: null,
      model: null,
      ghToken: "test-gh-token-not-real",
    },
    {
      type: "turn.start",
      threadId: "thread-1",
      turnId: "turn-1",
      senderUserId: "user-alice",
      text: "Fix the login bug",
      model: null,
      ghToken: null,
    },
  ],
  [
    "turn.resume",
    TurnResumeSchema,
    { type: "turn.resume", turns: [{ turnId: "turn-1", afterSeq: 2 }] },
    { type: "turn.resume", turns: [{ turnId: "turn-1", afterSeq: -1 }] },
  ],
  [
    "turn.stop",
    TurnStopSchema,
    { type: "turn.stop", turnId: "turn-1", outcome: { status: "cancelled" } },
    { type: "turn.stop", turnId: "turn-1", outcome: { status: "completed" } },
  ],
  [
    "turn.ack",
    TurnAckSchema,
    { type: "turn.ack", turnId: "turn-1" },
    { type: "turn.ack" },
  ],
  [
    "turn.started",
    TurnStartedSchema,
    {
      type: "turn.started",
      turnId: "turn-1",
      threadId: "thread-1",
      senderUserId: "user-alice",
    },
    { type: "turn.started", turnId: "turn-1", threadId: "thread-1" },
  ],
  [
    "turn.event",
    TurnEventSchema,
    {
      type: "turn.event",
      turnId: "turn-1",
      seq: 1,
      event: { type: "future_event", x: 1 },
    },
    { type: "turn.event", turnId: "turn-1", event: { type: "assistant" } },
  ],
  [
    "runner turn.event",
    RunnerTurnEventSchema,
    {
      type: "turn.event",
      turnId: "turn-1",
      seq: 1,
      event: { type: "future_event", x: 1 },
    },
    {
      type: "turn.event",
      turnId: "turn-1",
      event: { type: "future_event", x: 1 },
    },
  ],
  [
    "turn.dropped",
    TurnDroppedSchema,
    {
      type: "turn.dropped",
      turnId: "turn-1",
      dropped: 3,
      afterSeq: 2,
      throughSeq: 5,
    },
    {
      type: "turn.dropped",
      turnId: "turn-1",
      dropped: 0,
      afterSeq: 2,
      throughSeq: 2,
    },
  ],
  [
    "runner output",
    AgentRunnerOutputSchema,
    {
      type: "turn.dropped",
      turnId: "turn-1",
      dropped: 1,
      afterSeq: 0,
      throughSeq: 1,
    },
    {
      type: "turn.event",
      turnId: "turn-1",
      event: { type: "future_event", x: 1 },
    },
  ],
  [
    "runner.hello",
    RunnerHelloSchema,
    { type: "runner.hello" },
    { type: "runner.hello", turnStartFields: [] },
  ],
  [
    "runner.accepts",
    RunnerAcceptsSchema,
    {
      type: "runner.accepts",
      turnStartFields: ["effort", "some-future-field"],
    },
    { type: "runner.accepts" },
  ],
  [
    "runner output line",
    AgentRunnerOutputLineSchema,
    { type: "runner.accepts", turnStartFields: [] },
    { type: "runner.hello" },
  ],
  [
    "turn.ended",
    TurnEndedSchema,
    {
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "failed", reason: "credential rejected" },
    },
    { type: "turn.ended", turnId: "turn-1", outcome: { status: "failed" } },
  ],
  // In-husk relay endpoint
  [
    "relay POST /token body (turn)",
    RelayTokenRequestSchema,
    { kind: "turn" },
    { kind: "turn", huskId: "husk-2" },
  ],
  [
    "relay POST /token body (turn), which names no turn (#616)",
    RelayTokenRequestSchema,
    { kind: "turn" },
    { kind: "turn", turnId: "turn-1" },
  ],
  [
    "relay POST /token body (github), which names no turn (#616)",
    RelayTokenRequestSchema,
    {
      kind: "github",
      repo: "ceceradio/holographic-donkey",
      permission: "read",
    },
    {
      kind: "github",
      repo: "ceceradio/holographic-donkey",
      permission: "read",
      turnId: "turn-1",
    },
  ],
  [
    "relay POST /token body (github)",
    RelayTokenRequestSchema,
    {
      kind: "github",
      repo: "ceceradio/holographic-donkey",
      permission: "read",
    },
    { kind: "github", repo: "holographic-donkey", permission: "read" },
  ],
  [
    "relay POST /token response",
    RelayTokenResponseSchema,
    { ok: true, kind: "turn", token, expiresAt: at },
    { ok: true, kind: "turn", token: "not-a-turn-token", expiresAt: at },
  ],
  // Projects and identities
  ["project", ProjectSchema, project, { ...project, githubIdentity: "app" }],
  [
    "project without nestedIncus",
    ProjectSchema,
    project,
    { ...project, nestedIncus: undefined },
  ],
  ["turn token", TurnTokenSchema, token, "eyJhbGciOiJIUzI1NiJ9.e30.sig"],
  [
    "turn token claims",
    TurnTokenClaimsSchema,
    {
      turnId: "turn-1",
      threadId: "thread-1",
      senderUserId: "user-alice",
      expiresAt: at,
    },
    { turnId: "turn-1", threadId: "thread-1", expiresAt: at },
  ],
  [
    "turn token response",
    TurnTokenResponseSchema,
    { token, expiresAt: at },
    { token },
  ],
  // Host protocol: secrets
  [
    "env.request",
    EnvRequestSchema,
    { type: "env.request", requestId: "env-1", huskId: "husk-1" },
    { type: "env.request", requestId: "env-1" },
  ],
  [
    "env.response",
    EnvResponseSchema,
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [{ name: "NPM_TOKEN", value: "test-token-not-real" }],
      portalUrl: "https://t-1-p{port}.local/",
      threadId: "t-1",
    },
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [{ name: "NPM-TOKEN", value: "test-token-not-real" }],
      portalUrl: "https://t-1-p{port}.local/",
      threadId: "t-1",
    },
  ],
  [
    "env.response (a name twice)",
    EnvResponseSchema,
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [],
      portalUrl: null,
      threadId: null,
    },
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [
        { name: "A", value: "1" },
        { name: "A", value: "2" },
      ],
      portalUrl: null,
      threadId: null,
    },
  ],
  [
    "env.response (error)",
    EnvResponseSchema,
    {
      type: "env.response",
      requestId: "env-1",
      ok: false,
      error: { code: "husk-not-found", message: "This host has no such husk." },
    },
    {
      type: "env.response",
      requestId: "env-1",
      ok: false,
      error: { code: "no-active-turn", message: "no" },
    },
  ],
  [
    "GitHub token request",
    GithubTokenRequestSchema,
    { repo: "ceceradio/holographic-donkey", permission: "read" },
    { repo: "ceceradio/holographic-donkey", permission: "admin" },
  ],
  [
    "GitHub token response",
    GithubTokenResponseSchema,
    {
      token: "ghs_x",
      expiresAt: at,
      identity: { kind: "bot", login: "hd[bot]" },
    },
    { token: "ghs_x", expiresAt: at, identity: { kind: "bot" } },
  ],
];

describe("every message has a validator", () => {
  for (const [name, schema, valid, malformed] of cases) {
    test(`${name} accepts a valid example and rejects a malformed one`, () => {
      expect(schema.safeParse(valid).success).toBe(true);
      expect(schema.safeParse(malformed).success).toBe(false);
    });
  }
});

test("the direction unions accept only their own side's messages", () => {
  const register = cases[0]?.[2];
  const job = cases[5]?.[2];
  expect(HostMessageSchema.safeParse(register).success).toBe(true);
  expect(ControlPlaneMessageSchema.safeParse(register).success).toBe(false);
  expect(ControlPlaneMessageSchema.safeParse(job).success).toBe(true);
  expect(HostMessageSchema.safeParse(job).success).toBe(false);
  expect(
    AgentRunnerInputSchema.safeParse({
      type: "turn.ended",
      turnId: "t",
      outcome: { status: "completed" },
    }).success,
  ).toBe(false);
});

test("env messages travel only from the host agent to the control plane and back", () => {
  const request = { type: "env.request", requestId: "env-1", huskId: "h" };
  const response = {
    type: "env.response",
    requestId: "env-1",
    ok: true,
    entries: [],
    portalUrl: null,
    threadId: null,
  };
  expect(HostMessageSchema.safeParse(request).success).toBe(true);
  expect(ControlPlaneMessageSchema.safeParse(request).success).toBe(false);
  expect(ControlPlaneMessageSchema.safeParse(response).success).toBe(true);
  expect(HostMessageSchema.safeParse(response).success).toBe(false);
});

test("an env.response with ok: true needs portalUrl and threadId, and each can be null", () => {
  const answer = {
    type: "env.response",
    requestId: "env-1",
    ok: true,
    entries: [],
    portalUrl: "https://t-1-p{port}.local/",
    threadId: "t-1",
  };
  const parse = (value: object) => EnvResponseSchema.safeParse(value).success;
  expect(parse(answer)).toBe(true);
  expect(parse({ ...answer, portalUrl: null, threadId: null })).toBe(true);
  const { portalUrl: _, ...noPortalUrl } = answer;
  expect(parse(noPortalUrl)).toBe(false);
  const { threadId: __, ...noThreadId } = answer;
  expect(parse(noThreadId)).toBe(false);
  expect(parse({ ...answer, portalUrl: "https://t-1-p8080.local/" })).toBe(
    false,
  );
  expect(parse({ ...answer, threadId: "" })).toBe(false);
});

test("a portal URL pattern is an https origin with {port} once, in the first host label", () => {
  const valid = [
    "https://t-p{port}.local/",
    "https://0f6e2b1c-1111-4222-8333-444455556666-p{port}.husks.example.com/",
    "https://{port}.local/",
    "https://p{port}/",
    `https://${"a".repeat(300 - "https://-p{port}.local/".length)}-p{port}.local/`,
  ];
  for (const pattern of valid) {
    expect([
      pattern,
      PortalUrlPatternSchema.safeParse(pattern).success,
    ]).toEqual([pattern, true]);
  }
  const refused = [
    "http://x-p{port}.local/",
    "https://x-p.local/",
    "https://x-p{port}-{port}.local/",
    "https://x.p{port}.local/",
    "https://x-p{port}.local/app/",
    "https://x-p{port}.local/?a=1",
    "https://x-p{port}.local/#a",
    "https://u@x-p{port}.local/",
    "https://u:p@x-p{port}.local/",
    "https://:p@x-p{port}.local/",
    "https://x-p{port}.local:8443/",
    "https://x-p{port}.local",
    "https://X-p{port}.local/",
    "https://x-p{port}.local/{port}",
    "https://x p{port}.local/",
    `https://${"a".repeat(301 - "https://-p{port}.local/".length)}-p{port}.local/`,
  ];
  for (const pattern of refused) {
    expect([
      pattern,
      PortalUrlPatternSchema.safeParse(pattern).success,
    ]).toEqual([pattern, false]);
  }
});

test("portalUrlFor() puts the port in place of {port}", () => {
  expect(portalUrlFor("https://t-p{port}.local/", 5173)).toBe(
    "https://t-p5173.local/",
  );
  // The port goes in the host only, never in a second place.
  expect(portalUrlFor("https://t1-p{port}.p1.local/", 80)).toBe(
    "https://t1-p80.p1.local/",
  );
});

test("templates.prune takes 0 to 10000 project UUIDs, and only the control plane sends it", () => {
  const prune = (deletedProjectIds: string[]) => ({
    type: "templates.prune",
    deletedProjectIds,
  });
  const ids = (n: number) =>
    Array.from({ length: n }, () => crypto.randomUUID());
  expect(ControlPlaneMessageSchema.safeParse(prune([])).success).toBe(true);
  expect(ControlPlaneMessageSchema.safeParse(prune(ids(10_000))).success).toBe(
    true,
  );
  expect(ControlPlaneMessageSchema.safeParse(prune(ids(10_001))).success).toBe(
    false,
  );
  for (const id of [
    "",
    "5cc8df94",
    "tpl-5cc8df94-d290b669ce34-s0",
    "5cc8df94-6a1f-4c2e-9b3d-2f0e8a7c1d45/..",
    " 5cc8df94-6a1f-4c2e-9b3d-2f0e8a7c1d45",
  ]) {
    expect(
      ControlPlaneMessageSchema.safeParse(prune([crypto.randomUUID(), id]))
        .success,
    ).toBe(false);
  }
  expect(HostMessageSchema.safeParse(prune([])).success).toBe(false);
});

test("restoreFrom takes only a husk ID, never a path", () => {
  const job = (restoreFrom: string) => ({
    type: "job",
    jobId: "job-7",
    job: {
      kind: "spawn",
      huskId: "husk-2",
      project,
      template: "template-project-1",
      size: project.huskSize,
      gpus: 0,
      restoreFrom,
    },
  });
  for (const id of ["husk-1", "0b9f6c2e-4a7d-4e1b-9c3a-2f5d8e6b1a90", "a_b"]) {
    expect(JobMessageSchema.safeParse(job(id)).success).toBe(true);
  }
  for (const id of [
    "../jobs.json",
    "..",
    ".",
    "/etc/passwd",
    "a/b",
    "a\\b",
    "husk-1.bak",
    "~husk",
    "husk 1",
    "husk-1\n",
    "a".repeat(129),
  ]) {
    expect(JobMessageSchema.safeParse(job(id)).success).toBe(false);
  }
});

test("a job's huskId is never a path", () => {
  const ok = (job: object) =>
    JobMessageSchema.safeParse({ type: "job", jobId: "job-1", job }).success;
  for (const huskId of ["../jobs.json", "/etc/passwd", "a/b", "husk-1.bak"]) {
    expect(ok({ kind: "stop", huskId })).toBe(false);
    expect(ok({ kind: "delete", huskId, keepBackup: true })).toBe(false);
    expect(ok({ kind: "wake", huskId })).toBe(false);
  }
  expect(ok({ kind: "stop", huskId: "husk-1" })).toBe(true);
  expect(
    ok({ kind: "delete", huskId: "0b9f6c2e-4a7d-4e1b-9c3a-2f5d8e6b1a90" }),
  ).toBe(true);
  expect(
    JobResultMessageSchema.safeParse({
      type: "job.result",
      jobId: "job-1",
      result: {
        ok: true,
        output: { kind: "stop", huskId: "../jobs.json", backup: null },
      },
    }).success,
  ).toBe(false);
});

test("a terminal open takes only a plain tmux session name", () => {
  const ok = (session: string) =>
    StreamOpenSchema.safeParse({
      type: "stream.open",
      kind: "terminal",
      channelId: 1,
      huskId: "husk-1",
      session,
      cols: 80,
      rows: 24,
    }).success;
  expect(ok("main")).toBe(true);
  expect(ok("a_b-1")).toBe(true);
  expect(ok("a".repeat(32))).toBe(true);
  for (const session of ["", "a:b", "a.b", "a b", "a".repeat(33)]) {
    expect(ok(session)).toBe(false);
  }
});

test("a terminal size is at most 1000 columns and 500 rows", () => {
  const open = (cols: number, rows: number) =>
    StreamOpenSchema.safeParse({
      type: "stream.open",
      kind: "terminal",
      channelId: 1,
      huskId: "husk-1",
      session: "main",
      cols,
      rows,
    }).success;
  const resize = (cols: number, rows: number) =>
    TerminalResizeSchema.safeParse({
      type: "terminal.resize",
      channelId: 1,
      cols,
      rows,
    }).success;
  for (const ok of [open, resize]) {
    expect(ok(1000, 500)).toBe(true);
    expect(ok(1001, 24)).toBe(false);
    expect(ok(80, 501)).toBe(false);
  }
});

test("a stream open of every kind refuses a path as a husk ID", () => {
  const opens = [
    { kind: "terminal", session: "main", cols: 80, rows: 24 },
    { kind: "portal", port: 3000 },
    { kind: "agent-events" },
  ];
  for (const open of opens) {
    const ok = (huskId: string) =>
      StreamOpenSchema.safeParse({
        type: "stream.open",
        channelId: 1,
        huskId,
        ...open,
      }).success;
    expect(ok("husk-1")).toBe(true);
    expect(ok("../x")).toBe(false);
  }
});

test("register takes each instance kind, and refuses no kind or another kind", () => {
  const register = {
    type: "register",
    hostId: "chocolate",
    hostAgentVersion: "0.1.0",
    protocolVersion: 1,
    husks: [],
  };
  for (const instanceKind of ["vm", "container"]) {
    expect(
      RegisterSchema.safeParse({ ...register, instanceKind }).success,
    ).toBe(true);
    expect(() =>
      decodeHostMessage(JSON.stringify({ ...register, instanceKind })),
    ).not.toThrow();
  }
  expect(RegisterSchema.safeParse(register).success).toBe(false);
  for (const instanceKind of ["lxc", "VM", "", null, 1]) {
    expect(
      RegisterSchema.safeParse({ ...register, instanceKind }).success,
    ).toBe(false);
  }
  expect(() => decodeHostMessage(JSON.stringify(register))).toThrow(
    ProtocolError,
  );
});

test("husk reports refuse a path as a husk ID, but token and env requests take a build job ID", () => {
  expect(
    HuskStateReportSchema.safeParse({
      type: "husk.state",
      huskId: "../jobs.json",
      state: "running",
      at,
    }).success,
  ).toBe(false);
  expect(
    RegisterSchema.safeParse({
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.0.0",
      protocolVersion: 4,
      instanceKind: "vm",
      husks: [{ huskId: "../jobs.json", state: "stopped" }],
    }).success,
  ).toBe(false);
  // In a build-template job, huskId holds the build job's ID, which can
  // contain ":".
  expect(
    TokenRequestSchema.safeParse({
      type: "token.request",
      requestId: "token-1",
      huskId: "build:abc",
      request: { kind: "github", repo: project.repo, permission: "read" },
    }).success,
  ).toBe(true);
  expect(
    EnvRequestSchema.safeParse({
      type: "env.request",
      requestId: "env-1",
      huskId: "build:abc",
    }).success,
  ).toBe(true);
});

test("turn.start takes null or a model alias, and nothing else", () => {
  const start = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: null,
    ghToken: null,
  };
  for (const model of [null, "opus", "sonnet", "haiku"] as const) {
    expect(TurnStartSchema.parse({ ...start, model }).model).toBe(model);
  }
  for (const model of ["", "Opus", "claude-opus-4-1", "default", undefined]) {
    expect(TurnStartSchema.safeParse({ ...start, model }).success).toBe(false);
  }
  expect(TurnStartSchema.safeParse(start).success).toBe(false);
});

test("turn.start takes an optional effort from five levels, and nothing else", () => {
  const start = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: null,
    model: null,
    ghToken: null,
  };
  const levels = ["low", "medium", "high", "xhigh", "max"] as const;
  for (const effort of levels) {
    expect(EffortSchema.parse(effort)).toBe(effort);
    expect(TurnStartSchema.parse({ ...start, effort }).effort).toBe(effort);
  }
  expect(TurnStartSchema.parse(start).effort).toBeUndefined();
  for (const effort of ["", "High", "ultracode", "default", "auto", null, 1]) {
    expect(EffortSchema.safeParse(effort).success).toBe(false);
    expect(TurnStartSchema.safeParse({ ...start, effort }).success).toBe(false);
  }
});

test("turn.start needs ghToken: null or a token that is not empty", () => {
  const start = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: null,
    model: null,
  };
  for (const ghToken of [null, "test-gh-token-not-real"]) {
    expect(TurnStartSchema.parse({ ...start, ghToken }).ghToken).toBe(ghToken);
  }
  for (const ghToken of ["", undefined, 1]) {
    expect(TurnStartSchema.safeParse({ ...start, ghToken }).success).toBe(
      false,
    );
  }
});

test("a stop output names only the known dropped parts", () => {
  const result = (dropped: string[]) => ({
    type: "job.result",
    jobId: "job-8",
    result: {
      ok: true,
      output: { kind: "stop", huskId: "husk-1", backup: { bytes: 1, dropped } },
    },
  });
  expect(
    JobResultMessageSchema.safeParse(result(["untracked", "orb-backup"]))
      .success,
  ).toBe(true);
  expect(JobResultMessageSchema.safeParse(result(["session"])).success).toBe(
    false,
  );
});

test("control messages reject unknown fields, so a typo fails loudly", () => {
  expect(
    JobAckSchema.safeParse({ type: "job.ack", jobId: "j", jobID: "j" }).success,
  ).toBe(false);
});

describe("the relay rejects malformed POST /token bodies", () => {
  const malformed: [string, unknown][] = [
    [
      "a token.request message",
      { type: "token.request", request: { kind: "turn" } },
    ],
    ["no kind", {}],
    ["an unknown kind", { kind: "ssh" }],
    // Secrets are not a token kind, so code in a husk cannot ask for them.
    ["an env request", { kind: "env" }],
    ["a github request without a repo", { kind: "github", permission: "read" }],
    [
      "a github request with an unknown permission",
      {
        kind: "github",
        repo: "ceceradio/holographic-donkey",
        permission: "admin",
      },
    ],
    ["a JSON string", "turn"],
  ];
  for (const [name, body] of malformed) {
    test(name, () => {
      expect(RelayTokenRequestSchema.safeParse(body).success).toBe(false);
    });
  }
});

describe("the permission gh of a GitHub token request (#993)", () => {
  const repo = "ceceradio/holographic-donkey";
  test("each schema accepts read, write, and gh", () => {
    for (const permission of ["read", "write", "gh"]) {
      expect(
        GithubTokenRequestSchema.safeParse({ repo, permission }).success,
      ).toBe(true);
      expect(
        RelayTokenRequestSchema.safeParse({ kind: "github", repo, permission })
          .success,
      ).toBe(true);
      expect(
        TokenRequestSchema.safeParse({
          type: "token.request",
          requestId: "r-1",
          huskId: "husk-1",
          request: { kind: "github", repo, permission, turnId: "turn-1" },
        }).success,
      ).toBe(true);
    }
  });
  test("each schema refuses every other permission", () => {
    for (const permission of ["admin", "GH", "gh ", "issues", "", null, 1]) {
      expect(
        GithubTokenRequestSchema.safeParse({ repo, permission }).success,
      ).toBe(false);
      expect(
        RelayTokenRequestSchema.safeParse({ kind: "github", repo, permission })
          .success,
      ).toBe(false);
      expect(
        TokenRequestSchema.safeParse({
          type: "token.request",
          requestId: "r-1",
          huskId: "husk-1",
          request: { kind: "github", repo, permission },
        }).success,
      ).toBe(false);
    }
  });
});

test("the relay status follows the token response", () => {
  const error = (code: "no-active-turn" | "repo-not-allowed" | "unavailable") =>
    relayTokenStatus({ ok: false, error: { code, message: "no" } });
  expect(
    relayTokenStatus({ ok: true, kind: "turn", token, expiresAt: at }),
  ).toBe(200);
  expect(error("no-active-turn")).toBe(403);
  expect(error("repo-not-allowed")).toBe(403);
  expect(error("unavailable")).toBe(503);
});

test("an Id refuses each control character, and takes the IDs in use (#659)", () => {
  for (const id of [
    "turn-1",
    "thread_01J5ABC",
    "0195f3c2-7b1e-7c3a-9e5d-2f4a6b8c0d1e",
    "build-job-42",
    "a b",
    "t\u00e9",
    "x".repeat(128),
  ]) {
    expect(IdSchema.safeParse(id).success).toBe(true);
  }
  const controls = [
    ...Array.from({ length: 0x20 }, (_, c) => String.fromCharCode(c)),
    "\u007f",
  ];
  for (const c of controls) {
    for (const id of [c, `turn${c}`, `${c}turn`, `tu${c}rn`]) {
      expect(IdSchema.safeParse(id).success).toBe(false);
    }
  }
  expect(IdSchema.safeParse("turn-1\r\nx-evil: 1").success).toBe(false);
  expect(IdSchema.safeParse("").success).toBe(false);
  expect(IdSchema.safeParse("x".repeat(129)).success).toBe(false);
});

test("turn tokens are random and opaque", () => {
  const tokens = new Set(Array.from({ length: 100 }, generateTurnToken));
  expect(tokens.size).toBe(100);
  for (const t of tokens)
    expect(TurnTokenSchema.safeParse(t).success).toBe(true);
});

describe("a husk services report", () => {
  const service = {
    name: "web",
    state: "ready",
    port: 5173,
    restarts: 0,
    message: null,
    since: at,
    portal: { title: "App" },
  };
  const report = (services: unknown[], huskId = "husk-1") =>
    HostMessageSchema.safeParse({
      type: "husk.services",
      huskId,
      configError: null,
      services,
      at,
    }).success;

  test("is a host message, and every example fixture is valid", () => {
    expect(report([service])).toBe(true);
    for (const example of Object.values(servicesReportExamples)) {
      expect(ServicesReportSchema.safeParse(example).success).toBe(true);
    }
  });

  test("refuses a service name with an upper-case letter or 33 characters", () => {
    expect(ServiceNameSchema.safeParse("a".repeat(32)).success).toBe(true);
    expect(ServiceNameSchema.safeParse("a".repeat(33)).success).toBe(false);
    expect(ServiceNameSchema.safeParse("Web").success).toBe(false);
    expect(ServiceNameSchema.safeParse("-web").success).toBe(false);
    expect(report([{ ...service, name: "Web" }])).toBe(false);
  });

  test("refuses 51 services", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...service, name: `s${i}` }));
    expect(report(many(50))).toBe(true);
    expect(report(many(51))).toBe(false);
  });

  test("refuses a message of 501 characters", () => {
    expect(report([{ ...service, message: "x".repeat(500) }])).toBe(true);
    expect(report([{ ...service, message: "x".repeat(501) }])).toBe(false);
  });

  test("refuses a portal with a url field", () => {
    expect(report([{ ...service, portal: null }])).toBe(true);
    expect(
      report([{ ...service, portal: { title: "App", description: "Vite" } }]),
    ).toBe(true);
    expect(
      report([
        {
          ...service,
          portal: { title: "App", url: "https://evil.example/" },
        },
      ]),
    ).toBe(false);
    expect(
      report([
        {
          ...service,
          portals: [{ title: "App", url: "https://evil.example/" }],
        },
      ]),
    ).toBe(false);
  });

  test("refuses a since value over 40 characters", () => {
    const fraction = (digits: number) =>
      `2026-12-10T02:15:54.${"4".repeat(digits)}Z`;
    expect(fraction(19).length).toBe(40);
    expect(report([{ ...service, since: fraction(19) }])).toBe(true);
    expect(report([{ ...service, since: fraction(20) }])).toBe(false);
    expect(report([{ ...service, since: fraction(200_000) }])).toBe(false);
  });

  test("refuses two services with the same name", () => {
    expect(report([service, { ...service, name: "api" }])).toBe(true);
    expect(report([service, { ...service, port: 3000 }])).toBe(false);
    expect(
      ServicesReportSchema.safeParse({
        configError: null,
        services: [service, service],
      }).success,
    ).toBe(false);
  });

  test("refuses a huskId of ../x", () => {
    expect(report([service], "../x")).toBe(false);
  });
});

describe("wire framing rejects malformed input", () => {
  test("a stream frame shorter than its header", () => {
    expect(() => decodeStreamFrame(new Uint8Array([0, 0, 1]))).toThrow(
      ProtocolError,
    );
  });
  test("a stream frame for channel 0", () => {
    expect(() =>
      decodeStreamFrame(encodeStreamFrame(0, new Uint8Array([1]))),
    ).toThrow(ProtocolError);
  });
  test("a control frame that is not JSON", () => {
    expect(() => decodeHostMessage("{not json")).toThrow(ProtocolError);
    expect(() => decodeControlPlaneMessage("register")).toThrow(ProtocolError);
  });
  test("a control frame that is JSON but no known message", () => {
    expect(() => decodeHostMessage('{"type":"job.ack","jobId":"j"}')).toThrow(
      ProtocolError,
    );
  });
  test("a stream frame round-trips its channel ID and payload", () => {
    const frame = encodeStreamFrame(0xfffffffe, new Uint8Array([7, 8]));
    expect(decodeStreamFrame(frame).channelId).toBe(0xfffffffe);
    expect([...decodeStreamFrame(frame).payload]).toEqual([7, 8]);
  });
});

test("TURN_START_OPTIONAL_FIELDS names every optional turn.start field, and only those", () => {
  const optional = Object.entries(TurnStartSchema.shape)
    .filter(([, schema]) => schema.safeParse(undefined).success)
    .map(([name]) => name)
    .sort();
  expect(optional).toEqual([...TURN_START_OPTIONAL_FIELDS].sort());
});

test("the control plane sends runner.hello, and the runner answers with a line the control plane reads", () => {
  expect(AgentRunnerInputSchema.parse({ type: "runner.hello" }).type).toBe(
    "runner.hello",
  );
  // An older control plane parses only AgentRunnerOutputSchema, which refuses
  // runner.accepts, so a runner sends it only in answer to runner.hello.
  const accepts: RunnerAccepts = {
    type: "runner.accepts",
    turnStartFields: ["effort"],
  };
  expect(AgentRunnerOutputSchema.safeParse(accepts).success).toBe(false);
  expect(AgentRunnerOutputLineSchema.parse(accepts)).toEqual(accepts);
  expect(
    AgentRunnerOutputLineSchema.parse({
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "completed" },
    }).type,
  ).toBe("turn.ended");
});

test("withAcceptedFields keeps only the optional fields the runner accepts", () => {
  const start: TurnStart = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: "session-1",
    model: "opus",
    effort: "max",
    ghToken: "test-gh-token-not-real",
  };
  const { effort: _, ...withoutEffort } = start;
  // No report, or a report that does not name effort: an older runner.
  expect(withAcceptedFields(start, [])).toEqual(withoutEffort);
  expect("effort" in withAcceptedFields(start, [])).toBe(false);
  expect(withAcceptedFields(start, ["some-future-field"])).toEqual(
    withoutEffort,
  );
  expect(withAcceptedFields(start, ["effort"])).toEqual(start);
  // Required fields always stay, even if the report does not name them.
  expect(withAcceptedFields(withoutEffort, [])).toEqual(withoutEffort);
  // The input is not changed.
  expect(start.effort).toBe("max");
  // An older runner parses what is left: its turn.start had no effort.
  expect(
    TurnStartSchema.omit({ effort: true })
      .strict()
      .safeParse(withAcceptedFields(start, [])).success,
  ).toBe(true);
});

test("turnIdEnv is an optional turn.start field, and withAcceptedFields drops it for a runner that does not accept it (#616)", () => {
  expect(TURN_START_OPTIONAL_FIELDS).toContain("turnIdEnv");
  const start: TurnStart = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: null,
    model: null,
    effort: "high",
    ghToken: null,
    turnIdEnv: true,
  };
  expect(TurnStartSchema.safeParse(start).success).toBe(true);
  expect(
    TurnStartSchema.safeParse({ ...start, turnIdEnv: false }).success,
  ).toBe(false);
  const { turnIdEnv: _, ...withoutTurnIdEnv } = start;
  expect(TurnStartSchema.safeParse(withoutTurnIdEnv).success).toBe(true);
  // A runner of #336 that accepts only effort, as the runner of today does.
  const forOlder = withAcceptedFields(start, ["effort"]);
  expect(forOlder).toEqual(withoutTurnIdEnv);
  expect("turnIdEnv" in forOlder).toBe(false);
  expect(withAcceptedFields(start, ["effort", "turnIdEnv"])).toEqual(start);
  expect(withAcceptedFields(start, ["turnIdEnv"]).turnIdEnv).toBe(true);
  // An older runner parses what is left.
  expect(
    TurnStartSchema.omit({ turnIdEnv: true }).strict().safeParse(forOlder)
      .success,
  ).toBe(true);
});
