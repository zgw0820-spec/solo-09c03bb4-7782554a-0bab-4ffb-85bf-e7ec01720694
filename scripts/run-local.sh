#!/usr/bin/env bash
# 在没有 Docker 的环境里，用宿主 Node 直接拉起三个服务（代码与容器内一致）。
# 用法：bash scripts/run-local.sh
# 端口可用环境变量覆盖：PROXY_PORT=18080 ORIGIN_PORT=19000 WEB_PORT=18088
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROXY_PORT="${PROXY_PORT:-18080}"
ORIGIN_PORT="${ORIGIN_PORT:-19000}"
WEB_PORT="${WEB_PORT:-18088}"

export PROXY_PORT ORIGIN_PORT WEB_PORT
export ORIGIN_URL="http://127.0.0.1:${ORIGIN_PORT}"
export PROXY_URL="http://127.0.0.1:${PROXY_PORT}"
export PUBLIC_DIR="${ROOT}/web/public"

PIDS=()
cleanup() {
  echo "[run-local] stopping services..."
  for pid in "${PIDS[@]:-}"; do
    kill "${pid}" 2>/dev/null || true
  done
}
trap cleanup EXIT INT TERM

node "${ROOT}/origin/src/server.js" &
PIDS+=("$!")
node "${ROOT}/proxy/src/server.js" &
PIDS+=("$!")
node "${ROOT}/web/src/server.js" &
PIDS+=("$!")

echo "[run-local] origin  http://127.0.0.1:${ORIGIN_PORT}/__origin/health"
echo "[run-local] proxy   http://127.0.0.1:${PROXY_PORT}/__proxy/health"
echo "[run-local] page    http://127.0.0.1:${WEB_PORT}/"
echo "[run-local] Ctrl-C 停止全部服务"

wait -n "${PIDS[@]}"
