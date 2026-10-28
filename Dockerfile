# syntax=docker/dockerfile:1.7

FROM rust:1.85-bookworm AS builder
WORKDIR /build
COPY . .

# The cache mounts are what make a rebuild incremental. Without them every
# build recompiles the entire dependency graph, because `COPY . .` invalidates
# this layer whenever any source file changes -- which is every build.
#
#   /usr/local/rustup           rust-toolchain.toml pins `channel = "stable"`,
#                               which is not the toolchain baked into this
#                               image, so without this every build
#                               re-downloads stable plus rustfmt and clippy.
#   /usr/local/cargo/registry   crates.io index and downloaded sources.
#   /usr/local/cargo/git        git dependencies.
#   /build/target               compiled artifacts, so a source change
#                               recompiles the workspace crates rather than
#                               everything they depend on.
#
# The binaries must be copied out inside this RUN: `target` is a mount, so it
# does not exist for the runtime stage to COPY --from. That `cp` is load-
# bearing, not tidying.
RUN --mount=type=cache,target=/usr/local/rustup,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,target=/build/target,sharing=locked \
    cargo build --release --bin tuneloop-gateway --bin router \
    && mkdir -p /out \
    && cp target/release/tuneloop-gateway target/release/router /out/

FROM debian:bookworm-slim
# `git` for `router mine`'s repo mirror (crates/cli/src/mirror.rs).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /out/tuneloop-gateway /usr/local/bin/
COPY --from=builder /out/router /usr/local/bin/
EXPOSE 4318
ENTRYPOINT ["tuneloop-gateway"]
