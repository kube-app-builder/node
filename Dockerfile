# Kube App Builder — node image (SPEC §3.3, §7.5, §14.3)
#
# ONE image for every pod. A manager is just the pod whose `KAB_ROLE` is
# `manager`; every agent runs the same image, the same gateway, the same bridge,
# and the same broker client. The difference between them is configuration and
# the object name, not a second build.
#
# That is why this Dockerfile carries both halves: an Ubuntu `unminimize`
# userland with `mise`, code-server and the harness (an agent needs a real
# toolchain), and the chat panel with the repository sync and the broker client
# (the manager needs a UI and a workspace). There is no reconciler and no
# Kubernetes client anywhere: nothing in a pod writes to the cluster.
#
#   docker build -t kab/node .
#   # or, through the cluster's buildkit (see Makefile):
#   buildctl build --frontend dockerfile.v0 --local context=. --local dockerfile=. \
#     --output type=image,name=registry.feavyai.svc.cluster.local:5000/kab/node:dev,push=true

# ---------------------------------------------------------------- node stage
# `COPY --from` the official image is the reproducible way to get a pinned Node
# without trusting a tarball URL on every build: the tag below is the pin.
FROM node:22.23.3-bookworm-slim AS node

# ---------------------------------------------------------------- runtime
FROM ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive

# `unminimize` restores the man pages, docs, and the packages the minimal Ubuntu
# cloud image drops. It is the reason this image is Ubuntu: a toolchain that
# expects a real userland (compilers, headers, locale data) must find one.
# The same layer installs what the bridge, the devserver, and code-server need.
RUN yes | unminimize \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      git curl ca-certificates build-essential python3 tini \
      sudo less vim-tiny procps locales \
 && sed -i 's/# en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen \
 && locale-gen \
 && rm -rf /var/lib/apt/lists/*

# Pinned Node, copied rather than downloaded again (reproducible, no checksum to
# verify on every build). Node 22.18+ runs the TypeScript sources directly.
COPY --from=node /usr/local /usr/local
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

# Pinned `mise`.
#
# Tradeoff, documented in the README: upstream publishes no checksum file for the
# installer script or the release binary, so `curl -fsSL https://mise.run | sh` is
# an unverified download by construction. This layer instead fetches the pinned
# release binary directly, asserts its `--version`, and fails the build on a
# mismatch — the version is pinned, the bytes are still not checksummed, and that
# gap is written down rather than papered over.
ARG MISE_VERSION=2025.12.0
RUN set -eux; \
    curl -fsSLo /usr/local/bin/mise \
      "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64"; \
    chmod 0755 /usr/local/bin/mise; \
    /usr/local/bin/mise --version | grep -F "${MISE_VERSION}"; \
    rm -rf /root/.cache

# code-server, from the official self-contained release tarball rather than npm:
# the tarball bundles its own Node and the full `lib/vscode`. The pinned sha256 is
# the same one v1 used (deploy/Dockerfile), so a retagged release or a
# substituted mirror fails the build instead of shipping a different editor.
ARG CODE_SERVER_VERSION=4.108.2
ARG CODE_SERVER_SHA256=0ef733848473519c77b16085ea9f3477374db162b24f6b12edf820b3e9478fa8
RUN set -eux; \
    archive="code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz"; \
    curl -fsSLo "/tmp/${archive}" \
      "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/${archive}"; \
    echo "${CODE_SERVER_SHA256}  /tmp/${archive}" | sha256sum -c -; \
    tar -xzf "/tmp/${archive}" -C /opt; \
    mv "/opt/code-server-${CODE_SERVER_VERSION}-linux-amd64" /opt/code-server; \
    ln -sf /opt/code-server/bin/code-server /usr/local/bin/code-server; \
    rm -f "/tmp/${archive}"; \
    /opt/code-server/bin/code-server --version

# DSH, the harness CLI (SPEC §7.2 pins the version in the chart, §13 AC-12 gates
# an upgrade). Installed globally and seeded into an image-owned home; the pod's
# entrypoint copies that seed into /data/dsh-home on first boot and never again.
ARG DSH_VERSION=0.2.2-rc.5
ENV DSH_HOME_SEED=/opt/node/dsh-seed
RUN npm install -g --no-audit --no-fund "@deepseek-ai/dsh@${DSH_VERSION}" \
 && dsh --version \
 && mkdir -p /opt/node/dsh-seed \
 && chmod -R a+rX /opt/node/dsh-seed

# ---------------------------------------------------------------- user & app
# Non-root 10001:10001, owning exactly the writable paths. The root filesystem is
# read-only in the chart (§3.3), so /data, /workspace, and /tmp are the only
# places a process may write.
RUN groupadd --gid 10001 node \
 && useradd --uid 10001 --gid node --create-home --shell /usr/sbin/nologin --home-dir /data node \
 && mkdir -p /data /workspace /app /tmp \
 && chown -R 10001:10001 /data /workspace /app /tmp

WORKDIR /app
COPY --chown=10001:10001 package.json package-lock.json tsconfig.json ./
COPY --chown=10001:10001 src ./src
COPY --chown=10001:10001 packages ./packages
COPY --chown=10001:10001 public ./public
COPY --chown=10001:10001 opt/node /opt/node

# A default profile the image itself can satisfy. The chart mounts its own
# read-only ConfigMap over /opt/kab/profile, and `config.ts` refuses anything
# that is not this exact pair (SPEC §7.4), so a bare `docker run` is runnable and
# still cannot ask a human. Shipping the directory empty would have made every
# pod without the ConfigMap crash-loop on a missing permission.json.
COPY --chown=10001:10001 opt/node/profile /opt/kab/profile
COPY --chown=10001:10001 README.md ./

# The runtime has no devDependencies: the TypeScript sources run under Node's type
# stripping, and `tsc` is a check-time tool, not a pod dependency.
RUN npm ci --omit=dev --no-audit --no-fund \
 && mkdir -p /data /workspace \
 && chmod 0755 /opt/node/entrypoint.sh \
 && chmod 0755 /opt/node/bootstrap.d/*.sh \
 && test -x /opt/node/entrypoint.sh \
 && chown -R 10001:10001 /data /workspace /app

# The image's own defaults; the chart overrides every one that matters. The role
# default is `agent`, because a manager is the one pod an operator names: a pod
# that forgot its role is a worker that joins the pool, not a second entry point.
ENV KAB_ROLE=agent \
    KAB_PORT=8080 \
    KAB_DATA_DIR=/data \
    KAB_WORKSPACE_DIR=/workspace \
    KAB_BRIDGE_PORT=8081 \
    KAB_HARNESS_PORT=3080 \
    KAB_DEVSERVER_PORT=4100 \
    KAB_EDITOR_PORT=3095 \
    KAB_PROFILE_DIR=/opt/kab/profile \
    DSH_PERMISSION_MODE=danger-full-access \
    DSH_HOME=/data/dsh-home

USER 10001:10001
EXPOSE 8080

# SPEC §12: /data and /workspace are the durable paths; the chart mounts one PVC
# with two subPaths or two emptyDirs. Declaring both keeps a `docker run` honest.
VOLUME ["/data", "/workspace"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/_builder/api/status').then(async r=>{if(!r.ok)process.exit(1);const b=await r.json();process.exit(b.protocol===2?0:1)}).catch(()=>process.exit(1))"

STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/node/entrypoint.sh"]
