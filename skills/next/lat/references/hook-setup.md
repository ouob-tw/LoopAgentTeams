# Advisor prerequisites for session install

Install the LAT 2 set first. Verify that `hcom-spawn2/scripts/spawn.py plan advisor-codex`, `plan advisor-claude` and `plan advisor-claude-unattended` return the expected models. The advisor command uses Codex and Claude in print mode.

Before enabling the Stop hook on Linux or macOS, follow [Google's installation guide](https://antigravity.google/docs/cli/getting-started). The official command is `curl -fsSL https://antigravity.google/cli/install.sh | bash`. Check that `~/.local/bin` is on the controller's PATH. Run `agy --version`, complete `agy login` interactively and verify `agy models` lists `gemini-4-hydrogen-medium`. LAT calls [headless agy](https://antigravity.google/docs/cli/headless/) directly with `--model gemini-4-hydrogen-medium -p <prompt>`. If the tool or model is unavailable, a deadlock goes to the user.

On Stop, include the returned settlement list verbatim before the final label. After a correction, run `ask --reopen D1`, wait for the panel answer and apply that new decision. The original votes stay in the record.

## Board helper

Save the existing `LAT_BOARD_HELPER_COMMAND`. Set it to the JSON array
`["uv","run","--no-project","python","/absolute/path/to/lat2/herdr-panel/lat_panel.py"]`
using the installed path, leave `LAT_BOARD_LAT_DIR` unchanged and restart the board service.
The board appends `board` and the subcommand. Keep the existing Herdr bindings. For a new
controller, use the helper's `bind --help` to register its workspace, tab and pane.
Keep the original LAT installation at `LAT_BOARD_LAT_DIR` (default `~/.agents/skills/lat`)
while its controllers run. It handles their grant and review commands. After removal the
helper can still read original grants and ledgers, but cannot change original grants.
To roll back, restore the previous command (unset it for the original default) and restart.
The old helper cannot show LAT 2 history.
