# Tasks: queue-concurrent-embeddings

- [x] Inspect `local-model-runtime` spec, `service.ts`, `pipe-embedding-client.ts`, `native/embed/cli/main.cpp`, and PR #335/#337 cold-start timings
- [x] Sync delta spec into `openspec/specs/local-model-runtime/spec.md` and update `docs/api/embedding.md`
- [x] Implement bounded priority queue (`query` > `document`), wait deadline/abort cleanup, and lifecycle draining in `packages/backend/src/modules/embedding/service.ts`
- [x] Forward `request.signal` in `packages/backend/src/modules/embedding/controller.ts`, `packages/backend/src/modules/query/controller.ts`, `packages/backend/src/modules/index/embedding-adapter.ts`, and `packages/backend/src/modules/query/content-addressed-semantic-runtime.ts`
- [x] Update unit tests in `packages/backend/src/modules/embedding/service.test.ts`, `controller.test.ts`, `packages/backend/src/modules/query/controller.test.ts`, plus deterministic integration check in `packages/backend/integration/embedding.integration.ts`
- [x] Run unit tests, typecheck, lint, format check, and real native concurrency verification
- [x] Run independent Codex (`gpt-6.3-astra`) review and address all 3 valid findings
