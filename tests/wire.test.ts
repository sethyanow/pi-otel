import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { type OtlpReceiver, receivedLogRecords, receivedSpans, startOtlpReceiver } from "./support/otlp-receiver.ts";
import { loadFixture, loadFixtureWith, replay } from "./support/replay.ts";

// These tests use the real OTLP exporters, which read the environment of the process, and the real config file, in a temporary agent folder.

let receiver: OtlpReceiver;
let agentFolder: string;

function clearEnvironment(): void {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("OTEL_") || name === "PI_CODING_AGENT_DIR") delete process.env[name];
  }
}

beforeEach(async () => {
  clearEnvironment();
  receiver = await startOtlpReceiver();
  agentFolder = await mkdtemp(join(tmpdir(), "pi-otel-wire-"));
  process.env.PI_CODING_AGENT_DIR = agentFolder;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = receiver.url;
});

afterEach(async () => {
  clearEnvironment();
  await receiver.close();
  await rm(agentFolder, { recursive: true, force: true });
});

function pathsReceived(): string[] {
  return [...new Set(receiver.requests.map((request) => request.path))].toSorted();
}

test("with only an endpoint set, each signal goes to its own path as protobuf", async () => {
  await replay(loadFixture("retry-parallel-tools"));

  assert.deepEqual(pathsReceived(), ["/v1/logs", "/v1/metrics", "/v1/traces"]);

  for (const request of receiver.requests) {
    assert.equal(request.headers["content-type"], "application/x-protobuf");
    assert.ok(request.body.length > 0);
  }
});

test("with no endpoint variable, the endpoint of the config file gets each signal at its own path", async () => {
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  await mkdir(join(agentFolder, "configs"));
  await writeFile(join(agentFolder, "configs", "otel.json"), JSON.stringify({ endpoint: receiver.url }));

  await replay(loadFixture("retry-parallel-tools"));

  assert.deepEqual(pathsReceived(), ["/v1/logs", "/v1/metrics", "/v1/traces"]);
});

test("http/json sends the recorded trace and its log events as JSON, with the headers from the environment", async () => {
  process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "x-team=lab";

  await replay(loadFixture("retry-parallel-tools"));

  for (const request of receiver.requests) {
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["x-team"], "lab");
  }

  const spans = receivedSpans(receiver);
  const root = spans.find((span) => span.name === "invoke_agent pi");

  assert.ok(root);
  assert.deepEqual(spans.map((span) => span.name).toSorted(), [
    "chat example-model",
    "chat example-model",
    "chat example-model",
    "execute_tool bash",
    "execute_tool bash",
    "invoke_agent pi",
  ]);
  assert.equal(receivedLogRecords(receiver).length, 11);

  for (const record of receivedLogRecords(receiver)) {
    assert.equal(record.traceId, root.traceId);
  }
});

test("a signal that is set to none sends nothing", async () => {
  process.env.OTEL_METRICS_EXPORTER = "none";
  process.env.OTEL_LOGS_EXPORTER = "none";

  await replay(loadFixture("retry-parallel-tools"));

  assert.deepEqual(pathsReceived(), ["/v1/traces"]);
});

test("a per-signal endpoint and protocol apply to that signal only", async () => {
  const logsReceiver = await startOtlpReceiver();

  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `${logsReceiver.url}/custom/logs`;
  process.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL = "http/json";

  await replay(loadFixture("retry-parallel-tools"));
  await logsReceiver.close();

  assert.deepEqual(pathsReceived(), ["/v1/metrics", "/v1/traces"]);
  assert.deepEqual(
    logsReceiver.requests.map((request) => [request.path, request.headers["content-type"]]),
    [["/custom/logs", "application/json"]],
  );
});

test("a log event with more content than the collector takes arrives with a marker in place of that content", async () => {
  process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
  process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = "true";

  // The slow tool printed `alpha` and a line end. Here it prints 31 MiB, and its result has the output two times.
  await replay(loadFixtureWith("retry-parallel-tools", String.raw`alpha\n`, "x".repeat(31 * 1024 * 1024)));

  const [toolResult] = receivedLogRecords(receiver).filter((record) => record.eventName === "tool_result");
  const sent = new Map(toolResult?.attributes?.map((attribute) => [attribute.key, attribute.value.stringValue]));

  // 127 bytes of JSON around 2 × 31 MiB.
  assert.equal(sent.get("gen_ai.tool.call.result"), '{"omitted":"transport limit","bytes":65011839}');
  assert.equal(sent.get("gen_ai.tool.call.arguments"), '{"command":"sleep 2; echo alpha","timeout":null}');
  assert.equal(sent.get("tool_name"), "bash");
});
