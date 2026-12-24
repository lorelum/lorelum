## Background and outcome

<!-- What problem exists today, for whom, and what observable result should this PR deliver? A link to the issue is not a substitute for a short explanation here. -->

## Related issue (if any)

<!-- Link an existing Issue only when relevant; omit this section otherwise. Do not create an Issue just for this PR. Use Closes #123 only when complete, or Refs #123 when work remains. -->

## What changed

<!-- Describe the meaningful before/after behavior and the main components changed. Explain non-obvious decisions or scope exclusions; don't paste a file list or repeat the commit log. A small docs-only change can be brief. -->

## Compatibility and migration

<!-- Say "No user-facing compatibility change" when true. Otherwise name exactly who/what changes (CLI, JSON, config, Pack format, Plugin/Hook, persisted data, install/update, etc.), whether existing users need to act, and how they migrate or recover. A change can affect existing behavior even if no API is renamed. -->

## Type of change

- [ ] 🐛 Bug fix (non-breaking)
- [ ] ✨ New feature (non-breaking)
- [ ] 💥 Breaking change (fix or feature that would cause existing behavior to change)
- [ ] 📚 Docs only
- [ ] 🔧 Refactor / chore

## Verification and results

<!-- Pair the important acceptance paths with actual observations: success and relevant failure/recovery paths. Give commands/environment and concise results; distinguish unit tests, a compiled binary, a real host, CI, and production. List checks not run, failing checks, and known limits honestly. Results from before later relevant edits do not verify the current PR state. -->

## Performance evidence (only if claiming a performance improvement)

<!-- Give baseline vs changed measurements, metric/unit, workload/data size, environment, repetitions/variance, and the benchmark command or reproducible method. Mention correctness trade-offs. If no representative benchmark exists, say so and frame the claim as a hypothesis rather than measured improvement. Remove this section for non-performance PRs. -->

## Reviewer focus and remaining risks

<!-- Point reviewers to the important design/behavior decisions and any unresolved limitation; "none identified" is fine. Do not hide a missing acceptance path in a generic "tests pass" statement. -->

## Checklist

- [ ] If this changes a public contract, default, lifecycle, or integration, the required design alignment is linked
- [ ] Covered changed behavior with proportionate tests or explained why a check does not apply
- [ ] Reported checks actually run, their results, and any unrun/failing checks above
- [ ] Updated affected user/maintainer documentation or explained why none is needed
- [ ] Reviewed the diff for credentials, secrets, and unintended local artifacts

## AI assistance and review

- [ ] This PR used AI assistance (describe the scope or tool below)
- [ ] If AI-assisted: an AI code review covered the changed behavior and edge cases; material findings are resolved or documented below

Harness and model (optional; used only for aggregate statistics, not for review or merge decisions):

<!-- Leave the first two items unchecked for a human-only PR. If AI-assisted, link the AI CR or summarize its material findings below. "Reviewed every line" is not an acceptance criterion. Name the Harness and model(s) you used, e.g. "Codex / <model>" or "Oh-My-Pi / <model>"; list each if you mixed several. Contributions authored or assisted by Anthropic / Claude models are not accepted under this repository's Apache 2.0-NC policy. -->
