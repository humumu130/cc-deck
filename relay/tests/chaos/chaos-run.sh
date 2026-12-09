#!/usr/bin/env bash
# chaos-run.sh —— chaos 套件宿主侧驱动（2026-12-09，Orca chaos 线首轮）。
#
# 用法（仓库根或 relay/ 下均可）：
#   bash relay/tests/chaos/chaos-run.sh            # 全八场景
#   bash relay/tests/chaos/chaos-run.sh kill9 config  # 场景子集（kill9|netcut|diskfull|config|dqfull|cloudb|heartbeat|gcap）
#
# 做三件事：
#   1. docker build 镜像 cc-deck-chaos:latest（deps 烤层；lockfile 漂移时 runner 内闸重建）
#   2. docker run --init --cap-add=NET_ADMIN --tmpfs /chaos-fs:size=16m ——注入能力面：
#      NET_ADMIN=iptables 断网注入；/chaos-fs=16MB 限额 tmpfs（盘满注入**只写这里**，
#      宿主盘零风险——红线落地）；--init=僵尸回收（kill -9 语义保真）
#   3. 报告落 relay/tests/chaos/reports/（gitignored）——全场景 JSON+滚动汇总
#
# Windows 口径：Git Bash 下 MSYS_NO_PATHCONV=1 防 -v /tmp 类路径被改写；容器内
# 脚本先 tr -d '\r' 再执行（防 CRLF checkout 毒 shebang——记忆库既有坑）。
# CI 口径：ubuntu-latest 自带 Docker，同脚本直跑（.github/workflows/chaos.yml 可选档）。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../../.." && pwd)"
IMAGE="cc-deck-chaos:latest"
SCENARIOS=("${@:-}")
if [ ${#SCENARIOS[@]} -eq 0 ] || [ -z "${SCENARIOS[0]}" ]; then
  SCENARIOS=(kill9 netcut diskfull config dqfull cloudb heartbeat gcap)
fi

# Windows（Git Bash）面：docker CLI 要 C:/ 型路径——cygpath -m 转 mixed 形；
# 非 cygwin 环境（CI linux）原样直通。
W_ROOT="$(cygpath -m "$REPO_ROOT" 2>/dev/null || echo "$REPO_ROOT")"
W_CTX="$(cygpath -m "$REPO_ROOT/relay" 2>/dev/null || echo "$REPO_ROOT/relay")"
W_DOCKERFILE="$(cygpath -m "$HERE/Dockerfile" 2>/dev/null || echo "$HERE/Dockerfile")"

echo "[chaos-run] 镜像构建（deps 烤层，首跑 ~6min，后续走缓存；上下文=relay/）…"
MSYS_NO_PATHCONV=1 docker build -f "$W_DOCKERFILE" -t "$IMAGE" "$W_CTX" || {
  echo "[chaos-run] docker build 失败（Docker 未起？）" >&2; exit 2;
}

REPORTS="$HERE/reports"
mkdir -p "$REPORTS"

# Windows（Git Bash）面：docker CLI 要 C:/ 型路径——cygpath -m 转 mixed 形；
# 非 cygwin 环境（CI linux）原样直通。
W_ROOT="$(cygpath -m "$REPO_ROOT" 2>/dev/null || echo "$REPO_ROOT")"
W_REPORTS="$(cygpath -m "$REPORTS" 2>/dev/null || echo "$REPORTS")"
W_CTX="$(cygpath -m "$REPO_ROOT/relay" 2>/dev/null || echo "$REPO_ROOT/relay")"

echo "[chaos-run] 场景：${SCENARIOS[*]}（容器 --init --cap-add=NET_ADMIN --tmpfs 16m）…"
MSYS_NO_PATHCONV=1 docker run --rm --init \
  --cap-add=NET_ADMIN \
  --tmpfs /chaos-fs:size=16m \
  -v "$W_ROOT":/src:ro \
  -v "$W_REPORTS":/reports \
  "$IMAGE" bash -c "tr -d '\r' < /src/relay/tests/chaos/run-container.sh > /tmp/run.sh && bash /tmp/run.sh ${SCENARIOS[*]}"

rc=$?
echo "[chaos-run] 退出码 $rc（报告：$REPORTS）"
exit $rc
