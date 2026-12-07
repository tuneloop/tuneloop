# The harness image (docs/sandbox-images.md, AL-284): every harness a run can
# use, at the versions `harness.py` pins, on a Node of its own. Each
# organization's provider builds it from this file alone, with those versions
# as build arguments (`harness_image.args`); there is no build context. Every
# sandbox that runs a harness has it mounted read-only at /opt/tuneloop, and
# `/opt/tuneloop/bin/*` linked into /usr/local/bin (`harness_image.start`).
#
# What it holds, under /opt/tuneloop:
#   node/   Node, which the harnesses run on, and nothing else does
#   pkg/    the harnesses, `npm install -g --prefix`
#   bin/    one wrapper per command, which runs it on node/ without putting
#           node/ on PATH, so a candidate's `node` and `npm` stay the ones the
#           repo's snapshot selected; and `rg`, which opencode needs for glob
#           and grep
#
# The last stage is the folder alone, so a mount of the whole image is it.
FROM debian:bookworm-slim AS build
ARG NODE_VERSION
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG OPENCODE_VERSION
ARG RIPGREP_VERSION
ARG PI_VERSION
ARG ANTIGRAVITY_RELEASE
ARG ANTIGRAVITY_AMD64_SHA512
ARG ANTIGRAVITY_ARM64_SHA512
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=arm64 ;; \
        *) echo "no Node build for $(dpkg --print-architecture)" >&2; exit 1 ;; esac \
    && mkdir -p /opt/tuneloop/node \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.gz" \
       | tar -xz -C /opt/tuneloop/node --strip-components=1
ENV PATH=/opt/tuneloop/node/bin:$PATH
# One harness a step, so a new version of one installs that one again.
RUN npm install -g --prefix /opt/tuneloop/pkg --no-audit --no-fund @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}
RUN npm install -g --prefix /opt/tuneloop/pkg --no-audit --no-fund @openai/codex@${CODEX_VERSION}
RUN npm install -g --prefix /opt/tuneloop/pkg --no-audit --no-fund \
       opencode-ai@${OPENCODE_VERSION} @vscode/ripgrep@${RIPGREP_VERSION}
RUN npm install -g --prefix /opt/tuneloop/pkg --no-audit --no-fund @earendil-works/pi-coding-agent@${PI_VERSION}
RUN case "$(dpkg --print-architecture)" in \
        amd64) agy_dir=linux-x64; agy_tar=cli_linux_x64.tar.gz; agy_sha="${ANTIGRAVITY_AMD64_SHA512}" ;; \
        arm64) agy_dir=linux-arm; agy_tar=cli_linux_arm64.tar.gz; agy_sha="${ANTIGRAVITY_ARM64_SHA512}" ;; \
        *) echo "no Antigravity build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
    && mkdir -p /opt/tuneloop/bin /tmp/agy \
    && curl -fsSL "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_RELEASE}/${agy_dir}/${agy_tar}" \
       -o /tmp/agy/agy.tar.gz \
    && echo "${agy_sha}  /tmp/agy/agy.tar.gz" | sha512sum -c - \
    && tar -xzf /tmp/agy/agy.tar.gz -C /tmp/agy antigravity \
    && mv /tmp/agy/antigravity /opt/tuneloop/bin/agy \
    && chmod 755 /opt/tuneloop/bin/agy \
    && rm -rf /tmp/agy
# A command whose file starts `#!…node` runs on node/; a native one (Claude
# Code's and opencode's, which their installs put in place) runs as it is.
RUN mkdir -p /opt/tuneloop/bin \
    && for c in claude codex opencode pi; do \
         t="$(readlink -f "/opt/tuneloop/pkg/bin/$c")" || exit 1; \
         if head -n 1 "$t" | grep -q '^#!.*node'; then run="/opt/tuneloop/node/bin/node $t"; else run="$t"; fi; \
         printf '#!/bin/sh\nexec %s "$@"\n' "$run" > "/opt/tuneloop/bin/$c" && chmod 755 "/opt/tuneloop/bin/$c" || exit 1; \
       done \
    && ln -s "$(node --input-type=module -e \
         "import { rgPath } from '/opt/tuneloop/pkg/lib/node_modules/@vscode/ripgrep/lib/index.js'; console.log(rgPath)")" \
         /opt/tuneloop/bin/rg
# Each runs with no Node on PATH, as it will in a sandbox whose repo has none.
RUN for c in claude codex opencode pi agy rg; do env PATH=/usr/bin:/bin "/opt/tuneloop/bin/$c" --version || exit 1; done

FROM scratch
COPY --from=build /opt/tuneloop/ /
