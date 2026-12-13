import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { eventsNamed, onlyEventNamed, onlySpanNamed, spansNamed, textOf } from "./support/reading.ts";
import { HangingExporter, RecordingMetricExporter, recordingExporters } from "./support/recording-exporters.ts";
import { CONTENT_ON, loadFixture, loadFixtureWith, RETRY_PROMPT as PROMPT, replay, replayFixture } from "./support/replay.ts";

const SLOW_TOOL = "toolu_synthetic_01";
const MEBIBYTE = 1024 * 1024;

test("a span whose content passes 1.5 MiB gets a marker with the byte count, and its log event keeps the content whole", async () => {
  const exporters = recordingExporters();
  const output = "x".repeat(2 * MEBIBYTE);

  // The slow tool printed `alpha` and a line end. Here it prints 2 MiB.
  await replay(loadFixtureWith("retry-parallel-tools", String.raw`alpha\n`, output), exporters, { environment: CONTENT_ON });

  const tool = spansNamed(exporters, "execute_tool bash").find((span) => span.attributes["gen_ai.tool.call.id"] === SLOW_TOOL);
  const [event] = eventsNamed(exporters, "tool_result");

  assert.ok(tool && event);
  // The result has the output two times: 127 bytes of JSON around 2 × 2 MiB.
  assert.equal(textOf(tool, "gen_ai.tool.call.result"), '{"omitted":"span budget","bytes":4194431}');
  assert.equal(tool.attributes["pi.content.omitted"], true);
  assert.equal(textOf(tool, "gen_ai.tool.call.arguments"), '{"command":"sleep 2; echo alpha","timeout":null}');

  assert.equal(event.spanContext?.spanId, tool.spanContext().spanId);
  assert.equal(JSON.parse(textOf(event, "gen_ai.tool.call.result")).structuredContent.output, output);
  assert.equal("pi.content.omitted" in event.attributes, false);
});

test("the span budget omits the largest content first and leaves the rest of the span", async () => {
  const exporters = recordingExporters();

  await replay(loadFixtureWith("retry-parallel-tools", String.raw`alpha\n`, "x".repeat(2 * MEBIBYTE)), exporters, {
    environment: CONTENT_ON,
  });

  const answer = spansNamed(exporters, "chat example-model")[2];

  assert.ok(answer);
  // The input of this call is the two tool results, one of them 2 MiB.
  assert.match(textOf(answer, "gen_ai.input.messages"), /^\{"omitted":"span budget","bytes":\d+\}$/);
  assert.deepEqual(JSON.parse(textOf(answer, "gen_ai.output.messages"))[0].parts, [{ type: "text", content: "alpha beta" }]);
  assert.equal(answer.attributes["gen_ai.usage.output_tokens"], 240);
});

test("a span under the budget has all its content and no marker", async () => {
  const exporters = recordingExporters();

  await replay(loadFixtureWith("retry-parallel-tools", String.raw`alpha\n`, "x".repeat(2 * MEBIBYTE)), exporters, {
    environment: CONTENT_ON,
  });

  const fast = spansNamed(exporters, "execute_tool bash").find((span) => span.attributes["gen_ai.tool.call.id"] !== SLOW_TOOL);

  assert.ok(fast);
  assert.equal("pi.content.omitted" in fast.attributes, false);
  assert.equal(JSON.parse(textOf(fast, "gen_ai.tool.call.result")).structuredContent.output, "beta\n");
});

test("PI_OTEL_CONTENT_MAX_BYTES cuts each content value and says how many bytes it cut", async () => {
  const exporters = await replayFixture("retry-parallel-tools", { ...CONTENT_ON, PI_OTEL_CONTENT_MAX_BYTES: "100" });
  const prompt = onlyEventNamed(exporters, "user_prompt");
  const root = onlySpanNamed(exporters, "invoke_agent pi");

  // The prompt is 178 bytes of ASCII.
  assert.equal(prompt.attributes.prompt, `${PROMPT.slice(0, 100)}…[truncated 78 bytes]`);
  assert.equal(prompt.attributes.prompt_length, 178);
  assert.match(textOf(root, "gen_ai.input.messages"), /^\[\{"role":"user","parts":\[\{.*…\[truncated \d+ bytes\]$/);
});

test("the content cap cuts between characters, not inside one", async () => {
  const exporters = recordingExporters();

  // Each é is 2 bytes in UTF-8, so a 5-byte cap keeps two of the ten.
  await replay(loadFixtureWith("retry-parallel-tools", PROMPT, "é".repeat(10)), exporters, {
    environment: { ...CONTENT_ON, PI_OTEL_CONTENT_MAX_BYTES: "5" },
  });

  assert.equal(onlyEventNamed(exporters, "user_prompt").attributes.prompt, "éé…[truncated 16 bytes]");
});

test("with no cap set, content is whole", async () => {
  const exporters = await replayFixture("retry-parallel-tools", CONTENT_ON);

  assert.equal(onlyEventNamed(exporters, "user_prompt").attributes.prompt, PROMPT);
});

test("OTEL_SDK_DISABLED=true records nothing", async () => {
  const exporters = await replayFixture("retry-parallel-tools", { OTEL_SDK_DISABLED: "true" });

  assert.deepEqual([exporters.spans.batches, exporters.logs.batches, exporters.metrics.collections], [[], [], []]);
});

test("a collector that never answers does not stall pi, and session_shutdown waits 3 s at most", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });

  const records = loadFixture("retry-parallel-tools");
  const handled: string[] = [];
  let finished = false;

  const replayed = replay(
    records,
    { spans: new HangingExporter(), logs: new HangingExporter(), metrics: new RecordingMetricExporter() },
    { environment: CONTENT_ON, onHandled: (record) => handled.push(record.type) },
  ).then(() => {
    finished = true;
  });

  // With no timer running, the handler of every event before session_shutdown has returned. session_shutdown waits for the flush.
  await setImmediate();
  assert.deepEqual(
    handled,
    records.slice(0, -1).map((record) => record.type),
  );
  assert.equal(finished, false);

  context.mock.timers.tick(2999);
  await setImmediate();
  assert.equal(finished, false);

  context.mock.timers.tick(1);
  await replayed;
  assert.equal(finished, true);
});

test("session_shutdown does not throw when pi's context fails, and it still sends what it recorded", async () => {
  const exporters = recordingExporters();

  await replay(loadFixture("retry-parallel-tools"), exporters, { staleContextAt: ["session_shutdown"] });

  assert.equal(spansNamed(exporters, "invoke_agent pi").length, 1);
  assert.equal(eventsNamed(exporters, "user_prompt").length, 1);
});
