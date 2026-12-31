---
name: lat
description: Coordinate a LoopAgentTeams session when the user selects LAT or LoopAgentTeams.
---

`L` = `uv run --no-project python <lat>/scripts/lat.py`; on Claude add `--client claude`, on agy `--client agy`, where `--help` lists it. Tools refuse wrong steps and print the fix.

1. `L session activate` from the workspace root (for a `/lat` prompt the hook already ran it; read its note). If activation says 無人模式，尚待目標, use the user's goal and completion criteria in `L session duty --text GOAL --expected RESULT` before dispatch. After compaction or resume, check your pending decisions first; `L ask --withdraw` stale ones.
2. You coordinate; others implement.
3. Discuss with /grill-with-docs. Short flow only if the approach is settled, nothing is open and one ticket fits: an issue with `- [ ]` criteria and "not doing", then [`L ask --category ticket-confirmation`](references/questions.md) before any user question. For an unchanged supplied issue pipe the full order and body to `L ask --category ticket-confirmation --subject SUBJECT --ticket N --confirm-option A --as-requested chat` for advisor settlement (no question for a clear one-ticket bug the user reported that restores stated behaviour no test or doc defines otherwise, or an allowed appearance change: `preauth do --kind bug-intake|appearance-intake`). Otherwise /to-spec with [consensus](references/consensus.md), a [Spec review](references/review.md), `ask --category spec-confirmation`, then /to-tickets as sub-issues.
4. `L dispatch` adds the row, writes the brief and prints the launch. Fill `--files`, `--owned-resources` (own ports and Compose projects), `--live-actions`, `--preflight`, `--visual-acceptance` and, for code and QA rows, `--full-suite` (who runs which gate when). List skills in `--skills`; never say "read only these files". Each code ticket gets a QA draft, written from the requirements before reading the code: one scenario per named type, state and entry point, on the user's own device, address, input and default settings. A look-only change gets no QA worker: its reviewer judges [screenshots](references/visual-acceptance.md) of the changed state. Security, data deletion and login work gets thorough tests, variant forms included. `--isolate-home` for test clients. Announce changes to shared Docker or database state.
5. You guard the scope: what the user asked for and what it cannot work without. Any other risk is one line to the user. More tickets or changed criteria go through a [question card](references/questions.md). Ask the user only what they would notice or what `must_ask` lists. Holds, unattended mode and ship checks: same reference.
6. Trust Git and gate records, not reports. Merge, push, deploy and install only via `preauth do`; allow means act without asking. In a project with `[branch_targets]` every deploy is `--action deploy --branch B --commit SHA`: the settings name the site and its command ([branches and sites](references/questions.md#branches-and-sites)). After merges one agent runs `suite-gate.py affected --base <batch start> --purpose post-merge`. Close agents with `close-agent.py` once merged.
7. Fix only findings graded 甲 or 乙 and record the rest, per [review](references/review.md).
8. QA tests UI through the real UI and maps each requirement and changed path to PASS, FAIL, UNPROVEN or NOT_EXECUTED.
9. Close the Spec when all children are closed with nothing FAIL or UNPROVEN in scope. ADRs for lasting decisions. Commits cite `#N`.
10. Tell the user only questions, decisions and milestones. State as fact only what a report lists under Observed or you checked; mark the rest, and any unchecked cause in a goal, 未證實 with the check to settle it. At closeout, run `preauth report`, `close-agent.py scan` and `session deactivate` (`--force-unfinished --reason` only if the user cancels open work). Report all three, with the settlement count.

End with `DONE: <result>` when work is complete, `DECIDE: D1 r1` when first [asking](references/questions.md), or `NO REPLY: <status>` while waiting. Use `NO REPLY: 等待 D1` for an announced question.

/lat-handover changes controllers. Setup: [hook setup](references/hook-setup.md).
