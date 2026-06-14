#!/bin/sh
set -eu

mkdir -p \
  /app/data/jobs \
  /app/data/outputs \
  /app/data/prompt-lists \
  /app/data/temp \
  /app/data/uploads \
  /app/data/loras/meta \
  /app/data/canvas-sessions \
  /app/data/cases \
  /app/data/reports

if [ ! -f /app/data/settings.json ] && [ -f /app/default-data/settings.json ]; then
  cp /app/default-data/settings.json /app/data/settings.json
fi

exec "$@"
