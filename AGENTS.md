# AGENTS.md

> Repository-wide baseline for AI coding agents. Humans should use [CONTRIBUTING.md](./CONTRIBUTING.md).

## Module map & authority

Read and prioritize the matching module `AGENTS.md` before changing an area. Load specs, ADRs, or source on demand—do not recursively read the repo.

| Area | Owns | Read before changing |
| --- | --- | --- |
| `packages/engine` | retrieval semantics, LocalStore, canonical reads, derived indexes, ranking | `packages/engine/AGENTS.md` |
| `packages/cli` | command parsing, execution-route selection, JSON envelopes | `packages/cli/AGENTS.md` |
| `packages/backend` | local daemon, model/runtime lifecycle, authenticated HTTP adapters | `packages/backend/AGENTS.md` |
| `packages/format` | public Practice/Pack schema, parsing, validation, localization helpers | `packages/format/AGENTS.md` |
| `apps/site` | public landing and bilingual user docs site | `apps/site/AGENTS.md` |
| `packages/ui` | reusable Web primitives and production design tokens | `packages/ui/AGENTS.md` |
| `plugins` | host-native Plugin overlays, marketplaces, Skills, Hooks | `docs/development/plugin-conventions.md`, `openspec/specs/agent-integration/spec.md`, `openspec/specs/plugin-distribution/spec.md` |
| `docs` | maintainer docs, internal APIs, ADRs, research | `docs/AGENTS.md` |

When sources conflict: current user authorization defines task scope; active changes, current `openspec/specs/`, current contracts, and non-superseded Accepted ADRs define intent; code/tests show current state; research/plans/archived changes are context only.

## Product & runtime boundaries

- **CLI-first, no local MCP:** Lorelum is a Bun + TypeScript monorepo (`lorelum/lorelum-packs` holds Pack content). Integrations use the released `lore` CLI plus host-native Skills/Hooks. Do not add local MCP servers, stdio wiring, or MCP wrappers around `lore` (remote-retrieval MCP requires separate design approval).
- **Normal local environment only:** CLI, Backend, and host Plugins target normal local Agent environments with file, local-service, and needed network access. Do not treat restricted Agent/host sandbox failures as Lorelum bugs or add sandbox workarounds, fallback paths, or sandbox test gates. Keep existing real security boundaries (local auth, process ownership, permissions, host approvals, subprocess isolation) intact.

## Engineering & verification principles

- **User outcome first:** Make the common safe workflow work with sensible defaults and clear, actionable errors that preserve user data. Do not add speculative retries, background loops, locks, or new states for hypothetical edge cases. Never silently guess when doing so could lose data, weaken security, or alter a public contract.
- **Validate once at owning boundaries:** Trust postconditions guaranteed by controlled internal callers across packages and local HTTP (Engine / Backend / CLI). Put full validation at external input, preparation, commit, publish, or recovery boundaries—do not duplicate schema checks, deep copies, or scans on internal hot paths. Keep external-input validation, native/model integrity checks, transaction/snapshot consistency, auth/ownership checks, and corrupt-cache regeneration intact.
- **Code conventions:** TypeScript under Bun ≥ 1.1 with `strict: true` (no unjustified `any`); `PascalCase` types, `camelCase` values/functions; small single-responsibility files; barrel-only `index.ts`; typed errors (no bare string throws). When wrapping or translating errors across package, protocol, or subprocess boundaries, forward `{ cause }` on the typed error and record non-fatal degradations or bounded subprocess stderr via `@lorelum/log` rather than swallowing root causes (see [diagnostic logging](./docs/development/diagnostic-logging.md)). For visual/UI work, read [DESIGN.md](./DESIGN.md) and run `bun run design:lint` after editing it.
- **Proportionate testing:** Match verification to the changed boundary. New behavior ships with colocated `*.test.ts` (`bun:test`, mocking filesystem/network in unit tests); bug fixes include a regression test that fails before the fix.

## Commands

```sh
bun install
bun test                                      # or bun run --filter <package> <script>
bun run lint && bun run fmt && bun run typecheck
```

For compiled CLI/native builds (`build:cli`), worktree Backend testing (`backend start --current-build`), and version/release preparation (`release:version`), follow [docs/development/README.md](./docs/development/README.md) and [docs/development/release.md](./docs/development/release.md).

## Change scale and OpenSpec

- **Small — execute directly, without OpenSpec:** Preserves existing contracts/behavior (focused bug fixes, internal refactors, or factual/wording docs fixes that do not change requirements or scenarios).
- **Large — align via OpenSpec first:** Any observable or cross-boundary change to public schema, retrieval semantics, CLI surface, defaults/errors, architecture, lifecycle, integration, security/privacy, persistence, release, or platform support. If uncertain, treat as large.
- **Product-first planning for user-visible changes:** Include a concrete `product.md` (normal user path, visible text/JSON output, failure recovery, defaults, and non-goals) alongside `specs/`, `design.md`, and `tasks.md`. Keep proposals in the active change; update matching bilingual site docs and walk the real installed path after implementation.

## Documentation ownership

- **User docs (`apps/site/content/docs/` and root READMEs):** For product users installing, configuring, using, or troubleshooting Lorelum. Follow the audience, anti-bloat, and bilingual sync standards in [apps/site/AGENTS.md](./apps/site/AGENTS.md).
- **Maintainer docs (`docs/`):** For internal APIs, ABI details, ADRs, and operational evidence. Follow [docs/AGENTS.md](./docs/AGENTS.md). Link across the boundary instead of duplicating workflows.

## Git, Issue/PR, and safety guardrails

- Never commit directly to `main`. Use focused PRs, Conventional Commits, and `.github/PULL_REQUEST_TEMPLATE.md`.
- Follow [CONTRIBUTING.md](./CONTRIBUTING.md#writing-reviewable-issues-and-prs) for Issue writing, deduplication, label triage (`bug`/`enhancement`, one `difficulty:*`, optional `design`/`evaluation`/`research`/`help wanted`/`good first issue` — read back after publishing), and evidence-grounded PR descriptions.
- Follow [docs/development/release.md](./docs/development/release.md) before preparing release PRs or release notes.
- Before every commit or push, inspect staged files and diff for secrets, private runtime data, and local artifacts.
- Never modify `LICENSE*`, root `package.json` `license`, or publish workflows; never run publish commands; never add GPL/AGPL dependencies without explicit maintainer approval.

## Canonical references

- User entry & site content: [README.md](./README.md) · [apps/site/content/docs/](./apps/site/content/docs/)
- Contribution workflow: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Active capability contracts: [openspec/specs/](./openspec/specs/)
- Maintainer docs & ADRs: [docs/](./docs/) · [docs/adr/README.md](./docs/adr/README.md)

Inspect module guidance and canonical sources before asking; ask only when an unresolved fact changes authorization, public contract, acceptance criteria, or architecture direction.
