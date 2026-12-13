import assert from "node:assert/strict";
import { test } from "node:test";

import { type FileSettings, fileText, NO_FILE_SETTINGS, parseFileSettings, readSettings } from "./config.ts";

function fileWith(settings: Partial<FileSettings>): FileSettings {
  return { ...NO_FILE_SETTINGS, ...settings };
}

test("an empty environment and no config file give the defaults", () => {
  assert.deepEqual(readSettings({}, NO_FILE_SETTINGS), {
    enabled: true,
    traces: { exporter: "otlp", protocol: "http/protobuf", url: undefined },
    logs: { exporter: "otlp", protocol: "http/protobuf", url: undefined },
    metrics: { exporter: "otlp", protocol: "http/protobuf", url: undefined },
    resourceAttributes: { "service.name": "pi" },
    metricExportIntervalMs: 60000,
    captureContent: false,
    contentMaxBytes: undefined,
    overrides: [],
  });
});

test("OTEL_SDK_DISABLED=true turns the extension off", () => {
  assert.equal(readSettings({ OTEL_SDK_DISABLED: "true" }, NO_FILE_SETTINGS).enabled, false);
  assert.equal(readSettings({ OTEL_SDK_DISABLED: "TRUE" }, NO_FILE_SETTINGS).enabled, false);
  assert.equal(readSettings({ OTEL_SDK_DISABLED: "false" }, NO_FILE_SETTINGS).enabled, true);
  assert.equal(readSettings({ OTEL_SDK_DISABLED: "" }, NO_FILE_SETTINGS).enabled, true);
});

test("each signal has its own exporter switch", () => {
  const settings = readSettings({ OTEL_TRACES_EXPORTER: "none", OTEL_METRICS_EXPORTER: "otlp" }, NO_FILE_SETTINGS);

  assert.equal(settings.traces.exporter, "none");
  assert.equal(settings.logs.exporter, "otlp");
  assert.equal(settings.metrics.exporter, "otlp");
});

test("an exporter this extension does not have turns the signal off", () => {
  assert.equal(readSettings({ OTEL_LOGS_EXPORTER: "console" }, NO_FILE_SETTINGS).logs.exporter, "none");
});

test("the per-signal protocol wins over the common protocol", () => {
  const settings = readSettings({ OTEL_EXPORTER_OTLP_PROTOCOL: "grpc", OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json" }, NO_FILE_SETTINGS);

  assert.equal(settings.traces.protocol, "grpc");
  assert.equal(settings.logs.protocol, "http/json");
  assert.equal(settings.metrics.protocol, "grpc");
});

test("an unknown protocol falls back to http/protobuf", () => {
  assert.equal(readSettings({ OTEL_EXPORTER_OTLP_PROTOCOL: "carrier-pigeon" }, NO_FILE_SETTINGS).traces.protocol, "http/protobuf");
});

test("OTEL_RESOURCE_ATTRIBUTES adds resource attributes, with percent-encoded values decoded", () => {
  const settings = readSettings({ OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=staging, team=a%2Cb ,broken" }, NO_FILE_SETTINGS);

  assert.deepEqual(settings.resourceAttributes, { "service.name": "pi", "deployment.environment.name": "staging", team: "a,b" });
});

test("the service name comes from OTEL_SERVICE_NAME first, then from OTEL_RESOURCE_ATTRIBUTES", () => {
  assert.equal(
    readSettings({ OTEL_RESOURCE_ATTRIBUTES: "service.name=from-attributes" }, NO_FILE_SETTINGS).resourceAttributes["service.name"],
    "from-attributes",
  );
  assert.equal(
    readSettings({ OTEL_SERVICE_NAME: "from-name", OTEL_RESOURCE_ATTRIBUTES: "service.name=from-attributes" }, NO_FILE_SETTINGS)
      .resourceAttributes["service.name"],
    "from-name",
  );
});

test("OTEL_METRIC_EXPORT_INTERVAL sets the metric export period in milliseconds", () => {
  assert.equal(readSettings({ OTEL_METRIC_EXPORT_INTERVAL: "5000" }, NO_FILE_SETTINGS).metricExportIntervalMs, 5000);
  assert.equal(readSettings({ OTEL_METRIC_EXPORT_INTERVAL: "soon" }, NO_FILE_SETTINGS).metricExportIntervalMs, 60000);
  assert.equal(readSettings({ OTEL_METRIC_EXPORT_INTERVAL: "0" }, NO_FILE_SETTINGS).metricExportIntervalMs, 60000);
});

test("content capture is on only for true, 1, yes and full", () => {
  for (const value of ["true", "1", "yes", "full", "TRUE", " yes "]) {
    assert.equal(readSettings({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: value }, NO_FILE_SETTINGS).captureContent, true, value);
  }

  for (const value of ["false", "0", "no", "", "metadata"]) {
    assert.equal(
      readSettings({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: value }, NO_FILE_SETTINGS).captureContent,
      false,
      value,
    );
  }
});

test("PI_OTEL_CONTENT_MAX_BYTES sets the content cap, and a value that is not a positive whole number sets none", () => {
  assert.equal(readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "65536" }, NO_FILE_SETTINGS).contentMaxBytes, 65536);
  assert.equal(readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "0" }, NO_FILE_SETTINGS).contentMaxBytes, undefined);
  assert.equal(readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "-5" }, NO_FILE_SETTINGS).contentMaxBytes, undefined);
  assert.equal(readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "1.5" }, NO_FILE_SETTINGS).contentMaxBytes, undefined);
  assert.equal(readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "lots" }, NO_FILE_SETTINGS).contentMaxBytes, undefined);
});

test("the config file turns content capture on and sets the content cap", () => {
  const settings = readSettings({}, fileWith({ captureContent: true, contentMaxBytes: 4096 }));

  assert.equal(settings.captureContent, true);
  assert.equal(settings.contentMaxBytes, 4096);
  assert.deepEqual(settings.overrides, []);
});

test("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT wins over the content capture of the config file, in both directions", () => {
  const off = readSettings({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "false" }, fileWith({ captureContent: true }));
  const on = readSettings({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true" }, fileWith({ captureContent: false }));

  assert.equal(off.captureContent, false);
  assert.equal(on.captureContent, true);
  assert.deepEqual(off.overrides, [
    { setting: "captureContent", variable: "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", value: "false" },
  ]);
});

test("a variable that is empty does not win over the config file", () => {
  const settings = readSettings(
    { OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: " ", OTEL_EXPORTER_OTLP_ENDPOINT: "", PI_OTEL_CONTENT_MAX_BYTES: "" },
    fileWith({ captureContent: true, endpoint: "http://collector.test:4318", contentMaxBytes: 4096 }),
  );

  assert.equal(settings.captureContent, true);
  assert.equal(settings.contentMaxBytes, 4096);
  assert.equal(settings.traces.url, "http://collector.test:4318/v1/traces");
  assert.deepEqual(settings.overrides, []);
});

test("PI_OTEL_CONTENT_MAX_BYTES wins over the content cap of the config file, and a value that is not a positive whole number sets no cap", () => {
  const file = fileWith({ contentMaxBytes: 4096 });
  const overridden = readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "65536" }, file);
  const invalid = readSettings({ PI_OTEL_CONTENT_MAX_BYTES: "lots" }, file);

  assert.equal(overridden.contentMaxBytes, 65536);
  assert.deepEqual(overridden.overrides, [{ setting: "contentMaxBytes", variable: "PI_OTEL_CONTENT_MAX_BYTES", value: "65536" }]);
  assert.equal(invalid.contentMaxBytes, undefined);
  assert.deepEqual(invalid.overrides, [{ setting: "contentMaxBytes", variable: "PI_OTEL_CONTENT_MAX_BYTES", value: "lots" }]);
});

test("the endpoint of the config file gives each HTTP signal its own path, and a gRPC signal the endpoint as it is", () => {
  const file = fileWith({ endpoint: "http://collector.test:4318/" });
  const http = readSettings({}, file);
  const grpc = readSettings({ OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" }, file);

  assert.deepEqual(
    [http.traces.url, http.logs.url, http.metrics.url],
    ["http://collector.test:4318/v1/traces", "http://collector.test:4318/v1/logs", "http://collector.test:4318/v1/metrics"],
  );
  assert.equal(grpc.traces.url, "http://collector.test:4318/");
});

test("OTEL_EXPORTER_OTLP_ENDPOINT wins over the endpoint of the config file for every signal", () => {
  const settings = readSettings(
    { OTEL_EXPORTER_OTLP_ENDPOINT: "http://other.test:4318" },
    fileWith({ endpoint: "http://collector.test:4318" }),
  );

  assert.deepEqual([settings.traces.url, settings.logs.url, settings.metrics.url], [undefined, undefined, undefined]);
  assert.deepEqual(settings.overrides, [{ setting: "endpoint", variable: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://other.test:4318" }]);
});

test("a per-signal endpoint variable wins over the endpoint of the config file for that signal only", () => {
  const settings = readSettings(
    { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://other.test:4318/custom" },
    fileWith({ endpoint: "http://collector.test:4318" }),
  );

  assert.deepEqual(
    [settings.traces.url, settings.logs.url, settings.metrics.url],
    ["http://collector.test:4318/v1/traces", undefined, "http://collector.test:4318/v1/metrics"],
  );
  assert.deepEqual(settings.overrides, [
    { setting: "endpoint", variable: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", value: "http://other.test:4318/custom" },
  ]);
});

test("the text of a config file gives its settings, and a setting that it does not have is undefined", () => {
  assert.deepEqual(parseFileSettings('{"captureContent":true,"endpoint":"https://collector.test","contentMaxBytes":4096}'), {
    captureContent: true,
    endpoint: "https://collector.test",
    contentMaxBytes: 4096,
  });
  assert.deepEqual(parseFileSettings('{"captureContent":false}'), fileWith({ captureContent: false }));
});

test("no config file, text that is not JSON and JSON that is not an object give no settings", () => {
  for (const text of [undefined, "", "{ nope", "[]", "null", '"text"']) {
    assert.deepEqual(parseFileSettings(text), NO_FILE_SETTINGS, String(text));
  }
});

test("a config file setting with a value of the wrong kind is ignored, and the other settings stay", () => {
  const settings = parseFileSettings(
    JSON.stringify({ captureContent: "yes", endpoint: "collector.test:4318", contentMaxBytes: 1.5, serviceName: "pi" }),
  );

  assert.deepEqual(settings, NO_FILE_SETTINGS);
  assert.deepEqual(parseFileSettings('{"captureContent":"yes","contentMaxBytes":4096}'), fileWith({ contentMaxBytes: 4096 }));
  assert.deepEqual(parseFileSettings('{"endpoint":"ftp://collector.test"}'), NO_FILE_SETTINGS);
});

test("the file text of settings reads back as the same settings, and leaves out a setting that is not set", () => {
  const settings = fileWith({ captureContent: true, endpoint: "http://collector.test:4318" });

  assert.deepEqual(parseFileSettings(fileText(settings)), settings);
  assert.deepEqual(JSON.parse(fileText(settings)), { captureContent: true, endpoint: "http://collector.test:4318" });
  assert.deepEqual(JSON.parse(fileText(NO_FILE_SETTINGS)), {});
});

test("the endpoint of the config file keeps its query, and each HTTP signal gets its path before the query", () => {
  const http = readSettings({}, fileWith({ endpoint: "https://collector.test/otel?tenant=blue" }));
  const grpc = readSettings({ OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" }, fileWith({ endpoint: "https://collector.test/otel?tenant=blue" }));

  assert.deepEqual(
    [http.traces.url, http.logs.url, http.metrics.url],
    [
      "https://collector.test/otel/v1/traces?tenant=blue",
      "https://collector.test/otel/v1/logs?tenant=blue",
      "https://collector.test/otel/v1/metrics?tenant=blue",
    ],
  );
  assert.equal(grpc.traces.url, "https://collector.test/otel?tenant=blue");
});
