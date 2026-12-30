---
name: hcom-spawn
description: Use with LAT2 to launch, verify, resume and close HCOM agents, handle stalled clients and clean up confirmed leftovers.
---

# Delegate through HCOM

`S` = `uv run --no-project python <hcom-spawn>/scripts/spawn.py`; the other scripts sit beside it. Inside LAT 2, `lat.py dispatch` writes the brief and prints the `S spawn` command; use it instead of the steps below.

## Pick the route

Name the task type; the tool picks model and effort, and the launch hook rejects anything else. `S plan <task>` prints the current escalation order.

| Task | Use when |
|---|---|
| `frontend` | UI work with clear scope |
| `frontend-complex` | Cross-module UI, unknown cause, own design choices |
| `backend` | Clear scope, known cause |
| `backend-complex` | Cross-module, unknown cause, design of data or interfaces |
| `mechanical` | Fully specified edits, no design decisions |
| `security` | Touches login, permissions, secrets, crypto or input validation |
| `review` | Any code review |
| `qa` | Acceptance testing |
| `analyst` | /analyst; add `--unavailable` when its first model is not available |

`backend-complex` needs `--complex-reason modules|interface|unknown-cause` (3+ modules; data or interface change; cause still unknown after one attempt); without one of these, use `backend`. When unsure between two types, pick the higher one. A mechanical agent that finds the Spec incomplete stops and reports so you can move it up.

- Use `--qa SCENARIO` when an acceptance check involves passkeys, virtual authenticators or session expiry, revocation or anonymous access.
- The user's choice wins: `--vendor claude|codex` when they only name a vendor, `--model ID` for a named model (verify the ID and its efforts first; Claude launches even with a wrong ID). Pass a calling skill's model as `--skill-model` with its alias (`opus`, `astra`), an effort ceiling as `--cap`.
- agy (Antigravity) has no route: use it only when the user names it, with `--vendor agy --model ID` (IDs from `agy models`, without the effort suffix). The tool turns its approvals off only when agy's hooks run host-guard; otherwise it says so and agy asks for each approval.
- `S spawn` saves the route beside the brief as `<brief>.route.json`. `lat.py dispatch` saves it too, and the command it prints launches that record (`--recorded`), so later settings changes leave the row alone.
- The user changes models on this host: `uv run --no-project python <hcom-spawn>/scripts/model_config.py` with `show`, `set models.opus <model>`, `restore models.opus` (`--help` has the items, the file format and the output). Change them only when the user asks. Tell the user when a launch prints a line starting with 「模型設定：」: their settings file needs fixing.

## Launch

1. Write the brief as a Markdown file the agent can read: goal and completion evidence, scope and what not to touch, working directory, skills to load, other agents and who does what, report contents and recipient. Do not say "read only these files"; list the skills instead.
2. Brief rules every agent needs: report to you with `hcom send @<you>`, never broadcast; English between agents; nobody reads its terminal; no start acknowledgement; after three failed fix-and-verify rounds on one target, report the evidence and next hypothesis.
3. For a task in the user's logged-in browser, add: click through simple "not a robot" checks; stop for passwords, codes and puzzles that fail once; the product's own login checks follow its Spec.
4. Run from the working directory:

   ```sh
   S spawn review --name "$HCOM_INSTANCE_NAME" --tag "$HCOM_INSTANCE_NAME-review" --brief /abs/job.md
   ```

   If hcom's database is locked for a moment, `S spawn` clears the failed agent and its pane and retries up to 3 times (about 10 s). Wait for it to exit and use the last name it prints; ignore `[hcom-launcher]` failure messages for the earlier names.

   Tags start with your name; one tag per task. Follow-ups use `hcom send @<agent> --name <you>` (`--file` for code or multiple lines).
   For an `--intent inform` message, above all one to several agents, send through `uv run --no-project python <hcom-spawn>/scripts/send.py` with the same arguments: it retries a locked database and says who did not get the message. Each recipient gets its own message.
5. A background watcher checks the model, effort and permissions on screen (for agy only the permissions, from its log) and reports mismatches; it types `Continue` once on a Codex capacity screen and tells you if that has not helped after 5 minutes. If it cannot confirm a setting, check `hcom term <agent>` or the latest session record yourself, and report unconfirmed settings as unconfirmed.

## Where agents open

`S spawn` opens in the Git project's Herdr workspace. `S resume` uses project placement when the former workspace is unavailable. A worktree counts as its main project. A folder outside Git is its own project. The home folder and temporary folders stay in the current workspace.

`W` = `uv run --no-project python <hcom-spawn>/scripts/workspace.py`.

- Order: the user's mapping, a workspace named like the project folder (ignoring case, lowest number), a workspace where the project's panes are at least half and at least two, else a new one named like the folder.
- Mapping: `~/.config/hcom-spawn/workspaces.json` (under `$XDG_CONFIG_HOME` when set), such as `{"/home/u/kiosk": "Shop", "docs": "w4"}`: project path or folder name to workspace label or id.
- Stay in the current workspace only when the user asks: prefix the command with `HCOM_WORKSPACE=current`. When the user names another workspace, add its id: `HCOM_WORKSPACE=current HERDR_WORKSPACE_ID=<id>` with `--terminal herdr`.
- Open a lead: `W lead <folder> --client claude|codex|agy --prompt '<first message>' --name "$HCOM_INSTANCE_NAME"`. It keeps the client's own model unless `--model` is given. Approvals are off by default (agy only while its hooks run host-guard); add `--ask-approvals` only when the user wants the lead to ask.
- The hook refuses a raw `hcom` launch, `hcom r` (judged by the session's folder) or `hcom f` (by the current folder or `--dir`) that would open in another workspace and prints the command to run instead. It judges only a command that is one plain `hcom` launch, at most after one `cd` and `env -u`/VAR=value prefixes; anything else (other shell syntax, other devices, headless runs) passes with one line. `mass-resume.py` returns agents to their recorded workspaces.
- If the tool says a started agent is not in the chosen workspace, it is running: check it, do not launch another.

## While it works

- Read `hcom listen` output in full; delivery marks messages read. For a fixed delay use `timeout N tail -f /dev/null || true`, not `sleep`.
- Stuck means two different approaches without progress, or the three-round report. Move to the next step of the saved route, never skipping. Same model with a higher effort: close it and resume with `hcom r <agent> --go --name <you>` plus `--effort X` (Claude) or `-c 'model_reasoning_effort="X"'` (Codex). A different model: launch a new agent with a hand-off of goal, state, evidence, ruled-out approaches and the next hypothesis. At the end of the route, report.
- Resume a closed agent with `S resume <name or session ID> --name <you>`. It replays the saved flags and restores the tab name and workspace from Herdr or the board's last record. To choose a workspace explicitly, prefix the command with `HCOM_WORKSPACE=current HERDR_WORKSPACE_ID=<id>`. If HCOM opens in the focused workspace, resume moves the pane to the chosen workspace before renaming its tab. From a service, resume uses Herdr's default socket when it answers. Read the placement and rename messages, then verify the conversation, directory, model, effort and permissions. A restoration warning can accompany a successful resume.
- Single and mass resume keep the stopped agent's tag, including an empty tag. They replay a saved model flag as-is. For Claude and Codex sessions without one, they pass the last model ID recorded in the stopped session's transcript. If the model cannot be verified, find the full model ID and pass it to a manual resume with `--model ID`.
- After a mass stop, use [mass-resume.py](scripts/mass-resume.py) with `--from` and `--to` UTC timestamps to preview affected LAT controllers. Add `--resume` to resume them with their recorded Herdr workspaces and tab names. A workspace marked `already resumed` may not be the original, nor one whose pane was last confirmed well before the stop (a running watcher refreshes the time about every 10 minutes) or is `unconfirmed`. Agents without a LAT session are listed separately for manual recovery only. Use the printed command only after a fresh preview. A dash means the latest stop or the live agent list prevented verification. Read the note before proceeding.
- Codex quota stop in the current turn: confirm the provider is `cpa` in the latest applied settings (resume with `-c 'model_provider="cpa"'` if not) and continue once. A fresh quota stop on CPA hands unfinished work to Claude (`--vendor claude`). Claude quota exhaustion hands backend implementation to `backend --vendor codex` or `backend-complex --vendor codex`; anything else goes to the user. Never buy credits or redeem resets.
- Report login failures to the user without typing for the agent. Pressing keys or picking menu options for an agent is deciding for it: only do what the brief authorizes, and check the screen after each key.
- If your own HCOM identity drops, `hcom start --as <you>` when `hcom list <you> -v` shows hooks bound; otherwise the user restarts you with `hcom r`. Then read the events you missed before continuing.

## Finish

Close your own agents once results are verified and recorded, nothing is pending or running, their resources are cleaned or handed over, and the user has not asked to keep them. Preserve transcripts and worktrees. Report only agents you leave open and why.

- `close-agent.py agents --name <you> NAME|tag:EXACT_TAG` closes and verifies. On failure, deal with each name or pane it lists.
- `close-agent.py panes` lists idle empty panes; add `--close` to close them.
- `close-agent.py reap --agent NAME` right after closing an agent closes the services it left. `scan` lists the rest; `keep --help` and `release --help` handle time-limited exceptions.

## Hooks

Register `block-broadcast.py`, `block-start-ack.py` and `spawn-guard.py` (which also checks the workspace) as PreToolUse checks on shell commands. A raw `hcom N <client>` launch needs `HCOM_TASK=<route>` (`HCOM_COMPLEX_REASON` for `backend-complex`, and `HCOM_VENDOR`, `HCOM_QA`, `HCOM_CAP`, `HCOM_SKILL_MODEL`, `HCOM_USER_MODEL`, `HCOM_UNAVAILABLE=1` as above); prefer `S spawn`.

With the LAT OpenRouter key configured, the acknowledgement hook sends masked text from eligible
short or acknowledgement-like launcher messages to OpenRouter. Prefix a send with `ACK_GUARD=off`
to skip the check.
