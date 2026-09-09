FROM rust:1.85-bookworm AS builder
WORKDIR /build
COPY . .
RUN cargo build --release --bin tuneloop-gateway --bin router

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /build/target/release/tuneloop-gateway /usr/local/bin/
COPY --from=builder /build/target/release/router /usr/local/bin/
EXPOSE 4318
ENTRYPOINT ["tuneloop-gateway"]
