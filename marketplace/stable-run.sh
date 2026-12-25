#!/bin/sh
# Управляемый launcher OMP; stdout принадлежит MCP.
set -eu
fail() { printf '%s\n' 'chrome-devtools: invalid managed current release' >&2; exit 1; }
STATE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P) || fail
[ -f "$STATE/.release-store.json" ] && [ ! -L "$STATE/.release-store.json" ] || fail
IFS= read -r MARKER < "$STATE/.release-store.json" || fail
[ "$MARKER" = '{"format":"agentic-browser-omp-release-store","version":1}' ] || fail
[ -L "$STATE/current" ] || fail
TARGET=$(readlink "$STATE/current") || fail
case "$TARGET" in
  releases/*) ID=${TARGET#releases/} ;;
  *) fail ;;
esac
case "$ID" in ''|*[!a-zA-Z0-9._-]*|.*) fail ;; esac
[ -d "$STATE/releases" ] && [ ! -L "$STATE/releases" ] || fail
[ -d "$STATE/.records" ] && [ ! -L "$STATE/.records" ] || fail
[ -f "$STATE/.records/$ID.json" ] && [ ! -L "$STATE/.records/$ID.json" ] || fail
[ -d "$STATE/releases/$ID" ] && [ ! -L "$STATE/releases/$ID" ] || fail
RELEASE=$(CDPATH='' cd -- "$STATE/releases/$ID" && pwd -P) || fail
[ "$RELEASE" = "$STATE/releases/$ID" ] || fail
RESOLVED=$RELEASE
REMAIN=bin/run.sh
LINKS=0
while [ -n "$REMAIN" ]; do
  case "$REMAIN" in
    */*) PART=${REMAIN%%/*}; REMAIN=${REMAIN#*/} ;;
    *) PART=$REMAIN; REMAIN='' ;;
  esac
  case "$PART" in
    ''|.) continue ;;
    ..)
      [ "$RESOLVED" != "$RELEASE" ] || fail
      RESOLVED=${RESOLVED%/*}
      continue
      ;;
  esac
  CANDIDATE=$RESOLVED/$PART
  if [ -L "$CANDIDATE" ]; then
    LINKS=$((LINKS + 1))
    [ "$LINKS" -le 40 ] || fail
    # Сохраняем переводы строк пути, затем удаляем перевод readlink и маркер.
    LINK=$(readlink "$CANDIDATE" && printf '.') || fail
    LINK=${LINK%??}
    case "$LINK" in ''|/*) fail ;; esac
    if [ -n "$REMAIN" ]; then REMAIN=$LINK/$REMAIN; else REMAIN=$LINK; fi
  else
    RESOLVED=$CANDIDATE
    if [ -n "$REMAIN" ]; then [ -d "$RESOLVED" ] || fail; fi
  fi
done
[ -f "$RESOLVED" ] || fail
# После проверки физического пути сохраняем семантику $0 исходного входа.
exec sh "$RELEASE/bin/run.sh" "$@"
