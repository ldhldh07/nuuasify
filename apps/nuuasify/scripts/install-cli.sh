#!/bin/sh
set -eu
NUUA_SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$NUUA_SCRIPT_DIR" in
  */Contents/Resources) NUUA_APP=$(CDPATH= cd -- "$NUUA_SCRIPT_DIR/../.." && pwd) ;;
  *) NUUA_APP=/Applications/nuuasify.app ;;
esac
if [ "${1:-}" = "--app" ]; then
  [ "$#" -ge 2 ] || { echo 'Missing --app path' >&2; exit 1; }
  NUUA_APP=$2
  shift 2
fi
exec "$NUUA_APP/Contents/MacOS/nuuasify" --install-cli "$@"
