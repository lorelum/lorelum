import type { EffectivePractice, PracticeSnapshot, PracticeSource } from "../../model";
import { SqliteStateError } from "../errors";
import type { StoreMetadataSnapshot } from "./snapshot-reader";

export interface MaterializedRow {
  readonly practice_id: string;
  readonly content_digest: string;
  readonly canonical_content: string;
  readonly title: string;
  readonly stage: string;
  readonly tech_stack_json: string;
  readonly applies_when: string;
  readonly severity: string;
  readonly effective_revision: number;
  readonly pack_name: string | null;
  readonly source_path: string | null;
  readonly source_digest: string | null;
}

function parsePracticeSnapshot(raw: string): PracticeSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new SqliteStateError("effective canonical content is not JSON", error);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SqliteStateError("effective canonical content is malformed");
  }
  return value as PracticeSnapshot;
}

export function materializePracticeRows(
  rows: readonly MaterializedRow[],
  metadata: StoreMetadataSnapshot,
): readonly EffectivePractice[] {
  const practices: EffectivePractice[] = [];
  let currentId: string | undefined;
  let currentDigest = "";
  let currentCanonical = "";
  let currentPractice: PracticeSnapshot | undefined;
  let currentSources: PracticeSource[] = [];

  const flush = (): void => {
    if (currentId !== undefined && currentPractice !== undefined) {
      practices.push({
        practiceId: currentId,
        contentDigest: currentDigest,
        canonicalContent: currentCanonical,
        practice: currentPractice,
        sources: currentSources,
      });
    }
  };

  for (const row of rows) {
    if (
      row.pack_name === null ||
      row.source_path === null ||
      row.source_digest === null ||
      row.effective_revision < 0 ||
      row.effective_revision > metadata.effectiveRevision
    ) {
      throw new SqliteStateError("materialized Practice row is inconsistent with metadata");
    }
    if (currentId !== row.practice_id) {
      flush();
      currentId = row.practice_id;
      currentDigest = row.content_digest;
      currentCanonical = row.canonical_content;
      currentPractice = parsePracticeSnapshot(row.canonical_content);
      currentSources = [];
    }
    if (currentDigest !== row.source_digest) {
      throw new SqliteStateError("source digest differs from effective Practice digest");
    }
    currentSources.push({
      packName: row.pack_name,
      practiceId: currentId,
      contentDigest: currentDigest,
      sourcePath: row.source_path,
      canonicalPractice: {
        practice: currentPractice!,
        canonicalContent: currentCanonical,
        contentDigest: currentDigest,
      },
    });
  }
  flush();
  return practices;
}
