#!/usr/bin/env bash
# The node image entrypoint (SPEC §3.3, §6.3, §7.5).
#
# One image runs both roles; `KAB_ROLE` decides. The boot order is the same on
# every pod:
#
#   1. `mise trust` and install from the repository's manifest;
#   2. run /opt/node/bootstrap.d/*.sh in lexical order (non-interactive,
#      `set -euo pipefail`);
#   3. start the devserver and the harness — owned by the gateway process, so it
#      can answer the preview's `503` with the command and the last error line;
#   4. join the broker, start the hub, and report readiness.
#
# The devserver and the harness are *not* started here as separate children: the
# gateway owns them, so a crash in one does not take the pod down and the panel
# can always answer. This script prepares the environment and execs the gateway.
#
# Idempotence on a warm /data is the other contract (§6.3, §12): `mise install`
# is a no-op when the toolchain is present, the DSH seed is copied once (marker
# file), and a bootstrap script that already ran is expected to detect that.
#
# Nothing here may fail the pod for an empty workspace: `/workspace` is an
# emptyDir on a first boot when persistence is off, which is normal, and the
# gateway must still answer (with the 503 preview page).
set -euo pipefail

DATA_DIR="${KAB_DATA_DIR:-/data}"
WORKSPACE_DIR="${KAB_WORKSPACE_DIR:-/workspace}"
DSH_HOME_DIR="${DSH_HOME:-$DATA_DIR/dsh-home}"
PROFILE_DIR="${KAB_PROFILE_DIR:-/opt/kab/profile}"
SEED_DIR="${KAB_DSH_SEED:-/opt/node/dsh-seed}"
BOOTSTRAP_DIR="${KAB_BOOTSTRAP_DIR:-/opt/node/bootstrap.d}"
ROLE="${KAB_ROLE:-agent}"

log() { printf 'entrypoint: %s\n' "$*" >&2; }

# ---------------------------------------------------------------- 0. layout
# `/data` and `/workspace` are the only durable paths (§3.4, §12). Everything
# writable the children need lives below one of them, because the root
# filesystem is read-only.
mkdir -p \
  "$DATA_DIR/mise" "$DATA_DIR/cache" "$DATA_DIR/editor/user-data" \
  "$DATA_DIR/editor/extensions" "$DATA_DIR/editor/xdg/data" \
  "$DATA_DIR/editor/xdg/config" "$DATA_DIR/editor/xdg/cache" \
  "$DATA_DIR/logs" "$DATA_DIR/state" "$DSH_HOME_DIR" "$WORKSPACE_DIR"

export MISE_DATA_DIR="${MISE_DATA_DIR:-$DATA_DIR/mise}"
export MISE_CACHE_DIR="${MISE_CACHE_DIR:-$DATA_DIR/cache}"
export MISE_STATE_DIR="${MISE_STATE_DIR:-$DATA_DIR/state/mise}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$DATA_DIR/editor/xdg/data}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$DATA_DIR/editor/xdg/config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$DATA_DIR/editor/xdg/cache}"
export HOME="${HOME:-$DATA_DIR}"
mkdir -p "$MISE_DATA_DIR" "$MISE_CACHE_DIR" "$MISE_STATE_DIR"

# ------------------------------------------------- 1. seed DSH_HOME (once)
# The image carries a prepared DSH home; a PVC that already has one is never
# overwritten. The marker makes the copy idempotent across restarts.
if [ ! -f "$DSH_HOME_DIR/.seeded" ]; then
  if [ -d "$SEED_DIR" ]; then
    log "seeding DSH_HOME from $SEED_DIR (first boot)"
    cp -R "$SEED_DIR/." "$DSH_HOME_DIR/" 2>/dev/null || true
  fi
  touch "$DSH_HOME_DIR/.seeded"
else
  log "DSH_HOME already seeded, leaving it alone"
fi

# ------------------------------------------- 2. mise trust + install (§6.3.1)
if [ -f "$WORKSPACE_DIR/mise.toml" ] || [ -f "$WORKSPACE_DIR/.tool-versions" ]; then
  if command -v mise >/dev/null 2>&1; then
    log "mise trust in $WORKSPACE_DIR"
    ( cd "$WORKSPACE_DIR" && mise trust --yes >/dev/null 2>&1 ) || log "mise trust returned non-zero; continuing"
    log "mise install in $WORKSPACE_DIR (idempotent)"
    if ! ( cd "$WORKSPACE_DIR" && mise install ); then
      log "mise install failed; the gateway will start and the preview will report it"
    fi
  else
    log "no mise on PATH; skipping toolchain provisioning"
  fi
else
  log "no mise.toml or .tool-versions in $WORKSPACE_DIR; skipping toolchain provisioning (empty workspace is normal on first boot)"
fi

# --------------------------------------- 3. bootstrap.d, lexical (§6.3.2)
# Each script is its own process with `set -euo pipefail`; a non-zero exit is a
# hard boot failure, because that is the only way a broken bootstrap is seen.
if [ -d "$BOOTSTRAP_DIR" ]; then
  shopt -s nullglob
  scripts=( "$BOOTSTRAP_DIR"/*.sh )
  shopt -u nullglob
  if [ "${#scripts[@]}" -eq 0 ]; then
    log "no bootstrap.d scripts in $BOOTSTRAP_DIR"
  fi
  for script in "${scripts[@]}"; do
    log "bootstrap.d: $(basename "$script")"
    if ! bash "$script"; then
      status=$?
      log "bootstrap.d: $(basename "$script") failed with status $status; refusing to start"
      exit "$status"
    fi
  done
fi

# ------------------------------------------------------- 4. the gateway
# The gateway starts the harness driver, supervises the preview devserver, binds
# 8080 and 127.0.0.1:8081, joins the broker, and reports readiness in its own
# log line (§6.3.4). The role decides which optional components run; the wire
# contract is the same on both.
log "starting the gateway (role=$ROLE harness=${KAB_HARNESS_KIND:-unset} broker=${KAB_BROKER_URL:-unset})"
if [ -f /app/src/bin/node.mjs ]; then
  exec node /app/src/bin/node.mjs
fi
exec node "$(dirname "$0")/../../src/bin/node.mjs"
