---
# `$ARGUMENTS` substitution below follows the ZCode command contract and is not
# yet verified for Cursor. If a real-host check shows it is not substituted,
# remove the placeholder and route through the task context instead.
description: Find and read relevant Lorelum Practices for the current task or question.
---

Use the `lorelum` skill for this request:

$ARGUMENTS

If the request or usable Pack Catalog gives an exact Practice ID, run `lore get <practice-id>` directly; still run `lore query` for any separate open questions. Otherwise run `lore query` for the request (or current task if empty) and `lore get <practice-id>` before applying. Reuse any usable Pack Catalog in context; if none is usable and Pack discovery is needed, run `lore pack list --details` once.
