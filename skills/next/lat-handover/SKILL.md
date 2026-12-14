---
name: lat-handover2
description: Transfer an active LAT 2 controller only when the user explicitly requests a controller change. A request for notes alone does not authorize a transfer.
---

Stop on any failed step and report to the user instead of closing yourself.

1. Stop dispatching new work; running agents keep working.
2. Write a /handoff document if it helps. Give the successor the workspace and ledger paths, pending decisions, panel binding, live agents with roles and awaited replies, unsent briefs, review evidence, services you started or stopped, the user's instructions and every unfinished item, including work outside LAT.
3. Launch the successor with /hcom-spawn2 in the same workspace, with your client and model unless told otherwise. Its brief: read the handoff, activate /lat2 with its own session and HCOM name, and reply with its full HCOM name, any gaps in the handoff and its Herdr tab ID (`echo "$HERDR_TAB_ID"`).
4. Answer its questions until it confirms. If it fails to start or stays silent, stay controller and tell the user.
5. Run `uv run --no-project python <lat-handover2>/scripts/tab-to-front.py TAB_ID` if a tab ID exists; report a failure and continue.
6. Tell the user who took over, where the notes are and what remains. If something would be left without an owner, ask the user before step 7.
7. Last action: `uv run --no-project python <lat2>/scripts/lat.py handover --client CLIENT --successor FULL_HCOM_NAME --close-self` (omit `--close-self` without Herdr). It notifies every agent on the ledger, refuses until the successor is active, and closes your pane. If it fails, check the printed record and notification status before retrying.
