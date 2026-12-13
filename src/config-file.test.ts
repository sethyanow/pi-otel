import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { configFileIn } from "./config-file.ts";

async function agentFolder(context: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "pi-otel-config-"));

  context.after(() => rm(folder, { recursive: true, force: true }));

  return folder;
}

test("the config file is configs/otel.json in pi's agent folder", async (context) => {
  const folder = await agentFolder(context);

  assert.equal(configFileIn(folder).path, join(folder, "configs", "otel.json"));
});

test("reading a config file that does not exist gives nothing and makes no file", async (context) => {
  const folder = await agentFolder(context);

  assert.equal(configFileIn(folder).read(), undefined);
  assert.deepEqual(await readdir(folder), []);
});

test("writing makes the configs folder and the file, and reading gives the text back", async (context) => {
  const folder = await agentFolder(context);
  const file = configFileIn(folder);

  file.write('{"captureContent":true}\n');

  assert.equal(await readFile(join(folder, "configs", "otel.json"), "utf8"), '{"captureContent":true}\n');
  assert.equal(file.read(), '{"captureContent":true}\n');
});

test("writing replaces the text of a file that is there", async (context) => {
  const folder = await agentFolder(context);
  const file = configFileIn(folder);

  file.write('{"captureContent":true,"contentMaxBytes":4096}\n');
  file.write("{}\n");

  assert.equal(file.read(), "{}\n");
});

test("reading a config file that cannot be read gives nothing", async (context) => {
  const folder = await agentFolder(context);

  // A file where the configs folder must be.
  await writeFile(join(folder, "configs"), "");

  assert.equal(configFileIn(folder).read(), undefined);
});
