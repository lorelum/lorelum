# ADR 0017: Version the installed Pack layout by Store

- **Date:** 2026-12-01
- **Status:** Proposed (local implementation)
- **Supersedes:** the unconditional storage-key prefix in [ADR 0007 §5](./0007-engine-local-store.md) and its public-path consequence in [ADR 0016](./0016-public-pack-current-locator.md). Digest artifacts, mutable `current` views, and Store snapshot consistency are unchanged.

## Context

The v1 key `p-` plus the Pack name allowed names such as `con` to be stored even on Windows. Once a Store exposed a readable `current` locator, that encoding appeared in every user's resource paths. Removing the prefix everywhere at CLI upgrade would silently change an existing installation's paths. A v1 Store can even contain both `tools` and `p-tools`: `packs/p-tools` denotes the former in v1 and the latter in v2. A permanent compatibility link cannot represent both identities.

## Decision

Use the committed installation manifest's schema version to interpret the entire Store. In v2, the storage key is the **validated Pack name verbatim**, including any literal `p-`. The format's new-Pack admission rule excludes exact reserved device names on all platforms. This moves portability to the name boundary instead of encoding every ordinary name. It is not a rule for Registry identities or Practice IDs, nor grounds for treating a whole historical descriptor or v1 Store as invalid.

The transition alpha creates new Stores in v2. Existing v1 Stores retain their layout for normal operations, including updates and new installs. Updating a CLI, recording an update preference, and changing public paths are separate decisions. Only an explicit, offline migration converts the selected Store in place. It changes storage metadata, not Pack identity, artifact bytes, recorded sources, or the effective Practice revision.

The migration uses the existing writer lock and journal. First move managed Pack containers out of the shared namespace; only after all old keys are clear can those paths be reused for new keys. The SQLite transaction selects the recovery direction, and the new manifest becomes readable only with its own complete set of `current` locators. This avoids copying artifacts, permanent aliases, and mixed-identity results after an interruption. Unknown occupied targets are not overwritten. Recovery derives ownership from the recorded operation, never from a directory that happens to begin with `p-`.

## Consequences

- For new Stores, ordinary paths match Pack names. A consumer still uses the **returned** `packRoot`, not a computed path: the Store may still be v1, an update may change bytes, and migration may reassign a prior pathname to another Pack. Consumers must retire cached paths before the explicit migration and reacquire locators afterward.
- Existing users can update on v1 without first moving anything. Converting a Store requires a maintenance window for direct path consumers, but no network, reinstallation, index rebuild, or changes to other Stores. Legacy reserved-name Packs can be read and removed before conversion.
- V2 cannot be written by a v1-only CLI. The v1 reader/writer and migration path are a transition-alpha compatibility boundary, not a second permanent layout contract. See the [Pack CLI contract](../cli/packs.md) for the supported command and results.
