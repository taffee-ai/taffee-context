# The Context showcase in one container: Neo4j holding the published snapshots (loaded at build time, read-only in
# use), the MCP server, the embedding model and front.py on one port. Built by ../build.sh in a staging folder that
# holds this file, neo4j.conf, start.sh, front.py, app/ (the server code at one commit) and dump/neo4j.dump.
# BASE is the MCP server image, built from context/serving/mcp/Dockerfile (it already has Python, the MCP SDK,
# graphify and the embedding model).
ARG BASE=taffee-mcp:showcase-dev
FROM neo4j:5.26.0-community AS neo4j

FROM ${BASE}
COPY --from=neo4j /opt/java/openjdk /opt/java/openjdk
COPY --from=neo4j /var/lib/neo4j /var/lib/neo4j
ENV JAVA_HOME=/opt/java/openjdk NEO4J_HOME=/var/lib/neo4j PATH=/var/lib/neo4j/bin:/opt/java/openjdk/bin:$PATH
# Neo4j's data lives inside the image, not on a volume: every start is a fresh copy of the snapshots.
RUN rm -f /var/lib/neo4j/data /var/lib/neo4j/logs && mkdir -p /var/lib/neo4j/data /var/lib/neo4j/logs
COPY neo4j.conf /var/lib/neo4j/conf/neo4j.conf
COPY dump/neo4j.dump /tmp/dump/neo4j.dump
RUN neo4j-admin database load neo4j --from-path=/tmp/dump --overwrite-destination=true && rm -rf /tmp/dump
# Start once now, so the system database and every index already exist and a later start only opens them.
RUN neo4j start && i=0; until cypher-shell -a bolt://127.0.0.1:7687 "MATCH (s:ContextSnapshot) RETURN count(s)" >/dev/null 2>&1; do \
      i=$((i+1)); [ $i -lt 180 ] || exit 1; sleep 1; done; \
    cypher-shell -a bolt://127.0.0.1:7687 "CALL db.awaitIndexes(300)" && neo4j stop && rm -f /var/lib/neo4j/logs/*

# The server code at the commit build.sh was given (context/serving/mcp and python/taffee_context).
COPY app/mcp/ /app/
COPY app/taffee_context /app/taffee_context
COPY front.py gen_data.sh /app/
COPY start.sh /start.sh
RUN chmod +x /start.sh && cp /app/server.py /server.py
ARG CONTEXT_COMMIT=unknown
LABEL org.opencontainers.image.revision=$CONTEXT_COMMIT
# Neo4j listens only inside the container, with auth off; the password is a placeholder the driver must be given.
ENV NEO4J_URI=bolt://127.0.0.1:7687 NEO4J_USER=neo4j NEO4J_PASSWORD=unused \
    EMBED_MAX_TOKENS=2048 RATE_LIMIT_PER_MINUTE=30 TORCH_THREADS=1 \
    HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONPATH=/app:/ CONTEXT_COMMIT=$CONTEXT_COMMIT
EXPOSE 8080
CMD ["/start.sh"]
