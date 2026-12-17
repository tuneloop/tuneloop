# syntax=docker/dockerfile:1.7
# The mining service (docs/internal/session-analytics.md, E5 and E7). Python, with the
# `router` binary beside it for what stays in Rust: labelling turns with the
# organization's own classifier (`router labels`).
#
#   docker build --build-arg ROUTER_IMAGE=<the router's image> -t tuneloop-mining mining/
ARG ROUTER_IMAGE=tuneloop-router:latest
FROM ${ROUTER_IMAGE} AS router

FROM ghcr.io/astral-sh/uv:0.8.4-python3.12-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=router /usr/local/bin/router /usr/local/bin/router
# The Docker CLI with buildx, for the Docker sandbox provider's builds (src/tuneloop_mining/sandbox/docker.py):
# both are static binaries, so Docker's own Alpine image has them for any Linux.
COPY --from=docker:29.2.1-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:29.2.1-cli /usr/local/libexec/docker/cli-plugins/docker-buildx \
     /usr/local/libexec/docker/cli-plugins/docker-buildx
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN uv sync --frozen --no-dev
ENV PATH="/app/.venv/bin:$PATH"
ENTRYPOINT ["python", "-m", "tuneloop_mining"]
CMD ["snapshot"]
