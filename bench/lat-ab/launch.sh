#!/bin/sh
# Full live batches only. Run from bench/lat-ab on the benchmark host.
set -eu
if [ "$#" -lt 2 ]; then
    echo 'usage: ./launch.sh LOG OPERATOR.py [ARGS...]' >&2
    exit 2
fi
loader="$HOME/.agents/skills/host-guard/scripts/load-env.py"
exec uv run --no-project python "$loader" --file "$HOME/LoopAgentTeams/.env" CLAUDE_CODE_OAUTH_TOKEN -- \
    uv run --no-project python "$loader" --file "$HOME/cliproxyapi/secrets.txt" local -- \
    uv run --no-project python "$loader" --file "${CPA_KEY_FILE:?set CPA_KEY_FILE to the board management key path}" --raw CPA_MANAGEMENT_KEY -- \
    uv run --no-project python detached.py "$@"
