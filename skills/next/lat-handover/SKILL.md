---
name: lat-handover2
description: Transfer an active LAT 2 controller only when the user explicitly requests a controller change. A request for notes alone does not authorize a transfer.
---

Pause dispatch. Decide whether a /handoff document would help. Give the successor the workspace and ledger paths, pending decisions, panel binding, live agents and roles, unsent briefs, review evidence, service changes, user instructions and outstanding work.

Use /hcom-spawn2 in the same workspace with the current client and model unless directed otherwise. Have the successor read the handoff, activate /lat2 with its own session and HCOM name, and confirm ownership and its Herdr tab ID. Resolve gaps before retiring. If available, run `uv run --no-project python <lat-handover2>/scripts/tab-to-front.py TAB_ID`. Report any tab move failure and continue.

Tell the user who is taking over, where the notes are and what remains. As the last action run `uv run --no-project python <lat2>/scripts/lat.py handover --client CLIENT --successor FULL_HCOM_NAME --close-self`. Without Herdr omit the closing flag. If the command fails, check the printed record and notification status before retrying. Never close a pane on failed takeover.
