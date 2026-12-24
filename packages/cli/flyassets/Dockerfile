# NuDocs Hub OSS 0.1.5-beta.1. The local evaluation image is pinned independently.
FROM ghcr.io/nutrient-io/nudocs-hub-oss@sha256:9233b76f4e1adca16957867614a0c0c74c8d5998339f4379792806d890bfe0bf
USER root
LABEL io.nudocs.hub.fly-runtime="managed-2"
ENV APP_VERSION=0.1.5-beta.1-fly.2
WORKDIR /app/apps/hub
COPY overlay.json apply-overlay.mjs /tmp/fly-build/
RUN node /tmp/fly-build/apply-overlay.mjs && rm -rf /tmp/fly-build
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-15 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 start.sh /usr/local/bin/hub-start
ENV PATH=/usr/lib/postgresql/15/bin:$PATH
STOPSIGNAL SIGTERM
CMD ["/usr/local/bin/hub-start"]
