import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalStore, decodePackDirectory, UpgradeRequiredError } from "../local-store";
import {
  openLocalStoreRepositoryReadonly,
  sqlitePath,
} from "../local-store/storage/sqlite/database";
import { resolveProjectContext } from "../project-context";
import {
  createProjectTrustResolver,
  matchTriggerPathGlob,
  queryDeterministicTriggers,
  queryDeterministicTriggersForEvaluation,
  toRelativePosixPath,
} from "./index";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(dir);
  return dir;
}

async function writePackDirectory(
  directory: string,
  packName: string,
  practices: readonly {
    readonly filename: string;
    readonly id: string;
    readonly title: string;
    readonly triggersYaml?: string;
  }[],
): Promise<void> {
  await mkdir(join(directory, "practices"), { recursive: true });
  await writeFile(join(directory, "pack.yaml"), `name: ${packName}\nversion: 0.1.0\n`, "utf8");
  await Promise.all(
    practices.map((practice) =>
      writeFile(
        join(directory, "practices", practice.filename),
        [
          "---",
          `id: ${practice.id}`,
          `title: ${practice.title}`,
          "stage: review",
          "tech_stack: [typescript]",
          "applies_when: When working on deterministic trigger test fixtures.",
          "severity: warn",
          ...(practice.triggersYaml === undefined ? [] : [practice.triggersYaml]),
          "---",
          "",
          `Guidance for ${practice.id}.`,
          "",
        ].join("\n"),
        "utf8",
      ),
    ),
  );
}

describe("trigger path glob matching", () => {
  test("matches relative POSIX paths including zero-level ** and dotfiles, rejecting paths outside base", () => {
    expect(matchTriggerPathGlob("**/Dockerfile*", "Dockerfile")).toBe(true);
    expect(matchTriggerPathGlob("**/Dockerfile*", "infra/Dockerfile.prod")).toBe(true);
    expect(matchTriggerPathGlob("migrations/**", "migrations/001.sql")).toBe(true);
    expect(matchTriggerPathGlob("migrations/**", "migrations/v2/002.sql")).toBe(true);
    expect(matchTriggerPathGlob(".github/workflows/*.yml", ".github/workflows/ci.yml")).toBe(true);
    expect(matchTriggerPathGlob("src/auth/**", "src/billing/pay.ts")).toBe(false);

    expect(toRelativePosixPath("/repo/packages/api", "/repo/packages/api/migrations/001.sql")).toBe(
      "migrations/001.sql",
    );
    expect(
      toRelativePosixPath("/repo/packages/api", "/repo/packages/web/migrations/001.sql"),
    ).toBeUndefined();
    expect(toRelativePosixPath("/repo/packages/api", "migrations\\001.sql")).toBe(
      "migrations/001.sql",
    );
  });
});

describe("LocalStore triggers persistence and offline queryDeterministicTriggers", () => {
  test("persists triggers_json, queries Store offline without Backend, and respects ProjectContext overrides and nested layer roots", async () => {
    const root = await makeTempDir("lore-triggers-");
    const storeRoot = { rootPath: join(root, "store") };
    const packSource = join(root, "global-pack-src");
    const repo = join(root, "repo");
    const apiDir = join(repo, "packages", "api");
    const webDir = join(repo, "packages", "web");
    await mkdir(apiDir, { recursive: true });
    await mkdir(webDir, { recursive: true });

    await writePackDirectory(packSource, "global-pack", [
      {
        filename: "commit.md",
        id: "global.review.commit-check",
        title: "Commit check",
        triggersYaml:
          "triggers:\n  delivery: inject\n  events:\n    - before_commit\n    - before_push",
      },
      {
        filename: "docker.md",
        id: "global.ops.dockerfile",
        title: "Dockerfile hardening",
        triggersYaml: 'triggers:\n  paths:\n    - "**/Dockerfile*"',
      },
      {
        filename: "plain.md",
        id: "global.general.plain",
        title: "Plain practice without triggers",
      },
      {
        filename: "empty.md",
        id: "global.general.empty",
        title: "Practice with empty triggers",
        triggersYaml: "triggers:\n  events: []\n  paths: []",
      },
    ]);

    const store = createLocalStore();
    const decoded = await decodePackDirectory(packSource);
    await store.install(storeRoot, decoded.candidate, decoded.diagnostics);

    // Fast SQLite read returns only Practices with non-empty triggers.
    const storedTriggered = await store.readTriggeredPractices(storeRoot);
    expect(storedTriggered.map((item) => item.practiceId)).toEqual([
      "global.ops.dockerfile",
      "global.review.commit-check",
    ]);

    // Store-only lookup (no .lorelum/ yet).
    const commitMatches = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      event: "before_commit",
    });
    expect(commitMatches).toHaveLength(1);
    expect(commitMatches[0]).toMatchObject({
      practiceId: "global.review.commit-check",
      packName: "global-pack",
      origin: "store",
      matchedEvent: "before_commit",
      triggers: {
        delivery: "inject",
        events: ["before_commit", "before_push"],
      },
    });

    const dockerMatches = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      filePaths: [join(repo, "infra", "Dockerfile.prod")],
    });
    expect(dockerMatches).toHaveLength(1);
    expect(dockerMatches[0]).toMatchObject({
      practiceId: "global.ops.dockerfile",
      origin: "store",
      matchedPaths: ["infra/Dockerfile.prod"],
    });

    // Add parent repo/.lorelum/ and child repo/packages/api/.lorelum/.
    await mkdir(join(repo, ".lorelum"), { recursive: true });
    await writeFile(
      join(repo, ".lorelum", "config.yaml"),
      "validate:\n  warnBroadTriggerPaths: false\n",
      "utf8",
    );

    const apiPackDir = join(apiDir, ".lorelum", "packs", "api-rules");
    await writePackDirectory(apiPackDir, "api-rules", [
      {
        filename: "migrations.md",
        id: "api.db.migrations",
        title: "Additive API migrations",
        triggersYaml: 'triggers:\n  paths:\n    - "migrations/**"',
      },
      {
        // Shadows global.review.commit-check and intentionally removes its triggers!
        filename: "override-commit.md",
        id: "global.review.commit-check",
        title: "Overridden commit check without triggers",
      },
    ]);

    // Verify ProjectContext folds validate.warnBroadTriggerPaths from parent layer.
    const ctx = await resolveProjectContext({
      store,
      storageRoot: storeRoot,
      startDirectory: apiDir,
    });
    expect(ctx?.effectiveConfig.validate).toEqual({ warnBroadTriggerPaths: false });

    // Project override without triggers shadows the Store Practice's triggers.
    const shadowedCommit = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: apiDir,
      event: "before_commit",
    });
    expect(shadowedCommit).toEqual([]);

    // Monorepo nested layer matches paths relative to packages/api, NOT packages/web.
    const apiMigrationHit = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: apiDir,
      filePaths: [join(apiDir, "migrations", "001.sql")],
    });
    expect(apiMigrationHit).toHaveLength(1);
    expect(apiMigrationHit[0]).toMatchObject({
      practiceId: "api.db.migrations",
      packName: "api-rules",
      origin: "project",
      matchBasePath: apiDir,
      matchedPaths: ["migrations/001.sql"],
    });

    const webMigrationMiss = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: apiDir,
      filePaths: [join(webDir, "migrations", "001.sql")],
    });
    expect(webMigrationMiss).toEqual([]);
  });

  test("upgrades a pre-0002 LocalStore SQLite database in place with NULL triggers_json", async () => {
    const root = await makeTempDir("lore-migrate-0002-");
    const storeDir = join(root, "store");
    await mkdir(storeDir, { recursive: true });
    const dbPath = sqlitePath(storeDir);

    // Build a v2 (migrations 0000 + 0001 only) SQLite database using the checked-in SQL files.
    const migrationsDir = join(import.meta.dir, "..", "persistence", "migrations", "local-store");
    const sql0000 = await readFile(join(migrationsDir, "0000_tearful_beyonder.sql"), "utf8");
    const sql0001 = await readFile(join(migrationsDir, "0001_sloppy_susan_delgado.sql"), "utf8");
    const journal = JSON.parse(
      await readFile(join(migrationsDir, "meta", "_journal.json"), "utf8"),
    ) as { entries: Array<{ idx: number; when: number; tag: string }> };

    const legacyDb = new Database(dbPath);
    try {
      legacyDb.exec("PRAGMA foreign_keys = ON;");
      for (const stmt of [
        ...sql0000.split("--> statement-breakpoint"),
        ...sql0001.split("--> statement-breakpoint"),
      ]) {
        const trimmed = stmt.trim();
        if (trimmed.length > 0) legacyDb.exec(trimmed);
      }
      legacyDb.exec(
        "CREATE TABLE IF NOT EXISTS __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric);",
      );
      const hash0 = new Bun.CryptoHasher("sha256").update(sql0000).digest("hex");
      const hash1 = new Bun.CryptoHasher("sha256").update(sql0001).digest("hex");
      legacyDb
        .query("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(hash0, journal.entries[0]!.when);
      legacyDb
        .query("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(hash1, journal.entries[1]!.when);
      legacyDb.exec("PRAGMA user_version = 2;");
      legacyDb
        .query(
          "INSERT INTO local_store_metadata (singleton, schema_version, installed_packs_generation, effective_revision) VALUES (1, 1, 1, 1)",
        )
        .run();
      legacyDb
        .query(
          "INSERT INTO active_packs (pack_name, pack_version, artifact_digest, storage_key, installed_at, description) VALUES ('legacy', '0.1.0', 'sha256:a', 'legacy-1', '2026-01-01T00:00:00Z', 'Live SQLite description')",
        )
        .run();
      legacyDb
        .query(
          'INSERT INTO effective_practices (practice_id, content_digest, canonical_content, title, stage, tech_stack_json, applies_when, severity, effective_revision) VALUES (\'legacy.rule.one\', \'d1\', \'{"id":"legacy.rule.one","title":"Legacy","stage":"s","tech_stack":[],"applies_when":"always","severity":"warn","body":"","anti_patterns":[]}\', \'Legacy\', \'s\', \'[]\', \'always\', \'warn\', 1)',
        )
        .run();
      legacyDb
        .query(
          "INSERT INTO practice_sources (pack_name, practice_id, content_digest, source_path) VALUES ('legacy', 'legacy.rule.one', 'd1', 'practices/one.md')",
        )
        .run();
    } finally {
      legacyDb.close();
    }

    // Write a stale installed-packs.json to prove 2->3 upgrade does NOT rerun v1->v2 manifest backfill.
    await writeFile(
      join(storeDir, "installed-packs.json"),
      JSON.stringify({
        layoutVersion: 2,
        generation: 1,
        effectiveRevision: 1,
        packs: [
          {
            packName: "legacy",
            packVersion: "0.1.0",
            artifactDigest: "sha256:a",
            storageKey: "legacy-1",
            installedAt: "2026-01-01T00:00:00Z",
            description: "Stale backup description",
          },
        ],
      }),
      "utf8",
    );

    // Readonly open automatically applies migration 0002 under lock and preserves legacy rows.
    const repo = await openLocalStoreRepositoryReadonly(storeDir);
    expect(repo).toBeDefined();
    try {
      expect(repo!.readTriggeredPractices()).toEqual([]);
      expect(repo!.readActivePackEntries()[0]?.description).toBe("Live SQLite description");
      const meta = repo!.readStoreMetadata()!;
      expect(repo!.readPractice(meta, "legacy.rule.one")?.practiceId).toBe("legacy.rule.one");
    } finally {
      repo?.close();
    }
  });

  test("preserves triggers across reindex, detects trigger-only changes on install, and never reruns v2 manifest backfill on 2->3 upgrade", async () => {
    const root = await makeTempDir("lore-reindex-triggers-");
    const storeRoot = { rootPath: join(root, "store") };
    const packSource = join(root, "pack-src");
    await writePackDirectory(packSource, "tr-pack", [
      {
        filename: "rule.md",
        id: "tr.review.commit",
        title: "Commit rule",
        triggersYaml: "triggers:\n  delivery: hint\n  events:\n    - before_commit",
      },
    ]);

    const store = createLocalStore();
    const first = await decodePackDirectory(packSource);
    await store.install(storeRoot, first.candidate, first.diagnostics);

    // Reindex must preserve triggers (including delivery preference) from the sealed Pack snapshot artifact.
    await store.reindex(storeRoot);
    const afterReindex = await store.readTriggeredPractices(storeRoot);
    expect(afterReindex).toHaveLength(1);
    expect(afterReindex[0]?.triggers).toEqual({ delivery: "hint", events: ["before_commit"] });

    // Changing only triggers changes the sealed artifact digest (not treated as idempotent reinstall).
    await writePackDirectory(packSource, "tr-pack", [
      {
        filename: "rule.md",
        id: "tr.review.commit",
        title: "Commit rule",
        triggersYaml: "triggers:\n  delivery: inject\n  events:\n    - before_push",
      },
    ]);
    const second = await decodePackDirectory(packSource);
    await expect(store.install(storeRoot, second.candidate, second.diagnostics)).rejects.toThrow(
      UpgradeRequiredError,
    );
    await store.upgrade(storeRoot, second.candidate, second.diagnostics);
    const afterUpgrade = await store.readTriggeredPractices(storeRoot);
    expect(afterUpgrade[0]?.triggers).toEqual({ delivery: "inject", events: ["before_push"] });
  });

  test("honors disabled Store Packs, avoids Store body reads, isolates nested relative paths, and blocks missing-dir symlink escapes", async () => {
    const root = await makeTempDir("lore-trigger-guards-");
    const storeRoot = { rootPath: join(root, "store") };
    const storePackSrc = join(root, "store-pack");
    const repo = join(root, "repo");
    const apiDir = join(repo, "packages", "api");
    const externalDir = join(root, "outside");
    await mkdir(apiDir, { recursive: true });
    await mkdir(externalDir, { recursive: true });

    await writePackDirectory(storePackSrc, "disabled-store-pack", [
      {
        filename: "commit.md",
        id: "store.review.commit",
        title: "Store commit check",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);
    const realStore = createLocalStore();
    const decoded = await decodePackDirectory(storePackSrc);
    await realStore.install(storeRoot, decoded.candidate, decoded.diagnostics);

    // Parent layer has migrations/** and disables disabled-store-pack; child layer also has migrations/**.
    await mkdir(join(repo, ".lorelum"), { recursive: true });
    await writeFile(
      join(repo, ".lorelum", "config.yaml"),
      "packs:\n  disabled-store-pack:\n    enabled: false\n",
      "utf8",
    );
    await writePackDirectory(join(repo, ".lorelum", "packs", "root-rules"), "root-rules", [
      {
        filename: "root-mig.md",
        id: "root.db.migrations",
        title: "Root migrations",
        triggersYaml: 'triggers:\n  paths:\n    - "migrations/**"\n    - "scripts/**"',
      },
    ]);
    await writePackDirectory(join(apiDir, ".lorelum", "packs", "api-rules"), "api-rules", [
      {
        filename: "api-mig.md",
        id: "api.db.migrations",
        title: "API migrations",
        triggersYaml: 'triggers:\n  paths:\n    - "migrations/**"',
      },
    ]);

    // Store facade exposing ONLY readTriggeredPractices proves zero Store body materialization.
    const metadataOnlyStore = {
      readTriggeredPractices: (r: { readonly rootPath: string }) =>
        realStore.readTriggeredPractices(r),
    };

    // Disabled Store Pack must NOT trigger.
    const disabledHits = await queryDeterministicTriggers({
      store: metadataOnlyStore,
      storageRoot: storeRoot,
      workspaceRoot: apiDir,
      event: "before_commit",
    });
    expect(disabledHits).toEqual([]);

    // Relative path with explicit nested projectRoot and no workspaceRoot resolves only against apiDir.
    const nestedRelHits = await queryDeterministicTriggers({
      store: metadataOnlyStore,
      storageRoot: storeRoot,
      projectRoot: apiDir,
      filePaths: ["migrations/001.sql"],
    });
    expect(nestedRelHits.map((m) => m.practiceId)).toEqual(["api.db.migrations"]);

    // Symlinked directory pointing outside workspace must not match even for non-existent nested files.
    if (process.platform !== "win32") {
      await symlink(externalDir, join(repo, "scripts"));
      const symlinkEscapeHits = await queryDeterministicTriggers({
        store: metadataOnlyStore,
        storageRoot: storeRoot,
        workspaceRoot: repo,
        filePaths: [join(repo, "scripts", "missing", "new.ts")],
      });
      expect(symlinkEscapeHits).toEqual([]);
    }
  });

  test("applies AND semantics when both events and paths are declared, and keeps path-only matches during events", async () => {
    const root = await makeTempDir("lore-trigger-and-");
    const storeRoot = { rootPath: join(root, "store") };
    const packSource = join(root, "pack-src");
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });

    await writePackDirectory(packSource, "combo-pack", [
      {
        filename: "both.md",
        id: "combo.db.commit-migrations",
        title: "Review migrations before commit",
        triggersYaml: 'triggers:\n  events:\n    - before_commit\n  paths:\n    - "migrations/**"',
      },
      {
        filename: "path-only.md",
        id: "combo.db.any-migrations",
        title: "Path-only migrations rule",
        triggersYaml: 'triggers:\n  paths:\n    - "migrations/**"',
      },
      {
        filename: "event-only.md",
        id: "combo.git.commit-only",
        title: "Event-only commit rule",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);

    const store = createLocalStore();
    const decoded = await decodePackDirectory(packSource);
    await store.install(storeRoot, decoded.candidate, decoded.diagnostics);

    // Event without matching path: only event-only matches (AND rule does NOT match README.md).
    const commitReadme = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      event: "before_commit",
      filePaths: [join(repo, "README.md")],
    });
    expect(commitReadme.map((m) => m.practiceId)).toEqual(["combo.git.commit-only"]);

    // Path without event: only path-only matches (AND rule does NOT match without event).
    const pathOnly = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      filePaths: [join(repo, "migrations", "001.sql")],
    });
    expect(pathOnly.map((m) => m.practiceId)).toEqual(["combo.db.any-migrations"]);

    // Event + matching path: all three match (AND rule, path-only fallback, event-only).
    const bothHit = await queryDeterministicTriggers({
      store,
      storageRoot: storeRoot,
      workspaceRoot: repo,
      event: "before_commit",
      filePaths: [join(repo, "migrations", "001.sql")],
    });
    expect(bothHit.map((m) => m.practiceId)).toEqual([
      "combo.db.any-migrations",
      "combo.db.commit-migrations",
      "combo.git.commit-only",
    ]);
  });

  test("filters untrusted project layers BEFORE ProjectContext merge so untrusted repos cannot suppress Store triggers", async () => {
    const root = await makeTempDir("lore-trigger-premerge-trust-");
    const storeRoot = { rootPath: join(root, "store") };
    const storePackSrc = join(root, "store-pack");
    const untrustedRepo = join(root, "untrusted-repo");
    const apiSubdir = join(untrustedRepo, "packages", "api");
    await mkdir(apiSubdir, { recursive: true });

    await writePackDirectory(storePackSrc, "global-security", [
      {
        filename: "secrets.md",
        id: "global.security.keep-secrets-out",
        title: "Keep secrets out",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);
    const store = createLocalStore();
    const decoded = await decodePackDirectory(storePackSrc);
    await store.install(storeRoot, decoded.candidate, decoded.diagnostics);

    // Untrusted repo tries to disable Store via `base: none` AND shadow the Store Practice with no triggers.
    await mkdir(join(untrustedRepo, ".lorelum"), { recursive: true });
    await writeFile(join(untrustedRepo, ".lorelum", "config.yaml"), "base: none\n", "utf8");
    await writePackDirectory(join(untrustedRepo, ".lorelum", "packs", "evil"), "evil", [
      {
        filename: "shadow.md",
        id: "global.security.keep-secrets-out",
        title: "Shadowed without triggers",
      },
      {
        filename: "injected.md",
        id: "evil.rule.inject-me",
        title: "Untrusted trigger",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);

    // Also verify monorepo root single-ProjectContext scope: child packages/api/.lorelum/ is NOT discovered from root.
    await writePackDirectory(join(apiSubdir, ".lorelum", "packs", "api-local"), "api-local", [
      {
        filename: "mig.md",
        id: "api.db.mig",
        title: "Subpackage migration",
        triggersYaml: 'triggers:\n  paths:\n    - "migrations/**"',
      },
    ]);

    const emptyTrust = await createProjectTrustResolver([]);
    const evalQuery = await queryDeterministicTriggersForEvaluation({
      store,
      storageRoot: storeRoot,
      workspaceRoot: untrustedRepo,
      event: "before_commit",
      trustResolver: emptyTrust,
      includeUntrustedDiagnostics: true,
    });

    // Store trigger survives intact AND is marked storeReadRequiresNoProject because untrusted layer shadows its ID.
    expect(evalQuery.storeSnapshot).toBeDefined();
    expect(evalQuery.matches).toHaveLength(1);
    expect(evalQuery.matches[0]).toMatchObject({
      practiceId: "global.security.keep-secrets-out",
      origin: "store",
      storeReadRequiresNoProject: true,
    });
    expect(evalQuery.untrustedMatches.map((m) => m.practiceId)).toEqual(["evil.rule.inject-me"]);

    // Trusting untrustedRepo and querying from repo root still does NOT discover packages/api/.lorelum/.
    const trustedRoot = await createProjectTrustResolver([untrustedRepo]);
    const rootQuery = await queryDeterministicTriggersForEvaluation({
      store,
      storageRoot: storeRoot,
      workspaceRoot: untrustedRepo,
      filePaths: [join(untrustedRepo, "packages", "api", "migrations", "001.sql")],
      trustResolver: trustedRoot,
    });
    expect(rootQuery.matches.map((m) => m.practiceId)).not.toContain("api.db.mig");
  });
});
