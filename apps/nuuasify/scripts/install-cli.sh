#!/bin/sh
set -eu
# Run after copying nuuasify.app to Applications. Never changes Gatekeeper settings.
NUUA_SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$NUUA_SCRIPT_DIR" in
  */Contents/Resources/service/scripts) NUUA_APP=$(CDPATH= cd -- "$NUUA_SCRIPT_DIR/../../../.." && pwd) ;;
  *) NUUA_APP=/Applications/nuuasify.app ;;
esac
if [ "${1:-}" = "--app" ]; then
  [ "$#" -ge 2 ] || { echo 'Missing --app path' >&2; exit 1; }
  NUUA_APP=$2
  shift 2
fi
NUUA_EXECUTABLE="$NUUA_APP/Contents/MacOS/nuuasify-node"
if [ ! -x "$NUUA_EXECUTABLE" ]; then
  echo 'Install nuuasify.app first, or pass --app /path/to/nuuasify.app.' >&2
  exit 1
fi
exec /usr/bin/env -u NODE_OPTIONS -u NODE_REPL_EXTERNAL_MODULE -u ELECTRON_RUN_AS_NODE "$NUUA_EXECUTABLE" "$NUUA_SCRIPT_DIR/install-cli.mjs" --app "$NUUA_APP" "$@"
