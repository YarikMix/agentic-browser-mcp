#!/usr/bin/env bash
set -euo pipefail
umask 077
archive=$2
case "$1" in
  save)
    test -f build/.fork-build
    test "$(cat build/.fork-build)" = "$(pwd -P)"
    # Снимок делается после sync, до GN; исходники форка и сборка не кэшируются.
    tar -cf "$archive" \
      --exclude=build/.fork-build \
      --exclude=build/devtools-frontend/out \
      --exclude=build/devtools-frontend/for_agents \
      build
    if [[ -d build/devtools-frontend/for_agents/node_modules ]]; then
      tar -rf "$archive" build/devtools-frontend/for_agents/node_modules
    fi
    ;;
  restore)
    test ! -e build
    test ! -L build
    tar -xf "$archive"
    test ! -e build/.fork-build
    test ! -L build/.fork-build
    # Новый checkout получает собственный guard; sync заново подставляет текущий форк.
    printf '%s' "$(pwd -P)" > build/.fork-build
    ;;
  *) exit 2 ;;
esac
