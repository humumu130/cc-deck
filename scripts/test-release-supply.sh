#!/usr/bin/env bash
# #262 发版链防断供闸表测+集成测（跑法：bash scripts/test-release-supply.sh）
# 表测：ver_cmp 函数组 + 指针版本提取函数，awk 抽取自 check-release-supply.sh 正本
#（锚定函数区——源改测试随动，对齐 test-deploygate.sh 先例）。
# 集成测：假 git repo（tag 择最大）+ 假 KV server（python3 动态读状态目录）跑正本
# 九态：全绿 / test-kv 断供 / apk-kv 断供（DEV-67 手机闸）/ 快照指针漂移 / apk 指针
# 回落稳定名 / KV 不可达 fail-closed / ECS 文件面停摆（DEV-73 ④闸）/ ECS 清单双源
# 漂移（DEV-73 ④闸）/ ECS 清单 >4095B 截断 fail-closed（DEV-124 ④闸补态）。
# bash 3.2（macOS）语义下绿（#253 军规：禁 `$name<多字节>` 邻接）。
set -uo pipefail
RS="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$RS/scripts/check-release-supply.sh"

# ---------- 抽取正本函数区（版本比较 + 指针提取，七函数）----------
FUNCS="$(mktemp /tmp/rs-funcs.XXXXXX)"
for fn in ver_shape_ok shape_of ver_core_cmp ver_pre_cmp ver_cmp disp_ver_of loc_ver_of; do
  awk -v f="$fn" '$0 ~ "^"f"\\(\\)"{p=1} p{print} p&&/^}/{p=0}' "$SRC"
done > "$FUNCS"
source "$FUNCS"

pass=0; fail=0
ok(){ if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "  ok $1"; else fail=$((fail+1)); echo "  FAIL $1（want=$3 got=$2）"; fi; }

# ---------- 表测：ver_cmp 方向 ----------
ok "相等 0.7.0-test.67-nova"        "$(ver_cmp 0.7.0-test.67-nova 0.7.0-test.67-nova)" 0
ok "断供态 0.7.0-test.56 < .67"     "$(ver_cmp 0.7.0-test.56 0.7.0-test.67)" -1
ok "超前 0.7.0-test.68 > .67"       "$(ver_cmp 0.7.0-test.68 0.7.0-test.67)" 1
ok "nova 后缀 test.67 < test.67-nova" "$(ver_cmp 0.7.0-test.67 0.7.0-test.67-nova)" -1
ok "数值序 test.9 < test.70"        "$(ver_cmp 0.7.0-test.9 0.7.0-test.70)" -1
ok "跨大版本 0.6.3 < 0.7.0-test.1"  "$(ver_cmp 0.6.3 0.7.0-test.1)" -1
ok "主版本段 0.10.0 > 0.9.0"        "$(ver_cmp 0.10.0 0.9.0)" 1
ok "形状闸拒垃圾串"                 "$(ver_shape_ok '0.7.0-test.67!!' && echo yes || echo no)" no
ok "形状闸（nova 感知）过 nova 串"   "$(shape_of '0.7.0-test.67-nova' && echo yes || echo no)" yes
ok "形状闸（nova 感知）拒嵌套 nova"  "$(shape_of '0.7.0-a-nova-nova' && echo yes || echo no)" no

# ---------- 表测：KV 指针版本提取 ----------
ok "exe disposition 提取（%20 编码头）" \
  "$(disp_ver_of 'attachment; filename="CC%20Deck_0.6.0-snap.2_x64-setup.exe"; filename*=UTF-8'"'"'CC%20Deck_0.6.0-snap.2_x64-setup.exe')" \
  "0.6.0-snap.2"
ok "exe disposition 非匹配→空"      "$(disp_ver_of 'attachment; filename="other.bin"')" ""
ok "exe 无头→空"                    "$(disp_ver_of "")" ""
ok "apk 302 location 提取"          "$(loc_ver_of 'http://8.133.211.170:8888/cc-deck-0.6.0-snap.9.apk')" "0.6.0-snap.9"
ok "apk 回落稳定名→snap-latest"     "$(loc_ver_of 'http://8.133.211.170:8888/cc-deck-snap-latest.apk')" "snap-latest"
ok "apk 非匹配→空"                 "$(loc_ver_of 'http://x/whatever')" ""

# ---------- 集成测：假 git repo + 假 KV server 四态 ----------
FAKE_GIT="$(mktemp -d /tmp/rs-git.XXXXXX)"
STATE="$(mktemp -d /tmp/rs-state.XXXXXX)"
REPORT="$(mktemp /tmp/rs-report.XXXXXX)"
SRV="$(mktemp /tmp/rs-srv.XXXXXX)"
PORT=$(( (RANDOM % 2000) + 18000 ))
cleanup(){ kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; rm -rf "$FAKE_GIT" "$STATE" "$FUNCS" "$SRV" "$REPORT"; }
trap cleanup EXIT

git -C "$FAKE_GIT" init -q
git -C "$FAKE_GIT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
# 干扰 tag test.9 证明择最大走数值序（字典序会错选 test.9）
for t in v0.7.0-test.9 v0.7.0-test.70-nova v0.6.0-snap.9; do git -C "$FAKE_GIT" tag "$t"; done
GIT_TEST_MAX="$( { source "$FUNCS"; REPO_DIR="$FAKE_GIT"
  max() { local best="" t v; while IFS= read -r t; do [ -n "$t" ] || continue; v="${t#v}"
    shape_of "$v" || continue
    if [ -z "$best" ] || [ "$(ver_cmp "$v" "$best")" = "1" ]; then best="$v"; fi
  done < <(git -C "$REPO_DIR" tag -l "$1" 2>/dev/null); echo "$best"; }
  max 'v*-test*'; } )"
ok "集成·假仓择最大 test tag（数值序越过 test.9）" "$GIT_TEST_MAX" "0.7.0-test.70-nova"

# 假 KV server：路径→动态读状态目录（切态=改文件）；起服前先写态1 状态（探活请求
# 早于状态文件会 FileNotFoundError 崩 handler——server 是单线程的，崩一个连接即死）。
# 手机清单（②apk-kv 闸，DEV-67）故意写 base 版 0.7.0-test.70（不带 -nova）——tag 是
# 0.7.0-test.70-nova，全绿即证明闸内 nova 归一正确（不归一则 ver_cmp 判 -1 误报断供）
printf '{"version":"0.7.0-test.70-nova","pub_date":"t","platforms":{}}' > "$STATE/manifest.json"
printf '{"version":"0.7.0-test.70","channel":"test","url":"http://8.133.211.170:8888/cc-deck-0.7.0-test.70-nova.apk","url_cf":"https://cc.humumu.online/dl/cc-deck-0.7.0-test.70-nova.apk"}' > "$STATE/mobile-manifest.json"
# ④闸 ECS 面（DEV-73）：假 server 同端口挂根路径 /latest-test.json（真 ECS :8888 的
# 清单路径就是根层，无 /dl 前缀）——态1 起即与 KV 手机面同版（全绿基准）
printf '{"version":"0.7.0-test.70","channel":"test","url":"http://8.133.211.170:8888/cc-deck-0.7.0-test.70-nova.apk","url_cf":"https://cc.humumu.online/dl/cc-deck-0.7.0-test.70-nova.apk"}' > "$STATE/ecs-manifest.json"
echo "0.6.0-snap.9" > "$STATE/snap-exe-ver.txt"
echo "0.6.0-snap.9" > "$STATE/snap-apk-ver.txt"
cat > "$SRV" <<PYEOF
import http.server, os
STATE = "$STATE"
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _rng(self, size):
        # ④闸 ECS 面仿真（DEV-124）：与 deploy/ecs-cc-apk/serve.py 的 _range 同款语义
        #（正本改动时随动）——语法坏/last<first 忽略头 200 全量；起点越界/后缀 0 出
        # 416；单区间 206。此前恒 200 全量，④闸的 206 接受分支与截断态零覆盖。
        spec = self.headers.get("Range")
        if not spec or not spec.startswith("bytes="):
            return None
        parts = spec[6:].split(",")
        if len(parts) != 1:
            return None
        r = parts[0].strip()
        if r.count("-") != 1:
            return None
        first, last = r.split("-", 1)
        try:
            if first == "":
                n = int(last)
                if n <= 0 or size == 0:
                    return "bad"
                return (max(0, size - n), size - 1)
            start = int(first)
            if start < 0 or start >= size:
                return "bad"
            end = size - 1 if last == "" else int(last)
        except ValueError:
            return None
        if end < start:
            return None
        return (start, min(end, size - 1))
    def _snap_exe(self):
        ver = open(os.path.join(STATE, "snap-exe-ver.txt")).read().strip()
        fn = ("CC Deck_%s_x64-setup.exe" % ver).replace(" ", "%20")
        return ("attachment; filename=\"%s\"" % fn).encode()
    def _route(self):
        p = self.path
        if p == "/download/tauri-latest-test.json":
            body = open(os.path.join(STATE, "manifest.json"), "rb").read()
            return 200, [("content-type", "application/json")], body
        if p == "/dl/latest-test.json":
            body = open(os.path.join(STATE, "mobile-manifest.json"), "rb").read()
            return 200, [("content-type", "application/json")], body
        if p == "/latest-test.json":
            body = open(os.path.join(STATE, "ecs-manifest.json"), "rb").read()
            rng = self._rng(len(body))
            if rng == "bad":
                return 416, [("content-type", "application/json"),
                             ("content-range", "bytes */%d" % len(body))], b""
            if rng is None:
                return 200, [("content-type", "application/json")], body
            s, e = rng
            return 206, [("content-type", "application/json"),
                         ("content-range", "bytes %d-%d/%d" % (s, e, len(body)))], body[s:e + 1]
        if p == "/dl/cc-deck-snap-latest-setup.exe":
            return 200, [("content-disposition", self._snap_exe())], b""
        if p == "/dl/cc-deck-snap-latest.apk":
            ver = open(os.path.join(STATE, "snap-apk-ver.txt")).read().strip()
            return 302, [("location", "http://8.133.211.170:8888/cc-deck-%s.apk" % ver)], b""
        return 404, [], b"nf"
    def do_HEAD(self):
        code, heads, _ = self._route()
        self.send_response(code)
        for k, v in heads: self.send_header(k, v)
        self.end_headers()
    def do_GET(self):
        code, heads, body = self._route()
        self.send_response(code)
        for k, v in heads: self.send_header(k, v)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)
http.server.HTTPServer(("127.0.0.1", $PORT), H).serve_forever()
PYEOF
/usr/bin/python3 "$SRV" & SRV_PID=$!
for _i in $(seq 1 20); do
  curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/download/tauri-latest-test.json" 2>/dev/null && break
  sleep 0.2
done

run_check(){ # 跑正本 → 输出捕获全局 OUT/RC
  OUT="$(CCR_SUPPLY_NOTIFY=0 CCR_SUPPLY_KV_BASE="http://127.0.0.1:$PORT" \
    CCR_SUPPLY_ECS_BASE="http://127.0.0.1:$PORT" \
    CCR_SUPPLY_REPO_DIR="$FAKE_GIT" CCR_SUPPLY_REPORT="$REPORT" bash "$SRC" 2>&1)"; RC=$?
}

# 态1 全绿（状态已在起服前写入）
run_check
ok "集成·态1 全绿 rc=0" "$RC" 0
echo "$OUT" | grep -q "test 桌面清单 = 最新 tag（0.7.0-test.70-nova）" \
  && ok "集成·态1 test-kv 绿行" 0 0 || ok "集成·态1 test-kv 绿行" 1 0
echo "$OUT" | grep -q "手机 test 清单 = 最新 tag（0.7.0-test.70）" \
  && ok "集成·态1 apk-kv 绿行（base 清单 vs nova tag 归一）" 0 0 || ok "集成·态1 apk-kv 绿行（base 清单 vs nova tag 归一）" 1 0
echo "$OUT" | grep -q "ECS :8888 文件面存活（latest-test.json=0.7.0-test.70，与 KV 面一致）" \
  && ok "集成·态1 ecs-file 绿行（DEV-73 ④闸）" 0 0 || ok "集成·态1 ecs-file 绿行（DEV-73 ④闸）" 1 0
grep -q "supply: test-kv=0.7.0-test.70-nova apk-kv=0.7.0-test.70 ecs=0.7.0-test.70 snap=0.6.0-snap.9/0.6.0-snap.9" "$REPORT" \
  && ok "集成·态1 patrol-report 行格式" 0 0 || { ok "集成·态1 patrol-report 行格式" 1 0; tail -2 "$REPORT"; }
# ④闸 206 分支断言（DEV-124 件3）：假 server 已对齐真 serve.py 的 Range 语义，探针
# 形态 -r 0-1023 应答 206（此前假 server 恒 200，④闸的 206 接受分支零覆盖——真 ECS
# 上 serve.py 对探针恒答 206，此处按真面口径断言）
PROBE="$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' -r 0-1023 "http://127.0.0.1:$PORT/latest-test.json")"
ok "集成·④闸探针 206 分支（假 server Range 对齐真 serve.py）" "$PROBE" "206"

# 态2 test-kv 断供（KV 停旧版；手机清单保持一致证明两闸互不串扰）
printf '{"version":"0.7.0-test.67-nova","pub_date":"t","platforms":{}}' > "$STATE/manifest.json"
run_check
ok "集成·态2 断供 rc=1" "$RC" 1
echo "$OUT" | grep -q "断供：KV 清单停 0.7.0-test.67-nova，最新 tag 0.7.0-test.70-nova" \
  && ok "集成·态2 断供文案含差值对" 0 0 || ok "集成·态2 断供文案含差值对" 1 0
echo "$OUT" | grep -q "行动：scripts/build-test-desktop.sh 0.7.0-test.70-nova" \
  && ok "集成·态2 行动出口=build-test-desktop.sh <ver>" 0 0 || ok "集成·态2 行动出口=build-test-desktop.sh <ver>" 1 0
echo "$OUT" | grep -q "手机 test 清单 = 最新 tag" \
  && ok "集成·态2 手机闸不受桌面断供串扰" 0 0 || ok "集成·态2 手机闸不受桌面断供串扰" 1 0

# 态3 手机 apk-kv 断供（DEV-67 本体负例：latest-test.json 停旧版；桌面清单恢复一致）
printf '{"version":"0.7.0-test.70-nova","pub_date":"t","platforms":{}}' > "$STATE/manifest.json"
printf '{"version":"0.7.0-test.67","channel":"test","url":"http://8.133.211.170:8888/cc-deck-0.7.0-test.67-nova.apk","url_cf":"https://cc.humumu.online/dl/cc-deck-0.7.0-test.67-nova.apk"}' > "$STATE/mobile-manifest.json"
run_check
ok "集成·态3 手机断供 rc=1" "$RC" 1
echo "$OUT" | grep -q "手机 test 断供：latest-test.json 停 0.7.0-test.67，最新 tag 0.7.0-test.70-nova" \
  && ok "集成·态3 断供文案含差值对（nova tag 归一展示）" 0 0 || ok "集成·态3 断供文案含差值对（nova tag 归一展示）" 1 0
echo "$OUT" | grep -q "行动：scripts/publish-test-apk.sh 0.7.0-test.70" \
  && ok "集成·态3 行动出口=publish-test-apk.sh <base ver>" 0 0 || ok "集成·态3 行动出口=publish-test-apk.sh <base ver>" 1 0

# 态4 快照 exe 指针漂移（手机清单恢复一致）
printf '{"version":"0.7.0-test.70","channel":"test","url":"http://8.133.211.170:8888/cc-deck-0.7.0-test.70-nova.apk","url_cf":"https://cc.humumu.online/dl/cc-deck-0.7.0-test.70-nova.apk"}' > "$STATE/mobile-manifest.json"
echo "0.6.0-snap.2" > "$STATE/snap-exe-ver.txt"
run_check
ok "集成·态4 快照漂移 rc=1" "$RC" 1
echo "$OUT" | grep -q "快照exe指针漂移：指向 0.6.0-snap.2，最新 snapshot tag 0.6.0-snap.9" \
  && ok "集成·态4 漂移文案含两版本" 0 0 || ok "集成·态4 漂移文案含两版本" 1 0
echo "$OUT" | grep -q "行动：scripts/update-snap-dist.sh v0.6.0-snap.9" \
  && ok "集成·态4 行动出口=update-snap-dist.sh v<ver>" 0 0 || ok "集成·态4 行动出口=update-snap-dist.sh v<ver>" 1 0

# 态5 apk 302 回落稳定名（snap-latest-version 指针缺失）
echo "0.6.0-snap.9" > "$STATE/snap-exe-ver.txt"
echo "snap-latest" > "$STATE/snap-apk-ver.txt"
run_check
ok "集成·态5 指针回落 rc=1" "$RC" 1
echo "$OUT" | grep -q "仍指旧稳定名（snap-latest-version 指针缺失，302 回落）" \
  && ok "集成·态5 回落识别文案" 0 0 || ok "集成·态5 回落识别文案" 1 0

# 态6 KV 不可达（fail-closed 不静默吞——手机清单面同款红；ECS 面指向假 server 保持
# 绿，证明 ④闸不因 KV 面故障误伤——两闸互不串扰）
run_unreachable(){ OUT="$(CCR_SUPPLY_NOTIFY=0 CCR_SUPPLY_KV_BASE="http://127.0.0.1:1" \
  CCR_SUPPLY_ECS_BASE="http://127.0.0.1:$PORT" \
  CCR_SUPPLY_REPO_DIR="$FAKE_GIT" CCR_SUPPLY_REPORT="$REPORT" bash "$SRC" 2>&1)"; RC=$?; }
run_unreachable
ok "集成·态6 KV 不可达 rc=1（fail-closed）" "$RC" 1
echo "$OUT" | grep -q "读不到/无 version 字段" \
  && ok "集成·态6 不可达告警非静默" 0 0 || ok "集成·态6 不可达告警非静默" 1 0
echo "$OUT" | grep -q "ECS :8888 文件面存活" \
  && ok "集成·态6 ④闸不受 KV 故障串扰" 0 0 || ok "集成·态6 ④闸不受 KV 故障串扰" 1 0

# 态7 ECS :8888 停摆（DEV-73 ④闸本体负例：serve.py 缺失/cc-apk.service 空转的实发
# 事故面——探针连不上即红，行动出口给到 systemd 排查+serve.py 复活命令）
printf '{"version":"0.7.0-test.70","channel":"test","url":"x","url_cf":"y"}' > "$STATE/ecs-manifest.json"
run_ecs_down(){ OUT="$(CCR_SUPPLY_NOTIFY=0 CCR_SUPPLY_KV_BASE="http://127.0.0.1:$PORT" \
  CCR_SUPPLY_ECS_BASE="http://127.0.0.1:1" \
  CCR_SUPPLY_REPO_DIR="$FAKE_GIT" CCR_SUPPLY_REPORT="$REPORT" bash "$SRC" 2>&1)"; RC=$?; }
run_ecs_down
ok "集成·态7 ECS 停摆 rc=1" "$RC" 1
echo "$OUT" | grep -q "ECS :8888 文件面不可达（HTTP=000，cc-apk.service 停摆？）" \
  && ok "集成·态7 停摆文案（含服务名）" 0 0 || ok "集成·态7 停摆文案（含服务名）" 1 0
echo "$OUT" | grep -q "systemctl status cc-apk.service" \
  && ok "集成·态7 行动出口=systemd 排查命令" 0 0 || ok "集成·态7 行动出口=systemd 排查命令" 1 0
echo "$OUT" | grep -q "deploy/ecs-cc-apk/" \
  && ok "集成·态7 行动出口=serve.py 正本位" 0 0 || ok "集成·态7 行动出口=serve.py 正本位" 1 0

# 态8 ECS 清单双源漂移（KV 面 0.7.0-test.70 新、ECS 面滞留 0.7.0-test.67——单侧
# 覆写失败/漏写的事故面，旧客户端兜底面拿旧包谎报已最新）
printf '{"version":"0.7.0-test.67","channel":"test","url":"x","url_cf":"y"}' > "$STATE/ecs-manifest.json"
run_check
ok "集成·态8 ECS 双源漂移 rc=1" "$RC" 1
echo "$OUT" | grep -q "ECS 清单面停 0.7.0-test.67，KV 面 0.7.0-test.70（双源漂移" \
  && ok "集成·态8 漂移文案含两版本" 0 0 || ok "集成·态8 漂移文案含两版本" 1 0
echo "$OUT" | grep -q "行动：重跑 scripts/publish-test-apk.sh 0.7.0-test.70（双源覆写）" \
  && ok "集成·态8 行动出口=publish 双源覆写" 0 0 || ok "集成·态8 行动出口=publish 双源覆写" 1 0

# 态9 ECS 清单 >4095B 截断 fail-closed（DEV-124 件3：④闸探针 -r 0-4095 对超窗清单
# 只带回前 4096B——截断 JSON 解析必须红，宁可误红不可漏绿；事故面=publish 侧 notes
# 自束闸失守、清单涨过探针窗口后每轮巡检红面逼人收口）
PAD="$(printf 'p%.0s' {1..4300})"
printf '{"version":"0.7.0-test.70","channel":"test","url":"x","url_cf":"y","notes":"%s"}' "$PAD" > "$STATE/ecs-manifest.json"
[ "$(wc -c < "$STATE/ecs-manifest.json" | tr -d ' ')" -gt 4096 ] \
  && ok "集成·态9 夹具清单 >4095B" 0 0 || ok "集成·态9 夹具清单 >4095B" 1 0
run_check
ok "集成·态9 清单>4095B 截断 rc=1（fail-closed）" "$RC" 1
echo "$OUT" | grep -q "ECS latest-test.json 可达（HTTP=206）但解析不出 version（清单被写坏/被截断？）" \
  && ok "集成·态9 截断红文案（206 可达+解析失败）" 0 0 || ok "集成·态9 截断红文案（206 可达+解析失败）" 1 0
echo "$OUT" | grep -q "行动：重跑 scripts/publish-test-apk.sh 覆写双源清单" \
  && ok "集成·态9 行动出口=publish 覆写" 0 0 || ok "集成·态9 行动出口=publish 覆写" 1 0

echo; echo "RELEASE-SUPPLY 测试: $pass passed, $fail failed"; [ "$fail" = 0 ]
