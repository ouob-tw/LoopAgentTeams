# Advisor prerequisites for session install

Install the LAT 2 set first. Verify that `hcom-spawn2/scripts/spawn.py plan advisor-codex`, `plan advisor-claude` and `plan advisor-claude-unattended` return the expected models. The advisor command uses Codex and Claude in print mode.

Before enabling the Stop hook on Linux or macOS, follow [Google's installation guide](https://antigravity.google/docs/cli/getting-started). The official command is `curl -fsSL https://antigravity.google/cli/install.sh | bash`. Check that `~/.local/bin` is on the controller's PATH. Run `agy --version`, complete `agy login` interactively and verify `agy models` lists `gemini-4-hydrogen-medium`. LAT calls [headless agy](https://antigravity.google/docs/cli/headless/) directly with `--model gemini-4-hydrogen-medium -p <prompt>`. If the tool or model is unavailable, a deadlock goes to the user.

On Stop, include the returned settlement list verbatim before the final label. After a correction, run `ask --reopen D1`, wait for the panel answer and apply that new decision. The original votes stay in the record.
