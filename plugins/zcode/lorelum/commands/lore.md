---
description: Find and read relevant Lorelum Practices for the current task or question.
argument-hint: "[question or practice-id]"
skills: lorelum
---

Use the `lorelum` skill for this request:

$ARGUMENTS

If the request or usable Pack Catalog gives an exact Practice ID, run `lore get <practice-id>` directly; still run `lore query` for any separate open questions. Otherwise run `lore query` for the request (or current task if empty) and `lore get <practice-id>` before applying. Reuse a usable Pack Catalog in context instead of rerunning `lore pack list --details`.
