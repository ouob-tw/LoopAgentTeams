# Installing LAT 2

## The skill set

From a LoopAgentTeams checkout, run

```sh
uv run --no-project python scripts/install-skills.py --skill lat hcom-spawn three-tier-testing lat-handover retro-log
```

It installs for Claude Code and Codex only and checks both clients' copies byte for byte against one tested Git snapshot. On any reported problem, fix it and rerun the whole command before switching.

## Client hooks

Run `lat.py session install --client codex` and `--client claude` from the installed lat scripts. Restart each client and confirm the router in `/hooks` (Codex also needs the command trusted there).

For Antigravity (agy), run `agy-hook.py install` from the installed host-guard scripts instead and start a new agy session. The same checks run there, with these differences:

- agy sends no event for a resumed conversation. The first prompt under a new agy process reloads the rules and ledger instead. A compacted conversation is not detected: read this skill and `ledger show` again if the rules are gone.
- HCOM cannot wake an idle agy. Activation inside HCOM starts the watcher (for other clients, also inside Herdr), which wakes it for unread messages within about a minute unless its input box holds a draft. The watcher finds the controller by client and session, so it keeps waking one that was resumed under another HCOM name. If messages stay unread, check `watch status`.
- Ticket links are checked only for active controllers.

若要在看板回答 agy 的選單提問，請從看板發布目錄執行 `uv run --no-project python board/hooks/board-ask.py install --client agy --preview`，預覽後去掉 `--preview` 安裝。重新開啟 agy 後生效。看板的安裝指令只管理 `board-ask`，host-guard 的安裝指令仍管理 LAT 的工作規則。

The router also starts LAT from the user's prompt: `/lat` (Codex also `$lat`) activates LAT. In a workspace with `.lat/`, an inactive user-facing session may change up to 3 files and 100 lines (added plus deleted) of the workspace's repository in one conversation. Files already uncommitted when it began, ignored files, `.lat/` and anything outside the repository do not count. Past the limit only a fixed list of read-only commands and edits outside the repository run. After a change request, merging, pushing, deploying and installing also wait for LAT. HCOM agents, sub-agents and the board's automation agents (`HCOM_TAG` `auto-…` or `autochk-…`) are exempt.

At the warning or block, the agent presents two choices, `啟動 LAT` and `不用 LAT，直接改`. The first uses the existing activation command. The second turns off auto-start for the conversation, like typing `不用 LAT`. Put `.lat/autostart-off` in the workspace to turn off the guard for all sessions there.

Claude Code uses `AskUserQuestion`, and interactive Antigravity uses `ask_question`. Codex uses `request_user_input` when its mode allows it, or `request_user_input_async` when its model exposes that tool. The hook receives blocking card answers in `PostToolUse`; Codex delivers asynchronous answers as user messages. Clients without an available native question tool ask in text. After upgrading, rerun the hook installer for each client as described above so it registers the answer matchers, then restart the client.

在看板回答 agy 的啟動選單時，看板會在填回答案前把「不用 LAT，直接改」記到該對話。「啟動 LAT」仍由 Agent 依照啟動指令執行。

On Stop the router also holds a reply to the user that names tickets (`#N`) without a link, with or without LAT, and hands the model the finished `票號連結：…` line to add; it holds once per turn, and a reply that already holds any ticket link passes. The ticket repo comes from the workspace's `docs/agents/issue-tracker.md` and the highest ticket number from `gh`, once a day; without either, nothing is checked. HCOM workers, board automations, sub-agents and print-mode runs are never checked.

Also register the hcom-spawn hooks (see that skill) and suite-gate's hook with `suite-gate.py install --client claude` and `--client codex`. Projects without the gate's pre-push hook get it with `suite-gate.py install-pre-push --repo <path>`.

## Restart a watcher after upgrading

An existing watcher keeps running the code it loaded at startup. This also applies to other clients: only a restarted watcher keeps the Herdr binding on a controller's pane after the pane moves and follows a controller resumed under another HCOM name. After installing the update, set `workspace` to the active controller's workspace and `owner` to the `agent` in its session record, which stays the same when the HCOM name changes. Use the lock to identify the old watcher even when its first poll failed before it could save its PID.

```sh
lat="$HOME/.agents/skills/lat/scripts/lat.py"
workspace=$(realpath -- "$workspace")
lock="$workspace/.lat/v2/watch/$owner/run.lock"
uv run --no-project python "$lat" watch status --workspace "$workspace" --orchestrator "$owner"
lslocks --json --notruncate --output PID,TYPE,MODE,PATH |
  jq --arg lock "$lock" '.locks[]? | select(.type == "FLOCK" and .mode == "WRITE" and .path == $lock) | .pid'
```

For the PID returned by the lock query, use `ps -ww -p <PID> -o args=` to verify that it runs `lat.py watch run` with the exact workspace and orchestrator. Send `kill -TERM <PID>` only after that check. Wait for it to exit and confirm `flock -n "$lock" true` succeeds before you start the replacement. If the query returns no PID, check that the lock is free before starting. If the lock is still held and you cannot verify its owner, investigate the holder before proceeding.

```sh
nohup uv run --no-project python "$lat" watch run --workspace "$workspace" --orchestrator "$owner" </dev/null >/dev/null 2>&1 &
```

Repeat the lock query and `watch status` after startup. Confirm the new lock holder matches the status PID, `running` is `true`, and `failure` is absent. Check again after the next poll to confirm `checked` advances.

## DECIDE, NO REPLY, and DONE

Use `DECIDE: <ID> r<N>` once per question opening in the controller conversation. A new revision, reopening with `L ask --reopen`, or handover allows another announcement. The first passing reply records the announcement with its board report. Follow the ticket-link prompt to finish a deferred report. A continuation of the same reported DECIDE keeps its original report. On later turns, `NO REPLY: 等待 D1` names the announced question without a registered wait. An advisor vote, a submitted answer awaiting recording, or a registered active wait or alarm also allows `NO REPLY:`. `DONE:` requires those questions and waits to clear. An agent wait follows the watcher's reply and deadline rules.

With a local key, the Stop hook masks suspected credentials and sends up to the last 4,000 characters of an eligible `NO REPLY:` or `DONE:` message to OpenRouter. Naming an announced pending question in the `NO REPLY:` summary skips the model. On the first Stop, both the uncaptured user action check (0.7) and unfinished work check (0.6) share a two-second limit. A `DONE:` sent after another Stop warning still gets the unfinished work check. After an unfinished work warning, continue the work, wait with `NO REPLY:`, or resend `DONE:` if the assignment is complete. Pending questions, active waits, and the delivery ledger are still checked on retry. A missing key, failed request, or timeout allows `DONE:` through the corresponding model check. `NO REPLY:` keeps its summary wording fallback.

After the user approves access to the stored OpenRouter key, create `~/.config/lat/openrouter.env` (under `$XDG_CONFIG_HOME/lat` when set) outside the repository. The hook expects mode `600` and one `OPENROUTER_API_KEY=value` line. Replace the placeholder with the approved password-manager item name and match the hook's configuration directory.

```sh
pd run --item 'OPENROUTER ITEM' --field password=KEY -- sh -c '
  umask 077
  set -C
  dir=${XDG_CONFIG_HOME:-"$HOME/.config"}/lat
  mkdir -p "$dir" && printf "OPENROUTER_API_KEY=%s\n" "$KEY" > "$dir/openrouter.env"
'
```

The local log at `${XDG_STATE_HOME:-$HOME/.local/state}/lat/noreply-decisions.jsonl` contains the UTC timestamp (`ts`), model, probability, cost, latency and any fallback reason.

## Git hooks

The global `pre-push` in `$(git config --global core.hooksPath)` must run this check before the repository hook:

```sh
lat="$HOME/.agents/skills/lat/scripts/lat.py"
if [ -f "$lat" ]; then
  feed | uv run --no-project python "$lat" preauth pre-push "$@" || exit 1
fi
```

It refuses held commits and controller pushes that `preauth do` did not start. Never use `--no-verify`. The commit-msg hook (`lat-commit-ref.py`) checks that ticket-branch commits cite the ticket.

## Advisor setup

Check that `hcom-spawn/scripts/spawn.py plan advisor-codex`, `plan advisor-claude` and `plan advisor-claude-unattended` print the expected models. LAT runs Codex, Claude and Antigravity in parallel for each advisor vote.

Antigravity uses [agy](https://antigravity.google/docs/cli/getting-started): install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, put `~/.local/bin` on the controller's PATH, run `agy login` interactively and confirm `agy models` lists the model that `hcom-spawn/scripts/model_config.py show` prints under `uses["agy-advisor"]`. LAT calls `agy --model <that model> -p <prompt>`. If agy is unavailable, including when it runs out of quota, Codex and Claude both have to agree. See [Questions and advisors](questions.md#categories) for the voting rules.

## Board helper

Save the current `LAT_BOARD_HELPER_COMMAND`, set it to the JSON array
`["uv","run","--no-project","python","/absolute/path/to/lat/herdr-panel/lat_panel.py"]` with the installed path, set `LAT_BOARD_LAT_DIR` to the absolute installed `lat` directory and restart the board service. The board appends `board` and the subcommand. Keep the Herdr bindings. `session activate` registers the controller on the board when run inside Herdr and `session deactivate` removes it; outside Herdr it prints a hint and the board will not list that controller.

`lat-unattended.py` handles scheduled task grants. To go back to another helper, restore the saved command (unset it for the default) and restart.

## Project settings

Activation creates missing project settings and lists each file it wrote. If a public GitHub repository needs a private issue tracker, announce the pending decision printed by activation. Use `lat.py session setup-project --workspace DIRECTORY` to write missing settings without starting a session.
