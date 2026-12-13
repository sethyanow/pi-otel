import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { PushMetricExporter, ResourceMetrics } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";

import type { SignalExporters } from "../../src/telemetry.ts";

/** Keeps every exported batch in memory. It keeps them after shutdown, so a test can read them. */
class RecordingExporter<Item> {
  readonly batches: Item[][] = [];
  stopped = false;

  get items(): Item[] {
    return this.batches.flat();
  }

  export(batch: Item[], done: (result: ExportResult) => void): void {
    this.batches.push(batch);
    done({ code: ExportResultCode.SUCCESS });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
  }

  async forceFlush(): Promise<void> {}
}

/** A collector that accepts the connection and never answers. */
export class HangingExporter<Item> {
  export(_batch: Item[], _done: (result: ExportResult) => void): void {}

  shutdown(): Promise<void> {
    return new Promise(() => {});
  }

  forceFlush(): Promise<void> {
    return new Promise(() => {});
  }
}

export class RecordingMetricExporter implements PushMetricExporter {
  readonly collections: ResourceMetrics[] = [];

  export(metrics: ResourceMetrics, done: (result: ExportResult) => void): void {
    this.collections.push(metrics);
    done({ code: ExportResultCode.SUCCESS });
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}

export interface RecordingExporters extends SignalExporters {
  readonly spans: RecordingExporter<ReadableSpan>;
  readonly logs: RecordingExporter<ReadableLogRecord>;
  readonly metrics: RecordingMetricExporter;
}

export function recordingExporters(): RecordingExporters {
  return { spans: new RecordingExporter(), logs: new RecordingExporter(), metrics: new RecordingMetricExporter() };
}
