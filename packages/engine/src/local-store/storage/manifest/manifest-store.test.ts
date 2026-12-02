import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEmptyManifest, parseManifest, readManifest, writeManifest } from "./manifest-store";

test("manifest atomically round-trips its authoritative tuple", async () => {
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

test("manifest rejects unstable or unsafe Pack entries", () => {
  expect(() =>
    parseManifest(
      '{"schemaVersion":1,"generation":0,"effectiveRevision":0,"packs":[{"packName":"con","packVersion":"1.0.0","artifactDigest":"' +
        "a".repeat(64) +
        '","storageKey":"con","installedAt":"2026-07-27T00:00:00.000Z"}]}',
      "manifest",
    ),
  ).toThrow("invalid Pack entry");
});

test("the manifest layout, not a p- prefix, defines each Pack's key", () => {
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
  expect(parse(1, "con", "p-con").packs[0]?.packName).toBe("con");
  expect(parse(1, "p-tools", "p-p-tools").schemaVersion).toBe(1);
  expect(parse(2, "p-tools", "p-tools").schemaVersion).toBe(2);
  expect(() => parse(1, "p-tools", "p-tools")).toThrow("invalid Pack entry");
  expect(() => parse(2, "p-tools", "p-p-tools")).toThrow("invalid Pack entry");
  expect(() => parse(2, "con", "con")).toThrow("invalid Pack entry");
  expect(() => parse(3, "tools", "tools")).toThrow("unsupported");
});

test.each([1, 2] as const)("v%s manifests reject unsafe or malformed source records", (layout) => {
  for (const updateSource of [
    { kind: "remote", locator: "https://token:secret@example.org/team/catalog.git" },
    { kind: "directory", path: "/private/author" },
    { kind: "local-registry", alias: "/local/repo" },
    null,
  ]) {
    const text = JSON.stringify({
      schemaVersion: layout,
      generation: 1,
      effectiveRevision: 1,
      packs: [
        {
          packName: "tools",
          packVersion: "1.2.0",
          artifactDigest: "c".repeat(64),
          installedAt: "2026-07-27T00:00:00.000Z",
          storageKey: layout === 1 ? "p-tools" : "tools",
          updateSource,
        },
      ],
    });
    expect(() => parseManifest(text, "manifest")).toThrow("invalid Pack update source");
  }
});

test("manifest rejects a path-like Pack name before it reaches filesystem code", () => {
  expect(() =>
    parseManifest(
      '{"schemaVersion":1,"generation":0,"effectiveRevision":0,"packs":[{"packName":"../../escape","packVersion":"1.0.0","artifactDigest":"' +
        "a".repeat(64) +
        '","storageKey":"p-../../escape","installedAt":"2026-07-27T00:00:00.000Z"}]}',
      "manifest",
    ),
  ).toThrow("invalid Pack entry");
});
