# Build architecture-independent application output once on the native runner.
# Production dependencies are installed separately for each target platform so
# prebuilt native modules such as sharp still match the final architecture.
FROM --platform=$BUILDPLATFORM node:24.24-trixie-slim AS build

WORKDIR /app

# VitePress calls git for the "last updated" dates.
RUN apt-get update && \
    apt-get install -y --no-install-recommends git && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Corepack installs the pnpm version pinned in package.json.
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && \
    pnpm docs:build && \
    node -e 'const fs=require("node:fs");const major="v"+require("./package.json").version.split(".")[0];for(const file of ["docs-site/index.html","docs-site/"+major+"/index.html"]){if(!fs.existsSync(file))throw new Error("Missing bundled docs: "+file)}' && \
    rm -rf .next/cache && \
    rm -rf node_modules "$(pnpm store path)"

FROM node:24.24-trixie-slim AS production-dependencies

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Source maps and type declarations are never loaded, and Next.js needs its
# compiler only to build. Tagvico uses the Codex and Copilot programs for text
# only, never their voice mode or desktop window.
RUN pnpm install --frozen-lockfile --prod && \
    rm -rf "$(pnpm store path)" node_modules/.pnpm/@next+swc-* \
        node_modules/.pnpm/@openai+codex@*/node_modules/@openai/codex/vendor/*/codex-resources/voice \
        node_modules/.pnpm/@github+copilot-linux*/node_modules/@github/copilot-linux*/webview && \
    find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete

FROM node:24.24-trixie-slim AS runtime

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends bubblewrap ca-certificates curl poppler-utils && \
    update-ca-certificates && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=build /app/next.config.mjs ./next.config.mjs
COPY --from=build /app/dist ./dist
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/views ./views
COPY --from=build /app/docs-site ./docs-site
COPY --from=build /app/scripts/start-production.js ./scripts/start-production.js
COPY --from=build /app/scripts/single-writer.js ./scripts/single-writer.js
COPY --from=build /app/scripts/copilot-login.js ./scripts/copilot-login.js
COPY --from=build /app/scripts/benchmark-ollama-models.mjs ./scripts/benchmark-ollama-models.mjs
COPY --from=build /app/scripts/ollama-benchmark-harness-lib.mjs ./scripts/ollama-benchmark-harness-lib.mjs
COPY --from=build /app/start-services.sh ./start-services.sh
COPY --from=build /app/LICENSE ./LICENSE
COPY --from=build /app/THIRD_PARTY_NOTICES.md ./THIRD_PARTY_NOTICES.md
COPY --from=build /app/PRIVACY_POLICY.md ./PRIVACY_POLICY.md

# Make startup script executable
RUN chmod +x start-services.sh

# Configure persistent data volume
VOLUME ["/app/data"]

# Configure the Tagvico AI application port.
EXPOSE ${TAGVICO_AI_PORT:-3000}

# Add health check with dynamic port
HEALTHCHECK --interval=30s --timeout=30s --start-period=5s --retries=3 \
    CMD port="${TAGVICO_AI_PORT:-${ARCHIVISTA_AI_PORT:-3000}}"; curl -f "http://localhost:${port}/health" || exit 1

# Set production environment
ENV NODE_ENV=production \
    TAGVICO_TELEMETRY_ENDPOINT=https://telemetry.tagvico.arturf.ch/v1/heartbeat

# Start the Node.js service
CMD ["./start-services.sh"]
