#!/bin/bash
# Gemini CLI hook wrapper — same fire-and-forget pattern as hook.sh, but
# tags events with the gemini agent class and prints an empty JSON object:
# Gemini parses a hook's stdout as JSON on exit 0, so it must not be blank
# or carry stray text.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
input=$(cat)
echo "$input" | AGENTS_OBSERVE_AGENT_CLASS=gemini node "$SCRIPT_DIR/observe_cli.mjs" hook > /dev/null 2>&1 &
echo '{}'
exit 0
