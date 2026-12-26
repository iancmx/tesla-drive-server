#!/bin/bash
# TeslaDrive auto-update guard — paste into Unraid User Scripts, or
# replace the pasted script with a one-liner calling this file:
#   /bin/bash /mnt/user/iancmx/tesla-drive-server/unraid/tesladrive-auto-update.sh
# Deploys only when origin/main differs from .deployed-sha (what the
# running container was built from), so a failed build is retried on
# the next run instead of being masked by an already-pulled HEAD.
REPO=/mnt/user/iancmx/tesla-drive-server
cd "$REPO" || exit 1
git fetch --quiet origin main
REMOTE=$(git rev-parse origin/main)
DEPLOYED=$(cat .deployed-sha 2>/dev/null || echo none)
if [ "$DEPLOYED" = "$REMOTE" ]; then
  exit 0
fi
echo "TeslaDrive: deploying $DEPLOYED -> $REMOTE"
/bin/bash ./update.sh
