#!/usr/bin/env bash
# 手机 test 通道清单发布步（DEV-67，2026-11-29）：test.36→38 三连批断供治本——
# android.yml 对 -test tag 只出 artifact 不发布（test 包不上 GitHub Release 是纪律），
# latest-test.json 此前是 CI 外人工步，人忘=手机「检查更新」断供。本脚本把发布收进
# 出包链（release-test.sh 末步调用；单独出 tag 后也可手动补跑）。
#   用法：scripts/publish-test-apk.sh <ver> ["notes"]（ver=VERSION 口径如 0.7.1-test.38，
#         带不带尾缀 -nova 均可，内部归一为 base；tag/android.yml 均烙 -nova 变体）
#   环境变量 RUN_ID=<id> 旁路 run 轮询/结论门（矩阵腿无关抖动时手动指定，对齐
#         build-test-desktop.sh 先例；自行确认 artifact 完好）
#   环境变量 APK_FILE=<path> 旁路 artifact 下载（慢链路下载超窗口被杀时，先分段
#         拉好 zip 解出 arm64 APK 再传路径进来；zip 完整性闸照走，路径无效即拒；
#         basename 须以 <ver>-nova.apk 结尾，错版本/错架构（v7a）红退——P2-1 闸）
# 动作：[1/5] 等 android.yml 的 tag run 完成 → [2/5] 拉 artifact（arm64 APK，zip 完整性
#       校验）→ [3/5] APK 双源上传（ECS 版本化文件名 md5 闸 + CF KV kv-put-verified）
#       → [4/5] 写 latest-test.json 双源（version=base，url/url_cf 指 -nova 产物——
#       updates.ts test 通道白名单契约：url 前缀 http://8.133.211.170:8888/cc-deck-、
#       url_cf 前缀 https://cc.humumu.online/dl/cc-deck-，缺一 App 即弃清单谎报已是最新）
#       → [5/5] 回读自检（两清单面 version==ver + 产物 Range 可达，非零退出=红面）
# notes 缺省由 tag 区间提交聚合（军规：test 通道 notes 机器生成不人工收敛）。
# 纪律：test 包不上 GitHub Release、不动主域 latest.json（通道隔离，build-test-apk.sh 同款）。
# bash 3.2（macOS）兼容，#253 军规：禁止 `$name<多字节>` 邻接，需邻接一律 ${name}字。
set -euo pipefail
cd "$(dirname "$0")/.."

VER_RAW="${1:?用法: publish-test-apk.sh <ver>（如 0.7.1-test.38）[notes]}"
VER="${VER_RAW%-nova}"   # 归一：tag/CI 烙 -nova，清单 version 用 base（/health 同口径）
case "$VER" in *-test.*) ;; *) echo "ERR: 版本号须带 -test 后缀（本脚本只发 test 通道）"; exit 1;; esac
NOTE="${2:-}"
TAG="v${VER}-nova"
REPO="humumu130/cc-deck"
ECS_HOST="root@8.133.211.170"
ECS_DIR="/opt/cc-apk"
APK_KEY="cc-deck-${VER}-nova.apk"
APK_URL_ECS="http://8.133.211.170:8888/${APK_KEY}"
APK_URL_CF="https://cc.humumu.online/dl/${APK_KEY}"
KV_MAN_URL="https://cc.humumu.online/dl/latest-test.json"
# gh/git 走代理（github 直连超时）；探活回落直连（对齐 build-test-desktop.sh：不硬套
# 死代理，Clash 停机窗口曾两次杀脚本）
PROXY_CAND="${https_proxy:-http://127.0.0.1:7890}"
PROXY_HP="${PROXY_CAND#*//}"
GH_PROXY_ON=0
if nc -z -w 2 "${PROXY_HP%%:*}" "${PROXY_HP##*:}" 2>/dev/null; then
  export https_proxy="$PROXY_CAND" http_proxy="$PROXY_CAND"
  GH_PROXY_ON=1
  echo "    gh 走代理 $PROXY_CAND"
else
  unset https_proxy http_proxy all_proxy HTTPS_PROXY HTTP_PROXY ALL_PROXY
  echo "    代理 $PROXY_CAND 不通，gh 回落直连"
fi
KEY="$HOME/.ssh/id_ed25519"
SSH="ssh -i $KEY -o StrictHostKeyChecking=yes -o UserKnownHostsFile=scripts/known_hosts.ecs"
SCP="scp -i $KEY -o StrictHostKeyChecking=yes -o UserKnownHostsFile=scripts/known_hosts.ecs"
TMP="$(mktemp -d /tmp/cc-deck-test-apk.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

# http_get <url>：直连优先、代理回落（wrangler-remote.sh 双路口径——直连被墙与代理
# 时死是双间歇，单路必败）；失败输出空串由调用方闸住
http_get() {
  curl -sf --noproxy '*' --max-time 30 "$1" 2>/dev/null \
    || curl -sf --max-time 30 -x "$PROXY_CAND" "$1" 2>/dev/null || true
}
# probe <url> <标签> <hard|soft>：Range 0-1023 可达闸（200/206 才绿）。hard=不可达即
# 拦死（CF 面——updates.ts TEST_MANIFEST_URLS 首选+url_cf 下载主面，App 链路依赖它）；
# soft=ECS :8888 文件面——2026-11-29 实勘该面已停摆（cc-apk.service 未运行，nginx 只
# 占 80/443），属全通道既有基础设施故障（非本发布引入），CF 已绿前提下降级为告警，
# 不让 test 通道为它持续断供；修好后面自然回绿
probe() {
  local code=""
  code=$(curl -s --noproxy '*' --max-time 20 -o /dev/null -w '%{http_code}' -r 0-1023 "$1" 2>/dev/null || true)
  if [ "$code" != "200" ] && [ "$code" != "206" ]; then
    code=$(curl -s --max-time 20 -x "$PROXY_CAND" -o /dev/null -w '%{http_code}' -r 0-1023 "$1" 2>/dev/null || true)
  fi
  if [ "$code" = "200" ] || [ "$code" = "206" ]; then
    echo "    $2 APK 可达 HTTP=$code ✓"
  elif [ "$3" = "soft" ]; then
    echo "    ⚠️ $2 APK HTTP 面不可达（HTTP=${code:-<空>}，ECS :8888 服务停摆？既有基础设施故障——CF 主面已绿故放行；回执记新发现交 leader 处置）"
  else
    echo "ERR: $2 APK 不可达（HTTP=${code:-<空>}）——App 主下载面断，发布未闭环" >&2
    exit 1
  fi
}
manifest_gate() { # $1=清单原文 $2=来源标签 —— F1 同款配对闸：version 不符即拦死
  local got
  got=$(printf '%s' "$1" | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
  if [ "$got" != "$VER" ]; then
    echo "ERR: ${2} 清单回读 version=${got:-<空>} ≠ 本次 ${VER}——清单漏推/滞留旧版（App 会拿旧包谎报已是最新），发布未闭环" >&2
    exit 1
  fi
  echo "    配对闸 ✓ ${2}: version=${got}"
}

echo "[1/5] 等 android.yml 的 $TAG run 完成…"
if [ -n "${RUN_ID:-}" ]; then
  echo "    RUN_ID=${RUN_ID}（环境变量注入，跳过轮询/结论门——自行确认 artifact 完好）"
else
RUN_ID=""
for i in $(seq 1 120); do
  # gh 瞬断（代理抖动 EOF/空输出）不算致命：当本轮没查到，30s 后重试
  RUN_ID=$(gh run list -R "$REPO" -w android.yml --limit 10 --json databaseId,headBranch,status,conclusion \
    | /usr/bin/python3 -c "
import json,sys
try:
    runs = json.load(sys.stdin)
except Exception:
    sys.exit(1)
for r in runs:
    if r['headBranch'] == '$TAG':
        print(r['databaseId'], r['status'], r['conclusion'] or '')
        break
" 2>/dev/null) || RUN_ID=""
  ST=$(echo "$RUN_ID" | awk '{print $2}')
  [ "$ST" = "completed" ] && break
  [ -n "$ST" ] && echo "    run $(echo "$RUN_ID" | awk '{print $1}') ${ST}…（30s 再查）"
  sleep 30
done
[ -n "$RUN_ID" ] || { echo "ERR: 没找到 $TAG 的 android.yml run——tag 推了吗？"; exit 1; }
CONCL=$(echo "$RUN_ID" | awk '{print $3}')
RUN_ID=$(echo "$RUN_ID" | awk '{print $1}')
[ "$CONCL" = "success" ] || { echo "ERR: run $RUN_ID 结论 ${CONCL}（非 success）——先去 Actions 排查（test.36 同形态：CI 红则本批无产物可发）"; exit 1; }
echo "    run $RUN_ID success"
fi

echo "[2/5] 拉 APK 产物（arm64）…"
if [ -n "${APK_FILE:-}" ]; then
  echo "    APK_FILE=${APK_FILE}（旁路下载，zip 闸照走）"
  [ -f "$APK_FILE" ] || { echo "ERR: APK_FILE 不存在：${APK_FILE}"; exit 1; }
  # P2-1 一行闸（DEV-73，PR#182 审查遗留）：旁路是唯一绕过 run↔artifact 配对的口，
  # 此前只查存在性+zip 完整性——误传错版本 APK 会以 $VER 名义静默错发（md5 闸只保
  # 传输完整性、哨兵只比清单版本号，均拦不住）。basename 以 ${VER}-nova.apk 结尾才
  # 过：正常旁路用法（artifact zip 解出）文件名天然是 CC-Deck-v<VER>-nova.apk，不
  # 误伤；锚 .apk 尾是防同 artifact 里的 v7a 姊妹件（…-nova-v7a.apk）含子串顶替
  # arm64 上链——32 位件以 arm64 键名发出去=64 位装机拒装断更（审查 P2 二段补）。
  case "$(basename "$APK_FILE")" in
    *"${VER}-nova.apk") ;;
    *) echo "ERR: APK_FILE basename「$(basename "$APK_FILE")」不以 ${VER}-nova.apk 结尾——旁路禁止错版本/错架构 APK 静默上链；确认路径指向 v${VER}-nova 的 arm64 产物（artifact 解出名 CC-Deck-v${VER}-nova.apk）" >&2; exit 1 ;;
  esac
  APK=$(cd "$(dirname "$APK_FILE")" && pwd)/$(basename "$APK_FILE")
else
DL_OK=0
for i in 1 2 3; do
  if gh run download -R "$REPO" "$RUN_ID" -n "CC-Deck-$TAG" -D "$TMP"; then DL_OK=1; break; fi
  [ "$i" = "3" ] || { echo "    下载失败（第 $i 次），30s 后重试…"; sleep 30; }
done
[ "$DL_OK" = "1" ] || { echo "ERR: artifact 拉取失败（名字 CC-Deck-${TAG}）——慢链路可分段拉好后用 APK_FILE=<path> 旁路"; exit 1; }
# android.yml Rename 步产物名 = CC-Deck-<tag>.apk（arm64）；-v7a 是 32 位备查不上清单
APK=$(find "$TMP" -name "CC-Deck-$TAG.apk" | head -1)
[ -n "$APK" ] || { echo "ERR: artifact 缺 CC-Deck-$TAG.apk（arm64）"; exit 1; }
APK=$(cd "$(dirname "$APK")" && pwd)/$(basename "$APK")
fi
unzip -t "$APK" >/dev/null 2>&1 || { echo "ERR: APK zip 损坏，禁止上清单"; exit 1; }
echo "    $(basename "$APK") ($(stat -f%z "$APK")B) zip 完整"

echo "[3/5] APK 双源上传…"
$SCP -q "$APK" "$ECS_HOST:$ECS_DIR/$APK_KEY"
ECS_MD5=$($SSH "$ECS_HOST" "md5sum $ECS_DIR/$APK_KEY" | awk '{print $1}')
[ "$ECS_MD5" = "$(md5 -q "$APK")" ] || { echo "ERR: ECS 远端 md5 不一致"; exit 1; }
echo "    ECS md5 校验一致"
scripts/kv-put-verified.sh "$APK" "$APK_KEY"

# notes 缺省=tag 区间提交聚合（test 通道军规：机器生成；剥 conventional 前缀与任务号、
# 并条、截断——updates.ts 弹窗 slice(500) 兜底，这里先自束 400 字。并条用 awk 不用
# `paste -sd '；'`：BSD paste 的 -d 分隔表按字节循环，多字节「；」会拆成乱码字节）
if [ -z "$NOTE" ]; then
  PREV_TAG=$(git describe --abbrev=0 --tags --match='v*-test*-nova' "${TAG}^" 2>/dev/null || true)
  NOTE=$(git log --format='%s' "${PREV_TAG:+$PREV_TAG..}$TAG" 2>/dev/null \
    | grep -v '^chore: bump' \
    | sed -E 's/^(feat|fix|test|docs|chore|refactor|perf|build|ci)(\([^)]*\))?: //' \
    | sed -E 's/（[^）]*）//g; s/\([^)]*\)//g; s/ ?#[0-9]+//g' \
    | head -5 | awk 'NR>1 { printf "；" } { printf "%s", $0 } END { print "" }')
  NOTE="${NOTE:-测试通道构建 ${VER}}"
  echo "    notes 由提交聚合（${PREV_TAG:-起点}..${TAG}）"
fi
NOTE_JSON=$(printf '%s' "$NOTE" | sed 's/"/\\"/g' | cut -c1-400)
SIZE=$(stat -f%z "$APK")
DATE=$(date +%Y-%m-%d)

echo "[4/5] 写 latest-test.json 双源（version=${VER}，APK 指 ${APK_KEY}）…"
printf '{"version":"%s","channel":"test","date":"%s","notes":"%s","url":"%s","url_cf":"%s","size":%s}' \
  "$VER" "$DATE" "$NOTE_JSON" "$APK_URL_ECS" "$APK_URL_CF" "$SIZE" > "$TMP/manifest.json"
$SCP -q "$TMP/manifest.json" "$ECS_HOST:$ECS_DIR/latest-test.json"
scripts/kv-put-verified.sh "$TMP/manifest.json" "latest-test.json"

echo "[5/5] 回读自检（两清单面 version 配对 + 产物可达）…"
# KV 最终一致（kv-put-verified/#154 先例）：回读最多 4 次
KV_BACK=""
for i in 1 2 3 4; do
  KV_BACK=$(http_get "$KV_MAN_URL")
  [ -n "$KV_BACK" ] && break
  [ "$i" = "4" ] || sleep 6
done
manifest_gate "$KV_BACK" "KV 公网"
ECS_BACK=$($SSH "$ECS_HOST" "cat $ECS_DIR/latest-test.json" 2>/dev/null || true)
manifest_gate "$ECS_BACK" "ECS"
probe "$APK_URL_CF" "CF" hard
probe "$APK_URL_ECS" "ECS" soft

echo "✅ test 通道清单已发布：${VER}（APK=${APK_KEY}，ECS+KV 双源清单）"
echo "   手机「关于 → 检查更新」即可拉到；哨兵 scripts/check-release-supply.sh ②手机闸同步转绿"
