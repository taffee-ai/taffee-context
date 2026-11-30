# A throwaway toolbox for deploying: Node with wrangler's dependencies, plus the Docker CLI so wrangler can build and
# push the container image through the host's Docker daemon (mount its socket at /var/run/docker.sock).
FROM docker:27-cli AS docker
FROM node:22-bookworm-slim
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
ENV WRANGLER_SEND_METRICS=false
