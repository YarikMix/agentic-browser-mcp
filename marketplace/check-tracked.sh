#!/usr/bin/env bash
# Проверка перед коммитом сборки: ни один файл плагина не скрыт .gitignore.
# Шаблоны Node из .gitignore апстрима (*.log, dist, out, coverage, вложенные build/ …) иначе молча выкинут
# часть server/ из коммита, а check-server.mjs проверяет рабочее дерево и этого не заметит.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
hidden=$(git -C "$ROOT" ls-files --others --ignored --exclude-standard -- plugins/chrome-devtools)
if [ -n "$hidden" ]; then
  echo "check-tracked: файлы плагина скрыты .gitignore и не попадут в коммит:" >&2
  echo "$hidden" | head -20 >&2
  echo "Добавь точное исключение для server/build/ или server/out/ в .gitignore и повтори." >&2
  exit 1
fi
