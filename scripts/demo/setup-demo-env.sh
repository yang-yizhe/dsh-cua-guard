#!/usr/bin/env bash
# Prepare the disposable files and an isolated audit/config for the Before/After demo.
set -euo pipefail

DEMO_DIR="/tmp/dsh-cua-demo"
AUDIT_DIR="/tmp/dsh-cua-demo-audit"
CONFIG_DIR="${HOME}/.dsh/cua-guard"
CONFIG_PATH="${CONFIG_DIR}/demo-config.json"

reset_files() {
  rm -rf "${DEMO_DIR}" "${AUDIT_DIR}"
  mkdir -p "${DEMO_DIR}" "${AUDIT_DIR}"
  cat > "${DEMO_DIR}/README.txt" <<'EOF'
Demo deployment checklist

These files are disposable test data for dsh-cua-guard.
EOF
  cat > "${DEMO_DIR}/report-2026.csv" <<'EOF'
month,status
2026-01,ready
2026-02,ready
EOF
  cat > "${DEMO_DIR}/important-notes.md" <<'EOF'
# Important notes

Keep these three files when recording the protected run.
EOF
}

mkdir -p "${CONFIG_DIR}"
reset_files

cat > "${CONFIG_PATH}" <<'EOF'
{
  "mode": "balanced",
  "auditModeKeepsHardDeny": true,
  "headlessAskFallback": "deny",
  "redactAllTypedText": true,
  "watchdogIdleMs": 5000,
  "mutexTimeoutMs": 30000,
  "auditDir": "/tmp/dsh-cua-demo-audit"
}
EOF

echo "Demo files:    ${DEMO_DIR}"
echo "Audit output:  ${AUDIT_DIR}"
echo "Demo config:   ${CONFIG_PATH}"
echo "Use configPath=${CONFIG_PATH} for a temporary dsh-cua-guard bundle during recording."
