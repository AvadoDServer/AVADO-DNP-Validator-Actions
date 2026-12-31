# AVADO Validator Actions package image.
#
# Build context is the repository root (docker-compose.yml: context ".",
# dockerfile "build/Dockerfile"), so the image can read the package version
# from dappnode_package.json. See /.dockerignore for what is sent.

# Base images, pinned by digest (the multi-arch index digest). The tag is only
# a label; the digest decides. Update tag and digest together: get the digest
# with `docker buildx imagetools inspect node:<tag>` (the "Digest:" line).
ARG NODE_IMAGE=node:22.23.2-bookworm@sha256:dd5847a04b0deee391fa145f1f4c6d214196668b6bcc7988ebed67249f226844
ARG NODE_SLIM_IMAGE=node:22.23.2-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9

########## The page (https://github.com/AvadoDServer/AVADO-Client-UI)
# Static files only, so this stage runs on the build host's platform.
FROM ${NODE_IMAGE} AS ui
# A commit or a tag of AVADO-Client-UI.
ARG CLIENT_UI_VERSION=c21b5515c37cb3985de4142e1e84862af9e5f943
ARG CLIENT_UI_REPO=https://github.com/AvadoDServer/AVADO-Client-UI
RUN git init -q /ui && cd /ui \
    && git fetch -q --depth 1 ${CLIENT_UI_REPO} ${CLIENT_UI_VERSION} \
    && git checkout -q FETCH_HEAD
WORKDIR /ui
# The tests of what the owner signs run here too: a failing one fails the build.
RUN yarn install --frozen-lockfile && yarn vitest run src/apps/actions && yarn build:actions

########## Backend: type-check, test, build
FROM ${NODE_IMAGE} AS backend
WORKDIR /usr/src/backend
COPY build/backend/package.json build/backend/yarn.lock ./
RUN yarn install --frozen-lockfile
COPY build/backend/ ./
RUN yarn lint && yarn test
# Only what the runtime needs goes into /out. There are no runtime dependencies.
RUN yarn build && mkdir -p /out && cp -a package.json dist /out/

########## Port 80 without root
# The node binary gets the file capability cap_net_bind_service, so the `node`
# user can bind ports 80 and 443 on every Docker version (NET_BIND_SERVICE is in
# Docker's default capability set).
FROM --platform=linux/amd64 ${NODE_SLIM_IMAGE} AS caps
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcap2-bin \
    && rm -rf /var/lib/apt/lists/* \
    && setcap cap_net_bind_service=+ep /usr/local/bin/node \
    && getcap /usr/local/bin/node | grep -q cap_net_bind_service

########## Runtime
FROM --platform=linux/amd64 ${NODE_SLIM_IMAGE}

# COPY keeps the security.capability extended attribute set above.
COPY --from=caps /usr/local/bin/node /usr/local/bin/node
COPY --from=backend /out /usr/src/backend
COPY --from=ui /ui/dist-actions /usr/local/ui

# Package version, read from the manifest so a version bump can never leave it stale.
COPY dappnode_package.json /tmp/dappnode_package.json
RUN node -e 'const v = require("/tmp/dappnode_package.json").version; \
        if (!/^[0-9A-Za-z.+-]+$/.test(v || "")) { console.error("bad package version"); process.exit(1); } \
        require("fs").writeFileSync("/usr/src/backend/package-version", v + "\n");' \
    && rm /tmp/dappnode_package.json \
    && test -f /usr/src/backend/dist/server.js \
    && test -f /usr/local/ui/index.html

# No root, no volume, no keys: the package keeps nothing.
USER node
# A memory ceiling (the manifest format has no memory limit): a leak ends in a
# restart instead of growing without bound.
ENV NODE_OPTIONS=--max-old-space-size=160 \
    NODE_ENV=production \
    PORT=80
WORKDIR /usr/src/backend
EXPOSE 80 443
CMD ["node", "dist/server.js"]
