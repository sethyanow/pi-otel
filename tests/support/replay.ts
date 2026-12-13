import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

import { type ExtensionAPI, type ExtensionUIContext, initTheme, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Component, CURSOR_MARKER } from "@earendil-works/pi-tui";

import piOtel, { type Host } from "../../index.ts";
import { COMMAND_NAME } from "../../src/command.ts";
import type { Environment } from "../../src/config.ts";
import type { ConfigFile } from "../../src/config-file.ts";
import type { PiContext } from "../../src/recorder.ts";
import type { SignalExporters } from "../../src/telemetry.ts";
import { type RecordingExporters, recordingExporters } from "./recording-exporters.ts";

/**
 * One pi event in the shape that pi 1.8.0 gives it to an extension.
 *
 * The fixtures are synthetic. Their session and response identifiers, tool call identifiers, paths, clock times, provider, model and usage are invented values.
 * The intervals between events and the durations are from pi runs.
 *
 * Each event is whole, with three exceptions.
 * `before_agent_start` has no `systemPromptOptions`.
 * `message_update` has only the stream event type.
 * `after_provider_response` has empty `headers`.
 */
export interface RecordedEvent {
  /** Wall-clock time of the event, in milliseconds since the Unix epoch. */
  readonly at: number;
  readonly type: string;
  readonly event: RecordedPayload;
  readonly ctx: {
    readonly sessionId: string;
    readonly model: { readonly provider: string; readonly id: string } | null;
    readonly usageEntries: SessionEntry[];
  };
}

/** The environment that turns content capture on. */
export const CONTENT_ON: Environment = { OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true" };

/** The prompt of the `retry-parallel-tools` fixture. */
export const RETRY_PROMPT =
  "In ONE response, call the bash tool twice in parallel: one call runs `sleep 2; echo alpha`, the other runs `echo beta`. After both return, reply with the two outputs on one line.";

/** The pi event itself. The replay reads none of its fields. */
interface RecordedPayload {
  readonly type: string;
}

/** A handler of any pi event. Only pi's `on` overloads know which event and context it takes. */
type StoredHandler = (event: never, ctx: never) => void;

type StoredCommand = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

export function loadFixture(name: string): RecordedEvent[] {
  const text = readFileSync(new URL(`../fixtures/${name}.jsonl`, import.meta.url), "utf8");

  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): RecordedEvent => JSON.parse(line));
}

/** A fixture with one text replaced everywhere it occurs. Both texts must need no JSON escape. */
export function loadFixtureWith(name: string, recorded: string, replacement: string): RecordedEvent[] {
  return JSON.parse(JSON.stringify(loadFixture(name)).replaceAll(recorded, replacement));
}

/** What the test gives the extension in place of the process. */
export interface TestHost {
  /** Makes the exporters for the settings that the extension has at that time. */
  readonly exporters: Host["exporters"];
  readonly environment?: Environment;
  readonly configFile?: ConfigFile;
}

export interface ReplayOptions extends Omit<TestHost, "exporters"> {
  /** Called after the handler of each event returned. */
  readonly onHandled?: (record: RecordedEvent) => void;
  /** The event types whose context throws when the handler reads the session, as pi's context does after pi replaced the session. */
  readonly staleContextAt?: readonly string[];
}

/** A config file in memory. `text` is what the file has now, and `writes` counts the times the extension wrote it. */
export interface MemoryConfigFile extends ConfigFile {
  text: string | undefined;
  writes: number;
}

export function memoryConfigFile(text?: string): MemoryConfigFile {
  const file: MemoryConfigFile = {
    path: "/agent/configs/otel.json",
    text,
    writes: 0,
    read: () => file.text,
    write: (written) => {
      file.text = written;
      file.writes += 1;
    },
  };

  return file;
}

/** What a command told the user with `ctx.ui.notify`. */
export interface Notification {
  readonly message: string;
  readonly level: string | undefined;
}

interface OpenMenu {
  /** The lines of the menu as the user sees them, without colors and without the spaces at their ends. */
  readonly lines: () => string[];
  readonly click: (text: string) => void;
  readonly press: (...keys: string[]) => void;
  readonly notifications: readonly Notification[];
  readonly closed: Promise<void>;
}

export const KEYS = { enter: "\r", escape: "\x1b", down: "\x1b[B", clearLine: "\x15" } as const;

const MENU_WIDTH = 100;

/** The marks that pi's components put where a cursor is: the cursor of the terminal, and the start and end of a drawn cursor. They show nothing. */
const CURSOR_MARKS = [CURSOR_MARKER, "\x1b_pi:fc\x07", "\x1b_pi:/fc\x07"];

function withoutCursorMarks(line: string): string {
  return CURSOR_MARKS.reduce((text, mark) => text.replaceAll(mark, ""), line);
}

/** The extension as a fake pi loaded it. */
export interface LoadedExtension {
  /** Gives one recorded event to the handler of that event. */
  readonly handle: (record: RecordedEvent, staleContext?: boolean) => Promise<void>;
  readonly command: (args: string, mode?: "tui" | "rpc") => Promise<Notification[]>;
  readonly openMenu: () => Promise<OpenMenu>;
}

/**
 * Loads the extension into a fake pi that records its handlers and its command.
 *
 * With a host, the extension gets the exporters, the environment and the config file of that host, and a clock at the recorded times.
 * An environment and a config file that the host does not give are empty.
 * Without a host, the extension gets what it has inside pi: the OTLP exporters, the environment of the process, the config file in pi's agent folder, and the real clock.
 */
export function loadExtension(host?: TestHost): LoadedExtension {
  const handlers = new Map<string, StoredHandler>();
  const commands = new Map<string, StoredCommand>();
  let now = 0;

  const pi: Pick<ExtensionAPI, "on" | "registerCommand"> = {
    on(event: string, handler: StoredHandler) {
      handlers.set(event, handler);

      return () => handlers.delete(event);
    },
    registerCommand(name, options) {
      commands.set(name, options.handler);
    },
  };

  if (host) {
    piOtel(pi, {
      environment: host.environment ?? {},
      configFile: host.configFile ?? memoryConfigFile(),
      exporters: host.exporters,
      now: () => now,
    });
  } else {
    piOtel(pi);
  }

  return {
    handle: async (record, staleContext = false) => {
      now = record.at;

      const context: PiContext = {
        model: record.ctx.model ?? undefined,
        sessionManager: {
          getSessionId: () => record.ctx.sessionId,
          getEntries: () => {
            if (staleContext) throw new Error("This extension ctx is stale after session replacement or reload.");

            return record.ctx.usageEntries;
          },
        },
      };

      // SAFETY: the fixture has this event and this context in the shape of the pi event that the handler subscribes to.
      await Promise.resolve(handlers.get(record.type)?.(record.event as never, context as never));
    },
    command: async (args, mode = "rpc") => {
      const notifications: Notification[] = [];

      const context = {
        mode,
        ui: {
          notify: (message: string, level?: string) => notifications.push({ message, level }),
          custom: () => assert.fail("the command opened a menu"),
        },
      };

      // SAFETY: the command of the extension reads only `mode` and `ui` from its context.
      await commands.get(COMMAND_NAME)?.(args, context as never);

      return notifications;
    },
    openMenu: () => openMenu(commands.get(COMMAND_NAME)),
  };
}

const PLAIN_THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type MenuFactory = Parameters<ExtensionUIContext["custom"]>[0];

async function openMenu(command: StoredCommand | undefined): Promise<OpenMenu> {
  // pi's own components, such as the settings list, take their colors from the theme that pi starts at launch.
  initTheme();

  const notifications: Notification[] = [];
  const shown = Promise.withResolvers<Component>();

  const context = {
    mode: "tui",
    ui: {
      notify: (message: string, level?: string) => notifications.push({ message, level }),
      custom: (factory: MenuFactory) =>
        // SAFETY: the menu calls only `requestRender` on the TUI, and only `fg` and `bold` on the theme. It does not read the keybindings.
        new Promise((done) =>
          shown.resolve(factory({ requestRender: () => undefined } as never, PLAIN_THEME as never, undefined as never, done)),
        ),
    },
  };

  // SAFETY: the command of the extension reads only `mode` and `ui` from its context.
  const closed = Promise.resolve(command?.("", context as never));

  closed.then(() => shown.reject(new Error("the command opened no menu")), shown.reject);
  const menu = await shown.promise;

  return {
    lines: () => menu.render(MENU_WIDTH).map((line) => stripVTControlCharacters(withoutCursorMarks(line)).trim()),
    click: (text) => {
      const lines = menu.render(MENU_WIDTH).map((line) => stripVTControlCharacters(withoutCursorMarks(line)));
      const y = lines.findIndex((line) => line.includes(text));

      assert.ok(y >= 0, `no line has ${text}`);

      for (const type of ["press", "click"] as const) {
        const place = { x: lines[y]?.indexOf(text) ?? 0, y, screenX: 0, screenY: y, width: MENU_WIDTH, height: lines.length };

        menu.handleMouse?.({ type, button: "left", ...place, shift: false, alt: false, ctrl: false, clickCount: 1 });
      }
    },
    press: (...keys) => {
      for (const key of keys) menu.handleInput?.(key);
    },
    notifications,
    closed,
  };
}

/** Gives each recorded event to the extension, which gets these exporters. Without exporters, the extension gets what it has inside pi. */
export async function replay(records: readonly RecordedEvent[], exporters?: SignalExporters, options: ReplayOptions = {}): Promise<void> {
  const extension = loadExtension(exporters ? { ...options, exporters: () => exporters } : undefined);

  for (const record of records) {
    await extension.handle(record, options.staleContextAt?.includes(record.type));
    options.onHandled?.(record);
  }
}

/**
 * Replays a whole fixture into recording exporters.
 *
 * `retry-parallel-tools` is one print-mode prompt.
 * Its first model call gets HTTP 529, and pi retries it.
 * The second call asks for two bash tools in parallel, and the third call answers.
 *
 * `thinking-compaction` is one RPC session with two prompts and a manual compaction between them.
 * The first prompt has thinking blocks and one bash tool.
 * The probe adds a `usage` session entry after the first run, and a custom message before the second prompt.
 *
 * `nested-tools-abort` is one RPC session against a scripted model server, with three prompts.
 * The first has an image. Its model call asks for `probe_wrap`, a tool of the probe that runs bash, and for a bash command that fails.
 * A custom message of the probe starts the second. The user aborts the third while its answer streams.
 */
export async function replayFixture(
  name: "retry-parallel-tools" | "thinking-compaction" | "nested-tools-abort",
  environment: Environment = {},
): Promise<RecordingExporters> {
  const exporters = recordingExporters();

  await replay(loadFixture(name), exporters, { environment });

  return exporters;
}
