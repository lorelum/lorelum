import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_TRIGGER_BUDGET,
  DEFAULT_TRIGGER_SETTINGS,
  type TriggerPolicySettings,
} from "@lorelum/config";

import {
  StoreSnapshotChangedError,
  createLocalStore,
  decodePackDirectory,
  type LocalStore,
} from "../local-store";
import {
  HINT_STATE_FILENAME,
  READS_FILENAME,
  ensurePrivateSessionDirectory,
  type SessionRef,
} from "../sessions";
import {
  AUTO_TRIGGERS_FILENAME,
  AUTO_TRIGGERS_LOCK_FILENAME,
  appendTriggerResetIfExists,
  readTriggerAuditPhaseSnapshot,
} from "./audit";
import { evaluateDeterministicTriggers } from "./evaluate";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function writePack(
  dir: string,
  name: string,
  practices: readonly {
    readonly filename: string;
    readonly id: string;
    readonly title: string;
    readonly triggersYaml?: string;
    readonly body?: string;
  }[],
): Promise<void> {
  await mkdir(join(dir, "practices"), { recursive: true });
  await writeFile(join(dir, "pack.yaml"), `name: ${name}\nversion: 0.1.0\n`, "utf8");
  await Promise.all(
    practices.map((p) =>
      writeFile(
        join(dir, "practices", p.filename),
        [
          "---",
          `id: ${p.id}`,
          `title: ${p.title}`,
          "stage: review",
          "tech_stack: [typescript]",
          `applies_when: When working on ${p.id}.`,
          "severity: warn",
          ...(p.triggersYaml === undefined ? [] : [p.triggersYaml]),
          "---",
          "",
          p.body ?? `Body for ${p.id}.`,
          "",
        ].join("\n"),
        "utf8",
      ),
    ),
  );
}

function makePolicy(overrides: Partial<TriggerPolicySettings> = {}): TriggerPolicySettings {
  return {
    ...DEFAULT_TRIGGER_SETTINGS,
    ...overrides,
    events: { ...DEFAULT_TRIGGER_SETTINGS.events, ...(overrides.events ?? {}) },
    packs: { ...(overrides.packs ?? {}) },
    practices: { ...(overrides.practices ?? {}) },
    budget: { ...DEFAULT_TRIGGER_BUDGET, ...(overrides.budget ?? {}) },
  };
}

async function writeSessionRead(
  sessionsDir: string,
  session: SessionRef,
  entries: readonly { readonly id: string; readonly digest: string }[],
  droppedBeforeLine: Readonly<Record<string, number>> = {},
): Promise<string> {
  const dir = await ensurePrivateSessionDirectory(sessionsDir, session);
  const readsPath = join(dir, READS_FILENAME);
  const lines = entries.map((e) =>
    JSON.stringify({
      hostKey: session.hostKey,
      sessionId: session.sessionId,
      cwd: "/workspace/app",
      readAt: "2026-12-17T00:00:00.000Z",
      hint: { id: e.id, digest: e.digest, title: `Title ${e.id}` },
    }),
  );
  await writeFile(readsPath, `${lines.join("\n")}\n`, { mode: 0o600 });
  if (Object.keys(droppedBeforeLine).length > 0) {
    const statePath = join(dir, HINT_STATE_FILENAME);
    await writeFile(
      statePath,
      JSON.stringify({ clearedBeforeLine: 0, droppedBeforeLine, pinned: [] }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") await chmod(statePath, 0o600);
  }
  if (process.platform !== "win32") await chmod(readsPath, 0o600);
  return dir;
}

describe("evaluateDeterministicTriggers", () => {
  test("short-circuits zero-I/O on default-off policy and empty signal without creating session dirs", async () => {
    const root = await makeTempDir("lore-eval-noop-");
    const sessionsDir = join(root, "sessions");
    let storeTouched = false;
    const spyStore: Pick<
      LocalStore,
      "readTriggeredPracticesSnapshot" | "readEffectivePracticesAtSnapshot"
    > = {
      async readTriggeredPracticesSnapshot() {
        storeTouched = true;
        throw new Error("should not be called");
      },
      async readEffectivePracticesAtSnapshot() {
        storeTouched = true;
        return [];
      },
    };

    const offResult = await evaluateDeterministicTriggers({
      policy: DEFAULT_TRIGGER_SETTINGS,
      signal: { event: "before_commit" },
      store: spyStore,
      storageRoot: { rootPath: join(root, "store") },
      session: { hostKey: "agy", sessionId: "s1" },
      sessionsDirectory: sessionsDir,
      recordAudit: true,
    });
    expect(offResult.shortCircuited).toBe(true);
    expect(offResult.delivered).toEqual([]);
    expect(storeTouched).toBe(false);
    await expect(lstat(sessionsDir)).rejects.toThrow();

    const emptySignalResult = await evaluateDeterministicTriggers({
      policy: makePolicy({ mode: "auto" }),
      signal: {},
      store: spyStore,
      storageRoot: { rootPath: join(root, "store") },
      sessionsDirectory: sessionsDir,
    });
    expect(emptySignalResult.shortCircuited).toBe(true);
    expect(storeTouched).toBe(false);
  });

  test("enforces 4-tier precedence, mixed event+paths tier-3 matrix, multi-Pack resolution, and before_delivery scope", async () => {
    const root = await makeTempDir("lore-eval-policy-");
    const storeRoot = { rootPath: join(root, "store") };
    const sessionsDir = join(root, "sessions");
    await mkdir(sessionsDir, { mode: 0o700 });
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });

    const packAlpha = join(root, "pack-alpha");
    const packBeta = join(root, "pack-beta");
    await writePack(packAlpha, "alpha", [
      {
        filename: "shared.md",
        id: "shared.git.secrets",
        title: "Shared secrets check",
        triggersYaml: "triggers:\n  delivery: inject\n  events:\n    - before_commit",
        body: "Check secrets.",
      },
      {
        filename: "path-only.md",
        id: "alpha.db.mig",
        title: "Migrations path-only",
        triggersYaml: 'triggers:\n  paths:\n    - "migrations/**"',
      },
      {
        filename: "delivery.md",
        id: "alpha.delivery.verify",
        title: "Verify before delivery",
        triggersYaml: "triggers:\n  delivery: inject\n  events:\n    - before_delivery",
      },
    ]);
    await writePack(packBeta, "beta", [
      {
        filename: "shared.md",
        id: "shared.git.secrets",
        title: "Shared secrets check",
        triggersYaml: "triggers:\n  delivery: inject\n  events:\n    - before_commit",
        body: "Check secrets.",
      },
    ]);

    const store = createLocalStore();
    const [decodedAlpha, decodedBeta] = await Promise.all([
      decodePackDirectory(packAlpha),
      decodePackDirectory(packBeta),
    ]);
    await store.install(storeRoot, decodedAlpha.candidate, decodedAlpha.diagnostics);
    await store.install(storeRoot, decodedBeta.candidate, decodedBeta.diagnostics);

    const session: SessionRef = { hostKey: "agy", sessionId: "policy-1" };

    // 1. Multi-Pack resolution: alpha=off, beta=gate -> beta wins (order-independent!).
    //    Also path-only matched during before_commit uses `paths: off` (NOT events.before_commit).
    const multiPackPolicy = makePolicy({
      mode: "off",
      events: { before_commit: "gate" },
      paths: "off",
      packs: { alpha: "off", beta: "gate" },
    });
    const res1 = await evaluateDeterministicTriggers({
      policy: multiPackPolicy,
      signal: { event: "before_commit", filePaths: [join(repo, "migrations", "001.sql")] },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(res1.delivered).toHaveLength(1);
    expect(res1.delivered[0]).toMatchObject({
      practiceId: "shared.git.secrets",
      effectiveMode: "gate",
      resolvedByPack: "beta",
    });
    expect(res1.wouldGate).toBe(true);
    expect(res1.shouldGate).toBe(false);
    expect(res1.skipped).toContainEqual(
      expect.objectContaining({ practiceId: "alpha.db.mig", reason: "policy-off" }),
    );

    // 2. Path-only with explicit practice gate -> downgraded to hint (`paths-no-gate`).
    const pathGatePolicy = makePolicy({
      mode: "off",
      practices: { "alpha.db.mig": "gate" },
    });
    const resPathGate = await evaluateDeterministicTriggers({
      policy: pathGatePolicy,
      signal: { event: "before_commit", filePaths: [join(repo, "migrations", "001.sql")] },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(resPathGate.delivered[0]).toMatchObject({
      practiceId: "alpha.db.mig",
      requestedMode: "gate",
      effectiveMode: "hint",
      downgradedReason: "paths-no-gate",
    });
    expect(resPathGate.wouldGate).toBe(false);

    // 3. before_delivery: default scope is read-only even when re-enabled via practice override;
    //    inject downgrades to hint (`delivery-no-inject`); turn retry skips (`turn-retry`).
    const deliveryOffPlusOverride = makePolicy({
      events: { before_delivery: "off" },
      practices: { "alpha.delivery.verify": "inject" },
    });
    const unreadDelivery = await evaluateDeterministicTriggers({
      policy: deliveryOffPlusOverride,
      signal: { event: "before_delivery" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(unreadDelivery.delivered).toEqual([]);
    expect(unreadDelivery.skipped).toContainEqual(
      expect.objectContaining({
        practiceId: "alpha.delivery.verify",
        reason: "not-read-in-session",
      }),
    );

    const deliveryPractice = await store.getEffectivePractice(storeRoot, "alpha.delivery.verify");
    await writeSessionRead(sessionsDir, session, [
      { id: "alpha.delivery.verify", digest: deliveryPractice!.contentDigest },
    ]);
    const readDelivery = await evaluateDeterministicTriggers({
      policy: deliveryOffPlusOverride,
      signal: { event: "before_delivery" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(readDelivery.delivered[0]).toMatchObject({
      practiceId: "alpha.delivery.verify",
      requestedMode: "inject",
      effectiveMode: "hint",
      downgradedFrom: "inject",
      downgradedReason: "delivery-no-inject",
    });

    const retryDelivery = await evaluateDeterministicTriggers({
      policy: deliveryOffPlusOverride,
      signal: { event: "before_delivery", isTurnRetry: true },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(retryDelivery.delivered).toEqual([]);
    expect(retryDelivery.skipped).toContainEqual(
      expect.objectContaining({ practiceId: "alpha.delivery.verify", reason: "turn-retry" }),
    );

    // 4. Path-only candidate matched during before_delivery STILL obeys read-only scope and delivery-no-inject.
    const deliveryPathPolicy = makePolicy({
      mode: "off",
      paths: "inject",
      events: { before_delivery: { scope: "read-only", mode: "hint" } },
    });
    const unreadDeliveryPath = await evaluateDeterministicTriggers({
      policy: deliveryPathPolicy,
      signal: { event: "before_delivery", filePaths: [join(repo, "migrations", "001.sql")] },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(unreadDeliveryPath.delivered.map((d) => d.practiceId)).not.toContain("alpha.db.mig");
    expect(unreadDeliveryPath.skipped).toContainEqual(
      expect.objectContaining({ practiceId: "alpha.db.mig", reason: "not-read-in-session" }),
    );

    const migPractice = (await store.getEffectivePractice(storeRoot, "alpha.db.mig"))!;
    await writeSessionRead(sessionsDir, session, [
      { id: "alpha.db.mig", digest: migPractice.contentDigest },
    ]);
    const readDeliveryPath = await evaluateDeterministicTriggers({
      policy: deliveryPathPolicy,
      signal: { event: "before_delivery", filePaths: [join(repo, "migrations", "001.sql")] },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(readDeliveryPath.delivered).toContainEqual(
      expect.objectContaining({
        practiceId: "alpha.db.mig",
        effectiveMode: "hint",
        downgradedReason: "delivery-no-inject",
      }),
    );

    // 5. Valid pack named "constructor" must not read Object.prototype.constructor as a mode override.
    const ctorPack = join(root, "pack-ctor");
    await writePack(ctorPack, "constructor", [
      {
        filename: "c.md",
        id: "constructor.rule.safe",
        title: "Constructor pack rule",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);
    const decodedCtor = await decodePackDirectory(ctorPack);
    await store.install(storeRoot, decodedCtor.candidate, decodedCtor.diagnostics);
    const ctorRes = await evaluateDeterministicTriggers({
      policy: makePolicy({ mode: "off", events: { before_commit: "hint" } }),
      signal: { event: "before_commit" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(ctorRes.delivered).toContainEqual(
      expect.objectContaining({
        practiceId: "constructor.rule.safe",
        effectiveMode: "hint",
      }),
    );
  });

  test("handles digest-exact reads, drop vs gate, budget downgrade without truncation, snapshot mismatch, fail-open, and reset", async () => {
    const root = await makeTempDir("lore-eval-state-");
    const storeRoot = { rootPath: join(root, "store") };
    const sessionsDir = join(root, "sessions");
    await mkdir(sessionsDir, { mode: 0o700 });
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });

    const packDir = join(root, "pack-src");
    await writePack(packDir, "rules", [
      {
        filename: "big.md",
        id: "rules.commit.big",
        title: "Large commit rule",
        triggersYaml: "triggers:\n  delivery: inject\n  events:\n    - before_commit",
        body: "X".repeat(250),
      },
      {
        filename: "small.md",
        id: "rules.commit.small",
        title: "Small commit rule",
        triggersYaml: "triggers:\n  delivery: inject\n  events:\n    - before_commit",
        body: "Short body.",
      },
      {
        filename: "gated.md",
        id: "rules.commit.gated",
        title: "Gated commit rule",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);

    const store = createLocalStore();
    const decoded = await decodePackDirectory(packDir);
    await store.install(storeRoot, decoded.candidate, decoded.diagnostics);

    const smallPractice = (await store.getEffectivePractice(storeRoot, "rules.commit.small"))!;
    const gatedPractice = (await store.getEffectivePractice(storeRoot, "rules.commit.gated"))!;
    const session: SessionRef = { hostKey: "codex", sessionId: "state-1" };

    // Read small at OLD digest (simulates Pack upgrade) and drop gated -> old digest is unread; drop does NOT bypass explicit gate.
    await writeSessionRead(
      sessionsDir,
      session,
      [
        { id: "rules.commit.small", digest: "sha256:old-v1" },
        { id: "rules.commit.gated", digest: gatedPractice.contentDigest },
      ],
      { "rules.commit.gated": 2 },
    );

    const policy = makePolicy({
      events: { before_commit: "auto" },
      practices: { "rules.commit.gated": "gate" },
      budget: { maxCharsPerPractice: 100, maxCharsPerEvaluation: 200, maxCharsPerPhase: 300 },
    });

    // Absent session -> gate fail-open (`wouldGate: false, shouldGate: false`).
    const noSession = await evaluateDeterministicTriggers({
      policy,
      signal: { event: "before_commit" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      recordAudit: true,
    });
    expect(noSession.auditState).toBe("absent");
    expect(noSession.wouldGate).toBe(false);
    expect(noSession.shouldGate).toBe(false);
    expect(noSession.delivered.find((d) => d.practiceId === "rules.commit.gated")).toMatchObject({
      effectiveMode: "hint",
      downgradedFrom: "gate",
      downgradedReason: "gate-fail-open",
    });

    // Real session with recordAudit: true -> big downgraded by budget (no truncation), small injected, gated fires once.
    const first = await evaluateDeterministicTriggers({
      policy,
      signal: { event: "before_commit" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: true,
    });
    expect(first.auditState).toBe("ready");
    expect(first.wouldGate).toBe(true);
    expect(first.shouldGate).toBe(true);
    const big = first.delivered.find((d) => d.practiceId === "rules.commit.big")!;
    expect(big.effectiveMode).toBe("hint");
    expect(big.downgradedReason).toBe("budget");
    expect(big.body).toBeUndefined();
    expect(big.charsInjected).toBe(0);
    const small = first.delivered.find((d) => d.practiceId === "rules.commit.small")!;
    const expectedSmallBody = smallPractice.practice.body ?? "";
    expect(small.effectiveMode).toBe("inject");
    expect(small.body).toBe(expectedSmallBody);
    expect(small.charsInjected).toBe(expectedSmallBody.length);
    expect(small.contentDigest).toBe(smallPractice.contentDigest);

    // Immediate second commit (consecutive atomic commit in same phase) -> all 3 skipped as already-triggered!
    const second = await evaluateDeterministicTriggers({
      policy,
      signal: { event: "before_commit" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: true,
    });
    expect(second.delivered).toEqual([]);
    expect(second.shouldGate).toBe(false);
    expect(second.skipped.every((s) => s.reason === "already-triggered")).toBe(true);

    // After reset -> re-triggers cleanly in new phase!
    expect(await appendTriggerResetIfExists(sessionsDir, session, "hint-clear")).toBe(true);
    const afterReset = await evaluateDeterministicTriggers({
      policy,
      signal: { event: "before_commit" },
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(afterReset.delivered).toHaveLength(3);
    expect(afterReset.wouldGate).toBe(true);
    expect(afterReset.shouldGate).toBe(false);

    // Persistent SnapshotMismatchError -> downgrades inject to hint (`snapshot-changed`) cleanly.
    const mismatchStore: Pick<
      LocalStore,
      "readTriggeredPracticesSnapshot" | "readEffectivePracticesAtSnapshot"
    > = {
      readTriggeredPracticesSnapshot: (r) => store.readTriggeredPracticesSnapshot(r),
      async readEffectivePracticesAtSnapshot() {
        throw new StoreSnapshotChangedError();
      },
    };
    const mismatchRes = await evaluateDeterministicTriggers({
      policy,
      signal: { event: "before_commit" },
      store: mismatchStore,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      session,
      sessionsDirectory: sessionsDir,
      recordAudit: false,
    });
    expect(mismatchRes.delivered.find((d) => d.practiceId === "rules.commit.small")).toMatchObject({
      effectiveMode: "hint",
      downgradedReason: "snapshot-changed",
    });

    // Lock contention timeout -> write-failed -> gate fail-open!
    const sessionDir = join(sessionsDir, session.hostKey, session.sessionId);
    const lockPath = join(sessionDir, AUTO_TRIGGERS_LOCK_FILENAME);
    await writeFile(lockPath, '{"pid":999999}\n', { mode: 0o600 });
    try {
      const lockFail = await evaluateDeterministicTriggers({
        policy,
        signal: { event: "before_commit" },
        store,
        storageRoot: storeRoot,
        workspaceRoot: repo,
        session,
        sessionsDirectory: sessionsDir,
        recordAudit: true,
        lockOptions: { timeoutMs: 30, retryDelayMs: 10, staleLockMs: 60_000 },
      });
      expect(lockFail.auditState).toBe("write-failed");
      expect(lockFail.wouldGate).toBe(false);
      expect(lockFail.shouldGate).toBe(false);
    } finally {
      await rm(lockPath, { force: true });
    }

    // Unreadable audit file (e.g., world-readable on POSIX) -> both gate and inject downgrade cleanly.
    if (process.platform !== "win32") {
      const auditPath = join(sessionDir, AUTO_TRIGGERS_FILENAME);
      await chmod(auditPath, 0o644);
      try {
        const unreadableRes = await evaluateDeterministicTriggers({
          policy,
          signal: { event: "before_commit" },
          store,
          storageRoot: storeRoot,
          workspaceRoot: repo,
          session,
          sessionsDirectory: sessionsDir,
          recordAudit: false,
        });
        expect(unreadableRes.auditState).toBe("unreadable");
        expect(unreadableRes.wouldGate).toBe(false);
        expect(unreadableRes.shouldGate).toBe(false);
        expect(
          unreadableRes.delivered.find((d) => d.practiceId === "rules.commit.gated"),
        ).toMatchObject({
          effectiveMode: "hint",
          downgradedReason: "gate-fail-open",
        });
        expect(
          unreadableRes.delivered.find((d) => d.practiceId === "rules.commit.small"),
        ).toMatchObject({
          effectiveMode: "hint",
          downgradedReason: "audit-unreadable",
        });
      } finally {
        await chmod(auditPath, 0o600);
      }
    }
  });

  test("serializes concurrent child processes for single gate, bounded phase budget, and reset consistency", async () => {
    const root = await makeTempDir("lore-eval-mp-");
    const storeRoot = { rootPath: join(root, "store") };
    const sessionsDir = join(root, "sessions");
    await mkdir(sessionsDir, { mode: 0o700 });
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });

    const packDir = join(root, "mp-pack");
    await writePack(packDir, "mp", [
      {
        filename: "gate.md",
        id: "mp.commit.gate",
        title: "Concurrent gate",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
      {
        filename: "a.md",
        id: "mp.path.a",
        title: "Inject A",
        triggersYaml: 'triggers:\n  delivery: inject\n  paths:\n    - "a/**"',
        body: "A".repeat(100),
      },
      {
        filename: "b.md",
        id: "mp.path.b",
        title: "Inject B",
        triggersYaml: 'triggers:\n  delivery: inject\n  paths:\n    - "b/**"',
        body: "B".repeat(100),
      },
    ]);

    const store = createLocalStore();
    const decoded = await decodePackDirectory(packDir);
    await store.install(storeRoot, decoded.candidate, decoded.diagnostics);

    const engineEntry = join(import.meta.dir, "..", "index.ts");
    const workerScript = join(root, "worker.ts");
    await writeFile(
      workerScript,
      [
        `import { createLocalStore, evaluateDeterministicTriggers, appendTriggerResetIfExists } from ${JSON.stringify(engineEntry)};`,
        "const payload = JSON.parse(process.argv[2]!);",
        "if (payload.kind === 'reset') {",
        "  const ok = await appendTriggerResetIfExists(payload.sessionsDir, payload.session, 'hint-clear', { timeoutMs: 2000, retryDelayMs: 5 });",
        "  console.log(JSON.stringify({ ok }));",
        "} else {",
        "  const store = createLocalStore();",
        "  const res = await evaluateDeterministicTriggers({",
        "    policy: payload.policy,",
        "    signal: payload.signal,",
        "    store,",
        "    storageRoot: { rootPath: payload.storeRoot },",
        "    workspaceRoot: payload.repo,",
        "    session: payload.session,",
        "    sessionsDirectory: payload.sessionsDir,",
        "    recordAudit: true,",
        "    lockOptions: { timeoutMs: 2000, retryDelayMs: 5 },",
        "  });",
        "  console.log(JSON.stringify({ shouldGate: res.shouldGate, injected: res.budget.evaluationInjectedChars, delivered: res.delivered.map((d) => ({ id: d.practiceId, mode: d.effectiveMode, chars: d.charsInjected })) }));",
        "}",
      ].join("\n"),
      "utf8",
    );

    const runWorker = async (payload: unknown): Promise<Record<string, unknown>> => {
      const proc = Bun.spawn([process.execPath, workerScript, JSON.stringify(payload)], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) {
        throw new Error(`Worker exited ${code}: ${stderr}`);
      }
      return JSON.parse(stdout.trim()) as Record<string, unknown>;
    };

    // 1. Two concurrent processes racing for the exact same gate -> strictly ONE gates.
    const gateSession: SessionRef = { hostKey: "agy", sessionId: "mp-gate" };
    const gatePolicy = makePolicy({ events: { before_commit: "gate" } });
    const [g1, g2] = await Promise.all([
      runWorker({
        kind: "eval",
        policy: gatePolicy,
        signal: { event: "before_commit" },
        storeRoot: storeRoot.rootPath,
        repo,
        session: gateSession,
        sessionsDir,
      }),
      runWorker({
        kind: "eval",
        policy: gatePolicy,
        signal: { event: "before_commit" },
        storeRoot: storeRoot.rootPath,
        repo,
        session: gateSession,
        sessionsDir,
      }),
    ]);
    expect([g1.shouldGate, g2.shouldGate].filter(Boolean)).toHaveLength(1);

    // 2. Two concurrent processes racing for the last 150 chars of maxCharsPerPhase -> total <= 150.
    const budgetSession: SessionRef = { hostKey: "agy", sessionId: "mp-budget" };
    const budgetPolicy = makePolicy({
      paths: "auto",
      budget: { maxCharsPerPractice: 150, maxCharsPerEvaluation: 150, maxCharsPerPhase: 150 },
    });
    const [b1, b2] = await Promise.all([
      runWorker({
        kind: "eval",
        policy: budgetPolicy,
        signal: { filePaths: [join(repo, "a", "1.ts")] },
        storeRoot: storeRoot.rootPath,
        repo,
        session: budgetSession,
        sessionsDir,
      }),
      runWorker({
        kind: "eval",
        policy: budgetPolicy,
        signal: { filePaths: [join(repo, "b", "1.ts")] },
        storeRoot: storeRoot.rootPath,
        repo,
        session: budgetSession,
        sessionsDir,
      }),
    ]);
    const bodyALen = (
      (await store.getEffectivePractice(storeRoot, "mp.path.a"))!.practice.body ?? ""
    ).length;
    const totalInjected = Number(b1.injected) + Number(b2.injected);
    expect(totalInjected).toBe(bodyALen);
    const budgetAudit = await readTriggerAuditPhaseSnapshot(sessionsDir, budgetSession);
    expect(budgetAudit.phaseInjectedChars).toBe(bodyALen);

    // 3. Concurrent reset + evaluation keeps audit log parseable and phase state coherent.
    const [resetRes, evalRes] = await Promise.all([
      runWorker({ kind: "reset", session: gateSession, sessionsDir }),
      runWorker({
        kind: "eval",
        policy: gatePolicy,
        signal: { event: "before_commit" },
        storeRoot: storeRoot.rootPath,
        repo,
        session: gateSession,
        sessionsDir,
      }),
    ]);
    expect(resetRes.ok).toBe(true);
    const finalAudit = await readTriggerAuditPhaseSnapshot(sessionsDir, gateSession);
    expect(finalAudit.auditState).toBe("ready");
    const rawLines = (
      await readFile(join(sessionsDir, "agy", "mp-gate", AUTO_TRIGGERS_FILENAME), "utf8")
    )
      .trim()
      .split("\n");
    for (const line of rawLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    // If eval ran after reset it delivered once (deliveredKeys=1); if before reset it skipped (deliveredKeys=0).
    expect(finalAudit.deliveredKeys.size).toBe(evalRes.shouldGate ? 1 : 0);
  });
});
