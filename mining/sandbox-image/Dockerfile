# The image every session's snapshot starts from (docs/session-analytics.md,
# E5): system dependencies only. A session's repos and their dependencies go in
# on top, in a sandbox, and a task's replay on top of that.
#
# What the driver (src/tuneloop_mining/driver.py) needs: bash, git, python3,
# tar, zsh (a session's shell, when it had one) and libfaketime (commands run
# at their recorded time). The rest is what repos install with: Node 22 with
# corepack (pnpm, yarn), pip and uv, and rustup with no toolchain, which a
# session snapshot installs from the repo's rust-toolchain.toml.
#
# An organization may name an image of its own instead. It needs the same:
# linux/amd64, those tools, and the marker file below.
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
# Commits a replay makes are the replay's; any checkout's path is safe.
RUN git config --system user.email replay@tuneloop && git config --system user.name replay \
    && git config --system advice.detachedHead false && git config --system --add safe.directory '*'
# The driver runs only where this exists: never on a developer's own machine,
# where a session's checkout paths are real repos.
RUN touch /etc/tuneloop-sandbox
