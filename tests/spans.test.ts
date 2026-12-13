import assert from "node:assert/strict";
import { test } from "node:test";

import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { hrTimeToMilliseconds } from "@opentelemetry/core";

import { assertAttributeClose, onlySpanNamed, spansNamed } from "./support/reading.ts";
import { recordingExporters } from "./support/recording-exporters.ts";
import { loadFixture, replay, replayFixture } from "./support/replay.ts";

test("a prompt with a retry is one trace: one invoke_agent span with a chat span for each model call", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const chats = spansNamed(exporters, "chat example-model");

  assert.equal(root.parentSpanContext, undefined);
  assert.equal(root.kind, SpanKind.INTERNAL);
  assert.equal(chats.length, 3);

  for (const span of exporters.spans.items) {
    assert.equal(span.spanContext().traceId, root.spanContext().traceId, `${span.name} is in the prompt's trace`);
  }

  for (const chat of chats) {
    assert.equal(chat.parentSpanContext?.spanId, root.spanContext().spanId);
    assert.equal(chat.kind, SpanKind.CLIENT);
  }
});

test("the invoke_agent span covers the prompt from its start to the settled run, and names the session", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");

  assert.equal(hrTimeToMilliseconds(root.startTime), 1767225600240.1182);
  assert.equal(hrTimeToMilliseconds(root.endTime), 1767225606980.2961);
  assert.equal(root.status.code, SpanStatusCode.UNSET);
  assert.deepEqual(
    {
      operation: root.attributes["gen_ai.operation.name"],
      agent: root.attributes["gen_ai.agent.name"],
      provider: root.attributes["gen_ai.provider.name"],
      model: root.attributes["gen_ai.request.model"],
      trigger: root.attributes["pi.prompt.trigger"],
      session: root.attributes["session.id"],
      conversation: root.attributes["gen_ai.conversation.id"],
      aborted: root.attributes["pi.agent.aborted"],
    },
    {
      operation: "invoke_agent",
      agent: "pi",
      provider: "example",
      model: "example-model",
      trigger: "user",
      session: "00000000-0000-7000-8000-000000000001",
      conversation: "00000000-0000-7000-8000-000000000001",
      aborted: false,
    },
  );
});

test("a chat span carries the model call's response, usage and cost", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const answer = spansNamed(exporters, "chat example-model")[2];

  assert.ok(answer);
  assert.equal(answer.status.code, SpanStatusCode.UNSET);

  const { "gen_ai.response.time_to_first_chunk": _timeToFirstChunk, "prompt.id": promptId, ...attributes } = answer.attributes;

  assert.equal(promptId, onlySpanNamed(exporters, "invoke_agent pi").attributes["prompt.id"]);

  // The first stream chunk came 1184.3775 ms after the call started.
  assertAttributeClose(answer, "gen_ai.response.time_to_first_chunk", 1.1843775);
  assert.deepEqual(attributes, {
    "session.id": "00000000-0000-7000-8000-000000000001",
    "gen_ai.conversation.id": "00000000-0000-7000-8000-000000000001",
    "pi.session.reason": "startup",
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": "example",
    "gen_ai.request.model": "example-model",
    "gen_ai.response.model": "example-model",
    "gen_ai.response.id": "msg_synthetic_02",
    "gen_ai.response.finish_reasons": ["stop"],
    // input 6 + cache read 4000 + cache write 800
    "gen_ai.usage.input_tokens": 4806,
    "gen_ai.usage.output_tokens": 240,
    "gen_ai.usage.cache_read.input_tokens": 4000,
    "gen_ai.usage.cache_creation.input_tokens": 800,
    "gen_ai.usage.reasoning.output_tokens": 0,
    "pi.cost.usd": 0.002606,
    "pi.thinking_level": "high",
    "pi.agent.run.index": 2,
    "pi.turn.index": 1,
    "pi.context.message_count": 5,
    "http.response.status_code": 200,
  });
  assert.equal(hrTimeToMilliseconds(answer.startTime), 1767225605771.1208);
  assert.equal(hrTimeToMilliseconds(answer.endTime), 1767225606979.4617);
});

test("the failed attempt of a retry is a chat span in error with the HTTP status, in the same trace", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const [failed, retried] = spansNamed(exporters, "chat example-model");

  assert.ok(failed && retried);
  assert.deepEqual(failed.status, {
    code: SpanStatusCode.ERROR,
    message: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  });
  assert.equal(failed.attributes["http.response.status_code"], 529);
  assert.equal(failed.attributes["error.type"], "error");
  assert.deepEqual(failed.attributes["gen_ai.response.finish_reasons"], ["error"]);
  assert.equal(failed.attributes["pi.agent.run.index"], 1);
  assert.equal("gen_ai.response.id" in failed.attributes, false);

  assert.equal(retried.status.code, SpanStatusCode.UNSET);
  assert.equal(retried.attributes["pi.agent.run.index"], 2);
  assert.deepEqual(retried.attributes["gen_ai.response.finish_reasons"], ["tool_calls"]);

  assert.equal(root.attributes["pi.agent.runs"], 2);
  assert.equal(root.status.code, SpanStatusCode.UNSET);
});

test("every span except invoke_agent has its parent in the trace", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const spanIds = new Set(exporters.spans.items.map((span) => span.spanContext().spanId));

  const orphans = exporters.spans.items.filter(
    (span) => span.name !== "invoke_agent pi" && !spanIds.has(span.parentSpanContext?.spanId ?? ""),
  );

  assert.deepEqual(
    orphans.map((span) => span.name),
    [],
  );
});

test("a run that pi starts with no prompt gets an invoke_agent span with the trigger continuation", async () => {
  const exporters = recordingExporters();
  const withoutPrompt = loadFixture("retry-parallel-tools").filter((record) => record.type !== "before_agent_start");

  await replay(withoutPrompt, exporters);

  const root = onlySpanNamed(exporters, "invoke_agent pi");

  assert.equal(root.attributes["pi.prompt.trigger"], "continuation");
  // The time of the first agent_start.
  assert.equal(hrTimeToMilliseconds(root.startTime), 1767225600241.7805);
  assert.equal(spansNamed(exporters, "chat example-model").length, 3);
});

test("a prompt whose last model call failed gives an invoke_agent span in error", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const firstRunEnd = records.findIndex((record) => record.type === "agent_end");

  // pi gives up after the first attempt: the retry is left out.
  const gaveUp = [
    ...records.slice(0, firstRunEnd + 1),
    ...records.filter((record) => ["agent_settled", "session_shutdown"].includes(record.type)),
  ];

  await replay(gaveUp, exporters);

  const root = onlySpanNamed(exporters, "invoke_agent pi");

  assert.deepEqual(root.status, {
    code: SpanStatusCode.ERROR,
    message: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  });
  assert.equal(root.attributes["error.type"], "error");
  assert.equal(root.attributes["pi.agent.runs"], 1);
});

test("two parallel tools are two execute_tool spans under invoke_agent, and each ends when its tool ends", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const tools = spansNamed(exporters, "execute_tool bash");
  const slow = tools.find((span) => span.attributes["gen_ai.tool.call.id"] === "toolu_synthetic_01");
  const fast = tools.find((span) => span.attributes["gen_ai.tool.call.id"] === "toolu_synthetic_02");

  assert.equal(tools.length, 2);
  assert.ok(slow && fast);

  for (const tool of tools) {
    assert.equal(tool.parentSpanContext?.spanId, root.spanContext().spanId);
    assert.equal(tool.kind, SpanKind.INTERNAL);
    assert.equal(tool.status.code, SpanStatusCode.UNSET);
    assert.equal(tool.attributes["gen_ai.operation.name"], "execute_tool");
    assert.equal(tool.attributes["gen_ai.tool.name"], "bash");
    assert.equal(tool.attributes["gen_ai.tool.type"], "function");
  }

  // `sleep 2; echo alpha` started first and ended last.
  assert.equal(slow.attributes["pi.tool.duration_ms"], 2006);
  assert.equal(hrTimeToMilliseconds(slow.startTime), 1767225603762.4336);
  assert.equal(hrTimeToMilliseconds(slow.endTime), 1767225605769.7441);
  assert.equal(fast.attributes["pi.tool.duration_ms"], 6);
  assert.equal(hrTimeToMilliseconds(fast.startTime), 1767225603763.6345);
  assert.equal(hrTimeToMilliseconds(fast.endTime), 1767225603771.2393);
  // The exporter gets spans in the order they end.
  assert.ok(exporters.spans.items.indexOf(fast) < exporters.spans.items.indexOf(slow));
});

test("the invoke_agent span sums the usage, the cost and the counts of its model calls and tools", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");

  assert.deepEqual(
    {
      chats: root.attributes["pi.agent.chats.count"],
      tools: root.attributes["pi.agent.tools.count"],
      toolErrors: root.attributes["pi.agent.tools.error.count"],
      // (3 + 0 + 400) + (6 + 4000 + 800)
      input: root.attributes["pi.agent.usage.input_tokens.total"],
      // 120 + 240
      output: root.attributes["pi.agent.usage.output_tokens.total"],
      cacheRead: root.attributes["pi.agent.usage.cache_read.input_tokens.total"],
      // 400 + 800
      cacheCreation: root.attributes["pi.agent.usage.cache_creation.input_tokens.total"],
    },
    { chats: 3, tools: 2, toolErrors: 0, input: 5209, output: 360, cacheRead: 4000, cacheCreation: 1200 },
  );
  // 0.001103 + 0.002606
  assertAttributeClose(root, "pi.agent.cost.usd.total", 0.003709);
});

test("a tool that another tool runs is an execute_tool span under the span of that tool", async () => {
  const exporters = await replayFixture("nested-tools-abort");
  const [firstPrompt] = spansNamed(exporters, "invoke_agent pi");
  const wrapper = onlySpanNamed(exporters, "execute_tool probe_wrap");
  const nested = spansNamed(exporters, "execute_tool bash").find((span) => span.attributes["gen_ai.tool.call.id"] === "call_wrap/1");

  assert.ok(firstPrompt && nested);
  assert.equal(wrapper.parentSpanContext?.spanId, firstPrompt.spanContext().spanId);
  assert.equal(nested.parentSpanContext?.spanId, wrapper.spanContext().spanId);
  assert.equal(nested.spanContext().traceId, firstPrompt.spanContext().traceId);
  assert.equal(nested.status.code, SpanStatusCode.UNSET);
});

test("a tool that fails is an execute_tool span in error, and the invoke_agent span counts it", async () => {
  const exporters = await replayFixture("nested-tools-abort");
  const [firstPrompt] = spansNamed(exporters, "invoke_agent pi");
  const failed = spansNamed(exporters, "execute_tool bash").find((span) => span.attributes["gen_ai.tool.call.id"] === "call_fail");

  assert.ok(firstPrompt && failed);
  assert.equal(failed.status.code, SpanStatusCode.ERROR);
  assert.equal(failed.attributes["error.type"], "tool_error");
  assert.equal(failed.attributes["pi.tool.duration_ms"], 8);
  // probe_wrap, the bash that it ran, and the bash that failed.
  assert.equal(firstPrompt.attributes["pi.agent.tools.count"], 3);
  assert.equal(firstPrompt.attributes["pi.agent.tools.error.count"], 1);
});

test("each prompt of a session is its own trace, and a run that a custom message starts has the trigger custom", async () => {
  const exporters = await replayFixture("nested-tools-abort");
  const roots = spansNamed(exporters, "invoke_agent pi");

  assert.deepEqual(
    roots.map((root) => root.attributes["pi.prompt.trigger"]),
    ["user", "custom", "user"],
  );
  assert.equal(new Set(roots.map((root) => root.spanContext().traceId)).size, 3);
  assert.equal(new Set(roots.map((root) => root.attributes["prompt.id"])).size, 3);
  assert.equal(new Set(roots.map((root) => root.attributes["session.id"])).size, 1);
});

test("an aborted prompt marks its invoke_agent span as aborted, and its model call is a chat span in error", async () => {
  const exporters = await replayFixture("nested-tools-abort");
  const aborted = spansNamed(exporters, "invoke_agent pi")[2];
  const chat = spansNamed(exporters, "chat stub-model").at(-1);

  assert.ok(aborted && chat);
  assert.equal(aborted.attributes["pi.agent.aborted"], true);
  assert.equal(aborted.attributes["error.type"], "aborted");
  assert.equal(aborted.status.code, SpanStatusCode.UNSET);

  assert.equal(chat.parentSpanContext?.spanId, aborted.spanContext().spanId);
  assert.deepEqual(chat.status, { code: SpanStatusCode.ERROR, message: "Request was aborted" });
  assert.equal(chat.attributes["error.type"], "aborted");
  assert.deepEqual(chat.attributes["gen_ai.response.finish_reasons"], ["error"]);
});

test("a second tool call with the id of a running one ends the first span in error", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const firstToolStart = records.findIndex((record) => record.type === "tool_execution_start");
  const repeated = records.toSpliced(firstToolStart, 0, ...records.slice(firstToolStart, firstToolStart + 1));

  await replay(repeated, exporters);

  const sameId = spansNamed(exporters, "execute_tool bash").filter(
    (span) => span.attributes["gen_ai.tool.call.id"] === "toolu_synthetic_01",
  );

  assert.deepEqual(
    sameId.map((span) => [span.status.code, span.attributes["error.type"]]),
    [
      [SpanStatusCode.ERROR, "duplicate_tool_call_id"],
      [SpanStatusCode.UNSET, undefined],
    ],
  );
});

test("a run that ends while a model call and a tool are open ends their spans in error with run_ended", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const lastToolStart = records.findLastIndex((record) => record.type === "tool_execution_start");
  const lastCall = records.findLastIndex((record) => record.type === "context_with_system");

  // The tools get no end, and the last model call gets no assistant message.
  const cutShort = [
    ...records.slice(0, lastToolStart + 1),
    ...records.slice(lastCall, lastCall + 1),
    ...records.filter((record) => ["agent_end", "agent_settled", "session_shutdown"].includes(record.type)).slice(-3),
  ];

  await replay(cutShort, exporters);

  const unfinished = [...spansNamed(exporters, "execute_tool bash"), ...spansNamed(exporters, "chat example-model").slice(-1)];

  assert.equal(unfinished.length, 3);

  for (const span of unfinished) {
    assert.equal(span.status.code, SpanStatusCode.ERROR, span.name);
    assert.equal(span.attributes["error.type"], "run_ended", span.name);
  }

  assert.equal(onlySpanNamed(exporters, "invoke_agent pi").attributes["pi.agent.tools.error.count"], 2);
});

test("a session that shuts down in the middle of a prompt ends every open span, marked with session_shutdown", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const lastToolStart = records.findLastIndex((record) => record.type === "tool_execution_start");
  const quitWhileToolsRun = [...records.slice(0, lastToolStart + 1), ...records.slice(-1)];

  await replay(quitWhileToolsRun, exporters);

  const open = [onlySpanNamed(exporters, "invoke_agent pi"), ...spansNamed(exporters, "execute_tool bash")];

  assert.equal(open.length, 3);

  for (const span of open) {
    assert.equal(span.attributes["pi.ended_by"], "session_shutdown", span.name);
    // The time of session_shutdown.
    assert.equal(hrTimeToMilliseconds(span.endTime), 1767225606980.5933);
  }
});

test("a new prompt that starts while tools of the last one still run ends their spans and the span of that prompt", async () => {
  const exporters = recordingExporters();
  const records = loadFixture("retry-parallel-tools");
  const lastToolStart = records.findLastIndex((record) => record.type === "tool_execution_start");

  const nextPrompt = records
    .filter((record) => record.type === "before_agent_start")
    .map((record) => ({ ...record, at: record.at + 5000 }));

  // No tool end, no agent_end and no agent_settled come for the first prompt.
  await replay([...records.slice(0, lastToolStart + 1), ...nextPrompt, ...records.slice(-1)], exporters);

  const [first, second] = spansNamed(exporters, "invoke_agent pi");
  const tools = spansNamed(exporters, "execute_tool bash");

  assert.ok(first && second);
  assert.equal(first.attributes["pi.ended_by"], "next_prompt");
  assert.equal(tools.length, 2);

  for (const tool of tools) {
    assert.equal(tool.parentSpanContext?.spanId, first.spanContext().spanId);
    assert.equal(tool.attributes["error.type"], "run_ended");
    assert.deepEqual(tool.endTime, first.endTime);
  }
});
