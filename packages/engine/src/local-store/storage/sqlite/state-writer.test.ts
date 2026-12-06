import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { reactPack } from "@lorelum/format/fixtures";

import { createPackCandidate, reconcileEffectivePractices } from "../../model";

import { migrateDatabase } from "./migrations";
import { LOCAL_STORE_SCHEMA_VERSION } from "./migrations";
import { readEffectivePracticeSnapshot } from "./snapshot-reader";
import { writeDerivedState } from "./state-writer";
import { testLocalStoreDatabase } from "./test-utils";

function candidate(name: string) {
  const input = reactPack();
  input.pack.name = name;
  return createPackCandidate(input, {
    "react.api.layered-design": "practices/api/layered-design.md",
    "react.state.redux": "practices/state/redux.md",
    "react.auth.guard": "practices/auth/guard.md",
  }).candidate;
}

function activePack(packName: string) {
  return {
    packName,
    packVersion: "0.1.0",
    artifactDigest: packName === "react-core" ? "a".repeat(64) : "b".repeat(64),
    storageKey: packName,
    installedAt: "2026-07-27T00:00:00.000Z",
  };
}

test("writer and reader round-trip derived state with deterministic source ordering", () => {
  const database = new Database(":memory:");
  try {
    migrateDatabase(database);
    const orm = testLocalStoreDatabase(database);
    const first = reconcileEffectivePractices([], candidate("react-core"));
    const reconciled = reconcileEffectivePractices(first.sources, candidate("react-fullstack"));
    writeDerivedState(orm, {
      generation: 3,
      effectiveRevision: 7,
      activePacks: [activePack("react-core"), activePack("react-fullstack")],
      effectivePractices: reconciled.effectivePractices,
    });

    const snapshot = readEffectivePracticeSnapshot(orm);
    expect(snapshot.metadata).toEqual({
      schemaVersion: LOCAL_STORE_SCHEMA_VERSION,
      generation: 3,
      effectiveRevision: 7,
    });
    expect(snapshot.effectivePractices.map((practice) => practice.practiceId)).toEqual([
      "react.api.layered-design",
      "react.auth.guard",
      "react.state.redux",
    ]);
    expect(snapshot.effectivePractices[0]?.sources.map((source) => source.packName)).toEqual([
      "react-core",
      "react-fullstack",
    ]);
  } finally {
    database.close();
  }
});
