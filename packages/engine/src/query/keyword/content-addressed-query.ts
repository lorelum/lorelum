import type { EffectivePractice } from "../../local-store";

import { projectKeywordIndexDatabaseDefinition } from "../../persistence/definitions";
import {
  contentKeywordArtifactId,
  contentKeywordIndexPaths,
  type ContentAddressedCorpus,
} from "../artifacts/cache";
import { recordContentArtifactCacheArtifact } from "../artifacts/cache-catalog";
import { KeywordIndexError, KeywordIndexUnavailableError } from "../errors";
import { parseQueryRequest } from "../request";
import {
  queryPracticesById,
  resolveQueryCandidates,
  summarizeQueryPractices,
  type QueryPractice,
} from "../result";
import type { QueryRequest, QueryResult } from "../types";
import { toKeywordIndexError } from "./keyword-index";
import {
  createPersistentKeywordIndexAt,
  openPersistentKeywordIndexReadonlyAt,
  withPersistentKeywordIndexWriterAt,
  type PersistentKeywordIndex,
} from "./persistent-keyword-index";
import { projectKeywordPractice } from "./projection";

function currentArtifact(index: PersistentKeywordIndex, corpus: ContentAddressedCorpus): boolean {
  return (
    index.checkpoint.rootBinding === corpus.indexCorpusDigest &&
    index.checkpoint.effectiveRevision === 0
  );
}

function searchAndClose(
  index: PersistentKeywordIndex,
  input: Required<QueryRequest>,
  byId: ReadonlyMap<string, EffectivePractice>,
): readonly QueryPractice[] {
  try {
    const candidates = index.search(input.text, input.limit);
    return resolveQueryCandidates(byId, candidates, (message) => new KeywordIndexError(message));
  } finally {
    index.close();
  }
}

/**
 * Lock-free readonly fast path for warm content-addressed keyword hits.
 * Takes the writer lock and records the advisory catalog only when building a missing/corrupt file.
 */
export async function readContentAddressedKeywordCandidates(
  corpus: ContentAddressedCorpus,
  cacheRoot: string,
  input: Required<QueryRequest>,
  byId: ReadonlyMap<string, EffectivePractice>,
  sourceSlotId?: string,
): Promise<readonly QueryPractice[]> {
  const paths = contentKeywordIndexPaths(cacheRoot, corpus);
  try {
    try {
      const fast = await openPersistentKeywordIndexReadonlyAt(
        paths,
        projectKeywordIndexDatabaseDefinition,
      );
      if (fast !== undefined) {
        if (currentArtifact(fast, corpus)) return searchAndClose(fast, input, byId);
        fast.close();
      }
    } catch (error) {
      if (error instanceof KeywordIndexUnavailableError) throw error;
      if (!(error instanceof KeywordIndexError)) throw error;
      // Missing/corrupt artifact falls through to locked rebuild below.
    }

    let builtNew = false;
    const candidates = await withPersistentKeywordIndexWriterAt(paths, async () => {
      try {
        const existing = await openPersistentKeywordIndexReadonlyAt(
          paths,
          projectKeywordIndexDatabaseDefinition,
        );
        if (existing !== undefined) {
          if (currentArtifact(existing, corpus)) return searchAndClose(existing, input, byId);
          existing.close();
        }
      } catch (error) {
        if (error instanceof KeywordIndexUnavailableError) throw error;
        if (!(error instanceof KeywordIndexError)) throw error;
      }
      const built = await createPersistentKeywordIndexAt(
        paths,
        { rootBinding: corpus.indexCorpusDigest, effectiveRevision: 0 },
        corpus.practices.map(projectKeywordPractice),
        projectKeywordIndexDatabaseDefinition,
      );
      builtNew = true;
      return searchAndClose(built, input, byId);
    });

    if (builtNew) {
      await recordContentArtifactCacheArtifact(cacheRoot, {
        artifactId: contentKeywordArtifactId(corpus),
        kind: "keyword",
        corpusDigest: corpus.indexCorpusDigest,
        ...(sourceSlotId === undefined ? {} : { sourceSlotId }),
        documentCount: corpus.practices.length,
        state: "ready",
        filePath: paths.active,
        verified: true,
      });
    }
    return candidates;
  } catch (error) {
    throw toKeywordIndexError("Cannot use the content-addressed keyword cache", error);
  }
}

/** Query a complete content-addressed artifact and read summaries from the current corpus. */
export async function queryContentAddressedKeyword(
  corpus: ContentAddressedCorpus,
  cacheRoot: string,
  request: QueryRequest,
  options: { readonly sourceSlotId?: string } = {},
): Promise<QueryResult> {
  const input = parseQueryRequest(request);
  const candidates = await readContentAddressedKeywordCandidates(
    corpus,
    cacheRoot,
    input,
    queryPracticesById(corpus.practices),
    options.sourceSlotId,
  );
  return {
    mode: "keyword",
    results: summarizeQueryPractices(candidates),
    ...(corpus.practices.length === 0 ? { emptyReason: "corpus-empty" } : {}),
  };
}
