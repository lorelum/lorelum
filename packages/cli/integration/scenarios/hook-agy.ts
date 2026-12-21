import assert from "node:assert/strict";
import { appendFile, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { InstalledPacksFixture } from "../fixtures/installed-packs.js";
import { runProcess } from "../support/process.js";
import { isRecord, parseSingleResponse } from "../support/protocol.js";

/** Verify the raw Antigravity (`agy`) Hook ABI through the compiled CLI. */
export async function verifyAgyHookScenario(
  compiledBinary: string,
  fixture: InstalledPacksFixture,
  workingDirectory: string,
): Promise<void> {
  const isolatedHome = join(workingDirectory, "agy-hook-home");
  await mkdir(isolatedHome, { recursive: true });
  const environment = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
  };

  const successful = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "SessionStart",
      conversationId: "main-session",
      rootConversationId: "main-session",
    },
    environment,
  );
  assert.equal(successful.exitCode, 0);
  assert.equal(successful.stderr, "");
  const response = parseSingleResponse(successful.stdout);
  assert(Array.isArray(response.injectSteps));
  assert.equal(response.injectSteps.length, 1);
  const firstStep = response.injectSteps[0];
  assert(isRecord(firstStep) && isRecord(firstStep.systemMessage));
  assert.match(String(firstStep.systemMessage.systemMessage), /integration-pack/);
  assert.match(String(firstStep.systemMessage.systemMessage), /Process integration fixture/);
  assert.equal("protocolVersion" in response, false);
  assert.equal("hookSpecificOutput" in response, false);

  const subagentDefault = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "SessionStart",
      conversationId: "sub-session",
      rootConversationId: "main-session",
    },
    environment,
  );
  assert.equal(subagentDefault.exitCode, 0);
  assert.equal(subagentDefault.stderr, "");
  assert.equal(subagentDefault.stdout, "{}\n");

  const preTool = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "PreToolUse",
      conversationId: "main-session",
      toolCall: {
        id: "call_1",
        name: "run_command",
        args: { CommandLine: "lore get integration-pack.example" },
      },
    },
    environment,
  );
  assert.equal(preTool.exitCode, 0);
  assert.equal(preTool.stderr, "");
  const preToolResponse = parseSingleResponse(preTool.stdout);
  assert.equal(preToolResponse.decision, "allow");
  if (process.platform === "darwin" || process.platform === "linux") {
    assert(isRecord(preToolResponse.overwrite));
    assert.match(String(preToolResponse.overwrite.CommandLine), /LORELUM_HOST_KEY='agy'/);
    assert.match(
      String(preToolResponse.overwrite.CommandLine),
      /LORELUM_HOST_SESSION_ID='main-session'/,
    );
  } else if (process.platform === "win32") {
    assert(isRecord(preToolResponse.overwrite));
    assert.match(String(preToolResponse.overwrite.CommandLine), /\$env:LORELUM_HOST_KEY = 'agy'/);
    assert.match(
      String(preToolResponse.overwrite.CommandLine),
      /\$env:LORELUM_HOST_SESSION_ID = 'main-session'/,
    );
  } else {
    assert.equal("overwrite" in preToolResponse, false);
  }

  const transcriptPath = join(workingDirectory, "agy-transcript.jsonl");
  await writeFile(
    transcriptPath,
    `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hello" })}\n`,
    "utf8",
  );
  const preInvNoCompact = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "PreInvocation",
      conversationId: "main-session",
      rootConversationId: "main-session",
      transcriptPath,
    },
    environment,
  );
  assert.equal(preInvNoCompact.exitCode, 0);
  assert.equal(preInvNoCompact.stderr, "");
  assert.equal(preInvNoCompact.stdout, "{}\n");
  const cursorPath = join(
    isolatedHome,
    ".lorelum",
    "sessions",
    "agy",
    "main-session",
    "compact-cursor.json",
  );
  await assert.rejects(stat(cursorPath));

  await appendFile(
    transcriptPath,
    `${JSON.stringify({ step_index: 12, type: "CHECKPOINT", content: "summary" })}\n`,
    "utf8",
  );
  const preInvSubagent = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "PreInvocation",
      conversationId: "sub-session",
      rootConversationId: "main-session",
      transcriptPath,
    },
    environment,
  );
  assert.equal(preInvSubagent.exitCode, 0);
  assert.equal(preInvSubagent.stderr, "");
  assert.equal(preInvSubagent.stdout, "{}\n");

  const preInvRecover = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "PreInvocation",
      conversationId: "main-session",
      rootConversationId: "main-session",
      transcriptPath,
    },
    environment,
  );
  assert.equal(preInvRecover.exitCode, 0);
  assert.equal(preInvRecover.stderr, "");
  const recoverResponse = parseSingleResponse(preInvRecover.stdout);
  assert(Array.isArray(recoverResponse.injectSteps));
  assert.equal(recoverResponse.injectSteps.length, 1);
  const recoverStep = recoverResponse.injectSteps[0];
  assert(isRecord(recoverStep) && isRecord(recoverStep.systemMessage));
  assert.match(String(recoverStep.systemMessage.systemMessage), /integration-pack/);
  await stat(cursorPath);

  const preInvRepeat = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "PreInvocation",
      conversationId: "main-session",
      rootConversationId: "main-session",
      transcriptPath,
    },
    environment,
  );
  assert.equal(preInvRepeat.exitCode, 0);
  assert.equal(preInvRepeat.stderr, "");
  assert.equal(preInvRepeat.stdout, "{}\n");

  await appendFile(
    transcriptPath,
    `${JSON.stringify({ step_index: 25, type: "CHECKPOINT", content: "summary 2" })}\n`,
    "utf8",
  );
  const preInvSecondCompact = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    {
      hookEventName: "PreInvocation",
      conversationId: "main-session",
      rootConversationId: "main-session",
      transcriptPath,
    },
    environment,
  );
  assert.equal(preInvSecondCompact.exitCode, 0);
  assert.equal(preInvSecondCompact.stderr, "");
  const secondRecover = parseSingleResponse(preInvSecondCompact.stdout);
  assert(Array.isArray(secondRecover.injectSteps) && secondRecover.injectSteps.length === 1);

  const malformed = await runAgyHook(compiledBinary, fixture.storageRoot, "{", environment);
  assert.equal(malformed.exitCode, 0);
  assert.equal(malformed.stdout, '{"decision":"allow"}\n');
  assert.match(malformed.stderr, /^lore hook agy degraded: /);

  const unsupported = await runAgyHook(
    compiledBinary,
    fixture.storageRoot,
    { hookEventName: "PostCompact" },
    environment,
  );
  assert.equal(unsupported.exitCode, 0);
  assert.equal(unsupported.stdout, '{"decision":"allow"}\n');
  assert.match(unsupported.stderr, /unsupported event/);

  const unavailableStore = join(workingDirectory, "unavailable-agy-hook-store");
  await writeFile(unavailableStore, "not a directory\n");
  const unavailable = await runAgyHook(
    compiledBinary,
    unavailableStore,
    {
      hookEventName: "SessionStart",
      conversationId: "main-session",
      rootConversationId: "main-session",
    },
    environment,
  );
  assert.equal(unavailable.exitCode, 0);
  assert.equal(unavailable.stdout, "{}\n");
  assert.match(unavailable.stderr, /^lore hook agy degraded: /);
}

function runAgyHook(
  binaryPath: string,
  storageRoot: string,
  payload: Record<string, unknown> | string,
  environment: Readonly<Record<string, string | undefined>>,
) {
  return runProcess(
    [binaryPath, "hook", "agy", "--store-root", storageRoot],
    60_000,
    typeof payload === "string" ? payload : JSON.stringify(payload),
    { environment },
  );
}
