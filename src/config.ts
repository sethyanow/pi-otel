import { Type } from "typebox";
import { Value } from "typebox/value";

/** The environment variables of the pi process. */
export type Environment = Readonly<Record<string, string | undefined>>;

export type Protocol = "http/protobuf" | "http/json" | "grpc";

export interface SignalSettings {
  readonly exporter: "otlp" | "none";
  readonly protocol: Protocol;
  /**
   * The address that the config file gives this signal.
   * It is undefined when a variable gives the address, or when nothing does.
   * The exporter then reads the standard variables, and it uses the OTLP default when they are not set.
   */
  readonly url: string | undefined;
}

/** The settings that the config file of the extension holds. A setting that the file does not have is undefined. */
export interface FileSettings {
  readonly captureContent: boolean | undefined;
  /** The address of the collector, without the path of a signal. */
  readonly endpoint: string | undefined;
  readonly contentMaxBytes: number | undefined;
}

/** A variable that is set and wins over one setting of the config file. */
interface Override {
  readonly setting: keyof FileSettings;
  readonly variable: string;
  /** The text of the variable. */
  readonly value: string;
}

export interface Settings {
  readonly enabled: boolean;
  readonly traces: SignalSettings;
  readonly logs: SignalSettings;
  readonly metrics: SignalSettings;
  readonly resourceAttributes: Readonly<Record<string, string>>;
  readonly metricExportIntervalMs: number;
  readonly captureContent: boolean;
  /** The largest content value in UTF-8 bytes. Undefined means no cap. */
  readonly contentMaxBytes: number | undefined;
  readonly overrides: readonly Override[];
}

export const NO_FILE_SETTINGS: FileSettings = { captureContent: undefined, endpoint: undefined, contentMaxBytes: undefined };

// One schema for each setting, so that a setting with a value of the wrong kind does not take the others with it.
const FILE_WITH_CAPTURE_CONTENT = Type.Object({ captureContent: Type.Boolean() });
const FILE_WITH_ENDPOINT = Type.Object({ endpoint: Type.String() });
const FILE_WITH_CONTENT_MAX_BYTES = Type.Object({ contentMaxBytes: Type.Number() });

const CAPTURE_CONTENT_VARIABLE = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT";
const CONTENT_MAX_BYTES_VARIABLE = "PI_OTEL_CONTENT_MAX_BYTES";

/** The variable that gives every signal its address. */
export const ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_ENDPOINT";

const SIGNALS = [
  { variablePart: "TRACES", path: "v1/traces" },
  { variablePart: "LOGS", path: "v1/logs" },
  { variablePart: "METRICS", path: "v1/metrics" },
] as const;

type Signal = (typeof SIGNALS)[number];

const PROTOCOLS: readonly Protocol[] = ["http/protobuf", "http/json", "grpc"];
const CAPTURE_CONTENT_VALUES = ["true", "1", "yes", "full"];
const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 60000;

function protocolFrom(value: string | undefined): Protocol | undefined {
  return PROTOCOLS.find((protocol) => protocol === value?.trim().toLowerCase());
}

/** The names of the given variables that are set. The OpenTelemetry SDK reads an empty variable as one that is not set. */
function variablesSet(environment: Environment, names: readonly string[]): string[] {
  return names.filter((name) => (environment[name]?.trim() ?? "") !== "");
}

function signalEndpointVariable(signal: Signal): string {
  return `OTEL_EXPORTER_OTLP_${signal.variablePart}_ENDPOINT`;
}

/** The address of one signal at a collector. The path of the signal goes after the path of the collector, and the query stays. */
function signalAddress(endpoint: string, signal: Signal): string {
  const address = new URL(endpoint);

  address.pathname = `${address.pathname.replace(/\/+$/, "")}/${signal.path}`;

  return address.href;
}

function signalSettings(environment: Environment, file: FileSettings, signal: Signal): SignalSettings {
  const exporters = (environment[`OTEL_${signal.variablePart}_EXPORTER`] ?? "otlp").split(",").map((name) => name.trim().toLowerCase());

  const protocol =
    protocolFrom(environment[`OTEL_EXPORTER_OTLP_${signal.variablePart}_PROTOCOL`]) ??
    protocolFrom(environment.OTEL_EXPORTER_OTLP_PROTOCOL) ??
    "http/protobuf";

  const endpoint = variablesSet(environment, [signalEndpointVariable(signal), ENDPOINT_VARIABLE]).length > 0 ? undefined : file.endpoint;

  return {
    exporter: exporters.includes("otlp") ? "otlp" : "none",
    protocol,
    // An OTLP exporter over HTTP takes the whole address of its signal. One over gRPC takes the address of the collector.
    url: endpoint === undefined || protocol === "grpc" ? endpoint : signalAddress(endpoint, signal),
  };
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resourceAttributes(environment: Environment): Settings["resourceAttributes"] {
  const attributes = new Map([["service.name", "pi"]]);

  for (const pair of (environment.OTEL_RESOURCE_ATTRIBUTES ?? "").split(",")) {
    const separator = pair.indexOf("=");
    const key = pair.slice(0, separator).trim();

    if (separator > 0 && key.length > 0) attributes.set(key, decoded(pair.slice(separator + 1).trim()));
  }

  const serviceName = environment.OTEL_SERVICE_NAME?.trim();

  if (serviceName) attributes.set("service.name", serviceName);

  return Object.fromEntries(attributes);
}

function positiveIntegerOf(value: number): number | undefined {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function positiveInteger(value: string | undefined): number | undefined {
  return positiveIntegerOf(Number(value));
}

/** True when the value is an address that an OTLP exporter can send to. */
export function isCollectorAddress(value: string): boolean {
  return URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);
}

/** True when the text of a config file is JSON. */
export function isJson(text: string): boolean {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
}

/** Reads the text of the config file. Text that is not JSON gives no settings, and so does no file. */
export function parseFileSettings(text: string | undefined): FileSettings {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text ?? "");
  } catch {
    return NO_FILE_SETTINGS;
  }

  return {
    captureContent: Value.Check(FILE_WITH_CAPTURE_CONTENT, parsed) ? parsed.captureContent : undefined,
    endpoint: Value.Check(FILE_WITH_ENDPOINT, parsed) && isCollectorAddress(parsed.endpoint) ? parsed.endpoint : undefined,
    contentMaxBytes: Value.Check(FILE_WITH_CONTENT_MAX_BYTES, parsed) ? positiveIntegerOf(parsed.contentMaxBytes) : undefined,
  };
}

/** The text of a config file with these settings. */
export function fileText(settings: FileSettings): string {
  return `${JSON.stringify(settings, undefined, 2)}\n`;
}

/** The settings of the extension. A variable that is set wins over the config file. */
export function readSettings(environment: Environment, file: FileSettings): Settings {
  const captureContentVariables = variablesSet(environment, [CAPTURE_CONTENT_VARIABLE]);
  const contentMaxBytesVariables = variablesSet(environment, [CONTENT_MAX_BYTES_VARIABLE]);
  const endpointVariables = variablesSet(environment, [ENDPOINT_VARIABLE, ...SIGNALS.map(signalEndpointVariable)]);
  const [traces, logs, metrics] = SIGNALS;

  const override = (setting: Override["setting"], variable: string): Override => ({
    setting,
    variable,
    value: environment[variable]?.trim() ?? "",
  });

  return {
    enabled: environment.OTEL_SDK_DISABLED?.trim().toLowerCase() !== "true",
    traces: signalSettings(environment, file, traces),
    logs: signalSettings(environment, file, logs),
    metrics: signalSettings(environment, file, metrics),
    resourceAttributes: resourceAttributes(environment),
    metricExportIntervalMs: positiveInteger(environment.OTEL_METRIC_EXPORT_INTERVAL) ?? DEFAULT_METRIC_EXPORT_INTERVAL_MS,
    captureContent:
      captureContentVariables.length > 0
        ? CAPTURE_CONTENT_VALUES.includes(environment[CAPTURE_CONTENT_VARIABLE]?.trim().toLowerCase() ?? "")
        : (file.captureContent ?? false),
    contentMaxBytes: contentMaxBytesVariables.length > 0 ? positiveInteger(environment[CONTENT_MAX_BYTES_VARIABLE]) : file.contentMaxBytes,
    overrides: [
      ...captureContentVariables.map((variable) => override("captureContent", variable)),
      ...endpointVariables.map((variable) => override("endpoint", variable)),
      ...contentMaxBytesVariables.map((variable) => override("contentMaxBytes", variable)),
    ],
  };
}

/** True when both settings send each signal to the same address. */
export function sameCollector(left: Settings, right: Settings): boolean {
  return left.traces.url === right.traces.url && left.logs.url === right.logs.url && left.metrics.url === right.metrics.url;
}
