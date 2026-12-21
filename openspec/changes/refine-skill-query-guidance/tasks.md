# Tasks: refine-skill-query-guidance

- [x] Update `scripts/skill-guidance/content/skill.md.tmpl` with concise, cross-domain per-boundary splitting, post-code-read follow-up, and restraint rules (without sequential workaround)
- [x] Sync `openspec/specs/agent-integration/spec.md`, `docs/development/skill-guidance-fixtures.md`, and `scripts/skill-guidance/render.test.ts`
- [x] Run `bun run skills:generate`, `bun run skills:check`, and `scripts/skill-guidance` tests
- [x] Build latest local compiled `lore` CLI (`bun run build:cli`, post-#365) and run real decoupled evaluations on `agy`, `omp`, and `codex`
- [x] Record complete 3-host verification results in `verification.md`
- [x] Run independent Codex (`gpt-6.3-astra`) review, address all 3 findings, and open PR for human CR
