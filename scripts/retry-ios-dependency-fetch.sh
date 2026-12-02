#!/usr/bin/env bash
set -eu -o pipefail

# Xcode / SwiftPM 在构建期间也会调用 Git。只有日志确认是 HTTPS 传输中断时才重试。
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3; do
  if "$@" 2>&1 | tee "$log"; then
    exit 0
  else
    result=$?
  fi
  if [[ $attempt == 3 ]] || ! grep -Eiq '(fatal: unable to access|error: RPC failed).*(HTTP[/ ]?2|curl (18|28|35|52|55|56|92)|failed to connect|timed out|connection reset|early EOF|TLS connection)' "$log"; then
    exit "$result"
  fi
  echo "::warning::iOS 依赖的 Git 传输中断，即将重试（第 $attempt 次失败）" >&2
  sleep "$((attempt * 5))"
done
