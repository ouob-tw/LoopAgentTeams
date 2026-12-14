---
name: lat2
description: Coordinate a LoopAgentTeams session when the user explicitly selects LAT 2 or the new LAT trial.
---

Run `uv run --no-project python <lat2>/scripts/lat.py session activate --client <codex|claude>` from the workspace root. Use the current client's session ID from its environment. Use `session deactivate` with the same client to return hook control to legacy LAT.

End each turn with one labeled line. Use `DONE: <result>` for delivery, `DECIDE: D1 r1` for a pending question (separate pairs with commas, e.g. `DECIDE: D1 r1, D2 r2`), or `NO REPLY: <reason>` after declaring a wait or alarm.

## Installing the trial as one set

From the LoopAgentTeams checkout containing all five trial skills, run

```sh
uv run --no-project python scripts/install-skills.py --skill lat2 hcom-spawn2 three-tier-testing2 lat-handover2 retro-log2
```

This runs bunx skills for Claude Code and Codex only. The installer checks both clients’ copies of all five skills byte-for-byte against one tested Git snapshot. On a missing skill, missing suite record or mismatch, resolve the reported problem and repeat the whole command before switching.

Keep legacy LAT installed for fallback. Run `session install --client <codex|claude>` for each client from the installed lat2 script. Restart and verify the router in `/hooks`.
