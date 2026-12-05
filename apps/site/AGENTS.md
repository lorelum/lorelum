# AGENTS.md — apps/site

This directory owns Lorelum's public landing and bilingual docs site.

## Stack and commands

TanStack Start (SSR + prerender), Fumadocs MDX, Tailwind v4, React 19, GSAP, and vendored React Bits components. Visual quality and runtime performance are part of the acceptance criteria.

```bash
bun run --filter @lorelum/site dev
bun run --filter @lorelum/site typecheck
bun run --filter @lorelum/site test
bun run --filter @lorelum/site build
bun run lint
```

## File placement

- Framework document/provider composition belongs in `src/app/`; route files stay thin and only wire TanStack URL, head, loader, and response contracts.
- Product-owned code belongs in `src/features/<feature>/`; stable site-wide brand, config, i18n, utilities, UI, and runtime integrations belong in `src/shared/`. Shared code must not import a feature.
- Landing navigation belongs in `src/features/landing/navigation/`. The legacy Landing implementation remains in `src/components/landing/` until its visual rewrite; do not expand that exception or move its old CSS merely for symmetry.
- Vendored React Bits source belongs in `src/vendor/react-bits/`. Vendor code may import external packages only; keep provenance and Aurora's direct lazy import boundary intact.
- Use Tailwind utilities and semantic tokens for ordinary layout and states. Add CSS only for complex animation, material/filter effects, pseudo-elements, upstream adaptation, or selector relationships that utilities cannot express clearly. Do not put feature styles in `styles/app.css`.
- `@lorelum/ui` owns production tokens and reusable primitives. Keep the Fumadocs adapter inside the Docs feature and apply the `lorelum-ui` scope only to an explicitly migrated surface. Do not create a second site-local `components/ui` tree or import shared tokens from `styles/app.css`.
- The current handwritten locale catalog is a temporary compatibility layer in `src/shared/i18n/legacy-translations.ts`. Do not redesign or replace i18n as part of a directory-only migration.
- User documentation lives in `content/docs/`. Repository-root `docs/` holds development and maintenance documentation; do not duplicate user guides there. `src/routeTree.gen.ts` is generated and must never be edited.

## User documentation standards (`content/docs/` and root READMEs)

- **Separate audiences instead of piling everything onto one page:**
  - *Onboarding* (`index`, `quickstart`, `installation`, `why-lorelum`): keep the happy path short and concrete—show commands and real observable output. Do not front-load JSON envelopes, error-recovery matrices, private transport rules, or alpha migration steps onto first-time readers.
  - *Everyday guides & host setup* (`retrieval`, `packs`, `agent-setup`, host guides): lead with the 80% workflow. Put private registries, manual snapshots, low-frequency options, and legacy migrations in clearly separated later sections or reference pages.
  - *Pack authoring* (`create-pack`, `reference/pack-format`, `reference/authoring`): focus on writing, validating, and structuring Packs without repeating end-user CLI tutorials.
  - *Advanced / automation reference* (`cli`, `reference/*`, `configuration`, `troubleshooting`, `agents`): provide scannable tables, exact flags/fields/error codes, and concrete recovery commands.
- **Do not copy OpenSpec clauses or test assertions into user docs:** write what a feature does, its default, how to use it, and how to recover when it fails. Omit internal concurrency, cancellation, cooldown state machines, snapshot reuse, and negative "does not guarantee / does not prove" disclaimers unless a user would genuinely hit a dangerous misconception without them.
- **Keep one source of truth across the site:** state cross-cutting rules once on their owning page and link from elsewhere rather than pasting them repeatedly—platform support tiers live in `installation` (and `alpha`), CLI output/exit-code/trace/feedback conventions live in `cli`, and shared session read-hint semantics live in `agent-setup`.
- **Write plain, scannable prose in both languages:** prefer short paragraphs, bullet points, tables, and realistic cross-domain examples (not only one repeated UI scenario) over dense 150+ word walls of text. Write natural Chinese and natural English; avoid spec-translation phrasing (e.g., "调用方", "合格的会话 Hook", "只表示非终态").
- **Use full product names for AI agents:** refer to hosts by their full names in headings, tables, and prose (**Oh-My-Pi**, **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **WorkBuddy**, **ZCode**). Introduce short CLI/host keys like `omp` or `agy` only where helpful (e.g., first mention on a host guide or when showing actual CLI commands and config keys such as `omp plugin install`, `agy plugin install`, `lore hook omp`, or `agent.omp.shell`).
- **Keep locales aligned and keep temporary transition notes out of first-screen flows:** update matching `*.mdx` and `*.zh.mdx` pages together with equivalent structure and facts, and isolate version-specific migration notes into dedicated upgrade/compatibility sections instead of cluttering onboarding banners or main workflows.

## Runtime rules

- Keep SSR safe: access `window`, `document`, `matchMedia`, and `localStorage` only in effects, event handlers, or other client-only callbacks.
- Lorelum-owned GSAP choreography uses `shared/motion/gsap-client.ts`. Keep vendored React Bits self-contained; its client-only upstream registration is the narrow exception. Create site-owned work inside `gsap.context` and return `ctx.revert()`. Under ScrollSmoother, use ScrollTrigger rather than raw window-scroll calculations.
- Canvas/WebGL and per-frame effects must be capability-gated and must not add another ambient background layer. `effects/page-background.tsx` owns that layer.
- The current product decision does not use `prefers-reduced-motion`; do not add it unless that decision changes.
- Dark mode is the `.dark` class on `<html>`. Theme controls use the View Transition API with `flushSync` when available, and fall back to `setTheme`.
- Check dependency licenses before adding packages; new animation packages need a concrete justification because GSAP, Motion, OGL, and Three are available.

## Verification and delivery

- Add colocated `bun:test` coverage for new logic, gates, and hooks.
- Manually verify visual work in both locales and themes. For navigation, check the top state, detached state, hero transition, keyboard focus, and touch targets.
- For animation or performance changes, use `?probe=1`; a frame-dropping scroll is not done.
- Before a PR, run typecheck, tests, lint, and build; then follow the root PR template and include the visual verification result.

## Deployment

Production deployment is manual through the `Deploy site` GitHub Actions workflow. Merging to `main` does not deploy automatically. See [`docs/development/site-deploy.md`](../../docs/development/site-deploy.md).
