import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mavenEnvironment } from "../../src/jdtls/maven-environment.js";

test("Maven credentials are reread from environment variables referenced in user settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "java-lsp-mcp-maven-settings-"));
  const settings = join(directory, "settings.xml");
  const name = "JAVA_LSP_MCP_TEST_REPOSITORY_TOKEN";
  const previous = process.env[name];
  try {
    await writeFile(settings, `<settings><servers><server><password>\${env.${name}}</password></server></servers><property>\${env.JAVA_TOOL_OPTIONS}</property></settings>`);
    process.env[name] = "initial";
    assert.deepEqual(await mavenEnvironment(false, settings), { [name]: "initial" });
    process.env[name] = "rotated";
    assert.deepEqual(await mavenEnvironment(true, settings), { [name]: "rotated" });
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
