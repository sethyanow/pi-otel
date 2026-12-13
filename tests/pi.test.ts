import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { receivedLogRecords, receivedSpans, startOtlpReceiver } from "./support/otlp-receiver.ts";
import { startStubModelServer } from "./support/stub-model-server.ts";

const PACKAGE_FOLDER = fileURLToPath(new URL("..", import.meta.url));
const PI = join(PACKAGE_FOLDER, "node_modules/.bin/pi");

interface PiRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runPi(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<PiRun> {
  return new Promise((resolve) => {
    const child = execFile(PI, args, { cwd, env, timeout: 60000 }, (_error, stdout, stderr) => {
      resolve({ exitCode: child.exitCode, stdout, stderr });
    });

    child.stdin?.end();
  });
}

test("pi loads the package from its folder, runs its command, and sends one linked trace with its log events and content, and pi's settings stay the same", async (context) => {
  const model = await startStubModelServer([
    { toolCall: { id: "call_echo", name: "bash", arguments: JSON.stringify({ command: "echo from-the-tool" }) } },
    { text: "The tool printed from-the-tool." },
  ]);

  const receiver = await startOtlpReceiver();
  const agentFolder = await mkdtemp(join(tmpdir(), "pi-otel-agent-"));
  const workFolder = await mkdtemp(join(tmpdir(), "pi-otel-work-"));

  context.after(async () => {
    await model.close();
    await receiver.close();
    await rm(agentFolder, { recursive: true, force: true });
    await rm(workFolder, { recursive: true, force: true });
  });

  await writeFile(
    join(agentFolder, "models.json"),
    JSON.stringify({
      providers: {
        stub: {
          baseUrl: model.baseUrl,
          api: "openai-completions",
          apiKey: "stub",
          models: [{ id: "stub-model", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
        },
      },
    }),
  );

  const { HOME: _home, ...inherited } = process.env;

  const env = {
    ...Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("PI_"))),
    // pi must not read the user's own agent folder, and must not call pi.dev.
    HOME: agentFolder,
    PI_CODING_AGENT_DIR: agentFolder,
    PI_OFFLINE: "1",
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  };

  const install = await runPi(["install", PACKAGE_FOLDER], workFolder, env);

  assert.equal(install.exitCode, 0, install.stderr);

  const settingsAfterInstall = await readFile(join(agentFolder, "settings.json"), "utf8");
  const command = await runPi(["--print", "/otel content on"], workFolder, env);

  assert.deepEqual({ exitCode: command.exitCode, stderr: command.stderr }, { exitCode: 0, stderr: "" });
  assert.deepEqual(JSON.parse(await readFile(join(agentFolder, "configs", "otel.json"), "utf8")), { captureContent: true });
  assert.equal(model.requestCount(), 0);

  const run = await runPi(["--model", "stub/stub-model", "--print", "Run the tool."], workFolder, env);

  assert.deepEqual(
    { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
    { exitCode: 0, stdout: "The tool printed from-the-tool.\n", stderr: "" },
  );
  assert.equal(model.requestCount(), 2);

  const spans = receivedSpans(receiver).toSorted((left, right) => Number(BigInt(left.startTimeUnixNano) - BigInt(right.startTimeUnixNano)));
  const [agent, firstChat, tool, secondChat] = spans;

  assert.deepEqual(
    spans.map((span) => span.name),
    ["invoke_agent pi", "chat stub-model", "execute_tool bash", "chat stub-model"],
  );
  assert.ok(agent && firstChat && tool && secondChat);
  assert.equal(agent.parentSpanId ?? "", "");

  for (const child of [firstChat, tool, secondChat]) {
    assert.equal(child.traceId, agent.traceId);
    assert.equal(child.parentSpanId, agent.spanId);
  }

  const events = receivedLogRecords(receiver);
  const spanIdOf = (eventName: string) => events.filter((record) => record.eventName === eventName).map((record) => record.spanId);

  for (const record of events) {
    assert.equal(record.traceId, agent.traceId, `${record.eventName} is in the trace`);
    assert.equal(record.body?.stringValue, `pi.${record.eventName}`);
  }

  assert.deepEqual(spanIdOf("user_prompt"), [agent.spanId]);
  assert.deepEqual(spanIdOf("api_request"), [firstChat.spanId, secondChat.spanId]);
  assert.deepEqual(spanIdOf("assistant_response"), [firstChat.spanId, secondChat.spanId]);
  assert.deepEqual(spanIdOf("tool_result"), [tool.spanId]);

  // The command turned content capture on in the config file, and no variable did.
  const toolResult = events.find((record) => record.eventName === "tool_result");
  const toolArguments = toolResult?.attributes?.find((attribute) => attribute.key === "gen_ai.tool.call.arguments");

  assert.equal(toolArguments?.value.stringValue, '{"command":"echo from-the-tool"}');

  assert.equal(await readFile(join(agentFolder, "settings.json"), "utf8"), settingsAfterInstall);
});
