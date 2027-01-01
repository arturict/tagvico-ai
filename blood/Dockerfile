# The Blood version of Tagvico (pre-alpha). Build it from the repository root:
#   docker build -f blood/Dockerfile .
# docker-compose.blood.yml does this for you. No published image contains this version.
FROM debian:trixie-slim AS build

# The exact compiler. To change it, change version, both checksums, blood/package.blood and
# TOOLCHAIN in blood/src/main.blood together.
ARG BLOOD_VERSION=0.0.28
ARG BLOOD_SHA256_AMD64=6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b
ARG BLOOD_SHA256_ARM64=657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates clang curl git libcrypt-dev libsqlite3-dev lld && \
    rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) name=x86_64; sum="$BLOOD_SHA256_AMD64" ;; \
      arm64) name=arm64; sum="$BLOOD_SHA256_ARM64" ;; \
      *) echo "Blood has no compiler for this processor" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/blood.tar.gz "https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-linux-${name}.tar.gz"; \
    echo "$sum  /tmp/blood.tar.gz" | sha256sum -c -; \
    mkdir /opt/blood; \
    tar -xzf /tmp/blood.tar.gz -C /opt/blood; \
    rm /tmp/blood.tar.gz

WORKDIR /work
COPY blood/package.blood blood/package.lock ./
COPY blood/src ./src
# The compiler moves folders in its cache, which fails (errno 18) for those of an earlier image
# layer. So the cache does not become part of this one, and "blood test" starts with its own.
RUN /opt/blood/blood build --release -o /work/tagvico && rm -rf /root/.cache/blood

FROM debian:trixie-slim

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl libcrypt1 libsqlite3-0 && \
    rm -rf /var/lib/apt/lists/*

COPY --from=build /work/tagvico ./tagvico
COPY blood/web ./web
COPY LICENSE ./LICENSE

VOLUME ["/app/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=30s --start-period=5s --retries=3 \
    CMD curl -f "http://localhost:${TAGVICO_AI_PORT:-3000}/health" || exit 1

# TAGVICO_DATA_DIR is not set here, as in the image of the current version. Without it the folder
# is /app/data, and Blood can tell when data/.env names another one.
ENV TAGVICO_WEB_DIR=/app/web

CMD ["./tagvico"]
