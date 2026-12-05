---
# `$ARGUMENTS` substitution below follows the ZCode command contract and is not
# yet verified for Cursor. If a real-host check shows it is not substituted,
# remove the placeholder and route through the task context instead.
description: Find and read relevant Lorelum Practices for the current task or question.
---

Use the `lorelum` skill for this request:

$ARGUMENTS

Use the request (or the current task if empty) as the retrieval focus. Follow the Skill's retrieval rules: read an exact Practice ID directly only when it applies to the request; otherwise use a targeted query. Reuse a usable Catalog, and list Packs once only if no usable Catalog is in context and Pack discovery is needed.
