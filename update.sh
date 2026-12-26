#!/bin/bash
# update.sh — rebuild and recreate the tesla-drive container.
#
# For hosts WITHOUT docker compose: pulls the latest code, rebuilds
# the image, removes the old container and starts a fresh one with
# the project's standard settings. Safe to re-run.
#
# Access-gate token: the gate only turns on when TESLA_ACCESS_TOKEN
# reaches the container. This script takes it from (first match):
#   1. the TESLA_ACCESS_TOKEN environment variable, if exported, or
#   2. a line `TESLA_ACCESS_TOKEN=...` in a file named `.env` sitting
#      next to this script. (.env is gitignored — it never leaves
#      this machine, which matters: this repo is public.)
# With no token found, the script still runs but warns loudly, so the
# gate never silently ends up off again.
set -eu
cd "$(dirname "$0")"

# The auto-update guard rebuilds only when HEAD is behind origin/main.
# If the pull below succeeds but the build then fails, HEAD has already
# advanced, so every later guard run sees "nothing new" and exits — the
# deploy is stuck forever with no error anywhere. Roll HEAD back to the
# pre-pull commit on any failure before the new container is running,
# so the next guard run retries the deploy instead of no-oping.
# Rollback is only armed when tracked files are clean, so it can never
# discard local edits on this machine (.env and config/ are untracked
# or gitignored and are untouched by the reset either way).
BEFORE="$(git rev-parse HEAD 2>/dev/null || true)"
DEPLOYED=0
rollback_on_failure() {
  status=$?
  if [ "$status" -ne 0 ] && [ "$DEPLOYED" -eq 0 ] && [ -n "$BEFORE" ] \
     && [ "$(git rev-parse HEAD 2>/dev/null || true)" != "$BEFORE" ]; then
    echo "!! Deploy failed after pulling — rolling HEAD back to $BEFORE"
    echo "!! so the auto-update guard retries instead of seeing nothing new."
    git reset --hard "$BEFORE" >/dev/null
  fi
  exit "$status"
}
if [ -z "$(git status --porcelain --untracked-files=no)" ]; then
  trap rollback_on_failure EXIT
else
  echo "!! Tracked files have local changes — failure rollback not armed."
fi

echo "==> Pulling latest code"
git pull --ff-only

# --- resolve the access token -------------------------------------
TOKEN="${TESLA_ACCESS_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f .env ]; then
  TOKEN="$(grep -E '^[[:space:]]*TESLA_ACCESS_TOKEN[[:space:]]*=' .env | tail -n 1 | cut -d= -f2- | tr -d '[:space:]' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
fi

echo "==> Building image"
docker build -t tesla-drive .

echo "==> Recreating container"
docker rm -f tesla-drive 2>/dev/null || true

RUN_ARGS="-d --name tesla-drive --restart unless-stopped -p 8742:8742
  -e PORT=8742 -e HOST=0.0.0.0 -e YT_DLP_COOKIES=/config/cookies.txt
  -v $PWD/config:/config"

# Optional integration (YouTube sign-in): taken from the environment
# when exported (name-only -e passes the value through), or from .env
# lines via a filtered env file. Values never printed.
for KEY in YT_OAUTH_CLIENT_ID YT_OAUTH_CLIENT_SECRET; do
  if [ -n "${!KEY:-}" ]; then
    RUN_ARGS="$RUN_ARGS -e $KEY"
  fi
done
if [ -f .env ] && grep -qE '^(YT_OAUTH_CLIENT_ID|YT_OAUTH_CLIENT_SECRET)=' .env; then
  grep -E '^(YT_OAUTH_CLIENT_ID|YT_OAUTH_CLIENT_SECRET)=' .env > .env.integrations
  chmod 600 .env.integrations
  RUN_ARGS="$RUN_ARGS --env-file $PWD/.env.integrations"
fi

if [ -n "$TOKEN" ]; then
  # Intentionally unquoted: RUN_ARGS is a flag list.
  docker run $RUN_ARGS -e "TESLA_ACCESS_TOKEN=$TOKEN" tesla-drive
else
  echo ""
  echo "!! WARNING: no TESLA_ACCESS_TOKEN found in the environment or .env"
  echo "!! The access gate will be OFF and the site publicly open."
  echo "!! To enable it:  echo 'TESLA_ACCESS_TOKEN=<your-token>' > .env"
  echo "!! then re-run this script."
  echo ""
  docker run $RUN_ARGS tesla-drive
fi

# New container is running: the deploy landed, disarm the rollback.
DEPLOYED=1
# Record what is actually running. The auto-update guard compares
# origin/main against this marker, NOT against HEAD: HEAD advances at
# pull time, before the build, so a failed build used to leave HEAD ==
# origin and every later guard run no-oped forever (Dec 21, 2026).
# The marker only moves here, after the new container is up, so a
# failed deploy is retried on the next guard run even if the rollback
# above was not armed (dirty tracked tree on Tower).
git rev-parse HEAD > .deployed-sha 2>/dev/null || true

echo "==> Verifying"
sleep 2
docker logs tesla-drive 2>&1 | grep -E 'Gate|running on' || true
echo ""
echo "Done. If you set a NEW token, open this once in the car browser:"
echo "  https://<your-domain>/?key=<your-token>"
echo "(An unchanged token needs nothing — the car already remembers it.)"
