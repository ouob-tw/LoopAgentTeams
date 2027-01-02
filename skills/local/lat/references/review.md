# Review

## Grades

Every finding carries one grade:

- 甲: happens in ordinary use, such as lost keystrokes, blocked input or a feature that does not work. In security, data deletion and login work, a variant form someone could plausibly write counts as ordinary use.
- 乙: loses or leaks data.
- 丙: needs rare timing or a deliberate action.

A 甲 or 乙 finding states the ordinary user action, the file:line it reaches and the wrong result; one that cannot is 丙. Before acting on 甲 or 乙, walk that trigger in the code; if it does not hold, record it as 丙 with one line on why.

## Code review

- Review covers the whole change. Commit first if the reviewer compares against HEAD. Later rounds review only the fix diff; merge commits are not reviewed.
- Only 甲 and 乙 are fixed; 丙 goes to the ticket as a known limitation.
- Record every round on the implementation row while it is still open (the implementer cannot mark it done without one) with `ledger review-result --row <impl row> --reviewer NAME`. Add `--final` for a final candidate and one `--finding '<grade>:<text>'` per finding (or `--clean`). Record each review while the reviewed commit is checked out.
- Every third distinct final commit with a 甲 or 乙 finding prompts a reminder (3, 6, 9, …). Reviewing the same commit again does not repeat it. The row and its dependents stay unblocked so fixes can continue. The controller decides whether to keep fixing, seek an advisor vote or ask the user. To start a question, see `lat.py ask --category other --subject none --row <id> --authority '...'`.
- Problems found by QA, after merge, by a suite or after deploy: `ledger problem --row <an open row> --finding '<grade>:<ticket that caused it, stage, one line>'` on the QA row before it is done, or on the row opened for the fix.
- After a correction or retraction, use `ledger problem-update ID --superseded REPLACEMENT` or `--withdrawn REASON`, even after the row closes. The original stays on record.
- For automatic merge, give `preauth check --action merge --branch BRANCH --commit SHA` a completed implementation with an independent final review, a passing pre-merge summary and no open 甲 or 乙. Complete QA on that commit (checked out at QA start or given with `done --commit`) unless the confirmed tiny change touches only docs or tests.
- To move a tiny ticket to the normal flow, run `ledger leave-tiny <row> --reason TEXT` with any row of it; done rows are fine and their work is not redone. The merge then needs QA whatever the change touches. A final independent review of the exact commit still counts; the tiny confirmation does not. `--tiny` is refused once the ticket has a normal implementation, QA or QA draft row.
- `L dispatch --stage review --base-commit BASE` prints whether one reviewer (Standards) or two (Standards and Spec) suits the change size.

## Spec review

Review every Spec before asking the user to confirm it. Skipping is allowed only when all three hold: one ticket, no data or file format change, one module; write the reason as `- skip-review: <reason>` in the Spec. A user's explicit choice overrides both.

Dispatch a fresh reviewer with stage `spec-review` from the other vendor than the Designer (add `--vendor claude` when the Designer is Codex). If that vendor is unavailable, use a fresh same-vendor reviewer and say so in the report. Give it only original material: the Spec issue, the decision records holding the user's answers, the glossary and ADR locations, and read-only access to the project. Do not pass the Designer's summary. The reviewer reports problems and does not edit.

The reviewer checks:

1. Faithful: matches what the user said and decided, nothing missing or added.
2. Clear: nothing ambiguous or contradictory enough to be built two ways.
3. Feasible in this project's actual code and setup.
4. Verifiable: each criterion has a visible result, including failure and recovery.
5. Consensus matches the body and covers scope, non-goals, costs and risks in plain words.
6. Only when login, sessions or outside access change: every login has a logout and a way to revoke a device or session, and no response an anonymous visitor can get shows host paths, account names, internal addresses or host commands.
7. Only when a rule reads outside data (a file format, a third-party reply, device output): it cites a captured real sample, including a real empty or error reply. Without one the rule is listed as unverified.
8. Only when the user acts and waits (keys, buttons, voice): each entry point the user named has its own trigger and result in their words, and a time bound.

Conflicts with the user, missing or added requirements, ambiguity, infeasibility, unverifiable criteria and a missing item 6, 7 or 8 are 甲; wording is 丙. The reviewer reports a table `ID | grade | Spec location | basis | problem | fix` and a final verdict line. The Designer fixes each item; a fix that changes requirements becomes a question. Return fixes to the same reviewer, who rechecks only the previous items and the changes. Record each round with `review-result --row <spec-review row>`; the reviewer marks its row done only after the last round.

Post each round and each fix note as comments on the Spec issue. The confirmation question records in one line how many rounds it took to pass, how many items remain open with both sides' views, or why the review was skipped.

On rounds 3, 6, 9 and so on, a 甲 or 乙 finding prompts a reminder. The row and its dependents stay unblocked so the Designer can keep fixing and the reviewer can recheck. The controller decides whether to continue, seek an advisor vote or ask the user with `lat.py ask --category other --subject none --row <id> --authority '...'`.
