import assert from "node:assert/strict";
import { test } from "node:test";

import { eventsNamed, onlyEventNamed, onlySpanNamed, spansNamed, textOf } from "./support/reading.ts";
import { recordingExporters } from "./support/recording-exporters.ts";
import { CONTENT_ON, loadFixture, RETRY_PROMPT as PROMPT, replay, replayFixture } from "./support/replay.ts";

const USER_MESSAGE = { role: "user", parts: [{ type: "text", content: PROMPT }] };

/** The system prompt of the prompt in the fixture. */
function recordedSystemPrompt(): string {
  const start = loadFixture("retry-parallel-tools").find((record) => record.type === "before_agent_start");

  assert.ok(start && "systemPrompt" in start.event);

  return String(start.event.systemPrompt);
}

test("with content on, a chat span has the messages new to the call and the assistant message as parts", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);
  const [failed, toolCalls, answer] = spansNamed(exporters, "chat example-model");

  assert.ok(failed && toolCalls && answer);

  // The retry sends the same input again.
  assert.deepEqual(JSON.parse(textOf(failed, "gen_ai.input.messages")), [USER_MESSAGE]);
  assert.deepEqual(JSON.parse(textOf(toolCalls, "gen_ai.input.messages")), [USER_MESSAGE]);
  assert.deepEqual(JSON.parse(textOf(toolCalls, "gen_ai.output.messages")), [
    {
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: "toolu_synthetic_01",
          name: "bash",
          arguments: { command: "sleep 2; echo alpha", timeout: null },
        },
        { type: "tool_call", id: "toolu_synthetic_02", name: "bash", arguments: { command: "echo beta", timeout: null } },
      ],
      finish_reason: "tool_calls",
    },
  ]);

  // The call after the tools gets only the two tool results as new input.
  assert.deepEqual(JSON.parse(textOf(answer, "gen_ai.input.messages")), [
    {
      role: "tool",
      name: "bash",
      parts: [
        {
          type: "tool_call_response",
          id: "toolu_synthetic_01",
          response: { content: [{ type: "text", content: "alpha\n" }], is_error: false },
        },
      ],
    },
    {
      role: "tool",
      name: "bash",
      parts: [
        {
          type: "tool_call_response",
          id: "toolu_synthetic_02",
          response: { content: [{ type: "text", content: "beta\n" }], is_error: false },
        },
      ],
    },
  ]);
  assert.deepEqual(JSON.parse(textOf(answer, "gen_ai.output.messages")), [
    { role: "assistant", parts: [{ type: "text", content: "alpha beta" }], finish_reason: "stop" },
  ]);
});

test("with content on, the invoke_agent span has the system prompt and the context of the prompt's first model call", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);
  const root = onlySpanNamed(exporters, "invoke_agent pi");

  assert.deepEqual(JSON.parse(textOf(root, "gen_ai.system_instructions")), [{ type: "text", content: recordedSystemPrompt() }]);
  assert.deepEqual(JSON.parse(textOf(root, "gen_ai.input.messages")), [USER_MESSAGE]);
});

test("with content on, a tool span has the tool's arguments and its result", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);

  const slow = spansNamed(exporters, "execute_tool bash").find((span) => span.attributes["gen_ai.tool.call.id"] === "toolu_synthetic_01");

  assert.ok(slow);
  assert.equal(textOf(slow, "gen_ai.tool.call.arguments"), '{"command":"sleep 2; echo alpha","timeout":null}');
  assert.equal(
    textOf(slow, "gen_ai.tool.call.result"),
    '{"content":[{"type":"text","text":"alpha\\n"}],"structuredContent":{"output":"alpha\\n","truncated":false,"exit_code":0,"wall_time_seconds":2}}',
  );
});

test("a thinking block is a reasoning part, and its signature is not exported", async () => {
  const exporters = await replayFixture("thinking-compaction", CONTENT_ON);
  const [first] = spansNamed(exporters, "chat example-model");

  assert.ok(first);

  const [message] = JSON.parse(textOf(first, "gen_ai.output.messages"));

  // pi got this thinking block with empty text.
  assert.deepEqual(message.parts[0], { type: "reasoning", content: "" });
  assert.equal(message.parts[1].type, "tool_call");

  const everything = JSON.stringify([
    exporters.spans.items.map((span) => span.attributes),
    exporters.logs.items.map((record) => record.attributes),
  ]);

  assert.equal(everything.includes("thinkingSignature"), false);
});

test("after a compaction, the next model call has the compaction summary and the custom message as user messages", async () => {
  const exporters = await replayFixture("thinking-compaction", CONTENT_ON);
  const [, afterCompaction] = spansNamed(exporters, "invoke_agent pi");
  const lastChat = spansNamed(exporters, "chat example-model")[2];

  assert.ok(afterCompaction && lastChat);

  const context = JSON.parse(textOf(afterCompaction, "gen_ai.input.messages"));

  assert.deepEqual(
    context.map((message: { role: string; pi_role?: string }) => [message.role, message.pi_role]),
    [
      ["user", "compactionSummary"],
      ["assistant", undefined],
      ["user", "custom"],
      ["user", undefined],
    ],
  );
  assert.match(context[0].parts[0].content, /^The conversation history before this point was compacted into the following summary:/);

  // The messages after the last assistant message.
  assert.deepEqual(JSON.parse(textOf(lastChat, "gen_ai.input.messages")), [
    { role: "user", pi_role: "custom", parts: [{ type: "text", content: "The probe left this note between two prompts." }] },
    { role: "user", parts: [{ type: "text", content: "What was the final count? Reply with the number only." }] },
  ]);
});

/** Texts that each fixture has only in its content: prompts, the system prompt, tool definitions, tool arguments and results, answers. */
const CONTENT_TEXTS = [
  ["retry-parallel-tools", ["In ONE response", "You are a coding assistant", "sleep 2", "echo beta", "alpha", "Execute bash commands"]],
  [
    "thinking-compaction",
    [
      "Think carefully first",
      "You are a coding assistant",
      "python3 -c",
      "[101, 103",
      "No prior history",
      "The probe left this note",
      "What was the final count",
      "Execute bash commands",
    ],
  ],
  [
    "nested-tools-abort",
    [
      "Look at this image",
      "iVBORw0KGgo",
      "You are a coding assistant",
      "echo nested",
      "echo broken",
      "wrapped:",
      "Command exited with code 3",
      "The wrapped command printed",
      "The probe asks for one more answer",
      "Start a long answer",
      "Working on",
    ],
  ],
] as const;

for (const [fixture, texts] of CONTENT_TEXTS) {
  test(`with content off, ${fixture} gives no span and no log event with message text, the system prompt, or tool arguments and results`, async () => {
    const exporters = await replayFixture(fixture);

    const everything = JSON.stringify([
      exporters.spans.items.map((span) => span.attributes),
      exporters.logs.items.map((record) => [record.body, record.attributes]),
    ]);

    assert.ok(exporters.spans.items.length > 0 && exporters.logs.items.length > 0);

    for (const text of texts) {
      assert.equal(everything.includes(text), false, `"${text}" is content`);
    }

    for (const item of [...exporters.spans.items, ...exporters.logs.items]) {
      for (const key of [
        "gen_ai.system_instructions",
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.tool.call.arguments",
        "gen_ai.tool.call.result",
        "pi.tool.definitions",
        "prompt",
        "content",
      ]) {
        assert.equal(key in item.attributes, false, `${key} is a content attribute`);
      }
    }
  });
}

test("with content off, the metadata stays: the user_prompt event has the prompt length and the tool_result event has the sizes", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const prompt = onlyEventNamed(exporters, "user_prompt");
  const [slow] = eventsNamed(exporters, "tool_result");

  assert.ok(slow);
  assert.equal(prompt.attributes.prompt_length, 178);
  assert.equal(slow.attributes.tool_input_size_bytes, 48);
  assert.equal(slow.attributes.tool_result_size_bytes, 141);
});

test("a tool span that ends with no result has the arguments of the tool and no result", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const lastToolStart = records.findLastIndex((record) => record.type === "tool_execution_start");

  // The session shuts down while the two tools run.
  await replay([...records.slice(0, lastToolStart + 1), ...records.slice(-1)], exporters, { environment: CONTENT_ON });

  const tools = spansNamed(exporters, "execute_tool bash");

  assert.deepEqual(
    tools.map((tool) => [tool.attributes["gen_ai.tool.call.arguments"], "gen_ai.tool.call.result" in tool.attributes]),
    [
      ['{"command":"sleep 2; echo alpha","timeout":null}', false],
      ['{"command":"echo beta","timeout":null}', false],
    ],
  );
});
