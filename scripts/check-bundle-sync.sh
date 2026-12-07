#!/usr/bin/env bash
# bundle 同步自检：发布期校验——三处 relay.mjs 一致 + 插件 Web 副本全量清单一致 +
# git 工作区干净 + 同参重建对比 + 冒烟 + 版本闸。不一致立即 exit 1（2026-09-14
# 版本链断裂事故的防再犯护栏）
#
# 【DEV-44 / arch R2①（2026-11-28）语义退役】本闸从「门禁比对」退役为「发布期自检」：
# cc-plugins 产物副本已出 git（.gitignore+rm --cached，git 历史保留），对照对象从
# 「git 里的产物」变为「磁盘上的构建产物」——因此口径是**先 build 刷新再 check**：
#   本地出包链 scripts/release-test.sh [3/7] 先跑 build-plugin.mjs 重建、[4/7] 才进本闸；
#   CI 出包链（desktop.yml/android.yml）W-RELAYFRESHCI 当场重建步 + 新鲜度硬闸
#   （check-embedded-freshness.mjs）同序。
# 日常开发/提交不再依赖本闸对 tracked 副本做对齐（无 tracked 副本可对齐）；
# 新 clone 未构建时 B1=MISSING 属预期，先跑 relay/scripts/build-plugin.mjs。
# 用法：scripts/check-bundle-sync.sh [--strict] [--check-all]
#   --strict     把「已装 app 落后」警告升红（发版前最终口径）
#   --check-all  加生产面全量对照（relay-service + Nova app，日常闸不碰生产面，
#                防落后分支线误报——发版链的生产面验证由 scripts/deploy-web.sh
#                V1 逐面锚承担，本开关供人工全量核对）
set -euo pipefail
cd "$(dirname "$0")/.."

STRICT=0 CHECK_ALL=0
for a in "$@"; do case "$a" in
  --strict) STRICT=1 ;;
  --check-all) CHECK_ALL=1 ;;
  *) echo "未知参数: ${a}（支持 --strict --check-all）"; exit 1 ;;
esac; done

# 哈希工具用 shasum -a 256（P1b 修复，2026-10-05）：Mac 无 PATH 内 md5（原 md5 -q
# 两处全落 MISSING → B1=MISSING=B2 假通过，真漂移检不出+误报「bundle 不存在」）；
# shasum macOS 自带且 Linux 通用（md5sum 语法跨平台不一致），256 位与 P1a 核验口径
# 统一。shasum 失败时输出 "MISSING MISSING" 经 awk 取 $1 仍得 MISSING，保持原哨兵语义
B1=$( { shasum -a 256 cc-plugins/plugins/cc-deck/scripts/relay.mjs 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
B2=$( { shasum -a 256 desktop-tauri/src-tauri/resources/relay.mjs 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
B3=$( { shasum -a 256 '/Applications/CC Deck.app/Contents/Resources/resources/relay.mjs' 2>/dev/null || echo "not-installed not-installed"; } | awk '{print $1}')
# 插件 Web 副本对（#237 全量 byte 闸，2026-10-23）：此前只锁 index.html +
# index-005.html 两个文件——css/、js/ 全目录零 hash 零闸（全仓 grep 证实无任何
# 脚本校验 js/ 子目录副本），三次同族漂移（#150 / #123 / 0927 幻象）闸不住的根源。
# 现按 git ls-files 动态全量清单逐文件对比（新增文件自动入闸，防漏锁）；site/
# （营销站，只随 S4 CF 整目录上传）与 wrangler.jsonc（旧 CF 杂件待清）不进副本
# 口径，与 build-plugin.mjs 拷贝清单一致。修复口径已变：副本=纯构建产物禁手工
# 编辑，漂移一律重跑 relay/scripts/build-plugin.mjs（或 scripts/deploy-web.sh
# 单命令同步全部面）；R2①（DEV-44）后副本更已出 git——对照的是磁盘构建态，
# 源清单仍取 git ls-files web-console（源目录照常 tracked）。
# relay-service / Nova 生产面（原 S1/S2 + #123 Nova 段）移入 --check-all：日常闸
# 只对仓库内两份（root vs cc-plugins），不碰生产面——落后分支线的工作区根源对
# 新鲜部署面（常已刷至更新发版线）必红，2026-10-23 实测「狼来了」；发版链的
# 生产面验证由 deploy-web.sh V1 逐面锚承担，--check-all 供人工全量核对
WC_LIST=$(git ls-files web-console | grep -v '^web-console/site/' | grep -v '^web-console/wrangler\.jsonc$' | sed 's|^web-console/||')
[ -n "$WC_LIST" ] || { echo "❌ git ls-files web-console 为空（仓库异常？）"; exit 1; }

FAIL=0
[ "$B1" = "$B2" ] || { echo "❌ cc-plugins bundle ≠ desktop-tauri resources（磁盘产物异源/半截构建——重跑 relay/scripts/build-plugin.mjs 刷新两份）"; FAIL=1; }
[ "$B2" = "$B3" ] || { echo "⚠️  desktop-tauri resources ≠ /Applications 已装（Mac app 未热替换最新，构建前可接受，发版前必须替换）"; [ "$STRICT" = "1" ] && FAIL=1; }
[ "$B1" = "MISSING" ] && { echo "❌ cc-plugins bundle 不存在（先跑 build-plugin.mjs）"; FAIL=1; }
WMISS=0
while IFS= read -r f; do
  [ -z "$f" ] && continue
  W1=$( { shasum -a 256 "web-console/$f" 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
  W2=$( { shasum -a 256 "cc-plugins/plugins/cc-deck/web-console/$f" 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
  if [ "$W1" != "$W2" ]; then
    echo "❌ 插件 Web 副本漂移: cc-plugins/plugins/cc-deck/web-console/$f ≠ 源（重跑 relay/scripts/build-plugin.mjs 刷新，副本禁手工编辑）"
    WMISS=1
  fi
  if [ "$W1" = "MISSING" ]; then echo "❌ web-console/$f 源不存在"; FAIL=1; fi
done <<< "$WC_LIST"
[ "$WMISS" = "1" ] && FAIL=1
# 副本陈旧件（源已无、副本还有 = 手工件/上一代产物残留；preview/ 为 gitignored
# A/B 物两处都不查）。while-read 防 find 词分裂（文件名含空格即碎）
while IFS= read -r extra; do
  [ -z "$extra" ] && continue
  case "$extra" in site/*|wrangler.jsonc) continue ;; esac
  grep -qxF "$extra" <<< "$WC_LIST" || { echo "❌ 插件 Web 副本陈旧件（源已无此文件）: ${extra}（删除或重跑 build-plugin.mjs 后复查）"; FAIL=1; }
done < <(find cc-plugins/plugins/cc-deck/web-console -type f -not -path '*/preview/*' -not -path '*/.wrangler/*' -not -name '.DS_Store' 2>/dev/null | sed 's|^cc-plugins/plugins/cc-deck/web-console/||' | sort)

# 生产面全量对照（#123 闸升级为 --check-all 全量版，2026-10-23 #237）：relay-service
# 面 + Nova app 面，同一动态清单逐文件对工作区根源。原两文件口径（#123，2026-10-15
# 事故的防再犯）收进来并扩全量；CONSOLE_VERSION 烙印=VERSION 仍由下方 version.mjs
# --check 单一事实源覆盖，不在此重复。降噪注记：工作区根源可能是落后分支线（发版
# 真相=feat/testNN-integ 线 tag），部署面常已刷至更新发版线——红时先 git log 对比
# 最近 tag 定性「分支落后误报」还是真漂移；同步一律走 scripts/deploy-web.sh，禁手工 cp
if [ "$CHECK_ALL" = "1" ]; then
  echo "—— 生产面对照（--check-all）：对照对象 = 当前工作区（$(git branch --show-current) 线 @ $(git rev-parse --short HEAD)）——"
  NOTE_SHOWN=0
  check_face() { # $1=面名 $2=面目录
    local face="$1" dir="$2" fm=0 f s d
    if [ ! -d "$dir" ]; then echo "⏭️  $face 不存在（${dir}）——SKIP"; return 0; fi
    while IFS= read -r f; do
      [ -z "$f" ] && continue
      s=$( { shasum -a 256 "web-console/$f" 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
      d=$( { shasum -a 256 "$dir/$f" 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
      if [ "$s" != "$d" ]; then
        if [ "$NOTE_SHOWN" = "0" ]; then
          echo "ℹ️  注记：本闸对照工作区根源；部署面若刚被更新发版线刷过（发版真相=feat/testNN-integ 线 tag），红=分支线落后误报——置灰前必须 git show 最近tag:web-console/<文件> 比对 hash，不许只看版本号就定性"
          NOTE_SHOWN=1
        fi
        echo "❌ $face 漂移: ${f}（跑 scripts/deploy-web.sh 同步后重启对应进程）"
        fm=1
      fi
    done <<< "$WC_LIST"
    [ "$fm" = "1" ] && FAIL=1
    return 0
  }
  check_face "relay-service 面" "$HOME/.cc-deck/relay-service/web-console"
  check_face "Nova app 面"     '/Applications/CC Deck Nova.app/Contents/Resources/web-console'
fi

# git 工作区必须干净（发版前未提交改动 = 版本落点/源码与出包状态不一致的风险源；
# R2① 后产物副本不入 git，本项只盯 tracked 源面）
if [ -n "$(git status --porcelain)" ]; then
  echo "❌ git 工作区有未提交改动："
  git status --short | head -5
  FAIL=1
fi

# 诊断桩特征（最新 bundle 必含——版本链断裂时期的旧 bundle 无此串）
# 探针沿革：'no cli_pid sid'（2026-09-14）→ 506a58c 重构后从源码消失、守卫误拦，
# 2026-09-18 换 CLAUDE_CODE_ENABLE_TODO_TOOLS（f283b58 任务工具门控的 env 契约，
# 断裂时代 bundle 无此串；env 契约不轻易改名，比日志文案耐用）
if [ -f cc-plugins/plugins/cc-deck/scripts/relay.mjs ] && ! grep -q 'CLAUDE_CODE_ENABLE_TODO_TOOLS' cc-plugins/plugins/cc-deck/scripts/relay.mjs; then
  echo "❌ bundle 缺诊断桩特征（可能是版本链断裂时期的旧产物）"
  FAIL=1
fi

# bundle 可加载性：语法检查（2026-09-16 createRequire 重复声明事故的防再犯——
# md5 一致 + 诊断桩在，但 bundle 起不来的静态错误只有语法检查能逮住）
if [ -f cc-plugins/plugins/cc-deck/scripts/relay.mjs ] && ! node --check cc-plugins/plugins/cc-deck/scripts/relay.mjs 2>/tmp/bundle-check.err; then
  echo "❌ bundle 语法检查不过（加载即炸）："
  head -3 /tmp/bundle-check.err
  FAIL=1
fi

# bundle 重建对比（2026-10-10 A2，审查 P1-3 的防再犯）：B1/B2 两两一致只锁「两份
# 副本互相同步」，锁不住「bundle 是别处源码状态所出」——test.7-nova tag 的 bundle
# 即为合并后工作树所出、与 tag 源码不符，从 tag 拉热修分支重打包会静默回退旧 relay
# （丢 #148 ext- 收养、丢 rollout cursor 持久化）。esbuild 确定性已实证（同参重建
# 与部署位逐字节一致），故以「当前 relay/src 同参重建 vs 部署位」比 SHA：不等 =
# 部署位过期/异源，重跑 relay/scripts/build-plugin.mjs 刷新。esbuild 参数单源在
# relay/scripts/bundle-options.mjs（build-plugin 与 rebuild-bundle 共用），杜绝
# 参数漂移让本闸失真
if [ -f cc-plugins/plugins/cc-deck/scripts/relay.mjs ]; then
  REBUILD_DIR="$(node relay/scripts/rebuild-bundle.mjs)" || { echo "❌ bundle 重建失败（源码/esbuild 参数错误）"; FAIL=1; }
  if [ -n "${REBUILD_DIR:-}" ]; then
    RB=$( { shasum -a 256 "$REBUILD_DIR/relay.mjs" 2>/dev/null || echo "MISSING MISSING"; } | awk '{print $1}')
    if [ "$RB" = "MISSING" ]; then
      echo "❌ 重建产物缺失（rebuild-bundle.mjs 未产出 relay.mjs）"
      FAIL=1
    elif [ "$B1" != "$RB" ]; then
      echo "❌ 部署位 bundle ≠ 当前 relay/src 重建产物（bundle 过期/异源）："
      echo "    部署位 B1 = $B1"
      echo "    同参重建  = $RB"
      echo "    重跑 relay/scripts/build-plugin.mjs 刷新部署位后重来"
      FAIL=1
    fi
    rm -rf "$REBUILD_DIR"
  fi
fi

# bundle 冒烟（#190，2026-09-24 事故的防再犯）：node --check 只逮语法，逮不住
# 「语法合法但加载即炸」——当日热替换进 Mac App 的 bundle 缺 build-plugin.mjs 的
# createRequire banner（绕过脚本直接 esbuild 的产物），tweetnacl 的 require("crypto")
# 落到 esbuild 兜底 throw，内嵌 relay 启动即崩、监督线程无限退避重拉。真 import
# 起服一次（隔离端口+隔离数据目录，3s 存活且打印启动横幅才算过）才能逮住这类伤
if [ -f cc-plugins/plugins/cc-deck/scripts/relay.mjs ]; then
  SMOKE_DIR="$(mktemp -d /tmp/ccdeck-smoke-data.XXXXXX)"
  SMOKE_LOG="$SMOKE_DIR/out.log"
  SMOKE_PORT=$(( (RANDOM % 20000) + 40000 ))
  # 密闭七件套（2026-10-03 实锤补齐五件+2026-11-02 第六/七件）：此前只隔端口+数据
  # 目录——冒烟 relay 仍会 ①在默认 ~/.cc-deck/org 引导真 Leader（P0 同款生产污染）
  # ②连生产云桥 ③镜像写 ~/.cc-deck/data/bridge.json（沙盒检测漏网时）④mDNS 广播
  # 幽灵实例 ⑤sqlite 影子档把全机 ~/.claude/tasks（本机 219 会话/2257 文件）全量导入
  # 临时库——冒烟每次全新 dataDir=checkpoint 永不存在=每次都付分钟级全量导入
  # （2026-11-02 test.81 出包实锤：横幅前卡 importSessionTask 串行读全部任务 json，
  # fs-probe 栈 importAllForShadow→importSessionTask→parseTaskFile 现行抓获）
  # ⑥tasks 根钉空 ⑦引擎扫描推出启动窗：scanExternalEngines 每 5s tick 同步跑
  # ps 进程表（5s 超时档）+codex 转录根扫描（本机 ~/.codex/sessions 397MB/66 文件）
  # ——同步重活堵事件循环，横幅被挤到 +53s 后（adopt-gate 拒收洪流实证）。且引擎根
  # 经 homedir() 解析（engineRoot(spec, homedir())）——冒烟全新 dataDir=cursor 永不
  # 存在=每次全量冷扫。⑧HOME 钉沙盒：引擎根不存在→scan() 静默返回空（框架头注明
  # 示语义），一并隔离一切 homedir() 泄漏源。CCR_ENGINE_SCAN_MS=10min 再把后续
  # tick 推出窗（双保险：定时器外构造器 :509 尚有首扫直调，靠 ⑧ 封住）。org/云桥/
  # 镜像/mdns/tasks/engine-scan/HOME 全部钉死
  # ⑨artifacts 第四钉（DEV-282，DEV-272 回执新发现转产）：artifactsDir()
  #（relay/src/artifacts.ts:35 =CCR_ARTIFACTS_DIR || homedir()/.cc-deck/artifacts）
  # 此前未钉——隔离全靠 ⑧HOME 巧合兜底，HOME 被脚本重构/环境注入改变即解析进
  # 生产家，且冒烟 argv 非 test-* 前缀第四口闸静默不拦；显式钉沙盒与 DATA/ORG/
  # TASKS 三目录键同处成组（DEV-217/224/270 同族口径）
  CCR_PORT="$SMOKE_PORT" CCR_DATA_DIR="$SMOKE_DIR" CCR_ORG_DIR="$SMOKE_DIR/org" \
    CCR_CLOUD_URL="" CCR_NO_BRIDGE_MIRROR=1 CCR_NO_MDNS=1 CC_DECK_PLUGIN=1 \
    CCR_TASKS_DIR="$SMOKE_DIR/tasks" CCR_ARTIFACTS_DIR="$SMOKE_DIR/artifacts" \
    CCR_ENGINE_SCAN_MS=600000 \
    HOME="$SMOKE_DIR/home" \
    node cc-plugins/plugins/cc-deck/scripts/relay.mjs >"$SMOKE_LOG" 2>&1 &
  SMOKE_PID=$!
  # 45s 轮询（2026-11-02 test.81 实锤三连根修之三）：历史 3s→8s 两轮加窗都追不上
  # 机器负载漂移——启动链含同步重活（captureCliProcesses 的 ps 5s 超时档+engine
  # auth spawnSync 探针+sqlite 首建迁移），空闲机 ~5s 出横幅，高载机（4GB transcript
  # 落盘+CI+Spotlight 并发）实测 38s。固定 sleep 对负载敏感=必 flaky；改 2s 步进
  # 轮询（横幅出即过、进程死即败、45s 帽）——横幅通常秒级出，慢机也不误杀
  SMOKE_OK=0
  for _ in $(seq 1 23); do
    sleep 2
    if ! kill -0 "$SMOKE_PID" 2>/dev/null; then break; fi          # 进程先死=真伤
    if grep -q "CC Deck Relay 已启动" "$SMOKE_LOG" 2>/dev/null; then SMOKE_OK=1; break; fi
  done
  if [ "$SMOKE_OK" != "1" ]; then
    echo "❌ bundle 冒烟：隔离端口 $SMOKE_PORT 起服失败（语法检查逮不住的运行期伤）："
    head -8 "$SMOKE_LOG"
    FAIL=1
  fi
  # 收尾三连全加 || true：进程被 TERM 杀死后 bash 随时 reap，随后 kill -9/wait 对
  # 已消失 pid 返回非零，裸写会误触 set -e 把整个护栏静默 exit 1——实质检查全过
  # 却报失败（2026-09-27 实跑抓到，两次跑分别挂在 wait 与 kill -9，纯竞态）
  kill "$SMOKE_PID" 2>/dev/null || true
  sleep 0.3
  kill -9 "$SMOKE_PID" 2>/dev/null || true
  wait "$SMOKE_PID" 2>/dev/null || true
  rm -rf "$SMOKE_DIR"
fi

# 版本一致性闸门（2026-09-17）：VERSION 单一事实源，五处落点漂移即拦
if [ -f scripts/version.mjs ] && ! node scripts/version.mjs --check >/dev/null 2>&1; then
  echo "❌ 版本号落点与 VERSION 不一致：node scripts/version.mjs --write 修正后再来"
  node scripts/version.mjs --check
  FAIL=1
fi

# versionCode 单调不减闸（2026-10-10 #44，P1）：Android 覆盖升级硬要求新包
# versionCode ≥ 已装包——build.gradle 曾硬编码 101，0.6.3 正式版=104，0.6.3 用户
# 装任何 0.7 包都 INSTALL_FAILED_VERSION_DOWNGRADE。version.mjs 已把 versionCode
# 收为 VERSION 推导落点（semver 序天然单调，见该文件头推导注释），本闸兜底
# 「对旧基线出包」：当前值低于最近可达 tag 的值 = 拿旧源码/旧分支出包，拦。
# v0.6.3 时代 app.json 无此字段（计 0），历史 tag 天然放行
VC_NOW=$(node -pe "JSON.parse(require('fs').readFileSync('expo-app/app.json','utf8')).expo?.android?.versionCode ?? 0")
LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null || true)
if [ -n "$LAST_TAG" ]; then
  VC_LAST=$(git show "$LAST_TAG:expo-app/app.json" 2>/dev/null | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).expo?.android?.versionCode ?? 0" 2>/dev/null || echo 0)
  if [ "$VC_NOW" -lt "${VC_LAST}" ] 2>/dev/null; then
    echo "❌ versionCode 倒退：当前 $VC_NOW < 最近 tag $LAST_TAG 的 ${VC_LAST}（对旧基线出包？）"
    FAIL=1
  else
    echo "✅ versionCode 单调（当前 ${VC_NOW} ≥ ${LAST_TAG} 的 ${VC_LAST}）"
  fi
fi

if [ "$FAIL" = "1" ]; then
  echo "——检查未通过，禁止打 tag/发版"
  exit 1
fi
echo "✅ bundle 同步自检通过（发布期口径，R2① 后对照磁盘构建态：relay.mjs 三处一致 + Web 副本全量清单一致 + 工作区干净 + 冒烟/版本闸绿）"
