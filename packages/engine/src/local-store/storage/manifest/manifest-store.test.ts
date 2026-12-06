import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEmptyManifest, parseManifest, readManifest, writeManifest } from "./manifest-store";

test("manifest atomically round-trips its v2 tuple", async () => {
  const root = await mkdtemp(join(tmpdir(), "lorelum-manifest-"));
  try {
    const manifest = {
      ...createEmptyManifest(),
      generation: 2,
      effectiveRevision: 5,
      packs: [
        {
          packName: "platform",
          packVersion: "1.0.0",
          artifactDigest: "a".repeat(64),
          storageKey: "platform",
          updateSource: { kind: "remote" as const, locator: "official" },
          installedAt: "2026-07-27T00:00:00.000Z",
        },
      ],
    };
    expect(manifest.schemaVersion).toBe(2);
    await writeManifest(root, manifest);
    expect(await readManifest(root)).toEqual(manifest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("manifest rejects v1, unknown layouts, and unsafe Pack entries", () => {
  const base = {
    packVersion: "1.0.0",
    artifactDigest: "b".repeat(64),
    installedAt: "2026-07-27T00:00:00.000Z",
  };
  function parse(schemaVersion: number, packName: string, storageKey: string) {
    return parseManifest(
      JSON.stringify({
        schemaVersion,
        generation: 1,
        effectiveRevision: 1,
        packs: [{ ...base, packName, storageKey }],
      }),
      "manifest",
    );
  }
  expect(parse(2, "p-tools", "p-tools").schemaVersion).toBe(2);
  expect(() => parse(1, "tools", "p-tools")).toThrow("unsupported");
  expect(() => parse(3, "tools", "tools")).toThrow("unsupported");
  expect(() => parse(2, "p-tools", "p-p-tools")).toThrow("invalid Pack entry");
  expect(() => parse(2, "con", "con")).toThrow("invalid Pack entry");
  expect(() => parse(2, "../../escape", "../../escape")).toThrow("invalid Pack entry");
});

test("v2 manifest reads preserve opaque source preferences", () => {
  for (const updateSource of [
    { kind: "remote", locator: "https://token:secret@example.org/team/catalog.git" },
    { kind: "directory", path: "/private/author" },
    { kind: "local-registry", alias: "/local/repo" },
    null,
  ]) {
    const text = JSON.stringify({
      schemaVersion: 2,
      generation: 1,
      effectiveRevision: 1,
      packs: [
        {
          packName: "tools",
          packVersion: "1.2.0",
          artifactDigest: "c".repeat(64),
          installedAt: "2026-07-27T00:00:00.000Z",
          storageKey: "tools",
          updateSource,
        },
      ],
    });
    expect(parseManifest(text, "manifest").packs[0]?.updateSource).toEqual(updateSource);
  }
});
