#!/bin/bash
# TeslaDrive auto-update guard. In Unraid User Scripts, replace the
# script body with this one-liner:
#   /bin/bash /mnt/user/iancmx/tesla-drive-server/unraid/tesladrive-auto-update.sh
#
# Deploys only when origin/main differs from .deployed-sha (what the
# running container was built from), so a failed build is retried on
# the next run instead of being masked by an already-pulled HEAD.
#
# The deploy itself runs DETACHED: a full docker build takes 5+
# minutes when the layer cache is cold, and the User Scripts / UMA
# trigger kills foreground scripts after ~60s (Dec 21-26, 2026: three
# deploys died mid-build, container never recreated). This guard
# launches update.sh under nohup/setsid, logs to .deploy.log, and
# returns immediately. A flock keeps overlapping triggers from
# running two deploys at once; the lock is held by the detached
# process, so a trigger during a deploy exits cleanly and the
# marker check on the next trigger decides whether a retry is due.
REPO=/mnt/user/iancmx/tesla-drive-server
cd "$REPO" || exit 1
git fetch --quiet origin main
REMOTE=$(git rev-parse origin/main)
DEPLOYED=$(cat .deployed-sha 2>/dev/null || echo none)
if [ "$DEPLOYED" = "$REMOTE" ]; then
  exit 0
fi
echo "TeslaDrive: deploying $DEPLOYED -> $REMOTE (detached, log: .deploy.log)"
nohup setsid bash -c '
  exec 9>.deploy.lock
  if ! flock -n 9; then
    echo "TeslaDrive: deploy already running, skipping" >> .deploy.log
    exit 0
  fi
  echo "=== deploy started $(date) ===" >> .deploy.log
  /bin/bash ./update.sh >> .deploy.log 2>&1
  echo "=== deploy finished rc=$? $(date) ===" >> .deploy.log
' >/dev/null 2>&1 &
exit 0
