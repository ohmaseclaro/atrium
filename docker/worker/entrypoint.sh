#!/bin/sh
set -e
cd /repo
# A restarted container keeps /tmp, so a lock left by the previous Xvfb makes the new one refuse to start.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1920x1080x24 -ac -nolisten tcp &
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.5; done
[ -S /tmp/.X11-unix/X99 ] || { echo "[atrium-worker] Xvfb failed to start" >&2; exit 1; }
export DISPLAY=:99
exec node packages/worker/dist/run.js
