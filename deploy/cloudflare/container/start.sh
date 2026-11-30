#!/bin/sh
# Start Neo4j in the background and the front at once: the front's port opens immediately and holds requests until
# Neo4j answers (see front.py).
set -e
neo4j console > /var/lib/neo4j/logs/console.log 2>&1 &
exec python /app/front.py
