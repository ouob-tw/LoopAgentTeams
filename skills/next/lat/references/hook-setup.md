# Installing LAT 2

## The skill set

From a LoopAgentTeams checkout containing all five trial skills, run

```sh
uv run --no-project python scripts/install-skills.py --skill lat2 hcom-spawn2 three-tier-testing2 lat-handover2 retro-log2
```

It installs for Claude Code and Codex only and checks both clients' copies byte for byte against one tested Git snapshot. On any reported problem, fix it and rerun the whole command before switching. Keep legacy LAT installed for fallback.

## Client hooks

Run `lat.py session install --client codex` and `--client claude` from the installed lat2 scripts. The router hands each hook to LAT 2 for sessions activated with LAT 2 and to legacy LAT otherwise. Restart each client and confirm the router in `/hooks` (Codex also needs the command trusted there).

Also register the hcom-spawn2 hooks (see that skill) and suite-gate's hook with `suite-gate.py install --client claude` and `--client codex`. Projects without the gate's pre-push hook get it with `suite-gate.py install-pre-push --repo <path>`.

## Git hooks

The global `pre-push` in `$(git config --global core.hooksPath)` calls legacy LAT. Add the LAT 2 check after it, before the repository hook runs:

```sh
lat2="$HOME/.agents/skills/lat2/scripts/lat.py"
if [ -f "$lat2" ]; then
  feed | uv run --no-project python "$lat2" preauth pre-push "$@" || exit 1
fi
```

It refuses held commits and controller pushes that `preauth do` did not start. Never use `--no-verify`. The legacy commit-msg hook (`lat-commit-ref.py`) keeps checking that ticket-branch commits cite the ticket.

## Advisors and the third vote

Check that `hcom-spawn2/scripts/spawn.py plan advisor-codex`, `plan advisor-claude` and `plan advisor-claude-unattended` print the expected models. Advisors run Codex and Claude in print mode.

The third vote uses [agy](https://antigravity.google/docs/cli/getting-started): install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, put `~/.local/bin` on the controller's PATH, run `agy login` interactively and confirm `agy models` lists `gemini-4-hydrogen-medium`. LAT calls `agy --model gemini-4-hydrogen-medium -p <prompt>`. Without it, deadlocks go to the user.

## Board helper

Save the current `LAT_BOARD_HELPER_COMMAND`, set it to the JSON array
`["uv","run","--no-project","python","/absolute/path/to/lat2/herdr-panel/lat_panel.py"]` with the installed path, leave `LAT_BOARD_LAT_DIR` unchanged and restart the board service. The board appends `board` and the subcommand. Keep the Herdr bindings; register a new controller with the helper's `bind --help`.

Keep legacy LAT at `LAT_BOARD_LAT_DIR` (default `~/.agents/skills/lat`) while its controllers run; it handles their grant and review commands. To roll back, restore the saved command (unset it for the default) and restart. The legacy helper cannot show LAT 2 history.
