import assert from "node:assert/strict";

import type { Attributes } from "@opentelemetry/api";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { DataPointType } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";

import type { RecordingExporters } from "./recording-exporters.ts";

export function spansNamed(exporters: RecordingExporters, name: string): ReadableSpan[] {
  return exporters.spans.items.filter((span) => span.name === name);
}

export function onlySpanNamed(exporters: RecordingExporters, name: string): ReadableSpan {
  const [span, ...others] = spansNamed(exporters, name);

  assert.ok(span && others.length === 0, `expected one span named ${name}`);

  return span;
}

export function eventsNamed(exporters: RecordingExporters, name: string): ReadableLogRecord[] {
  return exporters.logs.items.filter((record) => record.eventName === name);
}

export function onlyEventNamed(exporters: RecordingExporters, name: string): ReadableLogRecord {
  const [record, ...others] = eventsNamed(exporters, name);

  assert.ok(record && others.length === 0, `expected one log event named ${name}`);

  return record;
}

/** The attribute as text. A content attribute holds text, and most hold JSON text. */
export function textOf(item: ReadableSpan | ReadableLogRecord, key: string): string {
  assert.ok(key in item.attributes, `expected the attribute ${key}`);

  return String(item.attributes[key]);
}

/**
 * Recorded times are fractions of a millisecond, and a double near 1.8e12 cannot hold all their digits.
 * A duration from two of them is right to about a microsecond.
 */
export function assertAttributeClose(item: ReadableSpan | ReadableLogRecord, key: string, expected: number, tolerance = 0.000001): void {
  const actual = Number(item.attributes[key]);

  assert.ok(Math.abs(actual - expected) < tolerance, `expected ${key} = ${actual} to be close to ${expected}`);
}

export interface MetricPoint {
  readonly attributes: Attributes;
  readonly sum: number | undefined;
  /** The number of recorded values. A counter has none. */
  readonly count?: number;
}

/** The points of one metric in the last collection, sorted by their attributes. */
export function metricPoints(exporters: RecordingExporters, name: string, unit: string): MetricPoint[] {
  const metrics = exporters.metrics.collections.at(-1)?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
  const metric = metrics.find((candidate) => candidate.descriptor.name === name);

  assert.ok(metric, `expected the metric ${name}`);
  assert.equal(metric.descriptor.unit, unit);

  const points: MetricPoint[] =
    metric.dataPointType === DataPointType.HISTOGRAM
      ? metric.dataPoints.map((point) => ({ attributes: point.attributes, sum: point.value.sum, count: point.value.count }))
      : metric.dataPoints.map((point) => ({ attributes: point.attributes, sum: Number(point.value) }));

  return points.toSorted((left, right) => JSON.stringify(left.attributes).localeCompare(JSON.stringify(right.attributes)));
}
