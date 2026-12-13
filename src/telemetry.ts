import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import type { Logger, Meter, Tracer } from "@opentelemetry/api";
import { OTLPLogExporter as GrpcLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { OTLPLogExporter as JsonLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPLogExporter as ProtobufLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter as GrpcMetricExporter } from "@opentelemetry/exporter-metrics-otlp-grpc";
import { OTLPMetricExporter as JsonMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter as ProtobufMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter as GrpcTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import { OTLPTraceExporter as JsonTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as ProtobufTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, type LogRecordExporter, LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, type SpanExporter, TracerProvider } from "@opentelemetry/sdk-trace";

import type { Protocol, Settings, SignalSettings } from "./config.ts";
import { sizeAware } from "./size-aware-exporter.ts";

/** Where each signal goes. A signal that is off has no exporter. */
export interface SignalExporters {
  readonly spans: SpanExporter | undefined;
  readonly logs: LogRecordExporter | undefined;
  readonly metrics: PushMetricExporter | undefined;
}

export interface Telemetry {
  readonly tracer: Tracer;
  readonly logger: Logger;
  readonly meter: Meter;
  /** Flushes and stops every provider. It gives up after `boundMs`, and it never rejects. */
  readonly shutdown: (boundMs: number) => Promise<void>;
}

const SCOPE_NAME = "pi-otel";

// The version in package.json.
const SCOPE_VERSION = "0.1.0";

// With the 1.5 MiB span budget, one request of 16 spans stays under the 32 MiB request limit of VictoriaTraces.
const SPAN_BATCH_SIZE = 16;
const METRIC_EXPORT_TIMEOUT_MS = 30000;

/** With no `url`, the exporter reads its address from the standard variables. */
interface ExporterAddress {
  readonly url?: string;
}

type ExporterFactory<Exporter> = (address: ExporterAddress) => Exporter;

const SPAN_EXPORTERS: Record<Protocol, ExporterFactory<SpanExporter>> = {
  "http/protobuf": (address) => new ProtobufTraceExporter(address),
  "http/json": (address) => new JsonTraceExporter(address),
  grpc: (address) => new GrpcTraceExporter(address),
};

const LOG_EXPORTERS: Record<Protocol, ExporterFactory<LogRecordExporter>> = {
  "http/protobuf": (address) => new ProtobufLogExporter(address),
  "http/json": (address) => new JsonLogExporter(address),
  grpc: (address) => new GrpcLogExporter(address),
};

const METRIC_EXPORTERS: Record<Protocol, ExporterFactory<PushMetricExporter>> = {
  "http/protobuf": (address) => new ProtobufMetricExporter(address),
  "http/json": (address) => new JsonMetricExporter(address),
  grpc: (address) => new GrpcMetricExporter(address),
};

function otlpExporter<Exporter>(signal: SignalSettings, exporters: Record<Protocol, ExporterFactory<Exporter>>): Exporter | undefined {
  return signal.exporter === "otlp" ? exporters[signal.protocol](signal.url === undefined ? {} : { url: signal.url }) : undefined;
}

/**
 * The OTLP exporters for the signals that are on.
 * Each exporter reads its headers, timeout and compression from the standard `OTEL_EXPORTER_OTLP_*` variables.
 * It reads its address from them too, unless the settings give one.
 */
export function otlpExporters(settings: Settings): SignalExporters {
  return {
    spans: otlpExporter(settings.traces, SPAN_EXPORTERS),
    logs: otlpExporter(settings.logs, LOG_EXPORTERS),
    metrics: otlpExporter(settings.metrics, METRIC_EXPORTERS),
  };
}

/** Builds private providers. Nothing is registered as a global provider. */
export function startTelemetry(settings: Settings, exporters: SignalExporters): Telemetry {
  const resource = defaultResource().merge(resourceFromAttributes({ ...settings.resourceAttributes, "service.version": PI_VERSION }));

  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors: exporters.spans
      ? [new BatchSpanProcessor({ exporter: sizeAware(exporters.spans), maxExportBatchSize: SPAN_BATCH_SIZE })]
      : [],
  });

  const loggerProvider = new LoggerProvider({
    resource,
    processors: exporters.logs ? [new BatchLogRecordProcessor({ exporter: sizeAware(exporters.logs) })] : [],
  });

  const meterProvider = new MeterProvider({
    resource,
    readers: exporters.metrics
      ? [
          new PeriodicExportingMetricReader({
            exporter: exporters.metrics,
            exportIntervalMillis: settings.metricExportIntervalMs,
            exportTimeoutMillis: Math.min(METRIC_EXPORT_TIMEOUT_MS, settings.metricExportIntervalMs),
          }),
        ]
      : [],
  });

  return {
    tracer: tracerProvider.getTracer(SCOPE_NAME, SCOPE_VERSION),
    logger: loggerProvider.getLogger(SCOPE_NAME, SCOPE_VERSION),
    meter: meterProvider.getMeter(SCOPE_NAME, SCOPE_VERSION),
    shutdown: async (boundMs) => {
      const stopped = Promise.allSettled([tracerProvider.shutdown(), loggerProvider.shutdown(), meterProvider.shutdown()]);
      let timer: NodeJS.Timeout | undefined;

      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundMs);
      });

      await Promise.race([stopped, bound]);
      clearTimeout(timer);
    },
  };
}
