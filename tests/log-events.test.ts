import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionCompactFailedEvent, SessionShutdownEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { SeverityNumber } from "@opentelemetry/api";
import { hrTimeToMilliseconds } from "@opentelemetry/core";

import { assertAttributeClose, eventsNamed, onlyEventNamed, onlySpanNamed, spansNamed, textOf } from "./support/reading.ts";
import { recordingExporters } from "./support/recording-exporters.ts";
import { CONTENT_ON, loadFixture, type RecordedEvent, RETRY_PROMPT, replay, replayFixture } from "./support/replay.ts";

test("a prompt gives one log event for each message, in order, with the session and the prompt on each", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const events = exporters.logs.items;

  assert.deepEqual(
    events.map((record) => [record.attributes["event.sequence"], record.eventName]),
    [
      [1, "user_prompt"],
      [2, "system_prompt"],
      [3, "prompt_context"],
      [4, "api_error"],
      [5, "assistant_response"],
      [6, "api_request"],
      [7, "assistant_response"],
      [8, "tool_result"],
      [9, "tool_result"],
      [10, "api_request"],
      [11, "assistant_response"],
    ],
  );

  for (const record of events) {
    assert.equal(record.body, `pi.${record.eventName}`);
    assert.equal(record.attributes["event.name"], record.eventName);
    assert.equal(record.attributes["session.id"], "00000000-0000-7000-8000-000000000001");
    assert.equal(record.attributes["gen_ai.conversation.id"], "00000000-0000-7000-8000-000000000001");
    assert.equal(record.attributes["prompt.id"], root.attributes["prompt.id"]);
    assert.equal(record.spanContext?.traceId, root.spanContext().traceId);
  }
});

test("each log event carries the span it belongs to", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const [failed, toolCalls, answer] = spansNamed(exporters, "chat example-model");
  const tools = spansNamed(exporters, "execute_tool bash");

  assert.ok(failed && toolCalls && answer);

  const spanOf = (eventName: string) => eventsNamed(exporters, eventName).map((record) => record.spanContext?.spanId);

  const toolSpanOf = (toolCallId: string) =>
    tools.find((span) => span.attributes["gen_ai.tool.call.id"] === toolCallId)?.spanContext().spanId;

  assert.deepEqual(spanOf("user_prompt"), [root.spanContext().spanId]);
  assert.deepEqual(spanOf("system_prompt"), [root.spanContext().spanId]);
  assert.deepEqual(spanOf("prompt_context"), [root.spanContext().spanId]);
  assert.deepEqual(spanOf("api_error"), [failed.spanContext().spanId]);
  assert.deepEqual(spanOf("api_request"), [toolCalls.spanContext().spanId, answer.spanContext().spanId]);
  assert.deepEqual(spanOf("assistant_response"), [
    failed.spanContext().spanId,
    toolCalls.spanContext().spanId,
    answer.spanContext().spanId,
  ]);
  // The tool result messages come in the order of the tool calls.
  assert.deepEqual(spanOf("tool_result"), [toolSpanOf("toolu_synthetic_01"), toolSpanOf("toolu_synthetic_02")]);
});

test("api_request has the usage of a model call, with input tokens that leave out the cache", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const [toolCalls] = eventsNamed(exporters, "api_request");

  assert.ok(toolCalls);
  assert.equal(toolCalls.severityNumber, SeverityNumber.INFO);
  assert.deepEqual(
    {
      model: toolCalls.attributes.model,
      input_tokens: toolCalls.attributes.input_tokens,
      output_tokens: toolCalls.attributes.output_tokens,
      cache_read_tokens: toolCalls.attributes.cache_read_tokens,
      cache_creation_tokens: toolCalls.attributes.cache_creation_tokens,
      cost_usd: toolCalls.attributes.cost_usd,
      duration_ms: toolCalls.attributes.duration_ms,
      request_id: toolCalls.attributes.request_id,
      effort: toolCalls.attributes.effort,
      attempt: toolCalls.attributes.attempt,
    },
    {
      model: "example-model",
      input_tokens: 3,
      output_tokens: 120,
      cache_read_tokens: 0,
      cache_creation_tokens: 400,
      cost_usd: 0.001103,
      duration_ms: 1480,
      request_id: "msg_synthetic_01",
      effort: "high",
      attempt: 2,
    },
  );
  // The first stream chunk came 1125.2972 ms after the call started.
  assertAttributeClose(toolCalls, "ttft_ms", 1125.2972, 0.001);
  // The time of the assistant message_end.
  assert.equal(hrTimeToMilliseconds(toolCalls.hrTime), 1767225603762.0762);
});

test("api_error has the error of a failed model call and its HTTP status", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const error = onlyEventNamed(exporters, "api_error");

  assert.equal(error.severityNumber, SeverityNumber.ERROR);
  assert.deepEqual(
    {
      model: error.attributes.model,
      error: error.attributes.error,
      status_code: error.attributes.status_code,
      attempt: error.attributes.attempt,
      duration_ms: error.attributes.duration_ms,
    },
    {
      model: "example-model",
      error: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      status_code: 529,
      attempt: 1,
      duration_ms: 20,
    },
  );
});

test("assistant_response has the model and pi's stop reason, and with content on the message", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);
  const responses = eventsNamed(exporters, "assistant_response");
  const answerSpan = spansNamed(exporters, "chat example-model")[2];

  assert.ok(answerSpan);
  assert.deepEqual(
    responses.map((record) => [record.attributes.model, record.attributes.stop_reason]),
    [
      ["example-model", "error"],
      ["example-model", "toolUse"],
      ["example-model", "stop"],
    ],
  );
  assert.equal(responses[2]?.attributes["gen_ai.output.messages"], answerSpan.attributes["gen_ai.output.messages"]);
});

test("user_prompt has the prompt length, and with content on the prompt text", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);
  const prompt = onlyEventNamed(exporters, "user_prompt");

  assert.equal(prompt.attributes.prompt_length, 178);
  assert.equal(prompt.attributes.image_count, 0);
  assert.equal(
    prompt.attributes.prompt,
    "In ONE response, call the bash tool twice in parallel: one call runs `sleep 2; echo alpha`, the other runs `echo beta`. After both return, reply with the two outputs on one line.",
  );
  // The prompt has no image, so the parts form is left out.
  assert.equal("gen_ai.input.messages" in prompt.attributes, false);
});

test("system_prompt has the hash of the system prompt and the tool definitions, once while they stay the same", async () => {
  const exporters = await replayFixture("thinking-compaction", CONTENT_ON);
  // Five model calls in two prompts used the same system prompt and tools.
  const systemPrompt = onlyEventNamed(exporters, "system_prompt");
  const definitions = JSON.parse(textOf(systemPrompt, "pi.tool.definitions"));

  assert.equal(systemPrompt.attributes.tool_count, 4);
  assert.match(String(systemPrompt.attributes["system_prompt.sha256"]), /^[0-9a-f]{64}$/);
  assert.deepEqual(
    definitions.map((tool: { name: string }) => tool.name),
    ["read", "bash", "edit", "write"],
  );
  assert.equal(definitions[1].description.startsWith("Execute a bash command"), true);
  assert.equal(definitions[1].parameters.type, "object");
  assert.equal(JSON.parse(textOf(systemPrompt, "gen_ai.system_instructions"))[0].type, "text");
});

test("system_prompt gives the length and the SHA-256 of the system prompt text", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const systemPrompt = onlyEventNamed(exporters, "system_prompt");

  // `sha256sum` of the system prompt that pi rendered in before_agent_start.
  assert.equal(systemPrompt.attributes["system_prompt.sha256"], "e3129df4223d0938d4c685dceb3110808f07acf092a3890ebe3d8c158b584c32");
  assert.equal(systemPrompt.attributes.system_prompt_length, 2134);
});

test("prompt_context has the whole context of the first model call of each prompt", async () => {
  const exporters = await replayFixture("thinking-compaction", CONTENT_ON);
  const roots = spansNamed(exporters, "invoke_agent pi");
  const contexts = eventsNamed(exporters, "prompt_context");

  assert.deepEqual(
    contexts.map((record) => record.attributes.message_count),
    [2, 5],
  );
  assert.deepEqual(
    contexts.map((record) => record.attributes["gen_ai.input.messages"]),
    roots.map((root) => root.attributes["gen_ai.input.messages"]),
  );
});

test("tool_result has the tool, its outcome and its sizes, and with content on its arguments and result", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);
  const [slow] = eventsNamed(exporters, "tool_result");

  assert.ok(slow);
  assert.deepEqual(
    {
      tool_name: slow.attributes.tool_name,
      tool_use_id: slow.attributes.tool_use_id,
      success: slow.attributes.success,
      duration_ms: slow.attributes.duration_ms,
      tool_input_size_bytes: slow.attributes.tool_input_size_bytes,
      tool_result_size_bytes: slow.attributes.tool_result_size_bytes,
      arguments: slow.attributes["gen_ai.tool.call.arguments"],
      result: slow.attributes["gen_ai.tool.call.result"],
    },
    {
      tool_name: "bash",
      tool_use_id: "toolu_synthetic_01",
      success: true,
      duration_ms: 2006,
      tool_input_size_bytes: 48,
      tool_result_size_bytes: 141,
      arguments: '{"command":"sleep 2; echo alpha","timeout":null}',
      result:
        '{"content":[{"type":"text","text":"alpha\\n"}],"structuredContent":{"output":"alpha\\n","truncated":false,"exit_code":0,"wall_time_seconds":2}}',
    },
  );
});

test("compaction has the trigger, the tokens before, the usage of the summary call, and with content on the summary", async () => {
  const exporters = await replayFixture("thinking-compaction", CONTENT_ON);
  const compaction = onlyEventNamed(exporters, "compaction");
  const { content, ...attributes } = compaction.attributes;

  assert.match(String(content), /^No prior history\.\n\n---\n\n\*\*Turn Context \(split turn\):\*\*/);
  assert.equal(String(content).length, 839);
  assert.deepEqual(attributes, {
    "session.id": "00000000-0000-7000-8000-000000000002",
    "gen_ai.conversation.id": "00000000-0000-7000-8000-000000000002",
    "pi.session.reason": "startup",
    "event.name": "compaction",
    // After the 8 events of the first prompt and its usage_record.
    "event.sequence": 10,
    trigger: "manual",
    pre_tokens: 10104,
    success: true,
    will_retry: false,
    input_tokens: 15,
    output_tokens: 600,
    cache_read_tokens: 0,
    cache_creation_tokens: 2000,
    cost_usd: 0.005515,
  });
  // The compaction ran between two prompts, so it is in no trace.
  assert.equal(compaction.spanContext, undefined);
});

test("a compaction that failed gives compaction with success false, the trigger and the error", async () => {
  const exporters = recordingExporters();
  const ctx = { sessionId: "session-with-a-failed-compaction", model: { provider: "example", id: "example-model" }, usageEntries: [] };

  // No fixture has session_compact_failed. These events are written from pi's types: a manual compaction fails while pi is idle.
  const started: SessionStartEvent = { type: "session_start", reason: "startup" };

  const failed: SessionCompactFailedEvent = {
    type: "session_compact_failed",
    reason: "manual",
    errorMessage: "Compaction failed: 529 Overloaded",
    aborted: false,
    willRetry: false,
    fromExtension: false,
  };

  const stopped: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" };

  const records: RecordedEvent[] = [
    { at: 1000, type: started.type, event: started, ctx },
    { at: 2000, type: failed.type, event: failed, ctx },
    { at: 3000, type: stopped.type, event: stopped, ctx },
  ];

  await replay(records, exporters, { environment: CONTENT_ON });

  const compaction = onlyEventNamed(exporters, "compaction");

  assert.deepEqual(compaction.attributes, {
    "session.id": "session-with-a-failed-compaction",
    "gen_ai.conversation.id": "session-with-a-failed-compaction",
    "pi.session.reason": "startup",
    "event.name": "compaction",
    "event.sequence": 1,
    trigger: "manual",
    success: false,
    will_retry: false,
    aborted: false,
    error: "Compaction failed: 529 Overloaded",
  });
  assert.equal(compaction.spanContext, undefined);
});

test("usage_record has each new usage session entry, once", async () => {
  const exporters = await replayFixture("thinking-compaction");
  // The probe's entry was in the session at both agent_settled events and at session_shutdown.
  const usage = onlyEventNamed(exporters, "usage_record");
  const [firstPrompt] = spansNamed(exporters, "invoke_agent pi");

  assert.ok(firstPrompt);
  assert.deepEqual(
    {
      kind: usage.attributes.kind,
      model: usage.attributes.model,
      input_tokens: usage.attributes.input_tokens,
      output_tokens: usage.attributes.output_tokens,
      cache_read_tokens: usage.attributes.cache_read_tokens,
      cache_creation_tokens: usage.attributes.cache_creation_tokens,
      cost_usd: usage.attributes.cost_usd,
    },
    {
      kind: "probe",
      model: "example-model",
      input_tokens: 120,
      output_tokens: 30,
      cache_read_tokens: 400,
      cache_creation_tokens: 50,
      cost_usd: 0.0003725,
    },
  );
  assert.equal(usage.spanContext?.spanId, firstPrompt.spanContext().spanId);
});

test("a user prompt with an image gives the image count, and with content on the image as a blob part", async () => {
  const exporters = await replayFixture("nested-tools-abort", CONTENT_ON);
  const [prompt] = eventsNamed(exporters, "user_prompt");

  assert.ok(prompt);
  assert.equal(prompt.attributes.image_count, 1);
  assert.equal(prompt.attributes.prompt, "Look at this image, then run the wrapped command.");
  assert.deepEqual(JSON.parse(textOf(prompt, "gen_ai.input.messages")), [
    {
      role: "user",
      parts: [
        { type: "text", content: "Look at this image, then run the wrapped command." },
        {
          type: "blob",
          modality: "image",
          mime_type: "image/png",
          content: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        },
      ],
    },
  ]);
});

test("context_message has a custom message with pi's role and its custom type", async () => {
  const exporters = await replayFixture("nested-tools-abort", CONTENT_ON);
  const message = onlyEventNamed(exporters, "context_message");
  const customRun = spansNamed(exporters, "invoke_agent pi")[1];

  assert.ok(customRun);
  assert.equal(message.attributes.pi_role, "custom");
  assert.equal(message.attributes.custom_type, "probe-note");
  assert.equal(message.spanContext?.spanId, customRun.spanContext().spanId);
  assert.deepEqual(JSON.parse(textOf(message, "gen_ai.input.messages")), [
    { role: "user", pi_role: "custom", parts: [{ type: "text", content: "The probe asks for one more answer." }] },
  ]);
});

test("a tool result that failed has success false", async () => {
  const exporters = await replayFixture("nested-tools-abort");
  const results = eventsNamed(exporters, "tool_result");

  assert.deepEqual(
    results.map((record) => [record.attributes.tool_use_id, record.attributes.tool_name, record.attributes.success]),
    [
      ["call_wrap", "probe_wrap", true],
      ["call_fail", "bash", false],
    ],
  );
});

test("an aborted model call gives api_request with no usage, not api_error", async () => {
  const exporters = await replayFixture("nested-tools-abort");
  const requests = eventsNamed(exporters, "api_request");
  const last = eventsNamed(exporters, "assistant_response").at(-1);

  assert.deepEqual(eventsNamed(exporters, "api_error"), []);
  assert.equal(requests.length, 4);
  assert.equal(requests[3]?.attributes.output_tokens, 0);
  assert.equal(last?.attributes.stop_reason, "aborted");
});

test("a compaction in the middle of a prompt gives prompt_context again, and the invoke_agent span keeps the context of its first model call", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const lastCall = records.findLastIndex((record) => record.type === "context_with_system");
  const compactions = loadFixture("thinking-compaction").filter((record) => record.type === "session_compact");

  await replay(records.toSpliced(lastCall, 0, ...compactions), exporters, { environment: CONTENT_ON });

  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const contexts = eventsNamed(exporters, "prompt_context");

  // The first model call had 2 messages: the system prompt and the user prompt. The last had the tool calls and results too.
  assert.deepEqual(
    contexts.map((record) => [record.attributes.message_count, record.spanContext?.spanId]),
    [
      [2, root.spanContext().spanId],
      [5, root.spanContext().spanId],
    ],
  );
  assert.deepEqual(JSON.parse(textOf(root, "gen_ai.input.messages")), [{ role: "user", parts: [{ type: "text", content: RETRY_PROMPT }] }]);
});

test("usage that another source adds between two prompts is a usage_record in no trace and with no prompt", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("thinking-compaction");
  const secondPrompt = records.findLastIndex((record) => record.type === "before_agent_start");

  // In the recording, the usage entry of the probe came while the first prompt settled. Here it comes while pi is idle.
  const idleUsage = records.map((record, index) =>
    index < secondPrompt ? { ...record, ctx: { ...record.ctx, usageEntries: [] } } : record,
  );

  await replay(idleUsage, exporters);

  const usage = onlyEventNamed(exporters, "usage_record");
  const prompts = eventsNamed(exporters, "user_prompt");

  assert.equal(usage.attributes.kind, "probe");
  assert.equal(usage.spanContext, undefined);
  assert.equal("prompt.id" in usage.attributes, false);
  assert.equal(Number(usage.attributes["event.sequence"]) < Number(prompts[1]?.attributes["event.sequence"]), true);
});

test("usage that another source adds before a run with no prompt is a usage_record in no trace and with no prompt", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("thinking-compaction");
  const secondPrompt = records.findLastIndex((record) => record.type === "before_agent_start");

  // pi starts the second run with no before_agent_start, and the usage entry of the probe comes while pi is idle.
  const idleUsage = records.flatMap((record, index) => {
    if (index === secondPrompt) return [];

    return index < secondPrompt ? [{ ...record, ctx: { ...record.ctx, usageEntries: [] } }] : [record];
  });

  await replay(idleUsage, exporters);

  const usage = onlyEventNamed(exporters, "usage_record");
  const [, continuation] = spansNamed(exporters, "invoke_agent pi");

  assert.equal(continuation?.attributes["pi.prompt.trigger"], "continuation");
  assert.equal(usage.attributes.kind, "probe");
  assert.equal(usage.spanContext, undefined);
  assert.equal("prompt.id" in usage.attributes, false);
});
