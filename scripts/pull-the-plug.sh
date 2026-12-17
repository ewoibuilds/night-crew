#!/bin/sh
# Starts the crew against fake services, kills it at a random step, starts it again and shows where it went on.
# Usage: scripts/pull-the-plug.sh [kill point] [SIGKILL | SIGHUP]   for example: state:VERIFYING SIGHUP
set -eu

cd "$(dirname "$0")/.."
if [ ! -d node_modules ]; then
  echo "Run npm ci --ignore-scripts first." >&2
  exit 1
fi
if [ ! -f dist/test/harness/plug-demo.js ]; then
  npm run build
fi
exec node --disable-warning=ExperimentalWarning dist/test/harness/plug-demo.js "$@"
