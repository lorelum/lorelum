import { randomUUID } from "node:crypto";
import { access, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { acquireMutationLock } from "../../local-store/storage/mutation-lock";
import { openSqliteConnection, type SqliteConnection } from "../../persistence/database/connection";
import { migrateSqlite } from "../../persistence/database/migrator";
import {
  keywordIndexDatabaseDefinition,
  type SqliteDatabaseDefinition,
} from "../../persistence/definitions";
import { keywordIndexMetadata } from "../../persistence/schemas/keyword-index";
import { KeywordIndexError } from "../errors";
import {
  deleteKeywordDocuments,
  insertKeywordDocuments,
  KEYWORD_INDEX_VERSION,
  openKeywordIndex,
  toKeywordIndexError,
  type KeywordIndex,
} from "./keyword-index";
import type { KeywordDocument } from "./projection";

export interface KeywordIndexCheckpoint {
  readonly rootBinding: string;
  readonly effectiveRevision: number;
}

export interface PersistentKeywordIndex extends KeywordIndex {
  readonly checkpoint: KeywordIndexCheckpoint;
  applyChanges(
    nextCheckpoint: KeywordIndexCheckpoint,
    removedPracticeIds: readonly string[],
    documents: readonly KeywordDocument[],
  ): void;
}

const INDEX_FILE_NAME = "active.sqlite";
const INDEX_WRITER_DIRECTORY = "writer";

type KeywordIndexConnection = SqliteConnection<typeof keywordIndexDatabaseDefinition.schema>;
type KeywordIndexDatabaseDefinition = SqliteDatabaseDefinition<
  typeof keywordIndexDatabaseDefinition.schema
>;

export interface PersistentKeywordIndexPaths {
  readonly directory: string;
  readonly active: string;
  readonly writer: string;
}

export function persistentKeywordIndexPaths(rootPath: string): PersistentKeywordIndexPaths {
  const directory = join(rootPath, "indexes", "keyword", `v${KEYWORD_INDEX_VERSION}`);
  return {
    directory,
    active: join(directory, INDEX_FILE_NAME),
    writer: join(directory, INDEX_WRITER_DIRECTORY),
  };
}

export async function withPersistentKeywordIndexWriter<T>(
  rootPath: string,
  work: () => Promise<T>,
): Promise<T> {
  return withPersistentKeywordIndexWriterAt(persistentKeywordIndexPaths(rootPath), work);
}

export async function withPersistentKeywordIndexWriterAt<T>(
  paths: PersistentKeywordIndexPaths,
  work: () => Promise<T>,
): Promise<T> {
  await mkdir(paths.writer, { recursive: true });
  const lock = await acquireMutationLock(paths.writer);
  try {
    return await work();
  } finally {
    await lock.release();
  }
}

function readCheckpoint(connection: KeywordIndexConnection): KeywordIndexCheckpoint {
  const row = connection.orm
    .select({
      rootBinding: keywordIndexMetadata.rootBinding,
      effectiveRevision: keywordIndexMetadata.effectiveRevision,
    })
    .from(keywordIndexMetadata)
    .where(eq(keywordIndexMetadata.singleton, 1))
    .get();
  if (
    row === undefined ||
    typeof row.rootBinding !== "string" ||
    !Number.isSafeInteger(row.effectiveRevision) ||
    row.effectiveRevision < 0
  ) {
    throw new KeywordIndexError("Keyword index metadata is invalid");
  }
  return { rootBinding: row.rootBinding, effectiveRevision: row.effectiveRevision };
}

function writeCheckpoint(
  connection: KeywordIndexConnection,
  checkpoint: KeywordIndexCheckpoint,
): void {
  connection.orm
    .update(keywordIndexMetadata)
    .set({
      rootBinding: checkpoint.rootBinding,
      effectiveRevision: checkpoint.effectiveRevision,
    })
    .where(eq(keywordIndexMetadata.singleton, 1))
    .run();
}

function wrap(
  connection: KeywordIndexConnection,
  initial: KeywordIndexCheckpoint,
): PersistentKeywordIndex {
  let checkpoint = initial;
  const keywordIndex = openKeywordIndex(connection.client);
  return {
    get checkpoint() {
      return checkpoint;
    },
    search(text, limit) {
      return keywordIndex.search(text, limit);
    },
    applyChanges(nextCheckpoint, removedPracticeIds, documents) {
      if (nextCheckpoint.rootBinding !== checkpoint.rootBinding) {
        throw new KeywordIndexError("Keyword index root binding changed");
      }
      if (nextCheckpoint.effectiveRevision < checkpoint.effectiveRevision) {
        throw new KeywordIndexError("Keyword index revision moved backwards");
      }
      try {
        connection.orm.transaction(() => {
          deleteKeywordDocuments(connection.client, [...new Set(removedPracticeIds)]);
          insertKeywordDocuments(connection.client, documents);
          writeCheckpoint(connection, nextCheckpoint);
        });
        checkpoint = nextCheckpoint;
      } catch (error) {
        if (error instanceof KeywordIndexError) throw error;
        throw new KeywordIndexError("Cannot update SQLite keyword index", { cause: error });
      }
    },
    close() {
      keywordIndex.close();
    },
  };
}

/**
 * Lock-free readonly fast path for warm keyword queries:
 * opens `{ readonly: true }`, skips `migrateSqlite` and `PRAGMA journal_mode = WAL`.
 */
export async function openPersistentKeywordIndexReadonlyAt(
  paths: PersistentKeywordIndexPaths,
  definition: KeywordIndexDatabaseDefinition = keywordIndexDatabaseDefinition,
): Promise<PersistentKeywordIndex | undefined> {
  try {
    await access(paths.active);
  } catch {
    return undefined;
  }
  let connection: KeywordIndexConnection | undefined;
  try {
    connection = openSqliteConnection(paths.active, definition.schema, { readonly: true });
    return wrap(connection, readCheckpoint(connection));
  } catch (error) {
    connection?.close();
    throw toKeywordIndexError("Cannot open persistent SQLite keyword index", error);
  }
}

export function openPersistentKeywordIndexReadonly(
  rootPath: string,
): Promise<PersistentKeywordIndex | undefined> {
  return openPersistentKeywordIndexReadonlyAt(persistentKeywordIndexPaths(rootPath));
}

/** Open an existing writable persistent index (for incremental delta updates under writer lock). */
export async function openPersistentKeywordIndex(
  rootPath: string,
): Promise<PersistentKeywordIndex | undefined> {
  return openPersistentKeywordIndexAt(persistentKeywordIndexPaths(rootPath));
}

export async function openPersistentKeywordIndexAt(
  paths: PersistentKeywordIndexPaths,
  definition: KeywordIndexDatabaseDefinition = keywordIndexDatabaseDefinition,
): Promise<PersistentKeywordIndex | undefined> {
  try {
    await access(paths.active);
  } catch {
    return undefined;
  }
  let connection: KeywordIndexConnection | undefined;
  try {
    connection = openSqliteConnection(paths.active, definition.schema);
    migrateSqlite(connection, definition);
    return wrap(connection, readCheckpoint(connection));
  } catch (error) {
    connection?.close();
    throw toKeywordIndexError("Cannot open persistent SQLite keyword index", error);
  }
}

export function createPersistentKeywordIndex(
  rootPath: string,
  checkpoint: KeywordIndexCheckpoint,
  documents: readonly KeywordDocument[],
): Promise<PersistentKeywordIndex> {
  return createPersistentKeywordIndexAt(
    persistentKeywordIndexPaths(rootPath),
    checkpoint,
    documents,
  );
}

/** Build a complete keyword SQLite file in a temporary path and publish via atomic rename. */
export async function createPersistentKeywordIndexAt(
  paths: PersistentKeywordIndexPaths,
  checkpoint: KeywordIndexCheckpoint,
  documents: readonly KeywordDocument[],
  definition: KeywordIndexDatabaseDefinition = keywordIndexDatabaseDefinition,
): Promise<PersistentKeywordIndex> {
  const { directory, active } = paths;
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `build-${randomUUID()}.sqlite`);
  let connection: KeywordIndexConnection | undefined;
  try {
    const stagingConnection = openSqliteConnection(temporary, definition.schema, { wal: false });
    connection = stagingConnection;
    migrateSqlite(stagingConnection, definition);
    stagingConnection.orm.transaction(() => {
      insertKeywordDocuments(stagingConnection.client, documents);
      stagingConnection.orm
        .insert(keywordIndexMetadata)
        .values({
          singleton: 1,
          rootBinding: checkpoint.rootBinding,
          effectiveRevision: checkpoint.effectiveRevision,
        })
        .run();
    });
    stagingConnection.close();
    connection = undefined;
    await rename(temporary, active);
    const opened = await openPersistentKeywordIndexAt(paths, definition);
    if (opened === undefined) {
      throw new KeywordIndexError("Published keyword index is unavailable");
    }
    return opened;
  } catch (error) {
    connection?.close();
    await rm(temporary, { force: true }).catch(() => undefined);
    throw toKeywordIndexError("Cannot build persistent SQLite keyword index", error);
  }
}
