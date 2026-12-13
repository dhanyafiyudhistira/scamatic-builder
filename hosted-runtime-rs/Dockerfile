FROM rust:1.96-bookworm AS build
WORKDIR /src
COPY hosted-runtime-rs ./hosted-runtime-rs
RUN cargo build --manifest-path hosted-runtime-rs/Cargo.toml --locked --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home scamatic
WORKDIR /app
COPY --from=build /src/hosted-runtime-rs/target/release/scamatic-hosted-runtime /usr/local/bin/scamatic-hosted-runtime
COPY deployment.json deployment.sha256 ./
COPY dist ./dist
USER 10001
RUN ["/usr/local/bin/scamatic-hosted-runtime", "--verify-package"]
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=8s --start-period=15s CMD ["/usr/local/bin/scamatic-hosted-runtime", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/scamatic-hosted-runtime"]
