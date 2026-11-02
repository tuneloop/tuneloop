# syntax=docker/dockerfile:1.7
# The mining service (docs/session-analytics.md, E5 and E7). Python, with the
# `router` binary beside it for what stays in Rust: labelling with the
# organization's own classifier, GitHub tokens and the repo mirrors.
#
#   docker build --build-arg ROUTER_IMAGE=<the router's image> -t tuneloop-mining mining/
ARG ROUTER_IMAGE=tuneloop-router:latest
FROM ${ROUTER_IMAGE} AS router

FROM ghcr.io/astral-sh/uv:0.8.4-python3.12-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=router /usr/local/bin/router /usr/local/bin/router
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN uv sync --frozen --no-dev
ENV PATH="/app/.venv/bin:$PATH"
ENTRYPOINT ["python", "-m", "tuneloop_mining"]
CMD ["snapshot"]
