#!/bin/sh
# Build the Context showcase for Cloudflare, and optionally deploy it. Runs on the build machine, in Docker only.
#
#   sh deploy/cloudflare/build.sh <dump-file> <site-dir> [deploy]
#
# <dump-file>  neo4j-admin dump of the showcase database (the published snapshots), made with Neo4j stopped
# <site-dir>   taffee-brand's website/ folder at a committed version (for the page's header and footer)
# deploy       also run `wrangler deploy` (needs CF_ENV, a file with CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID)
#
# Optional env: BASE (MCP server image, default taffee-mcp:showcase-dev), FORBID (extra forbidden terms for the
# export), CF_ENV (default ~/taffee-showcase/secrets/cloudflare.env), DOCKER_SOCK (default ~/.docker/run/docker.sock),
# CONTEXT_COMMIT (recorded in the image label).
set -eu
DUMP=$1; SITE=$2; MODE=${3:-}
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
STAGE="$HERE/.stage"; PUBLIC="$HERE/worker/public"
BASE=${BASE:-taffee-mcp:showcase-dev}
CF_ENV=${CF_ENV:-$HOME/taffee-showcase/secrets/cloudflare.env}
DOCKER_SOCK=${DOCKER_SOCK:-$HOME/.docker/run/docker.sock}
COMMIT=${CONTEXT_COMMIT:-unknown}

echo "== 1/4 stage the image's files"
rm -rf "$STAGE"; mkdir -p "$STAGE/app/mcp" "$STAGE/dump" "$STAGE/out"
cp "$HERE/container/Dockerfile" "$HERE/container/neo4j.conf" "$HERE/container/start.sh" \
   "$HERE/container/front.py" "$HERE/container/gen_data.sh" "$STAGE/"
cp "$REPO"/context/serving/mcp/*.py "$STAGE/app/mcp/"
cp -R "$REPO/python/taffee_context" "$STAGE/app/taffee_context"
find "$STAGE/app" -name __pycache__ -prune -exec rm -rf {} +
cp "$DUMP" "$STAGE/dump/neo4j.dump"

echo "== 2/4 build the image (taffee-context-box:current)"
docker build -q --build-arg BASE="$BASE" --build-arg CONTEXT_COMMIT="$COMMIT" -t taffee-context-box:current "$STAGE"

echo "== 3/4 generate the page's data from the image's own database"
FORBID_MOUNT=""; [ -n "${FORBID:-}" ] && FORBID_MOUNT="-v $FORBID:/forbid.txt:ro"
# shellcheck disable=SC2086
docker run --rm --memory=2g -v "$REPO/context/serving/graph-page:/page:ro" -v "$STAGE/out:/out" $FORBID_MOUNT \
  taffee-context-box:current sh /app/gen_data.sh

echo "== 4/4 assemble the public page"
docker run --rm -v "$REPO:/repo" -v "$(cd "$SITE" && pwd):/site:ro" -w /repo python:3.12-slim \
  python deploy/cloudflare/prod_page.py /site context/serving/graph-page deploy/cloudflare/.stage/out/data/context \
  deploy/cloudflare/worker/public

[ "$MODE" = "deploy" ] || { echo "built; run again with 'deploy' to publish"; exit 0; }
echo "== deploy with wrangler"
docker build -q -t taffee-wrangler -f "$HERE/wrangler.Dockerfile" "$HERE"
docker run --rm --env-file "$CF_ENV" -v "$DOCKER_SOCK:/var/run/docker.sock" -v "$HERE/worker:/w" -w /w taffee-wrangler \
  sh -c "npm install --no-audit --no-fund --loglevel=error && npx wrangler deploy"
