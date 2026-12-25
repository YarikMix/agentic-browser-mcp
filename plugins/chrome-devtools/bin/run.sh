#!/bin/sh
# Запуск chrome-devtools-mcp подходящей нодой: сначала node из PATH, затем новейшая из nvm и mise.
# Сохраняет аргументы профиля OMP, добавляет каталог для файлов и флаги CDM_EXTRA_ARGS.
# В stdout ничего не пишем — он принадлежит протоколу MCP.
set -u

PLUGIN_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
SERVER="$PLUGIN_DIR/server/out/Default/gen/src/bin/chrome-devtools-mcp.js"
# engines апстрима: ^20.19 || ^22.12 || >=23
SUITS='const [a, b] = process.versions.node.split(".").map(Number); process.exit((a === 20 && b >= 19) || (a === 22 && b >= 12) || a >= 23 ? 0 : 1)'

suits() {
  "$1" -e "$SUITS" >/dev/null 2>&1
}

NODE=""
if command -v node >/dev/null 2>&1 && suits node; then
  NODE=node
else
  NODE=$(
    for candidate in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/mise/installs/node/*/bin/node; do
      [ -x "$candidate" ] || continue
      suits "$candidate" || continue
      printf '%s %s\n' "$("$candidate" -p process.versions.node)" "$candidate"
    done | sort -t. -k1,1nr -k2,2nr -k3,3nr | head -n 1 | cut -d' ' -f2-
  )
fi

if [ -z "$NODE" ]; then
  echo "chrome-devtools-mcp: нужна Node 20.19+, 22.12+ или 23+; node в PATH: $(command -v node 2>/dev/null || echo 'нет'); в nvm и mise подходящей нет" >&2
  exit 1
fi

# Единый разбор проверяет оба источника до добавления файловых defaults.
exec "$NODE" --input-type=module -e '
  import {pathToFileURL} from "node:url";
  const {launchServer} = await import(pathToFileURL(process.argv[1]).href);
  await launchServer(process.argv.slice(2));
' "$PLUGIN_DIR/omp/launch-options.mjs" "$SERVER" "$@"
