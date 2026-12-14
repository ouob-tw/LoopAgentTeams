---
name: retro-log2
description: Record, query or update retrospective feedback when explicitly requested or required by LAT 2 delivery. Use after /retro.
---

Run `uv run --no-project python <retro-log2>/scripts/retro-log.py COMMAND`. Use a temporary RETRO_BACKLOG_DIR for trials. In 流程 mode process all eligible feedback without questions. Otherwise ask which items to write. For another session pass its --client, --session, --project and --time to add/occur.

Skip one-offs whose cause is gone. When the project has a tracker and the fix belongs entirely there (confirmed bugs only for LoopAgentTeams), search before opening a needs-triage issue or adding new evidence. Use Traditional Chinese and omit private details. If filing fails, record locally and explain why.

For shared tools, process feedback and other local entries, search several keyword variants and inspect candidates with show. Same cause and fix → occur. New → add. Unsure → add --suspected ID. Write evidence and suggestions in Traditional Chinese. Mark incorrect deliveries, data loss and large time or quota losses severe with a reason. Use --help for status changes. Ask the user to resolve conflicting merge timestamps before retime.

Return `list --summary` for the source session (use --session for imports). Supply --issue, --skipped, --omitted and --unselected for facts outside the store. The summary groups by session and the session that created each entry.
