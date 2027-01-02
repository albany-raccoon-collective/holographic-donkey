#!/usr/bin/env bun
// A stand-in for pi 0.73.1 in the runner's tests (#1069). It reads the
// whole of stdin, as pi does, then prints JSONL like `pi -p --mode json`.
// It reads `~/.pi/agent/models.json` and runs its `apiKey` command, as pi
// does for each request, and logs only whether the key is the one in
// the file $FAKE_PI_EXPECT_KEY_FILE. The message text picks the behaviour:
//   "error"     a failed model call (stopReason error), exit 0
//   "needs-key" the model proxy's harness-needs-api-key answer, exit 0
//   "aborted"   stopReason aborted, exit 0
//   "no-answer" no assistant message, exit 0
//   "crash"     exits 3 with no agent_end
//   "exit-1"    a good turn, then exit 1
//   "tools"     thinking, a bash call, a read call with an image, then text
//   "notices"   retries, a compaction, an unknown event, and bad lines
//   "hang"      starts a `sleep` child (its PID goes to $FAKE_PI_LOG.child-<pid>) and waits
// Each run appends its arguments, environment, stdin, and models.json to
// $FAKE_PI_LOG.
import { execSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

let text = "";
for await (const chunk of process.stdin) {
  text += new TextDecoder().decode(chunk as Uint8Array);
}

const modelsPath = join(homedir(), ".pi", "agent", "models.json");
const models = existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : null;
let keyOk = false;
try {
  const command = (JSON.parse(models ?? "{}").providers?.anthropic?.apiKey ??
    "") as string;
  if (command.startsWith("!")) {
    const key = execSync(command.slice(1), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    keyOk =
      key ===
      readFileSync(process.env.FAKE_PI_EXPECT_KEY_FILE as string, "utf8");
  }
} catch {}

appendFileSync(
  process.env.FAKE_PI_LOG as string,
  `${JSON.stringify({ pid: process.pid, args, envNames: Object.keys(process.env), vars: process.env, stdin: text, models, keyOk, cwd: process.cwd() })}\n`,
);

const print = (event: unknown) =>
  process.stdout.write(`${JSON.stringify(event)}\n`);

// The session: the file of --session, or a new one in --session-dir.
const sessionPath = flag("--session");
const sessionDir = flag("--session-dir") as string;
const id = sessionPath
  ? (/_([0-9a-f-]+)\.jsonl$/.exec(basename(sessionPath))?.[1] as string)
  : randomUUID();
const header = {
  type: "session",
  version: 3,
  id,
  timestamp: new Date().toISOString(),
  cwd: process.cwd(),
};
if (!sessionPath) {
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, `${header.timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`),
    `${JSON.stringify(header)}\n`,
  );
}
print(header);
print({ type: "agent_start" });
print({ type: "turn_start" });
const user = {
  role: "user",
  content: [{ type: "text", text }],
  timestamp: Date.now(),
};
print({ type: "message_start", message: user });
print({ type: "message_end", message: user });

const model = flag("--model") ?? "none";
const usage = {
  input: 3,
  output: 5,
  cacheRead: 7,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model,
  usage,
  stopReason: "stop",
  timestamp: Date.now(),
  ...extra,
});
const answer = (message: ReturnType<typeof assistant>) => {
  print({ type: "message_start", message: assistant([]) });
  for (const [index, part] of (
    message.content as { type: string; text?: string }[]
  ).entries()) {
    if (part.type === "text") {
      print({
        type: "message_update",
        message,
        assistantMessageEvent: {
          type: "text_start",
          contentIndex: index,
          partial: message,
        },
      });
      print({
        type: "message_update",
        message,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: index,
          delta: part.text,
          partial: message,
        },
      });
    }
  }
  print({ type: "message_end", message });
  print({ type: "turn_end", message, toolResults: [] });
};
const end = (messages: unknown[]) => print({ type: "agent_end", messages });

const failed = (errorMessage: string) =>
  assistant([], {
    stopReason: "error",
    errorMessage,
    usage: { ...usage, input: 0, output: 0 },
  });

const mode = text.trim();
if (mode === "error") {
  const m = failed(
    '500 {"type":"error","error":{"type":"api_error","message":"boom"}}',
  );
  answer(m);
  end([user, m]);
} else if (mode === "needs-key") {
  const m = failed(
    `403 ${JSON.stringify({ type: "error", error: { type: "authentication_error", message: "pi needs an Anthropic API key. It cannot use a Claude subscription. Add an API key in Settings." } })}`,
  );
  answer(m);
  end([user, m]);
} else if (mode === "aborted") {
  const m = assistant([], {
    stopReason: "aborted",
    errorMessage: "Request was aborted",
  });
  answer(m);
  end([user, m]);
} else if (mode === "no-answer") {
  end([user]);
} else if (mode === "crash") {
  process.exit(3);
} else if (mode === "tools") {
  const call = assistant(
    [
      { type: "thinking", thinking: "Let me look.", thinkingSignature: "sig" },
      {
        type: "toolCall",
        id: "toolu_1",
        name: "bash",
        arguments: { command: "echo hi" },
      },
      {
        type: "toolCall",
        id: "toolu_2",
        name: "read",
        arguments: { path: "a.png" },
      },
    ],
    { stopReason: "toolUse" },
  );
  print({ type: "message_start", message: assistant([]) });
  print({
    type: "message_update",
    message: call,
    assistantMessageEvent: {
      type: "thinking_delta",
      contentIndex: 0,
      delta: "Let me",
      partial: call,
    },
  });
  print({ type: "message_end", message: call });
  for (const [callId, name, result, isError] of [
    ["toolu_1", "bash", { content: [{ type: "text", text: "hi\n" }] }, false],
    [
      "toolu_2",
      "read",
      { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
      true,
    ],
  ] as const) {
    print({
      type: "tool_execution_start",
      toolCallId: callId,
      toolName: name,
      args: {},
    });
    print({
      type: "tool_execution_update",
      toolCallId: callId,
      toolName: name,
      args: {},
      partialResult: result,
    });
    print({
      type: "tool_execution_end",
      toolCallId: callId,
      toolName: name,
      result,
      isError,
    });
    const message = {
      role: "toolResult",
      toolCallId: callId,
      toolName: name,
      content: result.content,
      isError,
      timestamp: 1,
    };
    print({ type: "message_start", message });
    print({ type: "message_end", message });
  }
  const done = assistant([{ type: "text", text: "done" }]);
  answer(done);
  end([user, call, done]);
} else if (mode === "notices") {
  print({
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 2000,
    errorMessage: "overloaded",
  });
  print({ type: "auto_retry_end", success: true, attempt: 1 });
  print({ type: "compaction_start", reason: "threshold" });
  print({
    type: "compaction_end",
    reason: "threshold",
    result: undefined,
    aborted: false,
    willRetry: false,
  });
  print({ type: "future_event", detail: 1 });
  process.stdout.write("not json\n");
  print("a string");
  const m = assistant([{ type: "text", text: "ok" }]);
  answer(m);
  end([user, m]);
} else if (mode === "hang") {
  const child = spawn("sleep", ["1000"], { stdio: "ignore" });
  writeFileSync(
    `${process.env.FAKE_PI_LOG}.child-${process.pid}`,
    String(child.pid),
  );
  process.on("SIGTERM", () => process.exit(143));
  await new Promise(() => {});
} else {
  const m = assistant([{ type: "text", text: `echo ${text}` }]);
  answer(m);
  end([user, m]);
  if (mode === "exit-1") process.exit(1);
}
