import { blob, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * User-level reusable document embeddings keyed purely by vector space and text hash.
 * Independent of semantic index Profile, retrieval method, document projection version,
 * and input ordinal; never stores source paths or canonical Practice content.
 */
export const embeddingVectors = sqliteTable(
  "embedding_vectors",
  {
    encodingId: text("encoding_id").notNull(),
    dimensions: integer("dimensions").notNull(),
    normalization: text("normalization").notNull(),
    textDigest: text("text_digest").notNull(),
    vector: blob("vector", { mode: "buffer" }).notNull(),
    createdAt: text("created_at").notNull(),
    lastAccessedAt: text("last_accessed_at").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.encodingId, table.dimensions, table.normalization, table.textDigest],
    }),
    index("embedding_vectors_by_access").on(table.lastAccessedAt),
  ],
);
