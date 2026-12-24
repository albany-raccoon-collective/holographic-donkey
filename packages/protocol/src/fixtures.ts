import type { AgentEvent } from "./agent-events.ts";
import type { TurnSource } from "./browser-api.ts";
import type { PeerMessageView, PeerView } from "./browser-api-peers.ts";
import type { ServicesReport } from "./host-protocol.ts";

// Claude Code 2.1.337 stream-json events from the spike #3 results comment
// (https://github.com/albany-raccoon-collective/holographic-donkey/issues/3#issuecomment-7572670134),
// copied field for field, including the comment's trimming: long strings are
// cut with "…", and some objects stand in "…" for fields it left out.

const TURN_2_TOTAL_COST_USD = 0.0550342;
const SESSION = "db1cc7b5-fd1d-411d-b29e-dc7583d76e71";

export const streamJsonExamples = {
  systemInit: {
    type: "system",
    subtype: "init",
    cwd: "…/state/long-lived/work",
    session_id: SESSION,
    tools: ["Task", "Bash", "CronCreate", "CronDelete", "…"],
    mcp_servers: [],
    model: "claude-sonnet-5-5",
    permissionMode: "default",
    slash_commands: [
      "deep-research",
      "dataviz",
      "update-config",
      "verify",
      "…",
    ],
    apiKeySource: "apiKeyHelper",
    claude_code_version: "2.1.337",
    output_style: "default",
    agents: ["claude", "Explore", "general-purpose", "Plan", "…"],
    skills: ["…"],
    plugins: ["…"],
    capabilities: [
      "interrupt_receipt_v1",
      "interrupt_cancel_queued_v1",
      "interrupt_send_now_v1",
      "interrupt_requeue_taken_v1",
      "…",
    ],
    analytics_disabled: true,
    served_by_anthropic: false,
    uuid: "cf40c41e-…",
    sandbox_enabled: false,
    fast_mode_state: "off",
    per_turn_effort_active: true,
    written_at: "2026-12-10T02:15:54.498Z",
  },
  systemStatus: {
    type: "system",
    subtype: "status",
    status: "requesting",
    session_id: "db1cc7b5-…",
    uuid: "c6871bf0-…",
    written_at: "2026-12-10T02:15:54.504Z",
  },
  userReplay: {
    type: "user",
    message: {
      role: "user",
      content:
        "My codeword is periwinkle. Create a file notes.txt containing the single word ap…",
    },
    session_id: "db1cc7b5-…",
    parent_tool_use_id: null,
    uuid: "ad7888a0-…",
    timestamp: "2026-12-10T02:15:54.488Z",
    isReplay: true,
  },
  userToolResult: {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          tool_use_id: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
          type: "tool_result",
          content: "File created successfully at: …/notes.txt",
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: "db1cc7b5-…",
    uuid: "ea31f2a3-…",
    timestamp: "2026-12-10T02:15:55.840Z",
    tool_use_result: {
      type: "create",
      filePath: "…/notes.txt",
      content: "apple\n",
      structuredPatch: [],
      originalFile: null,
      userModified: false,
    },
    tool_result_meta: [
      {
        id: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
        permission_decision: {
          decision: "accept",
          source: "config",
          reason_type: "rule",
        },
      },
    ],
  },
  assistantToolUse: {
    type: "assistant",
    message: {
      model: "claude-sonnet-5-5",
      id: "msg_011ChsEsLtjmrZXE3poNs8KF",
      type: "message",
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
          name: "Write",
          input: { file_path: "…/notes.txt", content: "apple\n" },
          caller: { type: "direct" },
        },
      ],
      stop_reason: null,
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 18039,
        cache_read_input_tokens: 0,
        output_tokens: 16,
        service_tier: "standard",
      },
    },
    parent_tool_use_id: null,
    session_id: "db1cc7b5-…",
    uuid: "e118a779-…",
    timestamp: "2026-12-10T02:15:55.804Z",
    request_id: "req_011ChsEsLi5CBA8kLHiPB3Qw",
  },
  assistantText: {
    type: "assistant",
    message: {
      model: "claude-sonnet-5-5",
      id: "msg_011ChsEsS24Xe4n6U1WxC358",
      content: [
        {
          type: "text",
          text: 'I created `notes.txt` containing the word "apple".',
        },
      ],
      usage: { "…": "…" },
    },
    parent_tool_use_id: null,
    session_id: "db1cc7b5-…",
    uuid: "cdb8fe35-…",
    timestamp: "2026-12-10T02:15:56.504Z",
    request_id: "req_011ChsEsRxb1eMwaPseYNYFt",
  },
  assistantThinking: {
    type: "assistant",
    message: {
      model: "claude-sonnet-5-5",
      id: "msg_011ChsEt5urpgkw9YnzSytFy",
      content: [
        {
          type: "thinking",
          thinking: "",
          signature: "CAQSoAYKEAgUGAI4AUIIdGhpbmtpbmcS…",
        },
      ],
      usage: { "…": "…" },
    },
    parent_tool_use_id: null,
    session_id: "db1cc7b5-…",
    uuid: "c2ebc5f6-…",
    timestamp: "2026-12-10T02:16:05.571Z",
    request_id: "req_011ChsEt5nRE7B1oW3RFmv3w",
    thinking_duration_ms: 300,
    thinking_display: "updates",
  },
  streamMessageStart: {
    type: "stream_event",
    event: {
      type: "message_start",
      message: {
        model: "claude-sonnet-5-5",
        id: "msg_011ChsEsLtjmrZXE3poNs8KF",
        type: "message",
        role: "assistant",
        content: [],
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 18039,
          cache_read_input_tokens: 0,
          output_tokens: 16,
        },
      },
    },
    session_id: "db1cc7b5-…",
    parent_tool_use_id: null,
    uuid: "48120ccc-…",
    ttft_ms: 814,
    thinking_display: "updates",
    api_message_id: "msg_011ChsEsLtjmrZXE3poNs8KF",
  },
  streamContentBlockStart: {
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
        name: "Write",
        input: {},
        caller: { type: "direct" },
      },
    },
    "…": "…",
  },
  streamContentBlockDelta: {
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "" },
    },
    "…": "…",
  },
  streamContentBlockStop: {
    type: "stream_event",
    event: { type: "content_block_stop", index: 0 },
    "…": "…",
  },
  streamMessageDelta: {
    type: "stream_event",
    event: {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 18039,
        cache_read_input_tokens: 0,
        output_tokens: 105,
        output_tokens_details: { thinking_tokens: 0 },
      },
      context_management: { applied_edits: [] },
    },
    "…": "…",
  },
  streamMessageStop: {
    type: "stream_event",
    event: { type: "message_stop" },
    "…": "…",
  },
  resultSuccess: {
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    stop_reason: "end_turn",
    terminal_reason: "completed",
    num_turns: 2,
    result: 'I created `notes.txt` containing the word "apple".',
    session_id: "db1cc7b5-…",
    duration_ms: 2050,
    duration_api_ms: 1951,
    ttft_ms: 1344,
    total_cost_usd: 0.0485719,
    usage: {
      input_tokens: 4,
      cache_creation_input_tokens: 18208,
      cache_read_input_tokens: 18039,
      output_tokens: 124,
      service_tier: "standard",
    },
    modelUsage: {
      "claude-sonnet-5-5": {
        inputTokens: 4,
        outputTokens: 124,
        cacheReadInputTokens: 18039,
        cacheCreationInputTokens: 18208,
        costUSD: 0.0485719,
        contextWindow: 1000000,
        maxOutputTokens: 128000,
      },
    },
    model_usage_since_last_result: { "claude-sonnet-5-5": { "…": "…" } },
    permission_denials: [],
    begun_message_ids: [
      "msg_011ChsEsLtjmrZXE3poNs8KF",
      "msg_011ChsEsS24Xe4n6U1WxC358",
    ],
    queued_turn_count: 0,
    result_index: 0,
    uuid: "080c2042-…",
    written_at: "2026-12-10T02:15:56.512Z",
  },
} as const;

// The comment describes a failed turn's result in prose rather than printing
// one: `result/success` with is_error, terminal_reason "api_error",
// api_error_status 401, and api_error_type "authentication_error". This is the
// success example with those fields changed and its answer text removed.
const { result: _answer, ...successWithoutAnswer } =
  streamJsonExamples.resultSuccess;
const resultAuthError = {
  ...successWithoutAnswer,
  is_error: true,
  api_error_status: 401,
  api_error_type: "authentication_error",
  stop_reason: null,
  terminal_reason: "api_error",
  num_turns: 1,
  // The cost so far keeps adding up across turns; this turn added nothing.
  total_cost_usd: TURN_2_TOTAL_COST_USD,
  usage: {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    service_tier: "standard",
  },
  begun_message_ids: [],
  uuid: "5d0e9b17-…",
  written_at: "2026-12-10T02:16:20.113Z",
};

/** Changes `text` in an example message, keeping everything else. */
function withText<T extends { message: object }>(example: T, text: string): T {
  return {
    ...example,
    message: { ...example.message, content: [{ type: "text", text }] },
  };
}

const THREAD = "thread-1";
const ALICE = "user-alice";
const BOB = "user-bob";

const turn = (turnId: string, events: object[]): AgentEvent[] =>
  events.map(
    (event, index) =>
      ({ type: "turn.event", turnId, seq: index + 1, event }) as AgentEvent,
  );

/**
 * A recorded agent event stream for one thread with two users, as the browser
 * receives it. Turn 1 (Alice) writes a file with a tool call. Turn 2 (Bob)
 * resumes the session and answers from memory. Turn 3 (Alice) fails when the
 * model proxy rejects her credential. Turn IDs, user IDs, and the second
 * turn's text are made up; every Claude Code event is one of the #3 examples.
 */
export const recordedAgentEvents: AgentEvent[] = [
  {
    type: "turn.started",
    turnId: "turn-1",
    threadId: THREAD,
    senderUserId: ALICE,
  },
  ...turn("turn-1", [
    streamJsonExamples.systemInit,
    streamJsonExamples.userReplay,
    streamJsonExamples.systemStatus,
    streamJsonExamples.streamMessageStart,
    streamJsonExamples.streamContentBlockStart,
    streamJsonExamples.streamContentBlockDelta,
    streamJsonExamples.streamContentBlockStop,
    streamJsonExamples.assistantToolUse,
    streamJsonExamples.streamMessageDelta,
    streamJsonExamples.streamMessageStop,
    streamJsonExamples.userToolResult,
    streamJsonExamples.systemStatus,
    streamJsonExamples.assistantText,
    streamJsonExamples.resultSuccess,
  ]),
  { type: "turn.ended", turnId: "turn-1", outcome: { status: "completed" } },

  {
    type: "turn.started",
    turnId: "turn-2",
    threadId: THREAD,
    senderUserId: BOB,
  },
  ...turn("turn-2", [
    streamJsonExamples.systemInit,
    {
      ...streamJsonExamples.userReplay,
      message: { role: "user", content: "What is my codeword?" },
    },
    streamJsonExamples.systemStatus,
    streamJsonExamples.assistantThinking,
    withText(streamJsonExamples.assistantText, "Your codeword is periwinkle."),
    {
      ...streamJsonExamples.resultSuccess,
      result: "Your codeword is periwinkle.",
      total_cost_usd: TURN_2_TOTAL_COST_USD,
    },
  ]),
  { type: "turn.ended", turnId: "turn-2", outcome: { status: "completed" } },

  {
    type: "turn.started",
    turnId: "turn-3",
    threadId: THREAD,
    senderUserId: ALICE,
  },
  ...turn("turn-3", [
    streamJsonExamples.systemInit,
    {
      ...streamJsonExamples.userReplay,
      message: {
        role: "user",
        content: "Append the word cherry to notes.txt.",
      },
    },
    streamJsonExamples.systemStatus,
    resultAuthError,
  ]),
  {
    type: "turn.ended",
    turnId: "turn-3",
    outcome: {
      status: "failed",
      reason:
        "Your Anthropic credential was rejected. Reconnect it in settings.",
    },
  },
];

// Husk services reports (#79), as `hd-services watch` prints them. The web UI
// and control plane tracks use them as test data.

const SERVICES_AT = "2026-12-12T15:04:05.000Z";

export const servicesReportExamples = {
  /** One service in each state. Only `web` declares a portal. */
  everyState: {
    configError: null,
    services: [
      {
        name: "web",
        state: "ready",
        port: 5173,
        restarts: 0,
        message: null,
        since: SERVICES_AT,
        portal: { title: "App", description: "The Vite dev server" },
      },
      {
        name: "api",
        state: "starting",
        port: 3000,
        restarts: 1,
        message: null,
        since: SERVICES_AT,
        portal: null,
      },
      {
        name: "worker",
        state: "failed",
        port: null,
        restarts: 10,
        message: "The command exited with status 3.",
        since: SERVICES_AT,
        portal: null,
      },
      {
        name: "docs",
        state: "stopped",
        port: 20417,
        restarts: 0,
        message: null,
        since: SERVICES_AT,
        portal: { title: "Docs" },
      },
      {
        name: "db-admin",
        state: "unhealthy",
        port: 8080,
        restarts: 0,
        message: "GET /healthz returned 503 three times in a row.",
        since: SERVICES_AT,
        portal: null,
      },
    ],
  },
  /** The file is bad, so the tool changed no unit. */
  configError: {
    configError:
      ".amp/services.yaml: services.Web: expected up to 32 lowercase letters, digits, and -",
    services: [],
  },
  /** The repo declares no services. */
  none: { configError: null, services: [] },
} satisfies Record<string, ServicesReport>;

// HD peers (#675, #705): the deploy agent on chocolate, as in the design. The
// server, web UI, and hd-peer tracks use them as test data. No example has a
// token value: only the token creation response has one.

const PEER_AT = "2026-12-23T10:00:00.000Z";

export const peerExamples = {
  /** The deploy agent: `reply-only`, linked to the orchestrator thread, with a token. */
  deployAgent: {
    id: "peer-1",
    name: "chocolate-deploy",
    description:
      "The deploy agent on chocolate. It updates HD and manages husks.",
    mode: "reply-only",
    allowedSenderUserIds: ["user-cece"],
    threadIds: ["thread-orchestrator"],
    createdAt: PEER_AT,
    token: {
      expiresAt: "2027-01-22T10:00:00.000Z",
      lastUsedAt: "2026-12-23T10:05:00.000Z",
      expired: false,
    },
  } satisfies PeerView,
  /** A new peer: `off`, with no linked thread and no token yet. */
  newPeer: {
    id: "peer-2",
    name: "laptop_session",
    description: "",
    mode: "off",
    allowedSenderUserIds: ["user-cece"],
    threadIds: [],
    createdAt: PEER_AT,
    token: null,
  } satisfies PeerView,
  /** The deploy agent writes to a thread first: a turn with hop count 1. */
  fromPeer: {
    id: "pmsg-1",
    peerId: "peer-1",
    direction: "from-peer",
    threadId: "thread-smoke",
    turnId: "turn-from-peer",
    inReplyTo: null,
    hopCount: 1,
    state: "acked",
    createdAt: "2026-12-23T10:05:00.000Z",
    expiresAt: "2026-12-24T10:05:00.000Z",
  } satisfies PeerMessageView,
  /** The thread replies with `send_to_peer`: hop count 2, not yet delivered. */
  toPeer: {
    id: "pmsg-2",
    peerId: "peer-1",
    direction: "to-peer",
    threadId: "thread-smoke",
    turnId: "turn-reply",
    inReplyTo: "pmsg-1",
    hopCount: 2,
    state: "queued",
    createdAt: "2026-12-23T10:06:00.000Z",
    expiresAt: "2026-12-24T10:06:00.000Z",
  } satisfies PeerMessageView,
  /** The source of the turn that `fromPeer` made. */
  fromPeerSource: {
    kind: "peer",
    peerId: "peer-1",
    inReplyTo: null,
  } satisfies TurnSource,
};
