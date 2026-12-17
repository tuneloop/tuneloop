# The image every session's snapshot starts from (docs/internal/session-analytics.md,
# E5): system dependencies only. A session's repos and their dependencies go in
# on top, in a sandbox, and a task's replay on top of that.
#
# What the driver (src/tuneloop_mining/driver.py) needs: bash, git, python3,
# tar, zsh (a session's shell, when it had one) and libfaketime (commands run
# at their recorded time). The rest is what repos install with: Node 22 with
# corepack (pnpm, yarn), pip and uv, and rustup with no toolchain, which a
# session snapshot installs from the repo's rust-toolchain.toml.
#
# Published, public, for linux/amd64 and linux/arm64, as
# ghcr.io/tuneloop/sandbox:<n> (DEFAULT_BASE_IMAGE in the mining service and the
# control plane), by CI once <n> is one it hasn't published
# (.github/workflows/images.yml). A tag is never pushed twice: the image
# reference is part of every session snapshot's key, so new contents get the
# next number, and every session is snapshotted again from it. CI refuses a
# change to this file's instructions under a number already published.
#
# An organization may name an image of its own instead. It needs the same: the
# platform its sandboxes run on (linux/amd64 on Kubernetes) and those tools. Git's settings (an identity for the replay's
# commits, every checkout trusted) are the session snapshot's to write
# (image.GIT_SYSTEM), not the image's.
FROM node:22-bookworm
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates python3 python3-pip python3-venv \
       python-is-python3 zsh faketime sqlite3 curl jq \
    && rm -rf /var/lib/apt/lists/*
ENV PIP_BREAK_SYSTEM_PACKAGES=1 RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none \
    && pip install uv && corepack enable
