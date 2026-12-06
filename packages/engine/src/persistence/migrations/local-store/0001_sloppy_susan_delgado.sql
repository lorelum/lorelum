DROP TABLE `effective_revision_outbox`;--> statement-breakpoint
ALTER TABLE `active_packs` ADD `description` text;--> statement-breakpoint
ALTER TABLE `active_packs` ADD `applies_to_json` text;--> statement-breakpoint
ALTER TABLE `active_packs` ADD `update_source_json` text;