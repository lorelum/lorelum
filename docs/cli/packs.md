# Manage Knowledge Packs

Pack mutations operate on one LocalStore. Use the global `--store-root <path>` option to select an
isolated Store for development or automation; Registry catalog state remains user-level and is not
selected by this option.

当前 release 选择、source route 和 replacement boundary 以 [pack-management spec](../../openspec/specs/pack-management/spec.md)
为准；本页说明 CLI 的 ownership、协议分支和 source 安全边界。面向 Pack 使用者的命令与恢复
说明在站点的[安装与管理 Pack](https://lorelum.com/en/docs/packs)（中文：[安装与管理 Pack](https://lorelum.com/zh/docs/packs)）。

```sh
# Built-in official source, or the user's explicit Registry default.
lore pack install agentic-coding

# Saved alias or one-time remote Git locator.
lore pack install team-pack --registry team
lore pack update team-pack --registry https://git.example.com/acme/team-packs.git

# One transient local Pack directory.
lore pack install --path ./packs/team-pack
lore pack update --path ../team-pack
```

## Source selection and ownership

`packages/cli/src/install/registry-selection.ts` resolves the source before descriptor or Pack
materialization:

- `--registry <alias>` selects a saved remote or local-Git Registry alias.
- `--registry <locator>` selects one transient remote Git locator; it is never written to the catalog.
- For a new install, or an installed Pack with no recorded source, omitting `--registry` selects the current default, then built-in `official` if none is set. For update and `outdated`, an explicit selector on named targets overrides any recorded source. Otherwise a recorded source takes precedence.
- The selected source is authoritative for that mutation. A missing Pack, missing release, access error, or descriptor failure does not search another source or silently fall back to `official`.

Each installation can remember one **update preference**, not historical release provenance. Content-changing commits record the actual remote Registry locator (preserving HTTPS/SSH transport, or built-in `official`), local-Git alias, or directory-snapshot category atomically with the artifact. Remote aliases need not still exist. A stored local alias must still resolve to local Git: rebinding it locally works, removal or rebinding to remote fails that item. No credentials, local paths, project config, or derived index entries are stored as update preferences. Direct remote locators, built-in `official`, recorded remotes, and `--path` bypass catalog lookup. Catalog-dependent items do not silently recover from a malformed catalog by switching to `official`.

The catalog is owned by `@lorelum/config` at `~/.lorelum/registries.yaml`. It is separate from `config.yaml`, project `.lorelum/config.yaml`, and LocalStore state. `lore registry list` only reads the catalog; it does not probe remote repositories. The catalog stores canonical remote Git locators or canonical local-Git worktree roots, never credentials. Local worktree paths are not returned in public mutation results. Atomic replacement, private permissions, lock contention, and strict schema validation belong to the config package; CLI maps their typed failures to `registry.catalog-invalid` and `registry.catalog-busy`.

`lore registry add` validates the selected remote descriptor or local worktree before persistence.
`registry remove` and `registry set-default official` are the recovery path for an intentional source
change. A malformed catalog is not treated as “no catalog” and must not silently switch the supply
source.

`lore registry packs [source]` reads one validated Registry descriptor. With no selector it uses the configured default, or `official` if no default is configured. Explicit `official`, saved remote/local aliases, and direct supported remote locators use their normal transports. It reports name and highest SemVer per Pack **including prereleases**, not the highest stable release used for unversioned installs and update discovery. A listed prerelease requires `name@version` from that source. The command does not consult installed state, materialize releases, or change the Store, default, or catalog. `registry list` enumerates sources, while [`pack list`](list.md) enumerates installations.

## Remote Git boundary

`packages/cli/src/install/load-registry.ts` owns the only remote locator resolver. GitHub `owner/repo`
and strict canonical GitHub HTTPS keep the historical anonymous raw descriptor path. Other accepted
HTTPS, `ssh://`, and SCP-style SSH locators use the constrained Git descriptor route. The resolver
rejects web/raw descriptor URLs, `http:`, `file:`, `git:`/`git://`, remote helpers, URL credentials,
query/fragment suffixes, control characters, and path traversal.

Remote Git invocations use argument vectors and a non-interactive environment. Explicit Git
configuration denies protocol/helper rewrites and credential helpers for these child processes,
while normal SSH agent and known-host verification remain available. The partial-clone filter is a
bounded transfer request, not a cross-server byte guarantee. Raw descriptor failure never falls back
to Git, and generic Git failure never guesses a raw URL.

Remote success keeps the existing `registry: { name, repository }` identity for GitHub-compatible
sources; generic remote identities include the host. The `source` branch is
`{ type: "git", ref, commit }`. Registry release materialization must use the same validated repository
as descriptor loading.

## Local Git Registry

`lore registry add <alias> --path <worktree>` requires a readable Git worktree whose `HEAD` contains
`.lorelum/registry.yaml`. `packages/cli/src/install/local-registry.ts` reads the descriptor from that
worktree; `materializeLocalRegistryRelease()` resolves refs and reads tree/blob objects from the same
object database without clone, fetch, checkout, ref updates, network, or helper protocols. Promisor
worktrees therefore fail as `source.unavailable` when a required object is absent; they do not lazy-fetch
from the configured remote.

Local Registry mutation results use `registry: { name, alias }` and
`source: { type: "local-git", ref, commit }`. The worktree root and temporary materialization path
must not appear in the envelope or Store provenance. Existing Store `packRoot` semantics remain
unchanged.

## Direct local Pack directory

`pack install --path <directory>` and `pack update --path <directory>` are a separate source route from
local Git Registry. The handler validates the exclusive selector, checks directory availability, and
delegates all Pack format checks to `decodePackDirectory()`.

The directory route does not call Registry selection, descriptor loading, release resolution, Git
materialization, fetch, or a Registry/network client, and it never writes the source path into a
manifest. Store install/upgrade and post-commit index behavior remain shared with Registry-backed
mutations. The user-facing command forms, recovery guidance, and source lifecycle are documented in
[Install and manage Packs](https://lorelum.com/en/docs/packs).

Install and single-Pack update result schemas are source-route unions. Registry branches retain `registry`, Git source identity, Pack/Store mutation data, and (for install) `indexSync`. Directory branches contain `source: { type: "directory" }`, Pack/Store mutation data, and (for install) `indexSync`, but no Registry, Git ref/commit, or source directory path.

## Store and lifecycle notes

Pack content is committed to the selected LocalStore before derived index work is reported. A failed
install index operation leaves the canonical Pack installed and returns an `indexSync` failure state;
the caller can run the normal index recovery flow. Updating an installed Pack remains an explicit
operation: installing a changed artifact returns `pack.update-required` instead of silently replacing
it. `pack update` and `pack remove` return `pack.not-installed` when the named Pack is not active.

Single-Pack install/update results include `generation`, `effectiveRevision`, Practice `delta`, validation `diagnostics`, `cleanupPending`, `artifactDigest`, idempotency, and public `packRoot`. A committed result with cleanup pending remains a success. Only install returns `indexSync`. Use `lore describe` for the exact result schema and visible errors; text formatting is not a protocol.

## Dispatch, reports, and commit boundaries

| Invocation | Result contract |
| --- | --- |
| `pack outdated [names...]` | `data.items` for all or named installations; `available/current/manual/failed`. Only the committed installation summary and selected descriptors are needed. No release materialization, source write, layout conversion, or Backend/model start. Empty Store with no named targets needs no Registry. |
| `pack update <specifier>` or `pack update --path <directory>` | Existing single-Pack shape (`data.pack.version`), success `0`, error `2`. One unversioned target selects the highest stable release, not a higher-only operation. `--path` identifies an installed Pack and excludes positional targets and `--registry`. |
| `pack update` or `pack update <specifier> <specifier> ...` | `data.items`, with `updated/unchanged/skipped/failed/not-attempted`; dispatch is based on raw argument count before de-duplication. Unversioned targets only upgrade to a higher stable release; a literal `@version` is this invocation's exact target, including older or prerelease versions. Conflicting requests for one name fail before any update. |
| `pack update -i` | Terminal-only selection of available updates by number, comma-separated numbers, or `all`; empty input cancels without writing. Existing check errors are retained. Mutually exclusive with names, `--registry`, `--path`, and `--json`; normal batches never wait for stdin. |

`--registry` on `outdated` or update requires named targets. A known directory snapshot without an override is `manual` on check, skipped in an unnamed update, and requires `pack update --path <directory>` on named update. Unrecorded v1 installs follow the ordinary current default, without migration, reinstall, or source backfill.

Only an explicit **single** `pack update <specifier> --registry X` or `pack update --path <directory>` that materializes and verifies the same artifact may correct its recorded source without changing content. This advances `generation`, not `effectiveRevision`, and returns the original digest/root, empty delta, and `idempotent: false`; repeating it with the same source is a no-op. An idempotent install, implicit same-content update, check, or version-only batch skip never records a new preference.

Report items follow input order, or installed-name order if unnamed. They include available versions, safe source information, and a public code/message for each failure. `failed` or `not-attempted` yields exit `1` **with the report**, not an invocation error; discovery of updates and normal skips exit `0`. An invalid invocation or an unreadable starting snapshot yields `ok: false`, exit `2`. Independent failures preserve the installed Pack and do not roll back or block other targets; only an unsafe shared Store stops later writes. A concurrent higher version, removal, or source change cannot be overwritten by a stale ordinary batch candidate.

## Layout cutover (transition alpha)

The layout belongs to the selected Store, not the CLI version. New Stores use v2 `packs/<name>/current`; existing v1 Stores continue using `packs/p-<name>/current` for every Pack, including newly installed ones. Name admission excludes the exact Windows device names on all platforms, not literal `p-` names. Legacy v1 reserved-name entries remain readable and removable, and do not invalidate a historical descriptor's other entries.

Only `lore [--store-root <path>] pack migrate --json` converts that Store, offline and in place. Successful `data` is `{ "layoutVersion": 2, "migrated": N }` (active Packs converted, `0` on repeated v2 runs). It neither refreshes Pack contents nor backfills sources, changes `effectiveRevision`, or starts indexing. Reserved names and unmanaged conflicting objects are reported without overwrite. Rerun with the same transition alpha and root after resolving a conflict or interruption.

Migration does not initialize a Store. A missing root or a directory with neither a Store manifest nor a Store database returns `usage.invalid` (exit `2`) without writing to the selected path.

No compatibility alias is published: get/list callers must stop using old roots before migrating and obtain fresh `packRoot` values afterwards. A v1-only CLI cannot operate on v2; on v1 an old writer may discard unrecognized source metadata. See [ADR 0017](../adr/0017-versioned-pack-layout.md) for the storage decision and the [user guide](https://lorelum.com/en/docs/packs) for the cross-version procedure.
