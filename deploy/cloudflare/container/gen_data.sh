#!/bin/sh
# Generate the page's data from the database inside the image, so the page shows exactly what the container serves.
# Run in the built image with the graph page folder mounted at /page and an empty output folder at /out:
#   docker run --rm -v <graph-page>:/page:ro -v <out>:/out [-v <forbid-file>:/forbid.txt:ro] <image> sh /app/gen_data.sh
# Writes /out/data/context/{index.json,<repo>/{graph,meta,layout,sequences,questions}.json}.
set -e
neo4j console > /tmp/neo4j.log 2>&1 &
FORBID=""; [ -f /forbid.txt ] && FORBID="--forbid-file /forbid.txt"
TOKEN=$(head -c 24 /dev/urandom | base64 | tr -d '=+/')
MCP_TOKENS="build:$TOKEN" RATE_LIMIT_PER_MINUTE=1000 python /app/front.py > /tmp/front.log 2>&1 &
until python -c "import json,urllib.request,sys; sys.exit(0 if json.load(urllib.request.urlopen('http://127.0.0.1:8080/healthz'))['ready'] else 1)" 2>/dev/null; do sleep 1; done
mkdir -p /out/export /out/data/context
python -m taffee_context.export --out /out/export --all $FORBID
python /page/layout.py /out/export /out/data/context
MCP_URL=http://127.0.0.1:8080/mcp MCP_TOKEN="$TOKEN" PACE_SECONDS=0.2 \
  python /page/questions.py /page/questions.spec.json /out/export /out/data/context
rm -rf /out/export
echo "data written: $(find /out/data -type f | wc -l) files"
