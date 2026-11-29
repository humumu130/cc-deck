#!/usr/bin/env bash
# publish-test-apk.sh APK_FILE 旁路 basename 版本闸表测（DEV-73，PR#182 审查 P2-1 补）
# 跑法：bash scripts/test-publish-apk-gate.sh
# 原理：RUN_ID 旁路 + APK_FILE 旁路组合让正本免网络直抵 [2/5] 闸位——三个用例：
#   ① 错版本/错架构 basename（错 tag 版本、漏 -nova 尾缀、v7a 姊妹件子串顶替三种
#     形态——v7a 是审查 P2 二段补的锚尾用例）→ 版本闸红退
#   ② 对名 basename（artifact 解出天然名 CC-Deck-v<VER>-nova.apk）→ 过闸，
#      死于其后的 zip 完整性闸（ERR 是「zip 损坏」而非版本闸——证明闸放行不误伤）
#   ③ 路径不存在 → 存在性闸红（既有行为回归锚）
# 对齐 test-release-supply.sh 先例：本地探针（bash 套件不进 CI 矩阵）。
# bash 3.2（macOS）兼容，#253 军规：禁止 `$name<多字节>` 邻接。
set -uo pipefail
RS="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$RS/scripts/publish-test-apk.sh"
VER="0.7.1-test.38"

TMP="$(mktemp -d /tmp/ptak-gate.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok(){ if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "  ok $1"; else fail=$((fail+1)); echo "  FAIL $1（want=$3 got=$2）"; fi }

run_gate(){ # $1=APK_FILE → OUT/RC 全局
  OUT="$(RUN_ID=1 APK_FILE="$1" bash "$SRC" "$VER" 2>&1)"; RC=$?
}

# ①a 错版本（旧 tag 的产物串进来）
echo "dummy" > "$TMP/CC-Deck-v0.7.1-test.37-nova.apk"
run_gate "$TMP/CC-Deck-v0.7.1-test.37-nova.apk"
ok "①a 错版本 rc=1" "$RC" 1
echo "$OUT" | grep -q "ERR: APK_FILE basename「CC-Deck-v0.7.1-test.37-nova.apk」不以 0.7.1-test.38-nova.apk 结尾" \
  && ok "①a 闸文案含 basename 与应锚尾版本" 0 0 || ok "①a 闸文案含 basename 与应锚尾版本" 1 0

# ①b 漏 -nova 尾缀（base 名产物不是本通道出物形态）
echo "dummy" > "$TMP/CC-Deck-v0.7.1-test.38.apk"
run_gate "$TMP/CC-Deck-v0.7.1-test.38.apk"
ok "①b 漏 nova 尾缀 rc=1" "$RC" 1
echo "$OUT" | grep -q "不以 0.7.1-test.38-nova.apk 结尾" \
  && ok "①b 锚尾闸文案命中" 0 0 || ok "①b 锚尾闸文案命中" 1 0

# ①c v7a 姊妹件（同 artifact 里的 32 位备查件，含 ${VER}-nova 子串但非 arm64 主件）
echo "dummy" > "$TMP/CC-Deck-v0.7.1-test.38-nova-v7a.apk"
run_gate "$TMP/CC-Deck-v0.7.1-test.38-nova-v7a.apk"
ok "①c v7a 姊妹件 rc=1（锚尾拦子串顶替）" "$RC" 1
echo "$OUT" | grep -q "不以 0.7.1-test.38-nova.apk 结尾" \
  && ok "①c 锚尾闸文案命中" 0 0 || ok "①c 锚尾闸文案命中" 1 0

# ② 对名（artifact 解出天然形态）——过闸，死于 zip 完整性闸（非版本闸）
echo "dummy" > "$TMP/CC-Deck-v0.7.1-test.38-nova.apk"
run_gate "$TMP/CC-Deck-v0.7.1-test.38-nova.apk"
ok "② 对名 rc=1（死于 zip 闸非版本闸）" "$RC" 1
echo "$OUT" | grep -q "ERR: APK zip 损坏" \
  && ok "② 推进到 zip 完整性闸" 0 0 || ok "② 推进到 zip 完整性闸" 1 0
echo "$OUT" | grep -q "ERR: APK_FILE basename" \
  && ok "② 版本闸未误伤（无 basename ERR）" 1 0 || ok "② 版本闸未误伤（无 basename ERR）" 0 0

# ②b 版本号出现在目录段、basename 不含——仍拦（闸只认文件自身名）
mkdir -p "$TMP/0.7.1-test.38-nova"
echo "dummy" > "$TMP/0.7.1-test.38-nova/old.apk"
run_gate "$TMP/0.7.1-test.38-nova/old.apk"
ok "②b 目录段含版本但 basename 不含 rc=1" "$RC" 1

# ③ 路径不存在（既有存在性闸回归锚）
run_gate "$TMP/ghost.apk"
ok "③ 缺文件 rc=1" "$RC" 1
echo "$OUT" | grep -q "ERR: APK_FILE 不存在" \
  && ok "③ 存在性闸文案" 0 0 || ok "③ 存在性闸文案" 1 0

echo; echo "PUBLISH-APK-GATE 测试: $pass passed, $fail failed"; [ "$fail" = 0 ]
