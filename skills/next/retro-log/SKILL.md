---
name: retro-log2
description: Record, query or update retrospective feedback when explicitly requested or required by LAT 2 delivery. Use after /retro.
---

`R` = `uv run --no-project python <retro-log2>/scripts/retro-log.py`. The script owns counts, status, dedupe and commits; you judge sameness and severity and write the text. Set `RETRO_BACKLOG_DIR` to a temporary folder for trials. Write entries and issues in Traditional Chinese, without internal hosts, local paths, accounts or session details. Call entries "retro #N".

1. Source: this conversation's /retro result. For another session, read its /retro result from that transcript or run /retro on it, and pass its `--client`, `--session`, `--project` and `--time` to `add` and `occur` (the trigger message's timestamp).
2. Classify each suggestion: severe (a wrong deliverable, damaged data or files, or much time or quota lost), will recur, minor, or one-off (cause gone; skip it).
3. With `流程` in the arguments, process every non-one-off item without questions. Otherwise let the user pick with a multi-select question, one category per question.
4. Destination: a project issue only when the source project documents its tracker and the fix lies entirely in that project (for LoopAgentTeams, confirmed bugs only); everything else, including skills, global settings, hooks, host tools and LAT process feedback, goes to the backlog.
5. Issue: search first; if one exists, comment only with new evidence. Otherwise open one labelled `needs-triage` and `bug` or `enhancement` (if the labels exist) with problem, impact, suggested fix and evidence. If filing fails, record it in the backlog and say why.
6. Backlog: search two or three keyword variants (synonyms, Chinese and English) and `R show` likely candidates. Same root cause and fix: `R occur ID --evidence '<this session>'`. None: `R add --title --description --suggestion --evidence`. Unsure: `R add ... --suspected ID`. Severe: `--severe '<reason>'` on add, or `R severe ID --reason` for an existing entry.
7. Finish with `R list --summary` (add `--session` for another session, and `--issue`, `--skipped`, `--omitted`, `--unselected` for items outside the backlog) and reply with its output.

Other commands (`search`, `list --status`, `show`, `merge`, `unsuspect`, `done`, `wontfix`, `ready`, `severe --unset`, `retime`) only on request; see `R --help`. If a merge is refused for equal timestamps, ask the user which came first, `retime` it and rerun the merge. Tell the user which files `R restore` discarded.
