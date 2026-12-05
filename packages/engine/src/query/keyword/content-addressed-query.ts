import type { EffectivePractice } from "../../local-store";

import { KeywordIndexError, KeywordIndexUnavailableError } from "../errors";
import { projectKeywordIndexDatabaseDefinition } from "../../persistence/definitions";
import {
  createPersistentKeywordIndexAt,
  forkPersistentKeywordIndexAt,
  openPersistentKeywordIndexAt,
  withPersistentKeywordIndexWriterAt,
  type PersistentKeywordIndex,
} from "./persistent-keyword-index";
import { toKeywordIndexError } from "./keyword-index";
import { projectKeywordPractice } from "./projection";
import { parseQueryRequest } from "../request";
import {
  queryPracticesById,
  resolveQueryCandidates,
  summarizeQueryPractices,
  type QueryPractice,
} from "../result";
import type { QueryRequest, QueryResult } from "../types";
import { withContentArtifactLease } from "../artifacts/artifact-lease";
import {
  contentKeywordArtifactId,
  contentKeywordIndexPaths,
  contentKeywordIndexPathsForArtifactId,
  type ContentAddressedCorpus,
} from "../artifacts/cache";
import {
  recentContentArtifactIds,
  recordContentArtifactCacheArtifact,
} from "../artifacts/cache-catalog";

function currentArtifact(index: PersistentKeywordIndex, corpus: ContentAddressedCorpus): boolean {
  return (
    index.checkpoint.rootBinding === corpus.indexCorpusDigest &&
    index.checkpoint.effectiveRevision === 0
  );
}

const MAX_REUSABLE_PREDECESSORS = 2;

interface ReusableKeywordArtifact {
  readonly paths: ReturnType<typeof contentKeywordIndexPaths>;
  readonly removedPracticeIds: readonly string[];
  readonly changedDocuments: ReturnType<typeof projectKeywordPractice>[];
  readonly unchangedCount: number;
}

async function reusableArtifact(
  corpus: ContentAddressedCorpus,
  cacheRoot: string,
  sourceSlotId: string | undefined,
): Promise<ReusableKeywordArtifact | undefined> {
  if (sourceSlotId === undefined) return undefined;
  const artifactIds = await recentContentArtifactIds(cacheRoot, {
    kind: "keyword",
    sourceSlotId,
    limit: MAX_REUSABLE_PREDECESSORS,
  });
  const documents = corpus.practices.map(projectKeywordPractice);
  let best: ReusableKeywordArtifact | undefined;
  for (const artifactId of artifactIds) {
    if (artifactId === contentKeywordArtifactId(corpus)) continue;
    const paths = contentKeywordIndexPathsForArtifactId(cacheRoot, artifactId);
    try {
      // eslint-disable-next-line no-await-in-loop -- each immutable artifact is independently validated.
      const previous = await withContentArtifactLease(paths.directory, async () => {
        const candidate = await openPersistentKeywordIndexAt(
          paths,
          projectKeywordIndexDatabaseDefinition,
        );
        if (candidate === undefined) return undefined;
        try {
          return candidate.documentDigests();
        } finally {
          candidate.close();
        }
      });
      if (previous === undefined) continue;
      const previousByPractice = new Map(
        previous.map((document) => [document.practiceId, document.contentDigest]),
      );
      const changedDocuments = documents.filter(
        (document) => previousByPractice.get(document.practiceId) !== document.contentDigest,
      );
      const currentIds = new Set(documents.map((document) => document.practiceId));
      const removedPracticeIds = [...previousByPractice.keys()].filter((id) => !currentIds.has(id));
      const unchangedCount = documents.length - changedDocuments.length;
      const next = Object.freeze({ paths, removedPracticeIds, changedDocuments, unchangedCount });
      if (unchangedCount > 0 && (best === undefined || next.unchangedCount > best.unchangedCount)) {
        best = next;
      }
    } catch {
      // A corrupt or concurrently pruned old artifact is merely an unusable
      // optimization. The current artifact will be built from canonical source.
    }
  }
  return best;
}

/** Read and validate under the writer lock so repair cannot replace a live reader. */
async function searchOrBuild(
  corpus: ContentAddressedCorpus,
  cacheRoot: string,
  input: Required<QueryRequest>,
  byId: ReadonlyMap<string, EffectivePractice>,
  sourceSlotId: string | undefined,
): Promise<readonly QueryPractice[]> {
  const paths = contentKeywordIndexPaths(cacheRoot, corpus);
  const searchAndClose = (index: PersistentKeywordIndex) => {
    try {
      const candidates = index.search(input.text, input.limit);
      if (new Set(candidates.map((candidate) => candidate.practiceId)).size !== candidates.length) {
        throw new KeywordIndexError("Keyword candidates contain duplicate Practice IDs");
      }
      return resolveQueryCandidates(byId, candidates, (message) => new KeywordIndexError(message));
    } finally {
      index.close();
    }
  };
  return withPersistentKeywordIndexWriterAt(paths, async () => {
    try {
      const existing = await openPersistentKeywordIndexAt(
        paths,
        projectKeywordIndexDatabaseDefinition,
      );
      if (existing !== undefined) {
        if (currentArtifact(existing, corpus)) return searchAndClose(existing);
        existing.close();
      }
    } catch (error) {
      if (!(error instanceof KeywordIndexError) || error instanceof KeywordIndexUnavailableError) {
        throw error;
      }
      // Open, search, and digest failures all invalidate the derived artifact.
    }
    const reusable = await reusableArtifact(corpus, cacheRoot, sourceSlotId);
    if (reusable !== undefined) {
      try {
        const forked = await withContentArtifactLease(reusable.paths.directory, () =>
          forkPersistentKeywordIndexAt(
            reusable.paths,
            paths,
            { rootBinding: corpus.indexCorpusDigest, effectiveRevision: 0 },
            reusable.removedPracticeIds,
            reusable.changedDocuments,
            projectKeywordIndexDatabaseDefinition,
          ),
        );
        return searchAndClose(forked);
      } catch {
        // Fall through to a complete artifact build. A source artifact is
        // optional derived state and never makes the current query fail.
      }
    }
    const built = await createPersistentKeywordIndexAt(
      paths,
      { rootBinding: corpus.indexCorpusDigest, effectiveRevision: 0 },
      corpus.practices.map(projectKeywordPractice),
      projectKeywordIndexDatabaseDefinition,
    );
    return searchAndClose(built);
  });
}

export async function readContentAddressedKeywordCandidates(
  corpus: ContentAddressedCorpus,
  cacheRoot: string,
  input: Required<QueryRequest>,
  byId: ReadonlyMap<string, EffectivePractice>,
  sourceSlotId?: string,
): Promise<readonly QueryPractice[]> {
  const paths = contentKeywordIndexPaths(cacheRoot, corpus);
  try {
    return await withContentArtifactLease(paths.directory, async () => {
      const candidates = await searchOrBuild(corpus, cacheRoot, input, byId, sourceSlotId);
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
      return candidates;
    });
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
  return Object.freeze({
    mode: "keyword",
    results: summarizeQueryPractices(candidates),
    ...(corpus.practices.length === 0 ? { emptyReason: "corpus-empty" } : {}),
  });
}
