import { and, count, desc, eq, inArray } from "drizzle-orm";
import { access, mkdir, stat } from "node:fs/promises";
import { relative } from "node:path";

import { acquireMutationLock } from "../../local-store/storage/mutation-lock";
import { openSqliteConnection } from "../../persistence/database/connection";
import { migrateSqlite } from "../../persistence/database/migrator";
import { projectCacheDatabaseDefinition } from "../../persistence/definitions";
import {
  contentArtifactIndexes,
  contentArtifacts,
  contentArtifactSources,
} from "../../persistence/schemas/project-cache";
import { contentArtifactCachePaths } from "./cache";

const DIGEST = /^[a-f0-9]{64}$/;

export type ContentArtifactCacheArtifactKind = "keyword" | "semantic";
export type ContentArtifactCacheArtifactState = "ready" | "progress";

export interface ContentArtifactCacheArtifactRecord {
  readonly artifactId: string;
  readonly kind: ContentArtifactCacheArtifactKind;
  readonly profileId?: string;
  readonly corpusDigest: string;
  readonly sourceSlotId?: string;
  readonly sourceRevision?: number;
  readonly documentCount: number;
  readonly state: ContentArtifactCacheArtifactState;
  readonly filePath: string;
  readonly verified: boolean;
}

export interface ContentArtifactCacheCatalogStatus {
  readonly artifactCount: number;
  readonly keywordArtifactCount: number;
  readonly semanticArtifactCount: number;
}

export interface ContentArtifactCachePredecessor {
  readonly artifactId: string;
  readonly corpusDigest: string;
  readonly documentCount: number;
  readonly sourceRevision?: number;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function withCatalogWriter<T>(cacheRoot: string, work: () => Promise<T>): Promise<T> {
  const paths = contentArtifactCachePaths(cacheRoot);
  await mkdir(paths.catalogWriter, { recursive: true });
  const lock = await acquireMutationLock(paths.catalogWriter);
  try {
    return await work();
  } finally {
    await lock.release();
  }
}

function safeRelativeArtifactPath(cacheRoot: string, filePath: string): string | undefined {
  const prefix = contentArtifactCachePaths(cacheRoot).artifacts;
  const path = relative(prefix, filePath).replaceAll("\\", "/");
  if (
    !/^(keyword|semantic)\/[a-f0-9]{64}\/(active|progress)\.sqlite$/.test(path) ||
    path.startsWith("../")
  ) {
    return undefined;
  }
  return path;
}

/** Best-effort catalog write on artifact publication. Never fails an active query. */
export async function recordContentArtifactCacheArtifact(
  cacheRoot: string,
  record: ContentArtifactCacheArtifactRecord,
): Promise<void> {
  const relativePath = safeRelativeArtifactPath(cacheRoot, record.filePath);
  if (relativePath === undefined) return;
  const info = await stat(record.filePath).catch(() => undefined);
  if (info === undefined) return;

  try {
    await withCatalogWriter(cacheRoot, async () => {
      const paths = contentArtifactCachePaths(cacheRoot);
      await mkdir(paths.directory, { recursive: true });
      const connection = openSqliteConnection(paths.catalog, projectCacheDatabaseDefinition.schema);
      try {
        migrateSqlite(connection, projectCacheDatabaseDefinition);
        const timestamp = new Date().toISOString();
        connection.orm.transaction(() => {
          connection.orm
            .insert(contentArtifacts)
            .values({
              artifactId: record.artifactId,
              kind: record.kind,
              ...(record.profileId === undefined ? {} : { profileId: record.profileId }),
              corpusDigest: record.corpusDigest,
              documentCount: record.documentCount,
              createdAt: timestamp,
              lastAccessedAt: timestamp,
            })
            .onConflictDoUpdate({
              target: contentArtifacts.artifactId,
              set: {
                kind: record.kind,
                profileId: record.profileId ?? null,
                corpusDigest: record.corpusDigest,
                documentCount: record.documentCount,
                lastAccessedAt: timestamp,
              },
            })
            .run();
          if (record.sourceSlotId !== undefined) {
            connection.orm
              .insert(contentArtifactSources)
              .values({
                artifactId: record.artifactId,
                sourceSlotId: record.sourceSlotId,
                ...(record.sourceRevision === undefined
                  ? {}
                  : { sourceRevision: record.sourceRevision }),
                lastAccessedAt: timestamp,
              })
              .onConflictDoUpdate({
                target: [contentArtifactSources.artifactId, contentArtifactSources.sourceSlotId],
                set: {
                  sourceRevision: record.sourceRevision ?? null,
                  lastAccessedAt: timestamp,
                },
              })
              .run();
          }
          connection.orm
            .insert(contentArtifactIndexes)
            .values({
              artifactId: record.artifactId,
              state: record.state,
              relativePath,
              byteSize: info.size,
              publishedAt: timestamp,
              ...(record.verified ? { verifiedAt: timestamp } : {}),
            })
            .onConflictDoUpdate({
              target: [contentArtifactIndexes.artifactId, contentArtifactIndexes.state],
              set: {
                relativePath,
                byteSize: info.size,
                publishedAt: timestamp,
                verifiedAt: record.verified ? timestamp : null,
              },
            })
            .run();
        });
      } finally {
        connection.close();
      }
    });
  } catch {
    // Advisory catalog bookkeeping never blocks query execution.
  }
}

export async function removeContentArtifactCacheArtifactRecords(
  cacheRoot: string,
  artifactIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(artifactIds.filter((id) => DIGEST.test(id)))];
  if (ids.length === 0) return;
  const paths = contentArtifactCachePaths(cacheRoot);
  if (!(await fileExists(paths.catalog))) return;
  try {
    await withCatalogWriter(cacheRoot, async () => {
      const connection = openSqliteConnection(paths.catalog, projectCacheDatabaseDefinition.schema);
      try {
        migrateSqlite(connection, projectCacheDatabaseDefinition);
        connection.orm
          .delete(contentArtifacts)
          .where(inArray(contentArtifacts.artifactId, ids))
          .run();
      } finally {
        connection.close();
      }
    });
  } catch {
    // Advisory metadata; safe to ignore cleanup races.
  }
}

export async function contentArtifactCacheCatalogStatus(
  cacheRoot: string,
): Promise<ContentArtifactCacheCatalogStatus> {
  const paths = contentArtifactCachePaths(cacheRoot);
  if (!(await fileExists(paths.catalog))) {
    return { artifactCount: 0, keywordArtifactCount: 0, semanticArtifactCount: 0 };
  }
  let connection:
    | ReturnType<typeof openSqliteConnection<typeof projectCacheDatabaseDefinition.schema>>
    | undefined;
  try {
    connection = openSqliteConnection(paths.catalog, projectCacheDatabaseDefinition.schema, {
      readonly: true,
    });
    const rows = connection.orm
      .select({ kind: contentArtifacts.kind, total: count() })
      .from(contentArtifacts)
      .groupBy(contentArtifacts.kind)
      .all();
    let keywordArtifactCount = 0;
    let semanticArtifactCount = 0;
    let artifactCount = 0;
    for (const row of rows) {
      artifactCount += row.total;
      if (row.kind === "keyword") keywordArtifactCount = row.total;
      else if (row.kind === "semantic") semanticArtifactCount = row.total;
    }
    return { artifactCount, keywordArtifactCount, semanticArtifactCount };
  } catch {
    return { artifactCount: 0, keywordArtifactCount: 0, semanticArtifactCount: 0 };
  } finally {
    connection?.close();
  }
}

export async function recentContentArtifactPredecessors(
  cacheRoot: string,
  input: {
    readonly kind: ContentArtifactCacheArtifactKind;
    readonly sourceSlotId: string;
    readonly limit: number;
  },
): Promise<readonly ContentArtifactCachePredecessor[]> {
  if (!DIGEST.test(input.sourceSlotId) || !Number.isSafeInteger(input.limit) || input.limit < 1) {
    return [];
  }
  const paths = contentArtifactCachePaths(cacheRoot);
  if (!(await fileExists(paths.catalog))) return [];
  let connection:
    | ReturnType<typeof openSqliteConnection<typeof projectCacheDatabaseDefinition.schema>>
    | undefined;
  try {
    connection = openSqliteConnection(paths.catalog, projectCacheDatabaseDefinition.schema, {
      readonly: true,
    });
    const rows = connection.orm
      .select({
        artifactId: contentArtifacts.artifactId,
        corpusDigest: contentArtifacts.corpusDigest,
        documentCount: contentArtifacts.documentCount,
        sourceRevision: contentArtifactSources.sourceRevision,
      })
      .from(contentArtifactSources)
      .innerJoin(
        contentArtifacts,
        eq(contentArtifactSources.artifactId, contentArtifacts.artifactId),
      )
      .where(
        and(
          eq(contentArtifacts.kind, input.kind),
          eq(contentArtifactSources.sourceSlotId, input.sourceSlotId),
        ),
      )
      .orderBy(desc(contentArtifactSources.lastAccessedAt))
      .limit(input.limit)
      .all();
    return rows.map((row) => ({
      artifactId: row.artifactId,
      corpusDigest: row.corpusDigest,
      documentCount: row.documentCount,
      ...(row.sourceRevision === null ? {} : { sourceRevision: row.sourceRevision }),
    }));
  } catch {
    return [];
  } finally {
    connection?.close();
  }
}
