import assert from "node:assert/strict";
import { test } from "node:test";

import type { Attributes } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";

import { sizeAware } from "./size-aware-exporter.ts";

const MEBIBYTE = 1024 * 1024;

interface Item {
  readonly name: string;
  readonly attributes: Attributes;
}

/** A fake inner exporter. It keeps each request, and answers with the next scripted result. */
class FakeExporter {
  readonly requests: Item[][] = [];
  readonly results: ExportResult[];
  stopped = false;
  flushed = false;

  constructor(results: ExportResult[] = []) {
    this.results = results;
  }

  export(batch: Item[], done: (result: ExportResult) => void): void {
    this.requests.push(batch);
    done(this.results.shift() ?? { code: ExportResultCode.SUCCESS });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
  }

  async forceFlush(): Promise<void> {
    this.flushed = true;
  }
}

function item(name: string, contentBytes: number): Item {
  return { name, attributes: { "gen_ai.input.messages": "x".repeat(contentBytes), model: "example-model" } };
}

function exported(exporter: { export(batch: Item[], done: (result: ExportResult) => void): void }, batch: Item[]): Promise<ExportResult> {
  return new Promise((resolve) => {
    exporter.export(batch, resolve);
  });
}

test("a batch with little content goes out as one request, unchanged", async () => {
  const inner = new FakeExporter();
  const batch = [item("a", 100), item("b", 200), item("c", 300)];
  const result = await exported(sizeAware(inner), batch);

  assert.equal(result.code, ExportResultCode.SUCCESS);
  assert.deepEqual(inner.requests, [batch]);
});

test("a batch is split so that no request has more than 16 MiB of content", async () => {
  const inner = new FakeExporter();
  const batch = [item("a", 6 * MEBIBYTE), item("b", 6 * MEBIBYTE), item("c", 6 * MEBIBYTE), item("d", 6 * MEBIBYTE), item("e", 1)];

  await exported(sizeAware(inner), batch);

  // 6 + 6 fits, and a third 6 would pass 16.
  assert.deepEqual(
    inner.requests.map((request) => request.map((sent) => sent.name)),
    [
      ["a", "b"],
      ["c", "d", "e"],
    ],
  );
});

test("a record over 16 MiB goes out alone, with its content whole", async () => {
  const inner = new FakeExporter();
  const large = item("large", 40 * MEBIBYTE);

  await exported(sizeAware(inner), [item("before", 10), large, item("after", 10)]);

  assert.deepEqual(
    inner.requests.map((request) => request.map((sent) => sent.name)),
    [["before"], ["large"], ["after"]],
  );
  assert.equal(inner.requests[1]?.[0], large);
});

test("a record over 60 MiB cannot pass the collector: its content becomes a marker with the byte count", async () => {
  const inner = new FakeExporter();
  const tooLarge = item("too-large", 61 * MEBIBYTE);

  await exported(sizeAware(inner), [tooLarge]);

  const sent = inner.requests[0]?.[0];

  assert.ok(sent);
  assert.equal(sent.name, "too-large");
  assert.deepEqual(sent.attributes, {
    "gen_ai.input.messages": '{"omitted":"transport limit","bytes":63963136}',
    model: "example-model",
    "pi.content.omitted": true,
  });
  // The record that the caller holds is not changed.
  assert.equal(String(tooLarge.attributes["gen_ai.input.messages"]).length, 61 * MEBIBYTE);
});

test("the marker takes the place of the largest content value only, when the rest can pass", async () => {
  const inner = new FakeExporter();

  const tooLarge: Item = {
    name: "tool_result",
    attributes: {
      "gen_ai.tool.call.arguments": '{"path":"big.txt"}',
      "gen_ai.tool.call.result": "x".repeat(61 * MEBIBYTE),
      tool_name: "read",
    },
  };

  await exported(sizeAware(inner), [tooLarge]);

  assert.deepEqual(inner.requests[0]?.[0]?.attributes, {
    "gen_ai.tool.call.arguments": '{"path":"big.txt"}',
    "gen_ai.tool.call.result": '{"omitted":"transport limit","bytes":63963136}',
    tool_name: "read",
    "pi.content.omitted": true,
  });
});

test("the export fails when one of its requests fails, and the other requests still go out", async () => {
  const error = new Error("collector refused the request");
  const inner = new FakeExporter([{ code: ExportResultCode.FAILED, error }, { code: ExportResultCode.SUCCESS }]);
  const result = await exported(sizeAware(inner), [item("a", 10 * MEBIBYTE), item("b", 10 * MEBIBYTE)]);

  assert.deepEqual(result, { code: ExportResultCode.FAILED, error });
  assert.equal(inner.requests.length, 2);
});

test("an empty batch sends no request", async () => {
  const inner = new FakeExporter();
  const result = await exported(sizeAware(inner), []);

  assert.equal(result.code, ExportResultCode.SUCCESS);
  assert.deepEqual(inner.requests, []);
});

test("shutdown and forceFlush reach the inner exporter", async () => {
  const inner = new FakeExporter();
  const exporter = sizeAware(inner);

  await exporter.forceFlush();
  await exporter.shutdown();

  assert.deepEqual([inner.flushed, inner.stopped], [true, true]);
});
