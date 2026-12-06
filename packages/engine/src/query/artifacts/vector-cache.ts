import { and, count, eq, inArray } from "drizzle-orm";
import { access, mkdir, rm, stat } from "node:fs/promises";

import { acquireMutationLock } from "../../local-store/storage/mutation-lock";
import { openSqliteConnection } from "../../persistence/database/connection";
import { migrateSqlite } from "../../persistence/database/migrator";
import { semanticVectorCacheDatabaseDefinition } from "../../persistence/definitions";
import { embeddingVectors } from "../../persistence/schemas/semantic-vector-cache";
import { vectorViewFromBlob } from "../semantic/index/database";
import type { EmbeddingProfile } from "../semantic/profile";
import type { EmbeddingInput } from "../semantic/representation";
import { contentArtifactVectorCachePaths } from "./cache";

function vectorBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

function isValidNormalizedVector(vector: Float32Array, dimensions: number): boolean {
  if (vector.length !== dimensions) return false;
  let squaredLength = 0;
  for (let i = 0; i < vector.length; i++) {
    const coordinate = vector[i]!;
    if (!Number.isFinite(coordinate)) return false;
    squaredLength += coordinate * coordinate;
  }
  return Math.abs(Math.sqrt(squaredLength) - 1) < 0.001;
}

function decodeValidatedVector(value: unknown, dimensions: number): Float32Array | undefined {
  let view: Float32Array;
  try {
    view = vectorViewFromBlob(value, dimensions);
  } catch {
    return undefined;
  }
  if (!isValidNormalizedVector(view, dimensions)) return undefined;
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
 * Lock-free readonly lookup of compatible cached vectors by inputDigest.
 * Corrupt entries are treated as cache misses so callers safely re-embed them.
 */
export async function readSharedEmbeddingVectors(
  cacheRoot: string,
  profile: EmbeddingProfile,
  inputs: readonly EmbeddingInput[],
): Promise<ReadonlyMap<string, Float32Array>> {
  const paths = contentArtifactVectorCachePaths(cacheRoot);
  if (inputs.length === 0 || !(await fileExists(paths.database))) return new Map();
  const digests = [...new Set(inputs.map((item) => item.inputDigest))];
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
          inputDigest: embeddingVectors.inputDigest,
          encodingId: embeddingVectors.encodingId,
          dimensions: embeddingVectors.dimensions,
          normalization: embeddingVectors.normalization,
          vector: embeddingVectors.vector,
        })
        .from(embeddingVectors)
        .where(
          and(
            eq(embeddingVectors.profileId, profile.profileId),
            inArray(embeddingVectors.inputDigest, chunk),
          ),
        )
        .all();
      for (const row of rows) {
        if (
          row.encodingId !== profile.encodingId ||
          row.dimensions !== profile.dimensions ||
          row.normalization !== "l2"
        ) {
          continue;
        }
        const vector = decodeValidatedVector(row.vector, profile.dimensions);
        if (vector !== undefined) values.set(row.inputDigest, vector);
      }
    }
    return values;
  } catch {
    return new Map();
  } finally {
    connection?.close();
  }
}

/** Persist newly embedded vectors into the shared cache (best-effort optimization). */
export async function writeSharedEmbeddingVectors(
  cacheRoot: string,
  profile: EmbeddingProfile,
  inputs: readonly EmbeddingInput[],
  vectors: readonly Float32Array[],
): Promise<void> {
  if (inputs.length !== vectors.length || inputs.length === 0) return;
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
          for (let index = 0; index < inputs.length; index++) {
            const input = inputs[index]!;
            const vector = vectors[index]!;
            if (!isValidNormalizedVector(vector, profile.dimensions)) continue;
            const blob = vectorBlob(vector);
            connection.orm
              .insert(embeddingVectors)
              .values({
                profileId: profile.profileId,
                inputDigest: input.inputDigest,
                encodingId: profile.encodingId,
                dimensions: profile.dimensions,
                normalization: "l2",
                vector: blob,
                createdAt: timestamp,
                lastAccessedAt: timestamp,
              })
              .onConflictDoUpdate({
                target: [embeddingVectors.profileId, embeddingVectors.inputDigest],
                set: {
                  encodingId: profile.encodingId,
                  dimensions: profile.dimensions,
                  normalization: "l2",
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
    return { vectorCount: 0, byteSize: 0 };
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
