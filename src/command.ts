import { ENDPOINT_VARIABLE, type FileSettings, isCollectorAddress, positiveInteger, type Settings } from "./config.ts";

/** What the user asks for with the arguments of the command. */
export type CommandRequest =
  | { readonly kind: "show" }
  /** `file` is the config file with the change in it. */
  | { readonly kind: "change"; readonly file: FileSettings }
  | { readonly kind: "refusal"; readonly reason: string };

export type CommandOutcome =
  | { readonly kind: "refusal"; readonly reason: string }
  | { readonly kind: "failure"; readonly message: string }
  | { readonly kind: "settings"; readonly state: SettingsState };

export const COMMAND_NAME = "otel";

export const DEFAULT_ENDPOINT = "default";

export const NO_CAP = "none";

const USAGE = [
  "Usage:",
  `  /${COMMAND_NAME}  shows the settings`,
  `  /${COMMAND_NAME} content [on|off]  turns content capture on or off, or toggles it`,
  `  /${COMMAND_NAME} endpoint <url>|${DEFAULT_ENDPOINT}  sets the address of the collector`,
  `  /${COMMAND_NAME} cap <bytes>|${NO_CAP}  sets the largest size of one content value`,
].join("\n");

function change(file: FileSettings, changed: Partial<FileSettings>): CommandRequest {
  return { kind: "change", file: { ...file, ...changed } };
}

function refusal(reason: string): CommandRequest {
  return { kind: "refusal", reason };
}

export function refusalText(reason: string): string {
  return `${reason}\n${USAGE}`;
}

function contentRequest(value: string | undefined, file: FileSettings): CommandRequest {
  switch (value) {
    case undefined:
      return change(file, { captureContent: !(file.captureContent ?? false) });
    case "on":
      return change(file, { captureContent: true });
    case "off":
      return change(file, { captureContent: false });
    default:
      return refusal(`"${value}" is not on or off.`);
  }
}

function endpointRequest(value: string | undefined, file: FileSettings): CommandRequest {
  if (value === DEFAULT_ENDPOINT) return change(file, { endpoint: undefined });

  return value !== undefined && isCollectorAddress(value)
    ? change(file, { endpoint: value })
    : refusal(`"${value ?? ""}" is not an http or https address.`);
}

function capRequest(value: string | undefined, file: FileSettings): CommandRequest {
  if (value === NO_CAP) return change(file, { contentMaxBytes: undefined });

  const contentMaxBytes = positiveInteger(value);

  return contentMaxBytes === undefined
    ? refusal(`"${value ?? ""}" is not a positive whole number of bytes.`)
    : change(file, { contentMaxBytes });
}

/** Reads the arguments of the command. `file` is the config file as it is now. */
export function requestFrom(args: string, file: FileSettings): CommandRequest {
  const [setting, value, ...rest] = args.split(/\s+/).filter((word) => word !== "");

  if (setting === undefined) return { kind: "show" };

  if (rest.length > 0) return refusal(`"${rest.join(" ")}" is more than the command takes.`);

  switch (setting) {
    case "content":
      return contentRequest(value, file);
    case "endpoint":
      return endpointRequest(value, file);
    case "cap":
      return capRequest(value, file);
    default:
      return refusal(`"${setting}" is not a setting.`);
  }
}

/** What the command did with a config file whose text is not JSON: it read no setting from it, or it also wrote a new file over it. */
type FileFault = "unread" | "replaced";

export interface SettingsState {
  readonly settings: Settings;
  readonly file: FileSettings;
  readonly path: string;
  readonly fileFault: FileFault | undefined;
}

interface OverrideNote {
  readonly variable: string;
  readonly note: string;
}

export interface SettingView {
  /** The argument of the command that changes the setting. */
  readonly name: "content" | "endpoint" | "cap";
  readonly value: string;
  readonly overrides: readonly OverrideNote[];
}

const FILE_FAULT_TEXTS: Record<FileFault, string> = {
  unread: "could not be read: its text is not valid JSON.",
  replaced: "was not valid JSON and was replaced.",
};

function onOrOff(on: boolean): string {
  return on ? "on" : "off";
}

function bytes(count: number): string {
  return `${count} bytes`;
}

export function settingsNotes(state: SettingsState): string[] {
  return [
    ...(state.fileFault === undefined ? [] : [`${state.path} ${FILE_FAULT_TEXTS[state.fileFault]}`]),
    ...(state.settings.enabled ? [] : ["OTEL_SDK_DISABLED is true: the extension is off and sends nothing."]),
  ];
}

export function settingViews({ settings, file }: SettingsState): SettingView[] {
  const overridesOf = (setting: keyof FileSettings, fileValue: string | undefined): OverrideNote[] =>
    settings.overrides
      .filter((override) => override.setting === setting)
      .map(({ variable }) => ({ variable, note: `${variable} is set and wins over the file, which has ${fileValue ?? "no value"}.` }));

  const endpointInVariable = settings.overrides.find((override) => override.variable === ENDPOINT_VARIABLE)?.value;

  return [
    {
      name: "content",
      value: onOrOff(settings.captureContent),
      overrides: overridesOf("captureContent", file.captureContent === undefined ? undefined : onOrOff(file.captureContent)),
    },
    {
      name: "endpoint",
      value: endpointInVariable ?? file.endpoint ?? "the OTLP default",
      overrides: overridesOf("endpoint", file.endpoint),
    },
    {
      name: "cap",
      value: settings.contentMaxBytes === undefined ? "none" : bytes(settings.contentMaxBytes),
      overrides: overridesOf("contentMaxBytes", file.contentMaxBytes === undefined ? undefined : bytes(file.contentMaxBytes)),
    },
  ];
}

export function settingsReport(state: SettingsState): string {
  return [
    ...settingsNotes(state),
    ...settingViews(state).flatMap((view) => [`${view.name}: ${view.value}`, ...view.overrides.map(({ note }) => `  ${note}`)]),
    `File: ${state.path}`,
    USAGE,
  ].join("\n");
}
