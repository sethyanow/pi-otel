import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";

import { metricPoints, onlySpanNamed } from "./support/reading.ts";
import { replayFixture } from "./support/replay.ts";

const MODEL = { "gen_ai.provider.name": "example", "gen_ai.request.model": "example-model" };

test("gen_ai.client.token.usage has one series for each token type of the model calls", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const chat = { "gen_ai.operation.name": "chat", ...MODEL };

  // The failed attempt used no tokens. The two other calls used (3 + 400) and (6 + 4000 + 800) input tokens.
  assert.deepEqual(metricPoints(exporters, "gen_ai.client.token.usage", "{token}"), [
    { attributes: { ...chat, "gen_ai.token.type": "cache_read_input" }, sum: 4000, count: 1 },
    { attributes: { ...chat, "gen_ai.token.type": "cache_write_input" }, sum: 1200, count: 2 },
    { attributes: { ...chat, "gen_ai.token.type": "input" }, sum: 5209, count: 2 },
    { attributes: { ...chat, "gen_ai.token.type": "output" }, sum: 360, count: 2 },
    { attributes: { ...chat, "gen_ai.token.type": "total" }, sum: 5569, count: 2 },
  ]);
});

test("pi.cost.usage splits the cost in USD by its source: model calls, the compaction, and usage entries", async () => {
  const exporters = await replayFixture("thinking-compaction");
  const points = metricPoints(exporters, "pi.cost.usage", "USD");

  assert.deepEqual(
    points.map((point) => point.attributes),
    [
      { ...MODEL, "pi.usage.source": "chat" },
      { ...MODEL, "pi.usage.source": "compaction" },
      { ...MODEL, "pi.usage.source": "probe" },
    ],
  );

  const [chat, compaction, probe] = points.map((point) => point.sum);

  // 0.003909 + 0.005212 + 0.007818
  assert.ok(Math.abs(Number(chat) - 0.016939) < 1e-12);
  assert.equal(compaction, 0.005515);
  assert.equal(probe, 0.0003725);
});

test("the tokens of the compaction and of a usage entry count as chat tokens, in the same series as the model calls", async () => {
  const exporters = await replayFixture("thinking-compaction");

  const outputTokens = metricPoints(exporters, "gen_ai.client.token.usage", "{token}").filter(
    (point) => point.attributes["gen_ai.token.type"] === "output",
  );

  // Three model calls (360 + 480 + 720), the compaction (600) and the usage entry of the probe (30).
  assert.deepEqual(outputTokens, [
    { attributes: { "gen_ai.operation.name": "chat", ...MODEL, "gen_ai.token.type": "output" }, sum: 2190, count: 5 },
  ]);
});

test("the resource names the service pi with pi's version, and the scope names this extension", async () => {
  const exporters = await replayFixture("retry-parallel-tools");
  const root = onlySpanNamed(exporters, "invoke_agent pi");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

  assert.equal(root.resource.attributes["service.name"], "pi");
  assert.equal(root.resource.attributes["service.version"], PI_VERSION);
  assert.equal(root.instrumentationScope.name, "pi-otel");
  assert.equal(root.instrumentationScope.version, manifest.version);
  assert.deepEqual(exporters.logs.items[0]?.resource.attributes, root.resource.attributes);
});

test("OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES set the resource", async () => {
  const exporters = await replayFixture("retry-parallel-tools", {
    OTEL_SERVICE_NAME: "pi-demo",
    OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=demo",
  });

  const root = onlySpanNamed(exporters, "invoke_agent pi");

  assert.equal(root.resource.attributes["service.name"], "pi-demo");
  assert.equal(root.resource.attributes["deployment.environment.name"], "demo");
});
