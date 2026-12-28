# Build only the context produced by scripts/container-context.mjs.
# Every download retries any error: a connection dropped mid-transfer (curl's
# exit 18) is outside --retry's own set, and one would fail the release.
# Official Node image index, including Linux amd64 and arm64.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS sqlite-build
# Official SQLite download page publishes this release's SHA3-256 checksum.
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates curl gcc libc6-dev \
    && curl --fail --retry 5 --retry-all-errors --location --silent --show-error https://www.sqlite.org/2026/sqlite-autoconf-3530400.tar.gz -o /tmp/sqlite.tar.gz \
    && node --input-type=module -e 'import fs from "node:fs";import {createHash} from "node:crypto";if(createHash("sha3-256").update(fs.readFileSync("/tmp/sqlite.tar.gz")).digest("hex")!=="454e45f61c6bd75b7420e7190732dea03ce6639c63ada47bbc592f67fc340338")process.exit(1)' \
    && tar -xzf /tmp/sqlite.tar.gz -C /tmp \
    && gcc -O2 -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE \
       /tmp/sqlite-autoconf-3530400/shell.c /tmp/sqlite-autoconf-3530400/sqlite3.c -o /usr/local/bin/sqlite3 -ldl -lpthread -lm \
    && sqlite3 --version
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS installed
ARG TARGETARCH
COPY --from=sqlite-build /usr/local/bin/sqlite3 /usr/local/bin/sqlite3
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates curl git lsof \
    && mkdir -p /usr/share/postgresql-common/pgdg \
    && curl --fail --retry 5 --retry-all-errors --silent --show-error https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && echo '0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76  /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc' | sha256sum --check - \
    && echo 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main' > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install --no-install-recommends -y postgresql-client-18=18.6-1.pgdg12+2 \
    && rm -rf /var/lib/apt/lists/*
# The Docker CLI and Compose, for an installation's own commands run from this
# image (deploy/compose/noticeos); the app itself never reaches Docker.
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64 cli=ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d compose=dba9d98e1ba5bfe11d88c99b9bd32fc4a0624a30fafe68eea34d61a3e42fd372 ;; \
      arm64) arch=aarch64 cli=9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d compose=d26373b19e89160546d15407516cc59f453030d9bc5b43ba7faf16f7b4980137 ;; \
      *) exit 1 ;; \
    esac && curl --fail --retry 5 --retry-all-errors --location --silent --show-error "https://download.docker.com/linux/static/stable/${arch}/docker-28.5.2.tgz" -o /tmp/docker.tgz \
    && echo "$cli  /tmp/docker.tgz" | sha256sum --check - \
    && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1 docker/docker && rm /tmp/docker.tgz \
    && mkdir -p /usr/local/libexec/docker/cli-plugins \
    && curl --fail --retry 5 --retry-all-errors --location --silent --show-error "https://github.com/docker/compose/releases/download/v2.40.3/docker-compose-linux-${arch}" -o /usr/local/libexec/docker/cli-plugins/docker-compose \
    && echo "$compose  /usr/local/libexec/docker/cli-plugins/docker-compose" | sha256sum --check - \
    && chmod 755 /usr/local/libexec/docker/cli-plugins/docker-compose \
    && docker --version && docker compose version
RUN npm install --global pnpm@12.30.1
WORKDIR /opt/noticeos
COPY . .
# The sample stage mounts only /opt/noticeos, and the runtime user cannot read /root.
ENV PNPM_CONFIG_VIRTUAL_STORE_TYPE=project
# The built app a production installation serves (apps/tower/vite/built-client.ts),
# built before /state exists so the build reads the image's defaults only.
RUN pnpm install --frozen-lockfile \
    && pnpm --filter @noticeos/tower run build

# Query only a throwaway sample database. Its server, files and credentials
# stay in the build stage. Package just the generated public reads.
FROM postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579 AS sample
COPY --from=installed /usr/local/bin/node /usr/local/bin/node
COPY --from=installed /usr/lib/*-linux-gnu/libatomic.so.1* /usr/local/lib/
ENV LD_LIBRARY_PATH=/usr/local/lib
WORKDIR /opt/noticeos
USER postgres
RUN --network=none --mount=type=bind,from=installed,source=/opt/noticeos,target=/opt/noticeos \
    node scripts/build-demo-reads.mjs /tmp/sample-reports.json

FROM installed
COPY --from=sample /tmp/sample-reports.json /opt/noticeos/apps/tower/public/assets/sample-reports.json
RUN DO_NOT_TRACK=1 WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false node scripts/hosted-demo-build.mjs --out /opt/noticeos/customer-artifacts --profile hosted \
    && rm -r customer-artifacts/build-config \
    && chmod -R a+rX customer-artifacts \
    && chmod 644 node_modules/.pnpm-workspace-state-v1.json \
    && mkdir -p /opt/noticeos/apps/tower/node_modules/.vite-temp \
    && ln -s /state/.local .local && ln -s /state/.wrangler .wrangler \
    && ln -s /state/workers/ingest/.dev.secrets.json workers/ingest/.dev.secrets.json \
    && ln -s /state/workers/ingest/.dev.vars workers/ingest/.dev.vars
ENV NOTICEOS_HOME=/state NOTICEOS_INSTALLATION_DIR=/state/installation
ENV NOTICEOS_VITE_CACHE_DIR=/state/.local/vite-cache WRANGLER_SEND_METRICS=false
USER node
RUN node --input-type=module -e "import { readDemoArtifact } from './scripts/hosted-demo-server.mjs'; readDemoArtifact('/opt/noticeos/customer-artifacts')"
HEALTHCHECK --interval=10s --timeout=5s --start-period=120s --retries=3 CMD ["node", "deploy/compose/health.mjs"]
ENTRYPOINT ["node", "deploy/compose/entrypoint.mjs"]
