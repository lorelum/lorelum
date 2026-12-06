import { access, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { acquireMutationLock } from "../../local-store/storage/mutation-lock";
import { openSqliteConnection } from "../../persistence/database/connection";
import {
  projectSemanticIndexDatabaseDefinition,
  semanticProgressIndexDatabaseDefinition,
} from "../../persistence/definitions";
import { validateEmbeddingBatch, type EmbeddingPort } from "../semantic/encoding";
import { SemanticIndexError, SemanticIndexNotReadyError } from "../semantic/errors";
import { parseQueryRequest } from "../request";
import {
  applySemanticIndexChanges,
  initializeSemanticIndex,
  readAllSemanticIndexInputs,
  readSemanticIndexMetadata,
  type SemanticIndexConnection,
} from "../semantic/index/database";
import { metadataFor, stateForMetadata } from "../semantic/index/metadata";
import { openSemanticIndexReaderAt } from "../semantic/index/reader";
import type { EmbeddingProfile, VectorExecution } from "../semantic/profile";
import type { SemanticQueryResult } from "../semantic/query-service";
import { assembleSemanticArtifactResult, searchSemanticArtifact } from "../semantic/read";
import type { EmbeddingInput, PracticeVectorProjection } from "../semantic/representation";
import type { QueryRequest } from "../types";
import {
  contentSemanticArtifactId,
  contentSemanticIndexPaths,
  type ContentAddressedCorpus,
} from "./cache";
import { recordContentArtifactCacheArtifact } from "./cache-catalog";
import { readSharedEmbeddingVectors, writeSharedEmbeddingVectors } from "./vector-cache";

export interface ContentAddressedSemanticProgressStatus {
  readonly state: "missing" | "indexing" | "ready" | "incompatible";
  readonly indexedPracticeCount: number;
  readonly totalPracticeCount: number;
}

export interface ContentAddressedSemanticPartialResult {
  readonly result: SemanticQueryResult;
  readonly indexedPracticeCount: number;
  readonly totalPracticeCount: number;
}

export interface ContentAddressedSemanticArtifactSource {
  readonly sourceSlotId?: string;
  readonly sourceRevision?: number;
}

function targetIdentity(snapshot: ContentAddressedCorpus) {
  return {
    rootBinding: `content-addressed:${snapshot.indexCorpusDigest}`,
    generation: 0,
    effectiveRevision: 0,
    manifestDigest: snapshot.indexCorpusDigest,
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function openProgressConnection(
  path: string,
  snapshot: ContentAddressedCorpus,
  profile: EmbeddingProfile,
  readonly: boolean,
): SemanticIndexConnection {
  const connection = openSqliteConnection(path, semanticProgressIndexDatabaseDefinition.schema, {
    readonly,
    wal: false,
  });
  try {
    const metadata = readSemanticIndexMetadata(connection);
    if (stateForMetadata(metadata, targetIdentity(snapshot), profile) !== "ready") {
      throw new SemanticIndexError("Content-addressed semantic progress belongs to another target");
    }
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

/** Single-query bulk check of which Practices already have all expected views & valid BLOB lengths persisted. */
function readyIds(
  connection: SemanticIndexConnection,
  documents: readonly PracticeVectorProjection[],
  expectedVectorBytes: number,
): Set<string> {
  const rows = readAllSemanticIndexInputs(connection);
  const byPractice = new Map<string, Map<string, (typeof rows)[number]>>();
  for (const row of rows) {
    let map = byPractice.get(row.practiceId);
    if (map === undefined) {
      map = new Map();
      byPractice.set(row.practiceId, map);
    }
    map.set(row.inputKey, row);
  }
  const completed = new Set<string>();
  for (const document of documents) {
    const stored = byPractice.get(document.practiceId);
    if (stored === undefined || stored.size !== document.inputs.length) continue;
    let allMatch = true;
    for (const input of document.inputs) {
      const row = stored.get(input.inputKey);
      if (
        row === undefined ||
        row.channel !== input.channel ||
        row.ordinal !== input.ordinal ||
        row.contentDigest !== document.contentDigest ||
        row.inputDigest !== input.inputDigest ||
        row.vectorBytes !== expectedVectorBytes
      ) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) completed.add(document.practiceId);
  }
  return completed;
}

async function ensureProgress(
  path: string,
  snapshot: ContentAddressedCorpus,
  profile: EmbeddingProfile,
): Promise<SemanticIndexConnection> {
  if (await fileExists(path)) {
    try {
      return openProgressConnection(path, snapshot, profile, false);
    } catch {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }
  const connection = openSqliteConnection(path, semanticProgressIndexDatabaseDefinition.schema, {
    wal: false,
  });
  try {
    initializeSemanticIndex(
      connection,
      metadataFor(targetIdentity(snapshot), profile, 0),
      [],
      [],
      semanticProgressIndexDatabaseDefinition,
    );
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

async function embedMissingInputs(
  embedding: EmbeddingPort,
  profile: EmbeddingProfile,
  inputs: readonly EmbeddingInput[],
): Promise<Map<string, Float32Array>> {
  const uniqueMissing: EmbeddingInput[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    if (!seen.has(input.inputDigest)) {
      seen.add(input.inputDigest);
      uniqueMissing.push(input);
    }
  }
  const result = new Map<string, Float32Array>();
  for (let start = 0; start < uniqueMissing.length; start += embedding.maxBatchSize) {
    const chunk = uniqueMissing.slice(start, start + embedding.maxBatchSize);
    const texts = chunk.map((input) => input.text);
    // eslint-disable-next-line no-await-in-loop -- the model runtime admits one batch at a time.
    const batch = validateEmbeddingBatch(profile, texts, await embedding.embed(texts));
    for (let i = 0; i < chunk.length; i++) {
      result.set(chunk[i]!.inputDigest, batch[i]!);
    }
  }
  return result;
}

async function vectorsForBatch(
  cacheRoot: string,
  embedding: EmbeddingPort,
  profile: EmbeddingProfile,
  batch: readonly PracticeVectorProjection[],
): Promise<readonly (readonly Float32Array[])[]> {
  const flatInputs = batch.flatMap((document) => document.inputs);
  const cached = await readSharedEmbeddingVectors(cacheRoot, profile, flatInputs);
  const missing = flatInputs.filter((input) => !cached.has(input.inputDigest));
  const newlyEmbedded =
    missing.length === 0
      ? new Map<string, Float32Array>()
      : await embedMissingInputs(embedding, profile, missing);
  if (newlyEmbedded.size > 0) {
    const uniqueMissing: EmbeddingInput[] = [];
    const vectors: Float32Array[] = [];
    for (const input of missing) {
      const vec = newlyEmbedded.get(input.inputDigest);
      if (vec !== undefined) {
        uniqueMissing.push(input);
        vectors.push(vec);
        newlyEmbedded.delete(input.inputDigest);
        // Also populate lookup map below via `cached`-like combined lookup:
      }
    }
    await writeSharedEmbeddingVectors(cacheRoot, profile, uniqueMissing, vectors);
    for (let i = 0; i < uniqueMissing.length; i++) {
      newlyEmbedded.set(uniqueMissing[i]!.inputDigest, vectors[i]!);
    }
  }
  return batch.map((document) =>
    document.inputs.map((input) => {
      const vector = cached.get(input.inputDigest) ?? newlyEmbedded.get(input.inputDigest);
      if (vector === undefined) {
        throw new SemanticIndexError("Content-addressed semantic batch vector is missing");
      }
      return vector;
    }),
  );
}

/**
 * Incrementally builds and publishes vector rows for one content-addressed target.
 * Projections are computed lazily only when building or inspecting partial progress;
 * warm ready status checks perform a single readonly metadata read.
 */
export class ContentAddressedSemanticProgressService {
  private readonly profile: EmbeddingProfile;
  private cachedDocuments: readonly PracticeVectorProjection[] | undefined;

  constructor(
    private readonly snapshot: ContentAddressedCorpus,
    private readonly cacheRoot: string,
    private readonly execution: VectorExecution,
    private readonly documentEmbedding: EmbeddingPort,
    private readonly shouldContinue?: () => boolean,
    private readonly onProgress?: (status: ContentAddressedSemanticProgressStatus) => Promise<void>,
    private readonly queryEmbedding: EmbeddingPort = documentEmbedding,
    private readonly artifactSource: ContentAddressedSemanticArtifactSource = {},
  ) {
    this.profile = execution.profile;
  }

  private get documents(): readonly PracticeVectorProjection[] {
    if (this.cachedDocuments === undefined) {
      this.cachedDocuments = this.snapshot.practices.map((practice) =>
        this.execution.method.projectDocument(practice),
      );
    }
    return this.cachedDocuments;
  }

  private get paths() {
    return contentSemanticIndexPaths(this.cacheRoot, this.snapshot, this.profile.profileId);
  }

  private get progressPath(): string {
    return join(this.paths.directory, "progress.sqlite");
  }

  /** Lock-free readonly status check (O(1) on ready artifacts, zero eager projection). */
  async status(): Promise<ContentAddressedSemanticProgressStatus> {
    const totalPracticeCount = this.snapshot.practices.length;
    if (await fileExists(this.paths.active)) {
      let connection: SemanticIndexConnection | undefined;
      try {
        connection = openSqliteConnection(
          this.paths.active,
          projectSemanticIndexDatabaseDefinition.schema,
          { readonly: true },
        );
        const metadata = readSemanticIndexMetadata(connection);
        if (
          stateForMetadata(metadata, targetIdentity(this.snapshot), this.profile) === "ready" &&
          metadata.vectorCount === totalPracticeCount
        ) {
          return {
            state: "ready",
            indexedPracticeCount: metadata.vectorCount,
            totalPracticeCount,
          };
        }
        return { state: "incompatible", indexedPracticeCount: 0, totalPracticeCount };
      } catch {
        return { state: "incompatible", indexedPracticeCount: 0, totalPracticeCount };
      } finally {
        connection?.close();
      }
    }
    if (!(await fileExists(this.progressPath))) {
      return { state: "missing", indexedPracticeCount: 0, totalPracticeCount };
    }
    let connection: SemanticIndexConnection | undefined;
    try {
      connection = openProgressConnection(this.progressPath, this.snapshot, this.profile, true);
      const indexedPracticeCount = readyIds(
        connection,
        this.documents,
        this.profile.dimensions * 4,
      ).size;
      return { state: "indexing", indexedPracticeCount, totalPracticeCount };
    } catch {
      return { state: "incompatible", indexedPracticeCount: 0, totalPracticeCount };
    } finally {
      connection?.close();
    }
  }

  async build(
    options: { readonly force?: boolean } = {},
  ): Promise<ContentAddressedSemanticProgressStatus> {
    const totalPracticeCount = this.snapshot.practices.length;
    await mkdir(this.paths.writer, { recursive: true });
    const lock = await acquireMutationLock(this.paths.writer);
    try {
      const current = await this.status();
      if (current.state === "ready" && options.force !== true) return current;
      if (options.force === true) {
        await rm(this.progressPath, { force: true }).catch(() => undefined);
      }

      const connection = await ensureProgress(this.progressPath, this.snapshot, this.profile);
      let indexedPracticeCount = 0;
      try {
        const docs = this.documents;
        const completed = readyIds(connection, docs, this.profile.dimensions * 4);
        indexedPracticeCount = completed.size;
        const missing = docs.filter((doc) => !completed.has(doc.practiceId));
        const targetMeta = metadataFor(targetIdentity(this.snapshot), this.profile, 0);

        for (let start = 0; start < missing.length; start += this.documentEmbedding.maxBatchSize) {
          if (this.shouldContinue !== undefined && !this.shouldContinue()) {
            return { state: "indexing", indexedPracticeCount, totalPracticeCount };
          }
          const batch = missing.slice(start, start + this.documentEmbedding.maxBatchSize);
          // eslint-disable-next-line no-await-in-loop -- each completed batch becomes queryable before the next starts.
          const vectors = await vectorsForBatch(
            this.cacheRoot,
            this.documentEmbedding,
            this.profile,
            batch,
          );
          const written = applySemanticIndexChanges(
            connection,
            targetMeta,
            batch.map((doc) => doc.practiceId),
            batch,
            vectors,
          );
          indexedPracticeCount = written.vectorCount;
          // eslint-disable-next-line no-await-in-loop -- progress callback observes each batch.
          await this.onProgress?.({
            state: "indexing",
            indexedPracticeCount,
            totalPracticeCount,
          });
        }

        if (indexedPracticeCount !== totalPracticeCount) {
          throw new SemanticIndexError(
            "Project semantic progress did not cover the current snapshot",
          );
        }
      } finally {
        connection.close();
      }

      if (this.shouldContinue !== undefined && !this.shouldContinue()) {
        return { state: "indexing", indexedPracticeCount, totalPracticeCount };
      }
      await rename(this.progressPath, this.paths.active);
      await recordContentArtifactCacheArtifact(this.cacheRoot, {
        artifactId: contentSemanticArtifactId(this.snapshot, this.profile.profileId),
        kind: "semantic",
        profileId: this.profile.profileId,
        corpusDigest: this.snapshot.indexCorpusDigest,
        ...(this.artifactSource.sourceSlotId === undefined
          ? {}
          : { sourceSlotId: this.artifactSource.sourceSlotId }),
        ...(this.artifactSource.sourceRevision === undefined
          ? {}
          : { sourceRevision: this.artifactSource.sourceRevision }),
        documentCount: totalPracticeCount,
        state: "ready",
        filePath: this.paths.active,
        verified: true,
      });
      return { state: "ready", indexedPracticeCount: totalPracticeCount, totalPracticeCount };
    } finally {
      await lock.release();
    }
  }

  async queryPartial(
    request: QueryRequest,
  ): Promise<ContentAddressedSemanticPartialResult | undefined> {
    const parsed = parseQueryRequest(request);
    if (await fileExists(this.paths.active)) return undefined;
    if (!(await fileExists(this.progressPath))) return undefined;

    let completed: Set<string>;
    let progressConn: SemanticIndexConnection | undefined;
    try {
      progressConn = openProgressConnection(this.progressPath, this.snapshot, this.profile, true);
      completed = readyIds(progressConn, this.documents, this.profile.dimensions * 4);
    } catch {
      return undefined;
    } finally {
      progressConn?.close();
    }
    if (completed.size === 0) return undefined;

    const excluded = new Set<string>();
    for (const doc of this.documents) {
      if (!completed.has(doc.practiceId)) excluded.add(doc.practiceId);
    }

    const progressPaths = { ...this.paths, active: this.progressPath };
    let reader: Awaited<ReturnType<typeof openSemanticIndexReaderAt>> | undefined;
    try {
      reader = await openSemanticIndexReaderAt(
        progressPaths,
        this.profile,
        semanticProgressIndexDatabaseDefinition,
      );
      const candidates = await searchSemanticArtifact({
        reader,
        execution: this.execution,
        embedding: this.queryEmbedding,
        text: parsed.text,
        excludedPracticeIds: excluded,
      });
      return {
        result: assembleSemanticArtifactResult({
          profile: this.profile,
          coverage: "partial",
          practices: this.snapshot.practices,
          candidates: candidates.slice(0, parsed.limit),
        }),
        indexedPracticeCount: completed.size,
        totalPracticeCount: this.snapshot.practices.length,
      };
    } catch (error) {
      if (error instanceof SemanticIndexNotReadyError) return undefined;
      throw error;
    } finally {
      reader?.close();
    }
  }
}
