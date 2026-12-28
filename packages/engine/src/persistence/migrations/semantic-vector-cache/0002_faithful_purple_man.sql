-- Legacy rows only stored projection-scoped input_digest without raw text, so they
-- cannot be mapped to text_digest. Rebuild a clean table keyed by vector space + text_digest.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_embedding_vectors` (
	`encoding_id` text NOT NULL,
	`dimensions` integer NOT NULL,
	`normalization` text NOT NULL,
	`text_digest` text NOT NULL,
	`vector` blob NOT NULL,
	`created_at` text NOT NULL,
	`last_accessed_at` text NOT NULL,
	PRIMARY KEY(`encoding_id`, `dimensions`, `normalization`, `text_digest`)
);
--> statement-breakpoint
DROP TABLE `embedding_vectors`;--> statement-breakpoint
ALTER TABLE `__new_embedding_vectors` RENAME TO `embedding_vectors`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `embedding_vectors_by_access` ON `embedding_vectors` (`last_accessed_at`);
