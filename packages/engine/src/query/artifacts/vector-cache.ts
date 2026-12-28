import { and, count, eq, inArray } from "drizzle-orm";
import { access, mkdir, rm, stat } from "node:fs/promises";

import { acquireMutationLock } from "../../local-store/storage/mutation-lock";
import { openSqliteConnection } from "../../persistence/database/connection";
import { migrateSqlite } from "../../persistence/database/migrator";
import { semanticVectorCacheDatabaseDefinition } from "../../persistence/definitions";
import { embeddingVectors } from "../../persistence/schemas/semantic-vector-cache";
import type { VectorEncodingIdentity } from "../semantic/encoding";
import { decodeVectorView, encodeVectorBlob, isNormalizedFloat32Vector } from "../semantic/vector";
import { contentArtifactVectorCachePaths } from "./cache";

function decodeValidatedVector(value: unknown, dimensions: number): Float32Array | undefined {
  let view: Float32Array;
  try {
    view = decodeVectorView(value, dimensions);
  } catch {
    return undefined;
  }
  if (!isNormalizedFloat32Vector(view, dimensions)) return undefined;
  // Copy into a standalone Float32Array so the caller does not retain SQLite's backing buffer.
  return new Float32Array(view);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function withWriter<T>(cacheRoot: string, work: () => Promise<T>): Promise<T> {
  const paths = contentArtifactVectorCachePaths(cacheRoot);
  await mkdir(paths.writer, { recursive: true });
  const lock = await acquireMutationLock(paths.writer);
  try {
    return await work();
  } finally {
    await lock.release();
  }
}

/**
 * Lock-free readonly lookup of compatible cached document vectors by textDigest.
 * Pure memoization over (encodingId, dimensions, normalization, textDigest):
 * independent of semantic index Profile, retrieval method, or chunk ordinal.
 * Corrupt entries are treated as cache misses so callers safely re-embed them.
 */
export async function readSharedEmbeddingVectors(
  cacheRoot: string,
  encoding: VectorEncodingIdentity,
  textDigests: readonly string[],
): Promise<ReadonlyMap<string, Float32Array>> {
  const paths = contentArtifactVectorCachePaths(cacheRoot);
  if (textDigests.length === 0 || !(await fileExists(paths.database))) return new Map();
  const digests = [...new Set(textDigests)];
  if (digests.length === 0) return new Map();

  let connection:
    | ReturnType<typeof openSqliteConnection<typeof semanticVectorCacheDatabaseDefinition.schema>>
    | undefined;
  try {
    connection = openSqliteConnection(
      paths.database,
      semanticVectorCacheDatabaseDefinition.schema,
      { readonly: true },
    );
    const values = new Map<string, Float32Array>();
    // Chunk IN clauses so large batches stay well below SQLite's variable limit.
    for (let start = 0; start < digests.length; start += 500) {
      const chunk = digests.slice(start, start + 500);
      const rows = connection.orm
        .select({
          textDigest: embeddingVectors.textDigest,
          vector: embeddingVectors.vector,
        })
        .from(embeddingVectors)
        .where(
          and(
            eq(embeddingVectors.encodingId, encoding.encodingId),
            eq(embeddingVectors.dimensions, encoding.dimensions),
            eq(embeddingVectors.normalization, encoding.normalization),
            inArray(embeddingVectors.textDigest, chunk),
          ),
        )
        .all();
      for (const row of rows) {
        const vector = decodeValidatedVector(row.vector, encoding.dimensions);
        if (vector !== undefined) values.set(row.textDigest, vector);
      }
    }
    return values;
  } catch {
    return new Map();
  } finally {
    connection?.close();
  }
}

/** Persist newly embedded document vectors keyed by (encoding, textDigest) (best-effort optimization). */
export async function writeSharedEmbeddingVectors(
  cacheRoot: string,
  encoding: VectorEncodingIdentity,
  entries: ReadonlyMap<string, Float32Array>,
): Promise<void> {
  if (entries.size === 0) return;
  const paths = contentArtifactVectorCachePaths(cacheRoot);
  try {
    await withWriter(cacheRoot, async () => {
      await mkdir(paths.directory, { recursive: true });
      const connection = openSqliteConnection(
        paths.database,
        semanticVectorCacheDatabaseDefinition.schema,
      );
      try {
        migrateSqlite(connection, semanticVectorCacheDatabaseDefinition);
        const timestamp = new Date().toISOString();
        connection.orm.transaction(() => {
          for (const [textDigest, vector] of entries) {
            if (!isNormalizedFloat32Vector(vector, encoding.dimensions)) continue;
            const blob = encodeVectorBlob(vector);
            connection.orm
              .insert(embeddingVectors)
              .values({
                encodingId: encoding.encodingId,
                dimensions: encoding.dimensions,
                normalization: encoding.normalization,
                textDigest,
                vector: blob,
                createdAt: timestamp,
                lastAccessedAt: timestamp,
              })
              .onConflictDoUpdate({
                target: [
                  embeddingVectors.encodingId,
                  embeddingVectors.dimensions,
                  embeddingVectors.normalization,
                  embeddingVectors.textDigest,
                ],
                set: {
                  vector: blob,
                  lastAccessedAt: timestamp,
                },
              })
              .run();
          }
        });
      } finally {
        connection.close();
      }
    });
  } catch {
    // Non-canonical optimization; never fail the active target build.
  }
}

export interface SharedVectorCacheStatus {
  readonly vectorCount: number;
  readonly byteSize: number;
}

/** O(1) COUNT(*) status check (never loads vector BLOBs into memory). */
export async function sharedVectorCacheStatus(cacheRoot: string): Promise<SharedVectorCacheStatus> {
  const paths = contentArtifactVectorCachePaths(cacheRoot);
  const info = await stat(paths.database).catch(() => undefined);
  if (info === undefined) return { vectorCount: 0, byteSize: 0 };
  let connection:
    | ReturnType<typeof openSqliteConnection<typeof semanticVectorCacheDatabaseDefinition.schema>>
    | undefined;
  try {
    connection = openSqliteConnection(
      paths.database,
      semanticVectorCacheDatabaseDefinition.schema,
      { readonly: true },
    );
    const row = connection.orm.select({ total: count() }).from(embeddingVectors).get();
    return { vectorCount: row?.total ?? 0, byteSize: info.size };
  } catch {
    return { vectorCount: 0, byteSize: info.size };
  } finally {
    connection?.close();
  }
}

export async function pruneSharedVectorCache(cacheRoot: string): Promise<number> {
  const paths = contentArtifactVectorCachePaths(cacheRoot);
  const info = await stat(paths.database).catch(() => undefined);
  if (info === undefined) return 0;
  return withWriter(cacheRoot, async () => {
    await Promise.all([
      rm(paths.database, { force: true }),
      rm(`${paths.database}-wal`, { force: true }),
      rm(`${paths.database}-shm`, { force: true }),
    ]);
    return info.size;
  });
}
