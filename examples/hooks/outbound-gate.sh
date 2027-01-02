#!/bin/bash
# Outbound gate example (event: outbound.submit, mode: sync).
#
# botmux waits for this script before it posts a reply it forwards on its own
# (the CLI's last message of a turn, or a follow-up reply). Print exactly one
# JSON object on stdout:
#   {"decision":"allow"}                   post it unchanged
#   {"decision":"allow","content":"..."}   post this text instead
#   {"decision":"deny","reason":"..."}     post a short notice instead
# The reason goes to the daemon log only, so name the rule, not the match.
# Anything else, including a crash or an empty stdout, follows `onError`.
set -euo pipefail

payload="$(cat)"

# Rule 1: withhold replies that contain a private key block.
if jq -e '.content | test("-----BEGIN [A-Z ]*PRIVATE KEY-----")' >/dev/null <<<"$payload"; then
  echo '{"decision":"deny","reason":"private key block"}'
  exit 0
fi

# Rule 2: mask bearer tokens; everything else passes through unchanged.
jq -c '{decision: "allow", content: (.content | gsub("(?i)bearer +[a-z0-9._~+/=-]{16,}"; "Bearer [masked]"))}' <<<"$payload"
