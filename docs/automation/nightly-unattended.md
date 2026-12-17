# Nightly unattended round: triage and fix known tickets

Brief for the LAT controller the board's automation task 「每晚處理已知問題」 opens every day at 03:00 (Asia/Taipei). The board has already told you to turn on the unattended grant from the task settings (`create --source board-task`); do that first. The grant's goal and done conditions are the round's goal; this file says how to reach them. Run the round by the LAT skill as usual, in unattended mode (LAT `references/questions.md`, section "Unattended mode"): the advisors decide what the grant lets them; anything else that needs the user goes out as a question card (`DECIDE:`) as in manual mode, and you keep working on what does not depend on it. The board shows such a run as waiting for the user's answer, not as failed.

Tracker: `ouob-tw/LoopAgentTeams-work` (see `docs/agents/issue-tracker.md`). Labels: `docs/agents/triage-labels.md`.

## 1. Triage first (no code changes)

For every open issue labelled `needs-triage`:

```bash
gh issue list -R ouob-tw/LoopAgentTeams-work -l needs-triage --state open --json number,title,createdAt --limit 200
```

Follow /triage: write the agent brief into the issue (problem, decided approach, acceptance as `- [ ]` checkboxes, out of scope), then label it `ready-for-agent` and drop `needs-triage`; when the issue cannot be specified without the user, label it `needs-info`, comment what is missing, and drop `needs-triage`. Do not change code in this step. Tickets triaged tonight may be picked in step 2.

## 2. Fix at most 3 tickets

Tracker steps go through `scripts/nightly-tickets.py` (run from this repo with `uv run --no-project python scripts/nightly-tickets.py …`); it holds the pick order and the hold label.

1. `pick` prints tonight's tickets (at most 3, in order). Fix only those.
2. `hold <N>` before any work on ticket N, so a round cut short (time limit, quota) still leaves it skipped.
3. Fix N by the LAT short flow up to a merge into `dev`, then `release <N>`. Push only as the pre-authorization allows; never push `main`, deploy production or install anything on the host.
4. N failed: `blocked <N> --reason '<what the user should fix>'`, cancel its unfinished ledger rows (`ledger cancel <row> --reason`), and go on to the next ticket.
5. N waiting on the user: `blocked <N> --reason '<what the user should decide>'`, ask with a question card as unattended mode says (its ledger row stays blocked until the answer), and go on to the next ticket.

Tickets from the test gate (`test-cleanup`) and retro-log are ordinary tickets; never take entries from the retro feedback store.

## What fails the round and what does not

Only these end the round with `FAILED:`: the unattended grant cannot be created (do no work then), or no step could start at all. Quota and the time limit stop the round as below.

Never relaxed: no work without the grant; no push to `main`, production deploy, host install, data deletion or paid action; anything outside the grant goes to the user as a question card.

Everything else is recorded and the round goes on: one issue that cannot be triaged (label it `needs-info` with a comment), one ticket that fails or waits on the user (steps 2.4 and 2.5), a warning or a failed side step that no done condition needs (for example the board binding outside Herdr, or a retrospective that cannot be written: `retro-done --skip-retro --reason`). List each in the delivery report as not done, with its reason.

## 3. Finish

Deliver as LAT says, with the `preauth report` output in the delivery report, then deactivate the round. Your last reply's last line is only `DONE`; on failure `FAILED: <reason>`. If a question card still blocks a row once all other work is done, the round cannot deactivate yet: end with the pending IDs as LAT prints them (`DECIDE: D1 r1, D2 r1`) and wait (the board shows the run as waiting for the user); after the answer, `ledger unblock` the row and finish. While waiting on your agents, end turns with `NO REPLY:` as LAT says. Never end with `ASK:`.

Stop when quota runs out or the 6-hour limit is reached (the grant ends at its limit and the board stops the run then).
