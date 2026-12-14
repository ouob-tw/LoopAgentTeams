---
name: hcom-spawn2
description: Use with LAT2 to launch, verify, resume and close HCOM agents, handle stalled clients and clean up confirmed leftovers.
---

# Delegate through HCOM

Run scripts with `uv run --no-project python` from this skill's `scripts/` directory, or use absolute script paths from the task workspace.

1. Write a separate Markdown brief per launch. Include goal, acceptance checks, skills, workspace, scope, collaborators, stop conditions and where to report evidence. Require English, addressed HCOM messages and no start acknowledgement. Nobody reads the agent's terminal. Report results or blockers via HCOM. After three failed fix-and-verify rounds on one target, report evidence and the next hypothesis.
2. Pick the task by work type. Use `security` for security changes, `mechanical` for fully specified edits, and a complex variant when design decisions remain. Use `qa --qa SCENARIO` if any acceptance check involves passkeys, virtual authenticators or session boundaries. See [model routes](scripts/models.json) and `spawn.py plan --help`.
3. Preview the route, then launch from the working directory. Use a tag starting with your own name. Pass a user request for just a vendor as `--vendor claude` or `--vendor codex`. Use `--model` only for an explicit user choice after verifying the ID and supported effort. Pass the calling skill's choice separately as `--skill-model`. Use `--cap` for an effort ceiling.

   ```sh
   uv run --no-project python scripts/spawn.py plan review
   uv run --no-project python scripts/spawn.py spawn review --name "$HCOM_INSTANCE_NAME" --tag "$HCOM_INSTANCE_NAME-review" --brief /absolute/job.md
   ```

4. Record full name, session ID, directory and results. Verify actual settings in the terminal or latest session record when background verification is inconclusive. Use the saved `job.md.route.json` for escalation. If the analyst model is unavailable, use `--unavailable`. Stop at the end of the route and report.
5. Resume with `spawn.py resume NAME_OR_SESSION_ID --name CALLER`. Verify the restored conversation, directory, model, effort and permissions. HCOM replays saved flags. Missing launch records require manual inspection.

## Hooks and monitoring

Register `block-broadcast.py`, `block-start-ack.py` and `spawn-guard.py` as PreToolUse checks on shell commands. Address messages to `@name` or `@tag-`. Read all `hcom listen` output because delivery marks messages read.

For raw launches, prefix the command with `HCOM_TASK=review` (or another route) to enforce its model and effort. Use `HCOM_VENDOR`, `HCOM_QA`, `HCOM_CAP`, `HCOM_SKILL_MODEL` or `HCOM_UNAVAILABLE=1` as needed. Only an explicit verified user selection warrants `HCOM_USER_MODEL=exact-id`. Without a declared task the hook checks membership across default routes. Prefer the wrapper, which applies the same routing before calling HCOM.

The stall watcher can import `screen.classify(data)` or pipe JSON to `screen.py`. Pass `client`, terminal `lines`, prompt fields and HCOM status fields. For Claude primary notices supply `claude_notice` from `current_claude_quota_notice(transcript)`. The result is null or an issue with `kind`, `line` and `reset_time`. Report login failures to the user without typing. Inspect crashes before resuming. The launch watcher handles Codex capacity while its coverage marker is live.

On current Codex quota stops, verify CPA in the latest applied settings, resume through CPA if needed and retry once. Only a fresh quota failure on CPA warrants handing unfinished work to Claude (Astra to Opus or Fable, Sol or Terra to Sonnet). On Claude quota exhaustion hand backend implementation to Codex Sol, otherwise ask the user. Report unknown providers and API errors. Never spend credits or redeem resets.

## Finish

Close only your own agents after verifying and recording results, with no pending work, dependencies, running commands or request to keep them. Preserve transcripts and worktrees.

- `close-agent.py agents --name CALLER TARGET` accepts names or `tag:EXACT_TAG`. Check any remaining names or panes on failure.
- `close-agent.py panes` previews idle leftovers. Add `--close` to recheck and close them.
- Run `close-agent.py reap --trigger periodic` during work to record live owners. After closing, use `reap --agent NAME` for confirmed leftovers. Use `scan` to inspect uncertain cases and `keep --help` or `release --help` for time-limited exceptions.
