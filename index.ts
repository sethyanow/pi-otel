import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

import { COMMAND_NAME, type CommandOutcome, refusalText, requestFrom, settingsReport } from "./src/command.ts";
import { type Environment, fileText, isJson, parseFileSettings, readSettings, sameCollector, type Settings } from "./src/config.ts";
import { type ConfigFile, configFileIn } from "./src/config-file.ts";
import { showSettingsMenu } from "./src/menu.ts";
import { SessionRecorder } from "./src/recorder.ts";
import { otlpExporters, type SignalExporters, startTelemetry } from "./src/telemetry.ts";

/** What the extension takes from the process: its environment, its config file, its network exporters and its clock. */
export interface Host {
  readonly environment: Environment;
  readonly configFile: ConfigFile;
  readonly exporters: (settings: Settings) => SignalExporters;
  /** The time now, in milliseconds since the Unix epoch. */
  readonly now: () => number;
}

function processHost(): Host {
  return {
    environment: process.env,
    configFile: configFileIn(getAgentDir()),
    exporters: otlpExporters,
    now: () => performance.timeOrigin + performance.now(),
  };
}

export default function piOtel(pi: Pick<ExtensionAPI, "on" | "registerCommand">, host: Host = processHost()): void {
  let settings = readSettings(host.environment, parseFileSettings(host.configFile.read()));
  let session: SessionRecorder | undefined;

  const applyCommand = (args: string): CommandOutcome => {
    // The file can have a change that the user or another pi process made after this process read it.
    const text = host.configFile.read();
    const fileIsJson = text === undefined || isJson(text);
    const fileNow = parseFileSettings(text);
    const request = requestFrom(args, fileNow);

    if (request.kind === "refusal") return request;

    const file = request.kind === "change" ? request.file : fileNow;

    if (request.kind === "change") {
      try {
        host.configFile.write(fileText(file));
      } catch (error) {
        return {
          kind: "failure",
          message: `pi-otel did not change the settings: it cannot write ${host.configFile.path}. ${String(error)}`,
        };
      }
    }

    const changed = readSettings(host.environment, file);

    session?.changeSettings(changed, sameCollector(settings, changed) ? undefined : startTelemetry(changed, host.exporters(changed)));
    settings = changed;

    const fileFault = fileIsJson ? undefined : request.kind === "change" ? "replaced" : "unread";

    return { kind: "settings", state: { settings, file, path: host.configFile.path, fileFault } };
  };

  pi.registerCommand(COMMAND_NAME, {
    description: "Show or change the pi-otel settings. /otel content toggles content capture.",
    handler: async (args, ctx) => {
      const outcome = applyCommand(args);

      if (ctx.mode === "tui" && args.trim() === "" && outcome.kind === "settings") {
        await showSettingsMenu(ctx, outcome.state, applyCommand);

        return;
      }

      switch (outcome.kind) {
        case "refusal":
          ctx.ui.notify(refusalText(outcome.reason), "warning");
          break;
        case "failure":
          ctx.ui.notify(outcome.message, "error");
          break;
        case "settings":
          ctx.ui.notify(settingsReport(outcome.state), outcome.state.fileFault === undefined ? "info" : "warning");
          break;
      }
    },
  });

  if (!settings.enabled) return;

  pi.on("session_start", (event, ctx) => {
    session ??= new SessionRecorder(startTelemetry(settings, host.exporters(settings)), settings, host.now, event, ctx);
  });
  pi.on("before_agent_start", (event, ctx) => session?.beforeAgentStart(event, ctx));
  pi.on("agent_start", (_event, ctx) => session?.agentStart(ctx));
  pi.on("turn_start", (event) => session?.turnStart(event));
  pi.on("context_with_system", (event, ctx) => session?.contextWithSystem(event, ctx));
  pi.on("after_provider_response", (event) => session?.afterProviderResponse(event));
  pi.on("message_update", () => session?.messageUpdate());
  pi.on("message_end", (event) => session?.messageEnd(event));
  pi.on("tool_execution_start", (event) => session?.toolExecutionStart(event));
  pi.on("tool_execution_end", (event) => session?.toolExecutionEnd(event));
  pi.on("agent_end", () => session?.agentEnd());
  pi.on("session_compact", (event, ctx) => session?.sessionCompact(event, ctx));
  pi.on("session_compact_failed", (event) => session?.sessionCompactFailed(event));
  pi.on("agent_settled", (event, ctx) => session?.agentSettled(event, ctx));
  pi.on("session_shutdown", async (_event, ctx) => {
    const ending = session;

    session = undefined;

    try {
      await ending?.shutdown(ctx);
    } catch {
      // pi must exit also when the last of the telemetry fails.
    }
  });
}
