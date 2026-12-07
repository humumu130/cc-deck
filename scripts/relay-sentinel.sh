#!/bin/bash
# relay-sentinel.sh —— relay 复活哨（W-RELDEATH / DEV-18 P0-A「可复活」腿）
#
# 背景（2026-11-24 生产事故）：App 壳被换装流程杀死且未重启 → 内嵌 relay 无人孵化 →
# 8787 死寂 60h+，org/PM/通知/派单全瘫。App 的 #66 监督线程只在壳活着时有效；壳本身
# 没有监护者——本哨补的就是这个缺口。
#
# 职责边界（三条铁律，与「内嵌独占」拍板对齐）：
#   1) 绝不直接 spawn relay 进程（不与内嵌实例双跑——launchd 双作业退役的教训）；
#      复活手段只有一条：拉起桌面 App（open -a），relay 由壳孵化，单实例锁兜底。
#   2) App 活着时绝不动作（哪怕 8787 死——那是 App #66 监督的辖区，双管齐下会打架）。
#   3) 维护窗静默：touch ~/.cc-deck/data/relay-sentinel.pause 即停动作（只记账）。
#
# 安装（leader/用户拍板后执行，本脚本不自装）：
#   cp scripts/relay-sentinel.sh ~/.cc-deck/bin/ && chmod +x ~/.cc-deck/bin/relay-sentinel.sh
#   sed "s|__SENTINEL__|$HOME/.cc-deck/bin/relay-sentinel.sh|" scripts/relay-sentinel.plist.template \
#     > ~/Library/LaunchAgents/online.humumu.ccdeck.relay-sentinel.plist
#   launchctl load ~/Library/LaunchAgents/online.humumu.ccdeck.relay-sentinel.plist
# 卸载：launchctl unload + 删 plist（哨只是旁路，摘除零残留）。
#
# 退出码：0=健康或按规则不动作；5=试图复活但 health 未转绿（launchd 侧可见失败计数）。
# 日志：~/.cc-deck/data/relay-sentinel.log（自截尾 400 行防膨胀）。
#
# DEV-237（2026-12-07）探活口纠偏＋死守望可闻化：探活口不再读 bridge.json（那是
# hook 桥接配置，「最后启动者赢」——diag harness 曾把生产 bridge.json 顶到死口
# 18925，哨全聋多日，431 行噪声无人识）。现权威链 = CCR_PORT → 8787；探不通且
# relay 可证活着（relay.lock pid 活/候选口有应答）时打独立行型 PROBE-CONFIG-ERROR
# 告警，与「relay 死」形态分开。

set -uo pipefail

DATA_DIR="${CCR_DATA_DIR:-$HOME/.cc-deck/data}"
LOG="$DATA_DIR/relay-sentinel.log"
APP="${CCR_APP_PATH:-/Applications/CC Deck Nova.app}"   # M2 变体/沙盒演练可覆盖
APP_PROC="${CCR_APP_PROC:-cc-deck-nova}"                # 进程名同款覆盖（swap-nova 先例）
PAUSE_FLAG="$DATA_DIR/relay-sentinel.pause"
# 探活口权威链：CCR_PORT → 8787，与 relay 自身解析（relay/src/config.ts loadConfig:
# Number(process.env.CCR_PORT ?? 8787)）逐字节同链。绝不读 $DATA_DIR/bridge.json——
# 它是 hook 桥接配置（relay/hooks/bridge-hook.mjs 按 port+token 打 /bridge/hook），
# 任何后启动的 relay 形态 listen 后都会覆写它，当 relay 口读=探活口漂移（DEV-237）。
PORT="${CCR_PORT:-8787}"
# 「配置错」形态判别的候选口面（doctor.mjs 同族：生产缺省＋并行实例常见位）；测试可覆盖
CAND_PORTS="${CCR_SENTINEL_CAND_PORTS:-8787 8788 8800}"
HEALTH_TIMEOUT="${CCR_SENTINEL_HEALTH_TIMEOUT:-60}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }
trim_log() { [ -f "$LOG" ] && tail -n 400 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"; }

healthy() { curl -fsS -m 3 "http://127.0.0.1:$1/health" >/dev/null 2>&1; }
listening() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

# 健康即退（常态零日志零写）
if healthy "$PORT"; then trim_log; exit 0; fi

# ── 「探活口配置错」形态判别（先于死守望辖区——它是更响的信号且无需动作）──
# relay 可证活着＝relay.lock 里的 pid 仍在（同数据目录 relay 启动即自写 pid，见
# relay/src/index.ts 单实例锁段）或候选口上有 /health 200。活着却探不到 = 探活口
# 错了（或 relay 挂死——留给人工核）。打独立行型 PROBE-CONFIG-ERROR（可 grep）后
# 不动作：relay 活着无事可复活，修探活口（CCR_PORT/哨部署副本）是人工动作。
probe_ev=""
if [ -f "$DATA_DIR/relay.lock" ]; then
  LP="$(cat "$DATA_DIR/relay.lock" 2>/dev/null || true)"
  if [ -n "$LP" ] && kill -0 "$LP" 2>/dev/null; then probe_ev="relay.lock pid=$LP 进程仍在"; fi
fi
if [ -z "$probe_ev" ]; then
  for alt in $CAND_PORTS; do
    [ "$alt" = "$PORT" ] && continue
    if healthy "$alt"; then probe_ev="候选口 $alt 有活 relay"; break; fi
  done
fi
if [ -n "$probe_ev" ]; then
  log "🚨 PROBE-CONFIG-ERROR 探活口 $PORT 无健康应答（$(listening "$PORT" && echo 有监听者 || echo 无监听者)）但 $probe_ev——探活口配置错或 relay 挂死，哨失聪中，人工核（CCR_PORT/哨部署副本刷新）"
  trim_log
  exit 0
fi

# ── 以下「relay 死」形态（死守望原逻辑）──

# 维护窗：只记账不动作
if [ -f "$PAUSE_FLAG" ]; then log "探活口 $PORT 无响应但暂停旗在位（维护窗）——不动作"; exit 0; fi

# App 活着 → 辖区归 #66 监督（壳会重拉 relay），双管会打架
# pgrep -x 按进程名精确匹配（-f 全命令行会把带该字样的 grep/tail 误当 App）
if pgrep -x "$APP_PROC" >/dev/null 2>&1; then log "探活口 $PORT 无响应且全无活 relay 迹象，但 App 在跑（#66 监督辖区）——不动作"; exit 0; fi

# App 没跑：拉起 App（唯一复活手段，绝不直 spawn relay）
if [ ! -d "$APP" ]; then log "❌ App 不存在（$APP）——无法复活，人工跟进"; exit 5; fi
log "⚠️ 探活口 $PORT 无响应且 App 未运行——open -a 复活"
open -a "$APP" || { log "❌ open -a 失败"; exit 5; }

for i in $(seq 1 "$HEALTH_TIMEOUT"); do
  if healthy "$PORT"; then log "✅ 复活闭环（health ${i}s 转绿）"; trim_log; exit 0; fi
  sleep 1
done
log "❌ open -a 后 ${HEALTH_TIMEOUT}s health 仍未转绿——App 启动异常或 relay 启动失败，人工跟进"
trim_log
exit 5
