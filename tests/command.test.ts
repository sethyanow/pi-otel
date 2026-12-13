import assert from "node:assert/strict";
import { test } from "node:test";

import { hrTimeToMilliseconds } from "@opentelemetry/core";

import { eventsNamed, spansNamed, textOf } from "./support/reading.ts";
import { type RecordingExporters, recordingExporters } from "./support/recording-exporters.ts";
import {
  KEYS,
  type LoadedExtension,
  loadExtension,
  loadFixture,
  memoryConfigFile,
  type Notification,
  type RecordedEvent,
  type TestHost,
} from "./support/replay.ts";

const CAPTURE_CONTENT = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT";

/** The two prompts of the `thinking-compaction` fixture. The first has the session start, and the second has the session shutdown. */
function twoPrompts(): [RecordedEvent[], RecordedEvent[]] {
  const records = loadFixture("thinking-compaction");
  const secondPrompt = records.findLastIndex((record) => record.type === "before_agent_start");

  return [records.slice(0, secondPrompt), records.slice(secondPrompt)];
}

async function handleAll(extension: LoadedExtension, records: readonly RecordedEvent[]): Promise<void> {
  for (const record of records) await extension.handle(record);
}

/** The lines of the one notification that a command gave. */
function linesOf(notifications: readonly Notification[], level: string): string[] {
  const [notification, ...others] = notifications;

  assert.ok(notification && others.length === 0, "expected one notification");
  assert.equal(notification.level, level);

  return notification.message.split("\n");
}

/** The prompts that have their text in a `user_prompt` event. */
function promptsWithText(exporters: RecordingExporters): boolean[] {
  return eventsNamed(exporters, "user_prompt").map((event) => "prompt" in event.attributes);
}

test("with no arguments, the command shows the settings and the config file, and writes nothing", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });
  const lines = linesOf(await extension.command(""), "info");

  assert.deepEqual(lines.slice(0, 4), ["content: off", "endpoint: the OTLP default", "cap: none", "File: /agent/configs/otel.json"]);
  assert.equal(configFile.writes, 0);
});

test("the settings that the command shows name each way to change them", async () => {
  const extension = loadExtension({ exporters: recordingExporters });
  const text = linesOf(await extension.command(""), "info").join("\n");

  for (const usage of ["/otel content [on|off]", "/otel endpoint <url>|default", "/otel cap <bytes>|none"]) {
    assert.ok(text.includes(usage), usage);
  }
});

test("a session with no command writes no config file", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });

  await handleAll(extension, loadFixture("thinking-compaction"));

  assert.equal(configFile.writes, 0);
  assert.equal(configFile.text, undefined);
});

test("a config file with content capture on records content with no variable set", async () => {
  const exporters = recordingExporters();
  const extension = loadExtension({ exporters: () => exporters, configFile: memoryConfigFile('{"captureContent":true}') });

  await handleAll(extension, loadFixture("thinking-compaction"));

  assert.deepEqual(promptsWithText(exporters), [true, true]);
});

test("content toggles content capture in the config file, and shows the new setting", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });

  const on = linesOf(await extension.command("content"), "info");

  assert.equal(on[0], "content: on");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });

  const off = linesOf(await extension.command("content"), "info");

  assert.equal(off[0], "content: off");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: false });
});

test("content on and content off set content capture, whatever it was", async () => {
  const configFile = memoryConfigFile('{"captureContent":true}');
  const extension = loadExtension({ exporters: recordingExporters, configFile });

  await extension.command("content on");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });

  await extension.command("content off");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: false });
});

test("content capture that the command turns on applies to the session that runs, from the next prompt", async () => {
  const exporters = recordingExporters();
  const extension = loadExtension({ exporters: () => exporters });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);
  await extension.command("content");
  await handleAll(extension, second);

  assert.deepEqual(promptsWithText(exporters), [false, true]);

  const [firstPrompt, secondPrompt] = spansNamed(exporters, "invoke_agent pi");

  assert.ok(firstPrompt && secondPrompt);
  assert.equal("gen_ai.input.messages" in firstPrompt.attributes, false);
  assert.equal("gen_ai.input.messages" in secondPrompt.attributes, true);
});

test("when the content variable is set, the toggle changes the config file and the command says that the variable wins", async () => {
  const exporters = recordingExporters();
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: () => exporters, configFile, environment: { [CAPTURE_CONTENT]: "false" } });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);

  const lines = linesOf(await extension.command("content"), "info");

  await handleAll(extension, second);

  assert.deepEqual(lines.slice(0, 2), ["content: off", `  ${CAPTURE_CONTENT} is set and wins over the file, which has on.`]);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });
  assert.deepEqual(promptsWithText(exporters), [false, false]);
});

test("a variable that wins over a setting that the config file does not have is named with no file value", async () => {
  const extension = loadExtension({
    exporters: recordingExporters,
    environment: {
      [CAPTURE_CONTENT]: "true",
      PI_OTEL_CONTENT_MAX_BYTES: "4096",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://logs.test:4318/v1/logs",
    },
  });

  assert.deepEqual(linesOf(await extension.command(""), "info").slice(0, 6), [
    "content: on",
    `  ${CAPTURE_CONTENT} is set and wins over the file, which has no value.`,
    "endpoint: the OTLP default",
    "  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT is set and wins over the file, which has no value.",
    "cap: 4096 bytes",
    "  PI_OTEL_CONTENT_MAX_BYTES is set and wins over the file, which has no value.",
  ]);
});

test("cap sets the content cap in the config file and in the session that runs, and cap none removes it", async () => {
  const exporters = recordingExporters();
  const configFile = memoryConfigFile('{"captureContent":true}');
  const extension = loadExtension({ exporters: () => exporters, configFile });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);

  const capped = linesOf(await extension.command("cap 16"), "info");

  assert.equal(capped[2], "cap: 16 bytes");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true, contentMaxBytes: 16 });

  await handleAll(extension, second);

  const [whole, cut] = eventsNamed(exporters, "user_prompt").map((event) => event.attributes.prompt);

  assert.equal(
    whole,
    "Think carefully first: how many prime numbers are there between 100 and 150? Then verify by running one bash command, and give the final count.",
  );
  // The second prompt has 53 bytes.
  assert.equal(cut, "What was the fin…[truncated 37 bytes]");

  const removed = linesOf(await extension.command("cap none"), "info");

  assert.equal(removed[2], "cap: none");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });
});

test("endpoint sets the address of the collector in the config file, and endpoint default removes it", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });

  const set = linesOf(await extension.command("endpoint http://collector.test:4318"), "info");

  assert.equal(set[1], "endpoint: http://collector.test:4318");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { endpoint: "http://collector.test:4318" });

  const removed = linesOf(await extension.command("endpoint default"), "info");

  assert.equal(removed[1], "endpoint: the OTLP default");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), {});
});

/** The exporters that the extension asked for, each with the address of the traces that the settings had at that time. */
interface MadeExporters {
  readonly made: [string | undefined, RecordingExporters][];
  readonly host: TestHost;
}

function exportersByAddress(): MadeExporters {
  const made: MadeExporters["made"] = [];

  return {
    made,
    host: {
      exporters: (settings) => {
        const exporters = recordingExporters();

        made.push([settings.traces.url, exporters]);

        return exporters;
      },
    },
  };
}

function spanNames(exporters: RecordingExporters | undefined): string[] {
  return exporters?.spans.items.map((span) => span.name).toSorted() ?? [];
}

test("an endpoint that the command sets between two prompts gets the next prompt, and the old address keeps the prompt before", async () => {
  const { made, host } = exportersByAddress();
  const extension = loadExtension(host);
  const [first, second] = twoPrompts();

  await handleAll(extension, first);
  await extension.command("endpoint http://collector.test:4318");
  await handleAll(extension, second);

  assert.deepEqual(
    made.map(([address]) => address),
    [undefined, "http://collector.test:4318/v1/traces"],
  );
  assert.deepEqual(spanNames(made[0]?.[1]), ["chat example-model", "chat example-model", "execute_tool bash", "invoke_agent pi"]);
  assert.deepEqual(spanNames(made[1]?.[1]), ["chat example-model", "invoke_agent pi"]);
  assert.equal(eventsNamed(made[1]?.[1] ?? recordingExporters(), "user_prompt").length, 1);
});

test("an endpoint that the command sets in the middle of a prompt applies when that prompt ends, so the trace stays whole", async () => {
  const { made, host } = exportersByAddress();
  const extension = loadExtension(host);
  const [first, second] = twoPrompts();
  const toolStart = first.findIndex((record) => record.type === "tool_execution_start");

  await handleAll(extension, first.slice(0, toolStart));
  await extension.command("endpoint http://collector.test:4318");
  await handleAll(extension, [...first.slice(toolStart), ...second]);

  assert.deepEqual(spanNames(made[0]?.[1]), ["chat example-model", "chat example-model", "execute_tool bash", "invoke_agent pi"]);
  assert.deepEqual(spanNames(made[1]?.[1]), ["chat example-model", "invoke_agent pi"]);
});

test("of two endpoints that the command sets in the middle of one prompt, the last gets the next prompt and the first is stopped unused", async () => {
  const { made, host } = exportersByAddress();
  const extension = loadExtension(host);
  const [first, second] = twoPrompts();
  const toolStart = first.findIndex((record) => record.type === "tool_execution_start");

  await handleAll(extension, first.slice(0, toolStart));
  await extension.command("endpoint http://first.test:4318");
  await extension.command("endpoint http://second.test:4318");
  await handleAll(extension, [...first.slice(toolStart), ...second]);

  const [, unused, last] = made;

  assert.deepEqual([unused?.[0], last?.[0]], ["http://first.test:4318/v1/traces", "http://second.test:4318/v1/traces"]);
  assert.deepEqual([spanNames(unused?.[1]), unused?.[1].spans.stopped], [[], true]);
  assert.deepEqual(spanNames(last?.[1]), ["chat example-model", "invoke_agent pi"]);
});

test("the command changes the config file as it is now, and keeps a setting that the user put in it after pi started", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });

  configFile.text = '{"contentMaxBytes":4096}';

  const lines = linesOf(await extension.command("content on"), "info");

  assert.deepEqual([lines[0], lines[2]], ["content: on", "cap: 4096 bytes"]);
  assert.deepEqual(JSON.parse(configFile.text), { captureContent: true, contentMaxBytes: 4096 });
});

test("a change of content capture or of the cap keeps the exporters of the session", async () => {
  const { made, host } = exportersByAddress();
  const extension = loadExtension(host);
  const [first, second] = twoPrompts();

  await handleAll(extension, first);
  await extension.command("content on");
  await extension.command("cap 4096");
  await handleAll(extension, second);

  assert.equal(made.length, 1);
  assert.equal(spansNamed(made[0]?.[1] ?? recordingExporters(), "invoke_agent pi").length, 2);
});

test("when OTEL_EXPORTER_OTLP_ENDPOINT is set, endpoint changes the config file, keeps the exporters, and the command says that the variable wins", async () => {
  const { made, host } = exportersByAddress();
  const configFile = memoryConfigFile();
  const extension = loadExtension({ ...host, configFile, environment: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://variable.test:4318" } });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);

  const lines = linesOf(await extension.command("endpoint http://collector.test:4318"), "info");

  await handleAll(extension, second);

  assert.deepEqual(lines.slice(1, 3), [
    "endpoint: http://variable.test:4318",
    "  OTEL_EXPORTER_OTLP_ENDPOINT is set and wins over the file, which has http://collector.test:4318.",
  ]);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { endpoint: "http://collector.test:4318" });
  assert.deepEqual(
    made.map(([address]) => address),
    [undefined],
  );
});

test("the command refuses arguments that it does not know, with the usage, and writes nothing", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });

  const refusals = {
    verbose: '"verbose" is not a setting.',
    "content maybe": '"maybe" is not on or off.',
    "content on now": '"now" is more than the command takes.',
    endpoint: '"" is not an http or https address.',
    "endpoint collector.test:4318": '"collector.test:4318" is not an http or https address.',
    "endpoint ftp://collector.test": '"ftp://collector.test" is not an http or https address.',
    cap: '"" is not a positive whole number of bytes.',
    "cap 0": '"0" is not a positive whole number of bytes.',
    "cap 1.5": '"1.5" is not a positive whole number of bytes.',
    "cap many": '"many" is not a positive whole number of bytes.',
  };

  for (const [args, reason] of Object.entries(refusals)) {
    const lines = linesOf(await extension.command(args), "warning");

    assert.deepEqual(lines.slice(0, 2), [reason, "Usage:"], args);
  }

  assert.equal(configFile.writes, 0);
});

test("when the config file cannot be written, the command says so and the settings stay", async () => {
  const exporters = recordingExporters();

  const configFile = {
    ...memoryConfigFile(),
    write: () => {
      throw new Error("EACCES: permission denied");
    },
  };

  const extension = loadExtension({ exporters: () => exporters, configFile });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);

  const [message] = linesOf(await extension.command("content on"), "error");

  await handleAll(extension, second);

  assert.equal(message, "pi-otel did not change the settings: it cannot write /agent/configs/otel.json. Error: EACCES: permission denied");
  assert.equal(linesOf(await extension.command(""), "info")[0], "content: off");
  assert.deepEqual(promptsWithText(exporters), [false, false]);
});

test("with OTEL_SDK_DISABLED, the command says that the extension is off", async () => {
  const extension = loadExtension({ exporters: recordingExporters, environment: { OTEL_SDK_DISABLED: "true" } });

  assert.equal(linesOf(await extension.command(""), "info")[0], "OTEL_SDK_DISABLED is true: the extension is off and sends nothing.");
});

test("when the text of the config file is not valid JSON, the command says that the file could not be read, and names its path", async () => {
  const extension = loadExtension({ exporters: recordingExporters, configFile: memoryConfigFile('{ "captureContent": true') });
  const lines = linesOf(await extension.command(""), "warning");

  assert.deepEqual(lines.slice(0, 2), ["/agent/configs/otel.json could not be read: its text is not valid JSON.", "content: off"]);
});

test("when there is no config file, the command gives no message about the file", async () => {
  const extension = loadExtension({ exporters: recordingExporters, configFile: memoryConfigFile() });
  const text = linesOf(await extension.command(""), "info").join("\n");

  assert.equal(text.includes("could not be read"), false);
});

/** The first prompt of the `thinking-compaction` fixture, cut after the start of its first model call. */
interface FirstModelCall {
  /** The events up to the start of the call. */
  readonly started: RecordedEvent[];
  /** The events after it, to the end of the session. */
  readonly rest: RecordedEvent[];
  readonly shutdown: RecordedEvent[];
}

function firstModelCall(): FirstModelCall {
  const [first, second] = twoPrompts();
  const callStart = first.findIndex((record) => record.type === "context_with_system");

  return { started: first.slice(0, callStart + 1), rest: [...first.slice(callStart + 1), ...second], shutdown: second.slice(-1) };
}

/** The input of the first model call as its span has it, or undefined when the span has none. */
function firstChatInput(exporters: RecordingExporters): string | undefined {
  const [chat] = exporters.spans.items
    .filter((span) => span.name.startsWith("chat "))
    .toSorted((left, right) => hrTimeToMilliseconds(left.startTime) - hrTimeToMilliseconds(right.startTime));

  assert.ok(chat);

  return "gen_ai.input.messages" in chat.attributes ? textOf(chat, "gen_ai.input.messages") : undefined;
}

test("content capture that the command turns off in the middle of a model call leaves the input out of that call's span", async () => {
  const exporters = recordingExporters();
  const extension = loadExtension({ exporters: () => exporters, configFile: memoryConfigFile('{"captureContent":true}') });
  const { started, rest } = firstModelCall();

  await handleAll(extension, started);
  await extension.command("content off");
  await handleAll(extension, rest);

  assert.equal(firstChatInput(exporters), undefined);
});

test("content capture that the command turns off in the middle of a model call that gets no answer leaves the input out of that call's span", async () => {
  const exporters = recordingExporters();
  const extension = loadExtension({ exporters: () => exporters, configFile: memoryConfigFile('{"captureContent":true}') });
  const { started, shutdown } = firstModelCall();

  await handleAll(extension, started);
  await extension.command("content off");
  await handleAll(extension, shutdown);

  assert.equal(firstChatInput(exporters), undefined);
});

test("a cap that the command sets in the middle of a model call cuts the input of that call's span", async () => {
  const exporters = recordingExporters();
  const extension = loadExtension({ exporters: () => exporters, configFile: memoryConfigFile('{"captureContent":true}') });
  const { started, rest } = firstModelCall();

  await handleAll(extension, started);
  await extension.command("cap 16");
  await handleAll(extension, rest);

  // The input is 199 bytes: 56 bytes of JSON around the prompt of 143 bytes.
  assert.equal(firstChatInput(exporters), '[{"role":"user",…[truncated 183 bytes]');
});

test("a cap that the command removes in the middle of a model call restores nothing in the input of that call's span", async () => {
  const exporters = recordingExporters();
  const configFile = memoryConfigFile('{"captureContent":true,"contentMaxBytes":16}');
  const extension = loadExtension({ exporters: () => exporters, configFile });
  const { started, rest } = firstModelCall();

  await handleAll(extension, started);
  await extension.command("cap none");
  await handleAll(extension, rest);

  assert.equal(firstChatInput(exporters), '[{"role":"user",…[truncated 183 bytes]');
});

test("when the command changes a setting and the text of the config file was not valid JSON, the command says that the file was replaced", async () => {
  const configFile = memoryConfigFile('{ "contentMaxBytes": 4096');
  const extension = loadExtension({ exporters: recordingExporters, configFile });
  const lines = linesOf(await extension.command("content on"), "warning");

  assert.deepEqual(lines.slice(0, 2), ["/agent/configs/otel.json was not valid JSON and was replaced.", "content: on"]);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });
});

test("in pi's terminal interface, the command with no arguments opens a menu of the settings in use, and writes nothing", async () => {
  const configFile = memoryConfigFile();
  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();
  const text = menu.lines().join("\n");

  assert.match(text, /Content capture +off/);
  assert.match(text, /Collector endpoint +the OTLP default/);
  assert.match(text, /Content cap +none/);
  assert.match(text, /\/agent\/configs\/otel\.json/);

  menu.press(KEYS.escape);
  await menu.closed;

  assert.equal(configFile.writes, 0);
  assert.deepEqual(menu.notifications, []);
});

test("enter on content capture toggles it in the config file and in the session that runs, and the menu shows the new value", async () => {
  const exporters = recordingExporters();
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: () => exporters, configFile });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);

  const menu = await extension.openMenu();

  menu.press(KEYS.enter);

  assert.match(menu.lines().join("\n"), /Content capture +on/);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });

  menu.press(KEYS.escape);
  await menu.closed;
  await handleAll(extension, second);

  assert.deepEqual(promptsWithText(exporters), [false, true]);
});

test("in the menu, the user types an address for the collector endpoint, and the config file and the menu get it", async () => {
  const configFile = memoryConfigFile();
  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  menu.press(KEYS.down, KEYS.enter, "http://collector.test:4318", KEYS.enter);

  assert.match(menu.lines().join("\n"), /Collector endpoint +http:\/\/collector\.test:4318/);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { endpoint: "http://collector.test:4318" });
});

test("in the menu, a value that the command refuses keeps its entry open with the reason, writes nothing, and escape goes back", async () => {
  const configFile = memoryConfigFile();
  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  menu.press(KEYS.down, KEYS.enter, "collector.test:4318", KEYS.enter);

  const entry = menu.lines().join("\n");

  assert.ok(entry.includes('"collector.test:4318" is not an http or https address.'), entry);

  menu.press(KEYS.escape);

  assert.match(menu.lines().join("\n"), /Collector endpoint +the OTLP default/);
  assert.equal(configFile.writes, 0);
});

test("in the menu, the entry of the content cap starts with the value of the config file, and none removes the cap", async () => {
  const exporters = recordingExporters();
  const configFile = memoryConfigFile('{"captureContent":true,"contentMaxBytes":4096}');
  const extension = loadExtension({ exporters: () => exporters, configFile });
  const [first, second] = twoPrompts();

  await handleAll(extension, first);

  const menu = await extension.openMenu();

  menu.press(KEYS.down, KEYS.down, KEYS.enter);

  assert.ok(menu.lines().some((line) => line.endsWith("4096")));

  menu.press(KEYS.clearLine, "none", KEYS.enter);

  assert.match(menu.lines().join("\n"), /Content cap +none/);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });

  menu.press(KEYS.enter, "16", KEYS.enter, KEYS.escape);
  await menu.closed;
  await handleAll(extension, second);

  const [whole, cut] = eventsNamed(exporters, "user_prompt").map((event) => event.attributes.prompt);

  assert.equal(
    whole,
    "Think carefully first: how many prime numbers are there between 100 and 150? Then verify by running one bash command, and give the final count.",
  );
  assert.equal(cut, "What was the fin…[truncated 37 bytes]");
});

test("in the menu, a setting that a variable wins over is marked with the name of the variable, and says the value of the config file", async () => {
  const configFile = memoryConfigFile('{"captureContent":true}');
  const menu = await loadExtension({ exporters: recordingExporters, configFile, environment: { [CAPTURE_CONTENT]: "false" } }).openMenu();
  const text = menu.lines().join("\n");

  assert.match(text, new RegExp(`Content capture +set by ${CAPTURE_CONTENT}: off`));
  assert.ok(text.includes(`${CAPTURE_CONTENT} is set and wins over the file, which has on.`), text);
});

test("with OTEL_SDK_DISABLED, the menu says that the extension is off", async () => {
  const menu = await loadExtension({ exporters: recordingExporters, environment: { OTEL_SDK_DISABLED: "true" } }).openMenu();

  assert.ok(menu.lines().includes("OTEL_SDK_DISABLED is true: the extension is off and sends nothing."));
});

test("when the text of the config file is not valid JSON, the menu says that the file could not be read, and after a change that it was replaced", async () => {
  const configFile = memoryConfigFile('{ "contentMaxBytes": 4096');
  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  assert.ok(menu.lines().includes("/agent/configs/otel.json could not be read: its text is not valid JSON."));

  menu.press(KEYS.enter);

  assert.ok(menu.lines().includes("/agent/configs/otel.json was not valid JSON and was replaced."));
  assert.equal(menu.lines().join("\n").includes("could not be read"), false);
});

test("when the config file cannot be written, the menu says so, and the setting keeps its value", async () => {
  const configFile = {
    ...memoryConfigFile(),
    write: () => {
      throw new Error("EACCES: permission denied");
    },
  };

  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  menu.press(KEYS.enter);

  assert.match(menu.lines().join("\n"), /Content capture +off/);
  assert.deepEqual(menu.notifications, [
    {
      message: "pi-otel did not change the settings: it cannot write /agent/configs/otel.json. Error: EACCES: permission denied",
      level: "error",
    },
  ]);
});

test("in pi's terminal interface, the command with arguments changes the setting and shows the settings as text", async () => {
  const configFile = memoryConfigFile();
  const extension = loadExtension({ exporters: recordingExporters, configFile });
  const lines = linesOf(await extension.command("content on", "tui"), "info");

  assert.equal(lines[0], "content: on");
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });
});

test("in the menu, a click on content capture toggles it", async () => {
  const configFile = memoryConfigFile();
  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  menu.click("Content capture");

  assert.match(menu.lines().join("\n"), /Content capture +on/);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), { captureContent: true });
});

test("in the menu, Enter on an empty field removes the value from the config file", async () => {
  const configFile = memoryConfigFile('{"endpoint":"http://collector.test:4318","contentMaxBytes":4096}');
  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  menu.press(KEYS.down, KEYS.enter, KEYS.clearLine, KEYS.enter, KEYS.down, KEYS.enter, KEYS.clearLine, KEYS.enter);

  const text = menu.lines().join("\n");

  assert.match(text, /Collector endpoint +the OTLP default/);
  assert.match(text, /Content cap +none/);
  assert.deepEqual(JSON.parse(configFile.text ?? ""), {});
});

test("when the config file cannot be written, a menu field stays open with the message and the typed value", async () => {
  const configFile = {
    ...memoryConfigFile(),
    write: () => {
      throw new Error("EACCES: permission denied");
    },
  };

  const menu = await loadExtension({ exporters: recordingExporters, configFile }).openMenu();

  menu.press(KEYS.down, KEYS.enter, "http://collector.test:4318", KEYS.enter);

  const field = menu.lines();

  assert.ok(field.some((line) => line.endsWith("http://collector.test:4318")));
  // The menu wraps a long message at the width of the terminal.
  assert.ok(
    field
      .join(" ")
      .includes("pi-otel did not change the settings: it cannot write /agent/configs/otel.json. Error: EACCES: permission denied"),
  );
  assert.deepEqual(menu.notifications, []);

  menu.press(KEYS.escape);

  assert.match(menu.lines().join("\n"), /Collector endpoint +the OTLP default/);
});
