# syntax=docker/dockerfile:1.7
#
# The control plane: a Fastify API that also serves the built SPA.
#
# **A second image rather than a second entrypoint in the gateway's.** The
# repository's own deployment pattern is one image with several entrypoints,
# and that is what this image does internally -- the server and the migrator
# are two commands over one build. It stops at the language boundary: the
# gateway is a Rust binary on debian-slim, and putting a Node runtime and a
# `node_modules` beside it would grow the data plane's image for something the
# data plane never runs, and couple two release cadences that are genuinely
# independent. A UI change should not roll the gateway.
#
# Two things about the build are load-bearing rather than incidental.
#
# **`argon2` is a native addon and cannot be bundled.** C0 found this the only
# way it can be found -- the test suite runs from source through vitest's
# aliases and never touches `dist/`, so only starting the built server shows
# that `node dist/main.js` cannot resolve it. It is `external` in
# `tsup.config.ts` and a direct dependency of `apps/server`, so it has to be
# present in the runtime image, built for this platform. That is why the
# install happens in the image rather than a host `node_modules` being copied
# in: a macOS build of the addon in a linux/amd64 image fails at import.
#
# **The SPA is part of the server image.** `app.ts` walks up from its own
# module looking for `dist/client/index.html` and serves API-only with a
# warning when it is missing -- which would deploy as "the control plane is up
# and every page is a 404".
#
# **The `router` binary rides along**, from the gateway's image, as it does in
# the mining service's: the idle pass labels each session's turns with its
# organization's classifier through `router labels` (docs/internal/artifacts.md §13),
# which is Rust and stays in one place. Built with
#
#   docker build --build-arg ROUTER_IMAGE=<the router's image> -t tuneloop-control-plane control-plane/
ARG ROUTER_IMAGE=tuneloop-router:latest
FROM ${ROUTER_IMAGE} AS router

# The manifests, shared by both install stages. Copied before the sources so a
# source-only change does not re-resolve the dependency graph, and listed one
# by one because the workspace globs in pnpm-workspace.yaml mean every member's
# package.json has to be present before `install` will run at all.
FROM node:22-bookworm-slim AS manifests
WORKDIR /build
# `packageManager` in package.json pins the pnpm version and corepack honours
# it, so the image cannot quietly build with a different resolver than a
# developer does.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/config/package.json packages/config/
COPY packages/store/package.json packages/store/
COPY packages/import/package.json packages/import/
COPY packages/import-client/package.json packages/import-client/
COPY packages/analysis/package.json packages/analysis/

# Everything, including the tooling, so the SPA and the server bundle can be
# built. Nothing from this stage reaches the runtime image except `dist/`.
#
# `--frozen-lockfile` is the point of copying the lockfile: a build that
# silently resolved a different version than the one committed is a build
# nobody can reproduce from git.
FROM manifests AS builder
RUN --mount=type=cache,target=/pnpm-store,sharing=locked \
    pnpm config set store-dir /pnpm-store && pnpm install --frozen-lockfile
COPY . .
# vite builds the SPA into apps/server/dist/client, then tsup bundles the
# server. Both are in `pnpm build` -- see apps/server/package.json.
RUN pnpm build

# Production dependencies, installed from scratch into their own stage.
#
# **Not `pnpm install --prod` over the builder's tree**, which is what this
# started as and which does not do what it looks like. It unlinks the dev
# packages from each project's `node_modules` -- so nothing can import them --
# and leaves every one of them extracted in the virtual store at
# `node_modules/.pnpm`. The image stayed 422MB with vitest and typescript
# sitting in it, and it ran perfectly, which is why this was worth measuring
# rather than assuming. A clean install in a stage of its own is the only way
# the bytes actually go away.
FROM manifests AS proddeps
RUN --mount=type=cache,target=/pnpm-store,sharing=locked \
    pnpm config set store-dir /pnpm-store \
    && pnpm install --frozen-lockfile --prod

FROM node:22-bookworm-slim
WORKDIR /app
# `router labels` speaks TLS to Postgres, S3 and the classifier's provider.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=router /usr/local/bin/router /usr/local/bin/router

# node_modules and the manifests from the production install; the built output
# from the builder. pnpm's layout is a symlink farm into `node_modules/.pnpm`
# and those links are relative, so the tree is copied as a unit -- copying
# `apps/server` alone would leave every dependency dangling.
COPY --from=proddeps /build /app
COPY --from=builder /build/apps/server/dist /app/apps/server/dist
# The migrator's `.sql` files. They are the only source file the runtime needs:
# tsup bundles both workspace packages into the two entrypoints, so nothing
# under `packages/*/src` is imported at run time.
COPY --from=builder /build/packages/store/migrations /app/packages/store/migrations

# Where the migrator looks for them. `migrationsDir()` also walks up from its
# own module and would find this path anyway, but stating it is what that
# function's own comment calls "what a container sets": it makes the image's
# layout a fact rather than something a future move silently breaks.
ENV TUNELOOP_CP_MIGRATIONS_DIR=/app/packages/store/migrations
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4400

# Nothing here writes to disk: sessions, configuration and credentials are all
# rows. The Deployment runs this with a read-only root filesystem.
USER node
EXPOSE 4400

# The default is the server. The migrator is the same image with
# `["node", "apps/server/dist/migrate-cli.js"]`, which is what the init
# container on the Deployment runs.
ENTRYPOINT ["node", "apps/server/dist/main.js"]
