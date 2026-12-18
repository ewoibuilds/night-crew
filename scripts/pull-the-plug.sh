#!/bin/sh
# Starts the crew against fake services, kills it at a random step, starts it again and shows where it went on.
# Usage: scripts/pull-the-plug.sh [kill point] [SIGKILL | SIGHUP]   for example: state:VERIFYING SIGHUP
set -eu

cd "$(dirname "$0")/.."
# The crew finds its processes in /proc. Say so before anything is built.
if [ "$(uname -s)" != "Linux" ] || [ ! -d /proc/self ]; then
  echo "Night Crew needs Linux (/proc). Use a Linux VM or WSL2." >&2
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "Run npm ci --ignore-scripts first." >&2
  exit 1
fi
if [ ! -f dist/test/harness/plug-demo.js ]; then
  npm run build
fi
exec node --disable-warning=ExperimentalWarning dist/test/harness/plug-demo.js "$@"
