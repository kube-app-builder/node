#!/usr/bin/env bash
# Node bootstrap step 01: refuse a mounted ServiceAccount token (SPEC §10.2).
#
# `bootstrap.d/*.sh` is the extension point for everything a repository needs
# that `mise` cannot express: system packages that survive in the image, browser
# binaries, code-server extensions. Scripts run in lexical order, non-interactive,
# under `set -euo pipefail`, and each one must be idempotent: a second pod boot on
# a warm /data runs them again and must be a no-op.
#
# This first script is a guard, not an install. An agent pod holds **no
# Kubernetes RBAC** (SPEC §10.2, PLAN.md D10): its ServiceAccount has no
# RoleBinding and sets `automountServiceAccountToken: false`. If a token is
# nevertheless mounted, the only safe response is to fail closed — there is no
# legitimate agent that needs one, and an agent that continues would be a pod
# holding full approval-less shell access *and* a cluster credential.
#
# The deletion is deliberate: this script does NOT delete the token. Deleting a
# credential the platform mounted would hide the misconfiguration from the next
# reader; a loud failure and a non-zero exit is the durable signal.
set -euo pipefail

# The path is overridable so the test suite can exercise this without a real
# mount. The default is the fixed in-cluster path.
TOKEN_PATH="${KAB_SA_TOKEN_PATH:-/var/run/secrets/kubernetes.io/serviceaccount/token}"

if [ -e "$TOKEN_PATH" ]; then
  cat >&2 <<EOF
bootstrap.d/01-permissions: FATAL — a ServiceAccount token is mounted at
  $TOKEN_PATH

No pod of this project holds Kubernetes rights (SPEC §10.2): the chart owns the
pool, and a pod only observes through the broker. Something mounted a token:
check that every pod template sets
  automountServiceAccountToken: false
and that the chart's ServiceAccounts keep that default.

Refusing to continue. This script does not delete the token: a credential that
was mounted is a configuration bug that must be fixed where it was introduced,
not hidden by the boot script.
EOF
  exit 78   # EX_CONFIG, so the caller can tell a policy refusal from a crash
fi

echo "bootstrap.d/01-permissions: ok — no ServiceAccount token mounted (/data and /workspace are the only durable paths)"
