#!/usr/bin/env bash
# Сборка plugins/chrome-devtools/server из чистого HEAD этого репозитория.
# Проверяет кандидат; не коммитит, не пушит и не устанавливает.
set -euo pipefail

NODE=$(command -v node) || { echo "update.sh: нужна Node 24.x в PATH" >&2; exit 1; }
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) === 24 ? 0 : 1)' ||
  { echo "update.sh: для сборки нужна Node 24.x в PATH" >&2; exit 1; }
NODE_BIN=$(dirname "$NODE")
BUN=$(command -v bun) || { echo "update.sh: для SDK сборки нужен Bun в PATH" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PLUGIN="$ROOT/plugins/chrome-devtools"
WORK=$(mktemp -d)
SRC="$WORK/src"
cleanup() {
  git -C "$ROOT" worktree remove --force "$SRC" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export PATH="$NODE_BIN:$PATH"
export PUPPETEER_SKIP_DOWNLOAD=true

assert_clean_source() {
  local root="$1" status
  status=$(git -C "$root" status --porcelain --untracked-files=all)
  if [ -n "$status" ]; then
    echo "update.sh: исходники должны быть чистыми, включая неотслеживаемые файлы корня" >&2
    exit 1
  fi
}
assert_clean_source "$ROOT"

SOURCE_COMMIT=$(git -C "$ROOT" rev-parse HEAD)
SHA=${SOURCE_COMMIT:0:7}
echo "▶ временный worktree HEAD (${SHA})" >&2
git -C "$ROOT" worktree add --quiet --detach "$SRC" HEAD
UPSTREAM_VERSION=$(cd "$SRC" && node -p "require('./package.json').version")
VERSION="${UPSTREAM_VERSION}-y.${SHA}"

echo "▶ npm run sync и GN build (${SHA})" >&2
(cd "$SRC" && npm run sync >&2 && npm run build >&2 && npm run verify-npm-package >&2)
assert_clean_source "$SRC"

echo "▶ упаковка без *.map" >&2
(cd "$SRC" && npm pack --ignore-scripts --pack-destination "$WORK" >/dev/null)
mkdir "$WORK/pkg"
tar -xzf "$WORK"/chrome-devtools-mcp-*.tgz -C "$WORK/pkg"
find "$WORK/pkg/package" -name '*.map' -delete

echo "▶ SDK 19.5.0 и единая identity server/scenario в staging" >&2
(cd "$SRC" && npm ci --prefix omp >&2)
"$BUN" --no-install --no-env-file "$SRC/omp/package-release.mjs" \
  "$WORK/pkg/package" "$WORK/omp" "$VERSION" "$SOURCE_COMMIT"
assert_clean_source "$ROOT"
[ "$(git -C "$ROOT" rev-parse HEAD)" = "$SOURCE_COMMIT" ] ||
  { echo "update.sh: HEAD изменился во время сборки" >&2; exit 1; }

rm -rf "$PLUGIN/server" "$PLUGIN/omp"
mv "$WORK/pkg/package" "$PLUGIN/server"
mv "$WORK/omp" "$PLUGIN/omp"

cat > "$PLUGIN/SOURCE.md" <<EOF
# Откуда собран server/

- Репозиторий: https://github.com/YarikMix/agentic-browser-mcp
- Коммит: ${SOURCE_COMMIT}
- Версия плагина: ${VERSION}
- Собрано: $(date '+%Y-%m-%d %H:%M %z')
- Node: $(node -v)
- npm: $(npm -v)
- Сборка: npm run sync && npm run build && npm pack --ignore-scripts; единые release buildInfo и scenario stamp созданы в staging через SDK 19.5.0, удалены все *.map
EOF

echo "▶ проверка сервера" >&2
node "$ROOT/marketplace/check-server.mjs" --require-version >&2 || { echo "проверка не прошла; server/ и манифесты оставлены без коммита для диагностики" >&2; exit 1; }

"$ROOT/marketplace/check-tracked.sh"
echo "Готово: ${VERSION}, source ${SOURCE_COMMIT}. Проверенный пакет предназначен для артефакта Actions, не для коммита." >&2
