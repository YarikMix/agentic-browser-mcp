#!/usr/bin/env bash
set -euo pipefail
capture_generated() {
  result=$?
  trap - EXIT
  # Только отслеживаемые справочники и метрики, без GN cli-options и новых файлов.
  git diff --no-ext-diff --no-textconv -- \
    docs/tool-reference.md docs/slim-tool-reference.md docs/configuration.md \
    src/telemetry/tool_call_metrics.json src/telemetry/flag_usage_metrics.json \
    > "$RUNNER_TEMP/generated.patch"
  source_status=$(git status --porcelain --untracked-files=all) || result=1
  if [[ -n "$source_status" ]]; then
    git diff --stat --no-ext-diff --no-textconv
    result=1
  fi
  exit "$result"
}
trap capture_generated EXIT
npm run gen
