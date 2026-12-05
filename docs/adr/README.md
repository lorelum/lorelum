# Architecture Decision Records

This directory holds Lorelum's Architecture Decision Records (ADRs) — short documents that capture **why** an architecturally significant choice was made, not just _what_ was decided.

## Why ADRs

Code tells you _how_ the system works today. ADRs tell you _why_ it works that way — the context, the alternatives considered, and the trade-offs accepted. When someone (human or AI agent) asks "why is X like this?", the answer lives here.

## When to write an ADR

Write an ADR for decisions that are:

- **Hard to reverse** — changing it later is expensive (tech stack, data format, public API).
- **Cross-cutting** — affects multiple packages or modules.
- **Public contract** — packs, users, or contributors depend on it (Practice format, retrieval model, CLI surface).

Trivial decisions (naming a helper, picking a minor util) don't need ADRs. If in doubt, write one — a short ADR is cheap insurance against re-litigating the same question later.

## Directory layout

```
docs/adr/
├── README.md                                  # this file (convention + index)
├── 0001-record-architecture-decisions.md      # meta-ADR: we use ADRs
├── 0002-bun-typescript-toolchain.md           # the first real decision
├── 0003-practice-pack-format.md               # Practice/pack format & validation semantics
├── 0004-agent-first-cli-protocol.md            # candidate CLI protocol contract
├── 0005-0006                                   # reserved for in-flight planning numbers; 0007 is numbered to match planning docs, not the strict next-free sequence
├── 0007-engine-local-store.md                 # @lorelum/engine LocalStore storage & lifecycle contract
├── 0008-pack-registry-and-user-scope-install.md # Pack Registry and user-scope install contract
├── 0009-pack-localization-authoring.md         # Pack localization source assets and synchronization
├── 0011-local-store-point-read-and-query-boundary.md # proposed point-read and keyword query foundation
├── 0012-persistent-keyword-index.md            # cross-process keyword index reuse (#63)
├── 0013-incremental-local-store-projection-writes.md # affected-ID canonical projection writes (#73)
├── 0014-list-catalog-contract.md                # LocalStore-backed Pack catalog
├── 0015-pack-native-resources-and-locators.md   # Pack-native resources and verified local locators
├── 0016-public-pack-current-locator.md           # readable current Pack roots over sealed artifacts
├── 0017-versioned-pack-layout.md                 # manifest-selected layout and explicit v1 → v2 cutover
└── 0000-template.md                           # copy this to start a new ADR
```

- Files are **zero-padded 4-digit numbers** + kebab-case title: `NNNN-short-title.md`.
- Numbers are **monotonic** — never renumber, never reuse. Superseded ADRs keep their number.
- Number `0010` was used by a withdrawn, unaccepted planning artifact and remains intentionally unused. Numbering resumed at `0011`; the withdrawn material is not restored by this document.
- [ADR 0017](./0017-versioned-pack-layout.md) supersedes the always-prefixed storage key in [ADR 0007](./0007-engine-local-store.md) and its public-path consequence in [ADR 0016](./0016-public-pack-current-locator.md). Their other storage and mutable-locator decisions are not replaced.
- One decision per file. If a decision has sub-decisions, link to child ADRs rather than cramming them in.

## ADR lifecycle

Every ADR has a **Status** field at the top:

| Status               | Meaning                                                              |
| -------------------- | -------------------------------------------------------------------- |
| `Proposed`           | Open for discussion (usually via a PR). Not yet the source of truth. |
| `Accepted`           | The decision is active and in effect.                                |
| `Deprecated`         | No longer relevant; nothing replaces it directly.                    |
| `Superseded by NNNN` | Replaced by a later ADR. The old one stays for history.              |

ADRs are **immutable history**. To change a decision, write a new ADR that supersedes the old one — don't edit an Accepted ADR to flip its conclusion. The reasoning at the time matters as much as the outcome.

## How to add an ADR

1. Copy [`0000-template.md`](./0000-template.md).
2. Pick the next free number.
3. Fill in Context, Decision, Consequences.
4. Open a PR — ADRs go through the same review as code. Link any relevant issue/Discussion.
5. Merge → status becomes `Accepted`.

> ADRs follow the same [Conventional Commits](../../CONTRIBUTING.md#commit-conventions) and [issue-driven workflow](../../CONTRIBUTING.md#development-workflow) as the rest of the repo. Use the `spec` scope: `spec(adr): accept 0003 vector-storage strategy`.
