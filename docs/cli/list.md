# Discover installed Packs with `lore pack list`

`lore pack list` browses Pack data in the selected LocalStore. Use it to see installed Packs, inspect rich Pack metadata for an integration, or narrow to the Practice summaries provided by one Pack before reading a full Practice with `lore get`. Its default text is a decision view; `--verbose` restores full result data, while `--json` always returns the complete JSON envelope. The contract is defined in [ADR 0014](../adr/0014-list-catalog-contract.md).

```sh
lore pack list
lore pack list --details
lore pack list agentic-coding
lore get agentic-coding.testing.classify-failure-before-changing-test
lore --store-root /path/to/isolated-store pack list
lore describe pack.list
```

The global `--store-root` option can appear before or after the command. Relative paths resolve from the calling process's working directory. Omitting it selects the user Store. The CLI rejects a missing or empty value; other non-empty path strings are passed to LocalStore without a platform-specific path pre-check.

## Installed Pack catalog

Without an argument, default text shows each Pack's `name` and `version` only. It omits snapshot identifiers, Practice counts, and Pack roots. The complete response data is available as full text with `--verbose` or in the JSON envelope with `--json`; JSON output does not change when `--verbose` is also present. For `lore pack list --json`, the envelope contains `command: "pack.list"`, `ok: true`, and:

```text
data: {
  generation,
  effectiveRevision,
  packs: [
    { name, version, practiceCount, packRoot }
  ]
}
```

Pack entries are sorted by `name`. `version` comes from the selected Store's verified active manifest. `practiceCount` counts effective Practices for which that Pack has a source claim. If multiple Packs provide the same Practice, each Pack counts it; the values therefore are not a global deduplicated Practice total. `packRoot` is the selected Pack's readable local `current` view, not an internal digest artifact directory. It supports an explicit Pack-level browse or authoring task; it does not cause the CLI to load resource files or Practice bodies into the catalog result.

A fresh Store is a successful response with `packs: []`.

## Rich Pack metadata

`lore pack list --details` returns:

```text
data: {
  generation,
  effectiveRevision,
  packs: [
    {
      name,
      version,
      description?,
      appliesTo,
      updateSource?,
      packRoot
    }
  ]
}
```

`description` is omitted when undeclared. `appliesTo` is always an array; `[]` means no declared technology-stack restriction. Rich metadata omits `practiceCount`. The optional update source comes from the same committed installation snapshot, not a catalog or network lookup. For old records without a source, do not present today's default as a historical fact. Neither the local path of a directory snapshot nor a local Git worktree is exposed.

A recorded preference that cannot be safely used is `updateSource: null` in JSON (`unavailable` in the compact text view). An absent field still means no preference was recorded; only that case uses the default Registry.

In default text, `--details` shows the recorded source alongside the Pack's name, version, declared description, and non-empty applicable scope. Use `--verbose` for complete text or `--json` for protocol data (including `packRoot`). Update preferences are specific to details and not part of the host Catalog.

## Practice catalog

`lore pack list <pack>` returns:

```text
data: {
  generation,
  effectiveRevision,
    pack: { name, version, packRoot },
  practices: [
    { id, title, applies_when }
  ]
}
```

Practice entries are sorted by exact `id`. The returned `id` can be passed directly to `lore get`. Full Practice bodies, anti-patterns, and source details remain part of `get`; compact summaries do not repeat `practicePath` or individual resource paths. An installed Pack with zero Practices is successful and returns an empty `practices` array.

The default text for a named Pack includes its current `packRoot` and each Practice's ID, title, and applicability. This root remains visible without `--verbose`; full text and JSON also retain the complete result data.

`packRoot` is an absolute `current` locator for the Pack active at this command's Store snapshot. A caller can browse this explicitly selected Pack root, or resolve a Practice resource target such as `resource:references/checklist.md` from it. It must not guess a root from a Pack name or depend on SQLite/projection layout. After install, update, remove, or recovery changes the Pack state, the same path can resolve to newer bytes or disappear; rerun the relevant `lore pack list` command or `lore get` before treating it as the current source.

After layout migration, an old pathname may even belong to another active Pack. Reacquire the locator for the intended Pack from this same Store; do not strip the old layout prefix. For a Registry's available releases rather than local installations, use [`lore registry packs [source]`](packs.md).

## Errors and boundaries

Success exits `0`. Failures exit `2`。默认成功写当前命令的精简 text 到 stdout；`--verbose` 会在 text 中完整展开结果 data。默认失败写 text error 到 stderr；自动化必须传 `--json` 并按 envelope 的 `error.code` 处理。

| Code | Meaning |
| --- | --- |
| `usage.invalid` | Missing/extra arguments, malformed Pack name, or invalid option combinations. |
| `pack.not-installed` | The requested Pack is not active in the selected Store. |
| `store.busy` | A stable Store snapshot could not be obtained due to concurrent work. |
| `store.recovery-required` | The selected Store could not be opened and recovered normally. |
| `runtime.unexpected` | An undeclared internal failure prevented completion. |

Pack names are validated before the Store is opened. `--details` cannot be combined with a Pack argument. The `pack.not-installed` message does not echo the supplied Pack name. Callers should branch on `error.code` rather than parsing `message`.

`lore pack list` does not search remote Registries, perform semantic ranking, paginate, filter, or return complete Practice bodies. It is a Pack catalog command; `lore query` remains the task-oriented retrieval command, while root `lore list` is reserved for a future cross-resource listing contract.
