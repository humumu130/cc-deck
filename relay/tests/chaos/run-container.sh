#!/usr/bin/env bash
# run-container.sh —— chaos 套件容器内编排（由 chaos-run.sh 调起，也可手动容器内直跑）。
#
# 环境契约（chaos-run.sh 的 docker run 面提供）：
#   /src        仓库只读挂载（源）
#   /reports    报告可写挂载（relay/tests/chaos/reports）
#   /chaos-fs   16MB 限额 tmpfs（盘满注入专用——红线：绝不写满宿主盘）
#   /opt/deps   烤层 node_modules（lockfile 哈希闸）
set -uo pipefail
cd /work

SCENARIOS=("${@:-}")
if [ ${#SCENARIOS[@]} -eq 0 ] || [ -z "${SCENARIOS[0]}" ]; then
  SCENARIOS=(kill9 netcut diskfull config dqfull cloudb heartbeat gcap)
fi

# ---- 源码拷入（ex node_modules——烤层 symlink 接管）----
echo "[chaos:container] 拷源到 /work（ex node_modules）…"
tar -C /src/relay --exclude=node_modules --exclude=tests/chaos/reports -cf - . | tar -xf - -C /work
ln -sfn /opt/deps/node_modules /work/node_modules

# ---- lockfile 漂移闸：烤层 deps 与源 lockfile 不符即重建（npm ci 重跑）----
SRC_SHA="$(sha256sum /work/package-lock.json | cut -d' ' -f1)"
BAKED_SHA="$(cat /opt/deps/.lockfile-sha 2>/dev/null || echo none)"
if [ "$SRC_SHA" != "$BAKED_SHA" ]; then
  echo "[chaos:container] lockfile 漂移（烤层 $BAKED_SHA ≠ 源 $SRC_SHA）——容器内 npm ci 兜底（正确做法：重跑 chaos-run.sh 让 build 层重建）…" >&2
  rm /work/node_modules
  (cd /work && npm ci --ignore-scripts --no-audit --no-fund)
fi

export CHAOS_FULL_DIR=/chaos-fs
export CHAOS_REPORT_DIR=/reports
TSX="node node_modules/tsx/dist/cli.mjs"

run_one() {
  local name="$1" file="$2"
  echo ""
  echo "════════ chaos-$name ════════"
  env -u CCR_DATA_DIR -u CCR_ORG_DIR -u CCR_PORT -u CCR_TOKEN $TSX "tests/chaos/$file"
}

declare -A FILES=(
  [kill9]="chaos-kill9.ts"
  [netcut]="chaos-netcut.ts"
  [diskfull]="chaos-diskfull.ts"
  [config]="chaos-config.ts"
  [dqfull]="chaos-dqfull.ts"
  [cloudb]="chaos-cloudb.ts"
  [heartbeat]="chaos-heartbeat.ts"
  [gcap]="chaos-gcap.ts"
)

FAILED=0
RAN=0
for s in "${SCENARIOS[@]}"; do
  f="${FILES[$s]:-}"
  if [ -z "$f" ]; then echo "[chaos:container] 未知场景：$s（合法：kill9|netcut|diskfull|config|dqfull|cloudb|heartbeat|gcap）" >&2; FAILED=1; continue; fi
  run_one "$s" "$f"; rc=$?
  RAN=$((RAN+1))
  if [ $rc -ne 0 ]; then FAILED=1; echo "[chaos:container] chaos-$s 红退出 rc=$rc"; fi
done

# ---- 汇总（/reports/summary.txt——基线报告的证据源）----
{
  echo "chaos run @ $(date -u +%Y-%m-%dT%H:%M:%SZ) scenarios=${SCENARIOS[*]} overall=$([ $FAILED -eq 0 ] && echo GREEN || echo RED)"
  for f in /reports/chaos-*.json; do
    [ -f "$f" ] || continue
    jq -r '"\(.suite): pass=\(.pass) fail=\(.fail) skip=\(.skip) duration=\(.duration_s)s"' "$f" 2>/dev/null || echo "$(basename "$f"): (jq 不可用)"
  done
} > /reports/summary.txt
cat /reports/summary.txt

exit $FAILED
