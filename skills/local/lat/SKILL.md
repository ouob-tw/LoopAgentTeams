---
name: lat
description: Coordinate a LoopAgentTeams session when the user selects LAT or LoopAgentTeams.
---

`L` = `uv run --no-project python <lat>/scripts/lat.py`; on Claude add `--client claude`, on agy `--client agy`, where `--help` lists it. Tools refuse wrong steps and print the fix.

1. `L session activate` from the workspace root (for a `/lat` prompt the hook already ran it; read its note). If activation says 無人模式，尚待目標, use the user's goal and completion criteria in `L session duty --text GOAL --expected RESULT` before dispatch. After compaction or resume, check your pending decisions first.
2. You coordinate; others implement. Your own changes still need another agent's review.
3. Discuss with /grill-with-docs. Short flow only if the approach is settled, nothing is open and one ticket fits: an issue with `- [ ]` criteria and "not doing", then [`L ask --category ticket-confirmation`](references/questions.md) before any user question. For an unchanged supplied issue pipe the full order and body to `L ask --category ticket-confirmation --subject SUBJECT --ticket N --confirm-option A --as-requested chat` for advisor settlement (no question for a clear one-ticket bug the user reported that restores stated behaviour no test or doc defines otherwise, or an allowed appearance change: `preauth do --kind bug-intake|appearance-intake`). Otherwise /to-spec with [consensus](references/consensus.md), a [Spec review](references/review.md), `ask --category spec-confirmation`, then /to-tickets as sub-issues.
4. `L dispatch` adds the row, writes the brief and prints the launch. Fill `--files`, `--owned-resources` (own ports and Compose projects), `--live-actions`, `--preflight`, `--visual-acceptance` and, for code and QA rows, `--full-suite` (who runs which gate when). List skills in `--skills`; never say "read only these files". Each code ticket gets a QA draft that lists scenarios from the requirements before reading the code. `--isolate-home` for test clients. Announce changes to shared Docker or database state.
5. Work only inside confirmed scope; more tickets, changed criteria or new needs go through a [question card](references/questions.md). Ask the user only what they would notice or what `must_ask` lists. Holds, unattended mode and ship checks: same reference.
6. Trust Git and gate records, not reports. Merge, push, deploy and install only via `preauth do`; allow means act without asking. After merges one agent runs `suite-gate.py affected --base <batch start> --purpose post-merge`. Close agents with `close-agent.py` once merged.
7. Record reviews and problems per [review](references/review.md).
8. QA tests UI through the real UI and maps each requirement and changed path to PASS, FAIL, UNPROVEN or NOT_EXECUTED. Changed visuals need [visual acceptance](references/visual-acceptance.md).
9. Close the Spec when all children are closed with nothing FAIL or UNPROVEN in scope. ADRs for lasting decisions. Commits cite `#N`.
10. Tell the user only questions, decisions and milestones. To deliver or cancel: run `preauth report` and `close-agent.py scan`, note unreported advisor settlements, `session deactivate` (only a user-cancelled round with open work uses `--force-unfinished --reason`), then end with a report containing all three.

The last line of every turn: `DONE: <result>`, `DECIDE:`, or `NO REPLY: <status>` after `watch wait` or `watch alarm`.

To ask the user or have them act, end the reply like this. The hook makes the card, blocks the ticket's row and starts the vote:

```markdown
## <question or action, 40 characters>
<one sentence with ticket>

- A. <option>（建議）
- B. <option>

DECIDE:
```

Actions need no options. User-only checks list outcomes without （建議）. `DECIDE: row N` (or `none`) names the waiting row. [`L ask`](references/questions.md) covers ticket and Spec confirmation, `--action` and must_ask subjects; then `DECIDE: D1 r1`.

/lat-handover changes controllers. Setup: [hook setup](references/hook-setup.md).
