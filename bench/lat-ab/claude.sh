#!/bin/sh
# Codex and HCOM may start fresh shells. Supply the relay at the CLI boundary.
set -eu
export CLAUDE_CONFIG_DIR=/home/runner/.claude
read -r port < /home/runner/relay-port
export ANTHROPIC_BASE_URL="http://127.0.0.1:$port"
export CLAUDE_CODE_OAUTH_TOKEN=local-relay-placeholder
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1
exec /opt/bench-claude "$@"
