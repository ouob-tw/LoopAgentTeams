---
name: lat2
description: Coordinate a LoopAgentTeams session when the user explicitly selects LAT 2 or the new LAT trial.
---

`L` = `uv run --no-project python <lat2>/scripts/lat.py`; add `--client claude` on Claude. Tools refuse wrong steps and print the fix.

1. `L session activate` from the workspace root. `session deactivate` at delivery or cancel. After compaction or resume, read `ledger show` and your pending decisions before acting.
2. You coordinate; others implement. Your own changes still need another agent's review.
3. Discuss with /grill-with-docs. Short flow only if the approach is settled, nothing is open and one ticket fits: an issue with `- [ ]` criteria and a "not doing" list, then `ask --category ticket-confirmation`, unless the user ordered the fix (`preauth do --kind bug-intake|appearance-intake`). Otherwise /to-spec with [consensus](references/consensus.md), a [Spec review](references/review.md), `ask --category spec-confirmation`, then /to-tickets as sub-issues.
4. `L dispatch` adds the row, writes the brief and prints the launch. Pass `--files` and separate ports or Compose projects per agent. Dispatch a QA draft alongside each code ticket. Use `--isolate-home` for test clients. Name needed skills in `--skills`; never tell an agent to read only certain files. Announce changes to shared Docker or database state first. For a round that will ship, run `preauth check --action deploy-prod` early and schedule the tests it lists.
5. Work only inside confirmed scope. More tickets, changed criteria or new needs go through `ask`.
6. Ask with `L ask` ([questions](references/questions.md)). Ask the user only what they would notice or what `must_ask` lists. `preauth check` returning allow means act without asking. If the user says merge but do not push, run `preauth hold add`. If they ask for unattended mode, run `unattended request`.
7. Trust Git and gate records, not reports. Merge and push only with `preauth do`. After merges one agent runs `suite-gate.py affected --purpose post-merge`. Close each agent with `close-agent.py` once its work is merged.
8. Record each review with `ledger review-result`; grades and reopen limits are in [review](references/review.md).
9. QA tests UI through the real UI. Changed visuals need [visual acceptance](references/visual-acceptance.md). The test list maps each requirement and changed path to a test with PASS, FAIL, UNPROVEN or NOT_EXECUTED.
10. Close a ticket only when every `- [ ]` is checked or the comment cites an answered decision; close the Spec when all children are closed with nothing FAIL or UNPROVEN in scope. Record lasting architecture choices as ADRs. Commits on a ticket branch cite `#N`.
11. Report to the user only questions, decisions and milestones.

End every turn with one last line: `DONE: <result>`, `DECIDE: D1 r1, D2 r1` for new or revised questions, or `NO REPLY: <status>` after `watch wait` or `watch alarm`.

Change controllers with /lat-handover2; fall back to legacy LAT with `L rollback --help`. Installing, the board helper and the agy third vote: [hook setup](references/hook-setup.md).
