# 静态清扫批台账（2026-12-11，Jarvis 派单）

> 跑面：tsc --noEmit（各域既有口径）＋ strict 探测面（单独跑、单独计数）＋ eslint（有配置的域）＋ shellcheck（仓内全部 .sh/.bash）＋ cargo clippy（desktop-tauri）。
> 基线 dev 头 `8b0d1f7a`。机械修随批出 PR（分支 `humumu130/lintsweep`）；需设计决策项见文末清单，**本批未动**。

## 0. 跑法与环境口径

- 全部检查在 Linux 容器内跑（node:22-bookworm-slim，node v22.23.5），源码经 `git -c core.autocrlf=false archive` 取 LF 干净副本，四域 `npm ci --ignore-scripts --registry=npmmirror`（tsc 只需类型面，与 CI typecheck job 同口径——relay.yml L165 `npx tsc --noEmit`；**与 CI 一致点：只有 relay 域有 tsc 闸**，cb/cf/expo 的 CI 无 typecheck 腿）。
- TypeScript 版本：四域锁 `typescript@7.0.2`（native 版；无 JS API，codefix 用 typescript@5.9.3＋ts-morph 28 以官方 `unusedIdentifier` fixAll 施行，以 TS7 复跑计数为准绳）。
- strict 探测面 flags（叠加在各域 tsconfig `strict:true` 之上）：`--noUncheckedIndexedAccess --exactOptionalPropertyTypes --noImplicitOverride --noUnusedLocals --noUnusedParameters --noFallthroughCasesInSwitch`。
- shellcheck 0.9.0（容器 apt 装，宿主零安装）。
- clippy：容器内 rustup stable（rsproxy 源）＋ `cargo clippy --all-targets`（desktop-tauri/src-tauri，build.rs 资源齐备：mobile/ + resources/node_modules）。

## 1. 总表（before → after，after=机械修落地后）

| 面 | 域 | before | after | 备注 |
|---|---|---|---|---|
| tsc 基线（既有口径） | relay | 0 | 0 | CI 闸保绿 |
| tsc 基线 | cloud-bridge | 0 | 0 | |
| tsc 基线 | cloudflare | 0 | 0 | |
| tsc 基线 | expo-app | 23 | 21 | 全在 scripts/（§2.2）；src 零错 |
| tsc 未用符号（--noUnusedLocals/--noUnusedParameters 单跑） | relay | 332 | 33 | 残留=eval 文件＋loose-typed 注入位（§2.3） |
| tsc 未用符号 | cloud-bridge | 4 | 0 | |
| tsc 未用符号 | cloudflare | 3 | 0 | |
| tsc 未用符号 | expo-app | 100 | 0 | |
| strict 探测面 | relay | 3068 | 1711 | |
| strict 探测面 | cloud-bridge | 40 | 21 | |
| strict 探测面 | cloudflare | 26 | 14 | |
| strict 探测面 | expo-app | 750 | 365 | 含基线 21 条口径项 |
| eslint | （全仓） | — | — | **无任何配置/依赖**（16 处 `eslint` 字样命中全为源码字符串），无面可跑 → 决策 #1 |
| shellcheck | scripts/deploy/relay/desktop-tauri/expo 共 37 个 .sh | 124 | 119 | 3E/23W/95I/3S → 3E/20W/95I/1S（5 条机械修，§4；3E=zsh 方言） |
| cargo clippy | desktop-tauri | 7＋1 | 4＋1 | 代码面 7W/0E；2 条机械修后 7→4（§5） |
| bench 孤儿 TS | bench/relay-core.bench.ts | 0 | 0 | 无 tsconfig；以 relay 同参（+--resolveJsonModule+--ignoreConfig）单跑 0 错（TS7 新语法：CLI 指定文件须 --ignoreConfig） |

## 2. tsc 明细

### 2.1 机械修内容（已出 PR）

- 手法：①TS 官方 `unusedIdentifier` codefix（删未用导入/局部/私有成员/死函数——死函数如 SetupScreen 的 `EditStatusLine` 整组件、session-manager 的 `requireLive`/`noteEnqueuedKey` 等从未被引用者）；②未用参数 `_` 前缀改名（签名/调用点零变化，如 board-commands 等 `COMMAND_*(cmd, by)` 17 处 `by→_by`）；③未用解构改裸调用（`const { c } = useTheme()` → `useTheme();`——**hook 调用保留**保 React hook 序）；④副作用调用一律保留为裸语句（codefix 删掉的 `const r3 = importDispatchLesson(...)` 等 32 处逐条还原为裸调用——其中 test-dispatchbomb 两处若不还原测试断言必红）。
- 安全边界：**含 `eval(` 的 14 个测试文件整体豁免**（静态「未用」在 eval 自由变量面是假信号——实测 codefix 删掉 eval 捕获的 `S`/`slimRoster` 后级联毁参破坏 arity）。
- 证据：三域基线红绿（改前 0/改后 0；expo 23→21 均为口径项）；未用计数 439→31（§1）；112 个被改 relay 测试容器复跑（§6）。
- 规模：TS 笔 169 文件 +213/−612（commit `3896e850`）；另 shellcheck 笔 4 文件、clippy 笔 1 文件、台账笔（见 PR）。

### 2.2 expo-app 基线 21 条（全在 scripts/，src 零错）

| 码 | 数 | 位置 | 说明 |
|---|---|---|---|
| TS2591 | 17 | scripts/bench-nofold.ts、test-conn-ux-p0.mts、test-dockidle.ts、test-halfconn.mts、test-mobnotifylag.ts、test-mtopicons.ts、test-rnvisual.ts、test-wave1.ts | `node:fs` 等导入缺 @types/node——expo tsconfig 是移动 app 口径，node 侧脚本没配 types → 决策 #2 |
| TS2353 | 1 | scripts/test-e2a-list.ts(382) | `task_id` 多余属性：测试期望结构 vs API 类型漂移 → 决策 #19 |
| TS2352 | 1 | scripts/test-mobnotifylag.ts(60) | 强转两类型无交集 → 决策 #20 |
| TS7006 | 2 | scripts/test-rnvisual.ts(86,87) | 隐式 any 参数 `l` → 决策 #21 |

### 2.3 未用符号残留 33 条（逐条，均非机械可修）

**loose-typed 外部消费的注入位（src，5 条）——本类只写不读是设计使然（commands/ws-server 经弱类型 mgr 直读），TS6133「未用」是假信号，保留不动：**
- src/session-manager.ts `cloud`（board-commands/pairing-commands 读 `mgr.cloud.peers`）
- src/session-manager.ts `pairIssuer`（pairing-commands `mgr.pairIssuer(opts)`）
- src/session-manager.ts `peerKicker`（ws-server `(mgr as unknown as {...}).peerKicker?.(dev)`、board-commands）
- src/session-manager.ts `loginGranter`（cloud-commands）
- src/session-manager.ts `importPusher`（cloud-commands）

> **清扫事故与修复（commit `cddc0dda`）**：同型的 `requireLive`（session-commands/misc-commands 调用）与 `authRecoverAt`（lifecycle/revive.ts 读写）曾被本批误删——pristine 同容器白红对照定谳（t10-login-loop/engine-auth-watch/resume-breaker/codex 四套件红绿翻转），已还原并加清扫注防再删。此事故即「TS6133 私有成员未用 ≠ 可删」的实证，上面 5 条因此全部保留。

**其他保留项（3 条）：**
- src/xmsg.ts(286) `now`（构造参数属性，删则动公共签名）
- scripts/spike-askuser.ts(21) `askInput`（模块级 write-only，无外部消费实证——真死码候选，留决策）

**eval 自由变量文件（24 条，静态信号不可信，见 §2.1）：**
tests/test-005-engauth-web.ts(41) `oneLine`；test-005-leaderhide-web.ts(63,64,98) `S`/`slimRoster`/`b2Api`；test-005-servers.ts(110) `BAKED_RELAY`；test-258-pair-selfheal.ts(49,293) `evalFn`/`connFn`；test-280-conn-page.ts(47) `calls`；test-bootts.ts(14,119,120) `writeFileSync`/`bgRunning`/`s`；test-build-info.ts(50) `M`；test-cbs.ts(18) `require`；test-m13-web-delta.ts(256) `F1b`；test-org-agg.ts(31) `aggViewOn`；test-p81-8w-perm-web.ts(91) `mkRun`；test-session-slim.ts(141,186) `entryCss`/`memberAnchor`；test-session-src-web.ts(125,142,191) `S`/`isThirdPartyClientSource`/`b2Api`；test-w2a-messages.ts(40,41) `Todo`/`DockAct`；test-w3-domains.ts(23) `blockOf`。

**eval 自由变量文件（24 条，静态信号不可信，见 §2.1）：**
tests/test-005-engauth-web.ts(41) `oneLine`；test-005-leaderhide-web.ts(63,64,98) `S`/`slimRoster`/`b2Api`；test-005-servers.ts(110) `BAKED_RELAY`；test-258-pair-selfheal.ts(49,293) `evalFn`/`connFn`；test-280-conn-page.ts(47) `calls`；test-bootts.ts(14,119,120) `writeFileSync`/`bgRunning`/`s`；test-build-info.ts(50) `M`；test-cbs.ts(18) `require`；test-m13-web-delta.ts(256) `F1b`；test-org-agg.ts(31) `aggViewOn`；test-p81-8w-perm-web.ts(91) `mkRun`；test-session-slim.ts(141,186) `entryCss`/`memberAnchor`；test-session-src-web.ts(125,142,191) `S`/`isThirdPartyClientSource`/`b2Api`；test-w2a-messages.ts(40,41) `Todo`/`DockAct`；test-w3-domains.ts(23) `blockOf`。

### 2.4 strict 探测面（残留分布，before→after 计数见 §1）

残留大头是 null 安全面（TS2532/TS18048）与 exactOptionalPropertyTypes（TS2379/TS2375/TS2412），全部需要逐处判空/改可选语义——是「要不要把仓拖到这个严格度」的口径决策（#4），不是本批机械范围。expo 365 条中 21 条为 §2.2 口径项；cf 的 TS4114=1 条 switch fallthrough。cloud-bridge 的 `../cloud-bridge/src/tenant.ts` 双域重复计数（cf tsconfig 含 router.ts 链）已按同文件合并修复、分域计数。

## 3. eslint 面

全仓（relay/cloud-bridge/cloudflare/expo/desktop/desktop-tauri/bench/cc-plugins/web-console）无 `.eslintrc*`/`eslint.config.*`/package.json eslint 依赖/CI 步骤——**无面可跑**。是否引入（域范围＋规则集）→ 决策 #1。

## 4. shellcheck（124 → 119，37 个 .sh，无 .bash）

### 4.1 机械修 5 条（已出 PR）

- scripts/delivery-tracker.sh:7 SC2034 `NOW` 删（RHS `date` 纯读）
- scripts/test-disk-watchdog.sh:82 SC2034 `N1` 删（grep -c 纯读）
- scripts/test-release-supply.sh:156 SC2034 `i`→`_i`（重试循环变量惯例）
- scripts/build-test-desktop.sh:164,179 SC2116 ×2 `$( echo $CF_MAN )`→`$CF_MAN`（JSON 对空白不敏感）

### 4.2 留守分布（119 条）

| 码 | 数 | 级别 | 判定 |
|---|---|---|---|
| SC2015 | 77 | info | `A && B \|\| C` 测试惯用法（C 分支常为期望路径）→ 决策 #14 |
| SC2034 | 8 | warn | 疑似语义遗漏/占位（base_pass/new_pass/FAIL/SSH/GH_PROXY_ON/KV_NS/OUT2 等）→ 决策 #8-13 |
| SC2012 | 8 | info | ls→find：显示序依赖，改写有 glob 语义差 → 决策 #16 |
| SC2164 | 6 | warn | cd 加守卫改变失败路径控制流 → 决策 #15 |
| SC1090 | 4 | warn | 非常量 source，加指令=压制非修复 → 决策 #17 |
| SC1071 | 3 | error | deploy/mac-relay-launchd/*.sh 为 **zsh** 方言（macOS launchd 惯例），shellcheck 不支持——非缺陷 → 决策 #18 |
| SC2086 | 3 | info | 引号化改 word-splitting 面 → 决策 #16 |
| SC2016 | 2 | info | 单引号内不展开——多为刻意（构造变量名字面量）→ 决策 #16 |
| SC2028 | 2 | info | echo→printf 改输出字节 → 决策 #16 |
| SC2046 | 2 | warn | 同 2086 |
| SC2009 | 2 | info | pgrep 改匹配面（脚本靠 grep 全参数列）→ 决策 #16 |
| SC2155 | 1 | warn | 声明赋值分离掩码返回值——改动需逐处看 cd 失败分支 |
| SC2181 | 1 | style | `$?` 判定改 if——等价重写但纯 churn |
| SC2231 | 1 | info | for-glob 引号化 |

### 4.3 逐条清单

（文件:行:级 SC码：首行消息；★=已修）

deploy/mac-relay-launchd/disable.sh:1:E SC1071；enable.sh:1:E SC1071；graceful-restart.sh:1:E SC1071（zsh 方言）
relay/tests/chaos/run-container.sh:10:W SC2164；39:I SC2086
scripts/build-test-apk.sh:103:I SC2012
scripts/build-test-desktop.sh:22:W SC2034（KV_NS）；87:I SC2015；164★SC2116；179★SC2116
scripts/check-behavior-parity.sh:12:W SC2164；32:W SC2155；40:I SC2086；50:I SC2012；56:I SC2231；72:W SC2034（base_pass）；74:W SC2034（new_pass）
scripts/check-deploy-complete.sh:87:I SC2009
scripts/delivery-tracker.sh:7★SC2034（NOW）；16:I SC2012；16:I SC2086
scripts/disk-watchdog.sh:121:I SC2012；164:I SC2028
scripts/feedback-ledger-check.sh:11:W SC2164
scripts/publish-test-apk.sh:44:W SC2034（GH_PROXY_ON）
scripts/release-guard.sh:5:W SC2034（FAIL）
scripts/sync-leader-cli.sh:58:I SC2012
scripts/test-cli-tools.sh:10:W SC2164；17,26,27,28,29:I SC2015×5；32:W SC2034（OUT2）；37,45,53:I SC2012×3；59:I SC2016；68:W SC2046
scripts/test-deploygate.sh:13,25:W SC1090×2
scripts/test-disk-watchdog.sh:11:W SC2164；70:I SC2016；82★SC2034（N1）；105:W SC2046
scripts/test-patrol-standalone.sh:11:W SC2164；91:S SC2181
scripts/test-release-supply.sh:19,59:W SC1090×2；156★SC2034（i）
scripts/update-snap-dist.sh:19:W SC2034（SSH）
scripts/version-sentinel.sh:95:I SC2009
scripts/wrangler-remote.sh:79:I SC2028
scripts/patrol-standalone.sh:47:I SC2015；scripts/swap-nova.sh:173:I SC2015
（SC2015 其余 ~70 条密集分布于 test-cli-tools/test-release-supply/test-disk-watchdog/test-patrol-standalone 等测试脚本的断言惯用法，全量 JSON 见台账附件口径：`shellcheck -f json` 逐文件）

## 5. cargo clippy（desktop-tauri）

- 口径：容器 rustup **stable 1.100.1**（rsproxy 源）＋ `cargo clippy --all-targets`，src-tauri 全资源齐备（mobile/、resources/node_modules），app crate 完整编译（`Compiling cc-deck-desktop-tauri`）后出诊断。
- 结果：**代码面 7 条 warning、0 error**＋清单面 1 条（`Cargo.toml:22` unused dependency `tauri-plugin-single-instance`）。
- 机械修 2 条（已出 PR，复跑 clippy 验证 7→4）：
  - main.rs:1230 `.and_then(|bin| {…Ok(())})` → `.map(|bin| {…})`（闭包恒 Ok，map 等价）
  - main.rs:2072 日志尾快照 `}).into()` 去掉（String→String 无谓转换）
- 留守 4 条→决策 #24：**全部是 linux 单平台 clippy 的 cfg 假阳性/口径项**——
  - main.rs:2187 `unused variable: code`：`*code` 仅在 `#[cfg(target_os="macos")]` 的 handle_exit_retention 消费；照建议改 `code: _` 会**砸 mac 构建**
  - main.rs:1553 `unneeded return`：return 后跟 macos-gated 块，非 macos 构建里才是尾语句；删掉同样砸 mac 构建
  - main.rs:38 `EXIT_RETENTION_RESOLVED` / main.rs:1405 `relay_service_label` dead：消费点全在 macos-gated 段（relay-service 区）；仓内已有同型先例 `#[allow(dead_code)] // 生产消费点 macOS-only`（main.rs:1655 旁），照例补 allow 属口径决定
  - `tauri-plugin-single-instance` unused dep：插件初始化可能在 cfg 分支，动 Cargo.toml 属依赖面决定

## 6. 行为证据

- 三域基线红绿：relay 0→0、cb 0→0、cf 0→0（expo 23→21 为口径项减少）。
- 被改 112 个 relay 测试容器复跑（node22 容器、LF 干净副本；初跑缺 python3/git/lsof 的环境红已装齐后复跑）：

| 结果 | 数 | 明细 |
|---|---|---|
| PASS | 101 | 含首跑 92 ＋ 复跑恢复 5（boardv2/dispatchfix/dev198/xmsg-e2e/conn-stability——缺工具/lsof 环境红）＋ 事故修复后转绿 4 |
| 环境红（pristine 同容器同红定谳） | 11 | askuser-e2e/bridge/worker-plugins-e2e（双树同挂起 124）；adoptgate（TMPDIR 前置）；chain2/delivercb/e2b-root/fb14/inject-revive/m12-commands（容器 HOME/夹具面）；plan-queue（root 跑 chmod 模拟不堵——备忘录已知） |
| 真回归 | 0（已修） | t10-login-loop/engine-auth-watch/resume-breaker/codex 四套件 pristine 绿/清扫后红 → 定位 session-manager 误删 requireLive/authRecoverAt（§2.3 事故注）→ commit `cddc0dda` 还原后四套件全绿 |

- 复跑方法论：pristine 基线树同容器白红对照（[[cc-deck-linux-container-test-stress]] 判别法）；bin/spawn 类挂起用 timeout -k 硬杀（GNU timeout 对忽略 TERM 的 node 子树会悬挂，需 kill -9 兜底）。

## 7. 决策清单（每条一句：为什么不能机械修）

1. **引入 eslint**：无任何现存配置，选域范围＋规则集＋是否含 react-hooks 等是口径拍板，不是清扫。
2. **expo scripts 的 @types/node（TS2591×17）**：需加 devDep＋tsconfig types（或独立 scripts tsconfig），动依赖与口径。
3. **bench/relay-core.bench.ts 纳管**：0 错但无 tsconfig，归 relay 口径还是独立 tsconfig 是结构决定。
4. **strict 探测面 flags 转正**：noUncheckedIndexedAccess 等会激出 ~2000 条 null 安全面改写，量级是专项不是批扫。
5. **session-manager 5 个 loose-typed 注入位**（cloud/pairIssuer/peerKicker/loginGranter/importPusher）：commands/ws-server 经弱类型 mgr 直读（§2.3 实证同类误删已造成四套件回归）——要么补强类型接口让编译器看见消费，要么维持现状加清扫注，是结构决定。
6. **xmsg.ts `now` 参数属性**：构造签名一部分，删改动公共面。
7. **spike-askuser.ts `askInput`**：模块级 write-only，删除需确认无 eval/字符串间接引用。
8. **check-behavior-parity.sh base_pass/new_pass**：疑似漏写比对断言（真 bug 候选），删变量会掩盖缺陷。
9. **release-guard.sh `FAIL=0`**：计数器从未累加，疑似旧流程残留，删除需确认守卫语义不变。
10. **update-snap-dist.sh `SSH`**：scp 在用 ssh 串不用，半迁移状态，取舍属部署面决定。
11. **publish-test-apk.sh `GH_PROXY_ON`**：标记变量意图不明（export? 子 shell 消费?），需作者口径。
12. **build-test-desktop.sh `KV_NS`**：命名空间常量占位，疑似后续使用。
13. **test-cli-tools.sh `OUT2`**：捕获丢弃带静音语义，去绑定改变 stdout 噪音面。
14. **SC2015 ×77**：测试断言惯用法为主，C 分支常为期望路径，逐条改 if-then-else 是语义判断＋churn。
15. **SC2164 ×6**：cd 加 `\|\| exit` 改变失败路径控制流（行为语义）。
16. **SC2012/SC2086/SC2046/SC2231/SC2016/SC2028/SC2009/SC2155/SC2181**：引号化/printf/pgrep/find 替换均改变分词、字节输出或匹配面——逐条需作者意图。
17. **SC1090 ×4**：加 disable/source 指令是压制不是修复，属 lint 口径。
18. **SC1071 ×3**：zsh 方言脚本（launchd），shellcheck 不支持——换方言或豁免是口径决定。
19. **test-e2a-list.ts TS2353 `task_id`**：测试期望 vs API 类型哪边是真相需判定。
20. **test-mobnotifylag.ts TS2352**：强转不重叠需重设计 fixture 类型。
21. **test-rnvisual.ts TS7006 ×2**：`l` 参数需选真实类型（非机械）。
22. **web-console/desktop/mobile 纯 JS 域纳管**：无 tsconfig，checkJs 探测会激出存量 JS 面大改，属口径决定。
23. **eval 测试文件 24 条残留**：静态信号不可信（§2.1 实证），逐文件人工判定后才能动。
24. **clippy 留守 4 条（§5）**：`code`/`return`/两个 dead-code 全是 linux 单平台视角的 cfg 假阳性（消费点在 macos-gated 段，机械修会砸 mac 构建），unused dep 动 Cargo.toml 属依赖面；至多照仓内 `#[allow(dead_code)]` 先例补注解，是口径拍板。

## 8. 复现

```sh
# 容器（node:22-bookworm-slim；源码 git -c core.autocrlf=false archive 进容器，四域 npm ci --ignore-scripts）
cd relay && ./node_modules/.bin/tsc --noEmit                       # 基线（CI 闸口径）
./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters   # 未用面
./node_modules/.bin/tsc --noEmit --noUncheckedIndexedAccess --exactOptionalPropertyTypes \
  --noImplicitOverride --noUnusedLocals --noUnusedParameters --noFallthroughCasesInSwitch  # 探测面
# shellcheck：容器 apt install shellcheck 后对仓内全部 .sh
# clippy：容器 rustup(stable, rsproxy) + cargo clippy --all-targets（desktop-tauri/src-tauri）
```
