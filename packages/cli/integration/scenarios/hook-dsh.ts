import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { InstalledPacksFixture } from "../fixtures/installed-packs.js";
import { runProcess } from "../support/process.js";
import { parseSingleResponse } from "../support/protocol.js";

/** Verify the dsh extension bridge through the compiled CLI. */
export async function verifyDshHookScenario(
  compiledBinary: string,
  fixture: InstalledPacksFixture,
  workingDirectory: string,
): Promise<void> {
  const request = '{"event":"catalog","agentKind":"main"}\n';
  const successful = await runProcess(
    [compiledBinary, "hook", "dsh", "--store-root", fixture.storageRoot],
    60_000,
    request,
  );
  assert.equal(successful.exitCode, 0);
  assert.equal(successful.stderr, "");
  const response = parseSingleResponse(successful.stdout);
  assert.deepEqual(Object.keys(response), ["additionalContext"]);
  assert.equal(typeof response.additionalContext, "string");
  const context = response.additionalContext as string;
  assert(Buffer.byteLength(context, "utf8") <= 20_000);
  assert.match(context, /- integration-pack: Process integration fixture/);
  assert.match(context, /- minimal-pack/);
  assert.equal(context.includes("Stack scope:"), false);
  assert.equal(context.includes(fixture.storageRoot), false);
  assert.equal(
    context.includes("This complete body must survive installation and retrieval."),
    false,
  );

  // Disabled subagent Catalog is a normal empty object without touching the Store.
  const subDefault = await runProcess(
    [compiledBinary, "hook", "dsh", "--store-root", fixture.storageRoot],
    60_000,
    '{"event":"catalog","agentKind":"sub"}\n',
  );
  assert.equal(subDefault.exitCode, 0);
  assert.equal(subDefault.stderr, "");
  assert.deepEqual(parseSingleResponse(subDefault.stdout), {});

  // dsh forbids tool-input rewriting, so shell requests degrade cleanly.
  const unsupportedShell = await runProcess(
    [compiledBinary, "hook", "dsh", "--store-root", fixture.storageRoot],
    60_000,
    '{"event":"shell","sessionId":"session-1","command":"lore get sample"}\n',
  );
  assert.equal(unsupportedShell.exitCode, 0);
  assert.deepEqual(parseSingleResponse(unsupportedShell.stdout), {});
  assert.match(unsupportedShell.stderr, /^lore hook dsh degraded: /);

  const malformed = await runProcess(
    [compiledBinary, "hook", "dsh", "--store-root", fixture.storageRoot],
    60_000,
    "{",
  );
  assert.equal(malformed.exitCode, 0);
  assert.deepEqual(parseSingleResponse(malformed.stdout), {});
  assert.match(malformed.stderr, /^lore hook dsh degraded: /);

  const unavailableStore = join(workingDirectory, "unavailable-dsh-hook-store");
  await writeFile(unavailableStore, "not a directory\n");
  const unavailable = await runProcess(
    [compiledBinary, "hook", "dsh", "--store-root", unavailableStore],
    60_000,
    request,
  );
  assert.equal(unavailable.exitCode, 0);
  assert.deepEqual(parseSingleResponse(unavailable.stdout), {});
  assert.match(unavailable.stderr, /^lore hook dsh degraded: /);
}
