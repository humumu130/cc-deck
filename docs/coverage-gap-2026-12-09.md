# 覆盖缺口扫描与补强（coverage 批·2026-12-09）

> 任务面：以 [ARCHITECTURE.md](../ARCHITECTURE.md) 组件地图为面找覆盖最薄弱的核心模块，补两个模块单测。本报告＝扫描口径＋排序结论＋补强清单＋红绿证。落件：`relay/tests/test-proc-tree.ts` / `relay/tests/test-boot-env.ts`（matrix 键 `test:proc-tree` / `test:boot-env`）。

## 1. 口径（如实注明）

- **仓内无 coverage 工具链**：relay/cloud-bridge/cloudflare 的 package.json 均无 vitest/c8/nyc/istanbul（0 处引用）；测试形态＝335 个独立 tsx 脚本件（`relay/tests/test-*.ts`），CI 按键逐件起进程。故本扫描走**静态估**，未跑行覆盖工具。
- 静态估方法：149 个 `relay/src/**` 模块 × 335 个测试件，引号内路径精确匹配（import/from/动态 import 全收）建「模块→直接导入测试件」映射；零直接覆盖的模块再手工深查（字符串锚 grep＋实读测试件）区分「真零行为覆盖」与「集成覆盖（经 ws-server/session-manager 间接驱动）/静态锚覆盖」。
- 交叉验证过的反例（防误报）：`storage/session-write` 表面零直接导入，实读后确认 test-c4（三态模式）/test-c5（墓碑守卫 S4h 主断言）行为覆盖充分；`cloud-bridge` router/tenant 表面零 relay 侧导入，实为 cloud-bridge 自有套件（scripts/test-cloud.ts A/B/C 三段）覆盖；`snapshot-budget` 由 test-snaplogs 经 SessionManager 行为覆盖；`cron` 被 test-org/test-wakeup 直接导入。**这些不列缺口。**

## 2. 排序结论（风险 × 缺口）

核心面（ARCHITECTURE §2.1 运行组件）覆盖分层：

| 层 | 模块（直接导入测试件数） | 结论 |
|---|---|---|
| 深覆盖 | session-manager(137)/org(59)/projects(77)/ws-server(25)/bridge(15)/cloud-client(16)/storage 族(7-17) | 核心链路覆盖异常厚实，非本批对象 |
| 中覆盖 | injector(2，fake-injector 面)/wakeup(1＋大量集成)/watch-feed(2)/quota-watch(1)/xmsg(2) | 有专项件，下一梯队候选 |
| **真零** | **proc-tree(136)/boot-env(92)**/cli-path(124)/build-info(89)/title-gen(69)/boot-time(32)/snapshot-budget 见上/snapshot 例外 | 本批选前两者（下节理由） |
| 零直接但集成覆盖 | commands/* 六件（ws-server 命令派发集成驱动：w1b-commands/m12-commands 等件）/type-guard/engine-guard/engine-auth-watch 等 | 无独立单测但有行为面，优先级后置 |

**选中两模块与理由**：

1. **proc-tree（136 行，#7 SDK 会话流看门狗进程树工具）**——并发/恢复双风险域：`parseCpuTimeMs` 是看门狗僵死判定的数据源（解析错＝误杀活 worker/漏判僵死），`killTree` 是 codex/jsonl 适配器与托管会话的进程树清理口（漏杀＝孤儿进程泄漏）。**真实实现此前在整个测试面零执行**：session-manager.ts:14442 测试缝注入替身，全部既有件跑的是 fake。四格式时间解析（macOS M:SS.cc/H:MM:SS.cc＋Linux HH:MM:SS/DD-HH:MM:SS）×双 OS 命令出口（ps/PowerShell、SIGTERM/taskkill）是典型回归易碎面。
2. **boot-env（92 行，#292 cutover 灰度 env 覆盖文件）**——恢复路径/数据完整性双风险域：存储灰度五键的生产载体＋回退通道（Nova 壳无 env 注入通道，DEV-39 清单1；误应用＝存储档漂移）。**零行为覆盖且被系统性关闭**：gray-keys.ts 免疫件把文件通道在一切套件里指空（CCR_RELAY_ENV_FILE→不存在文件），applyRelayEnvFile 的应用/守卫路径从未被任何测试执行过。三条边界（白名单/进程 env 优先/非串值跳过）＋坏文件不炸 boot＋幂等，全是纯文件逻辑，单测性价比极高。

未选但记录（下批候选）：quota-watch（352 行 1 件 38 断言）、watch-feed（451 行 2 件）、commands/* 独立单测化、cli-path（124 行真零）。

## 3. 补强清单

| 新件 | 键（matrix） | 断言数 | 覆盖面 |
|---|---|---|---|
| tests/test-proc-tree.ts | `test:proc-tree` | 29 | §A parseCpuTimeMs 四形态＋容错矩阵；§B descendantsOf/treeCpuMs（链/旁支/环安全/缺席按 0）；§C snapshotTree 真机冒烟（双 OS 出口）；§D killTree 真进程树击杀（parent→child 死透）＋已死 pid 现行为锁 |
| tests/test-boot-env.ts | `test:boot-env` | 29 | §A 文件缺席零动作；§B 灰度五键全应用＋记账＋日志；§C 进程显式 env 优先；§D 未知键 warn；§E 非串值跳过；§F 坏 JSON 不炸 boot＋file 记账；§G 数组/null 形态；§H 幂等（二次调用零动作）；§I 路径解析（env 覆盖＋家缺省） |

- 两件均自包含（mkdtemp 沙盒＋进程内/本机进程表，零口绑定零 CLI 依赖零网络），单件 ≤8s，符合 matrix 收键语义；`check-ci-layers` 过（矩阵 198 键/地板 160，三层互斥＋反向注册全落位）。
- boot-env 测试技术点：模块体 import 期自执行应用 → `?q=N` 查询串动态 import 取独立模块实例做场景隔离（ESM 标准行为，tsx 兼容）；`CCR_RELAY_ENV_FILE` 首位指空/指沙盒（gray-keys.ts 同款逃生门）。

## 4. 发现真 bug（记档另开单，本批不改产品码）

- **bug1｜proc-tree.ts killTree「gone」分支不可达**：`tree` 恒含 root（descendantsOf 以 root 种子集），`tree.every((p) => p !== root && !alive(p))` 对 root 元素恒 false → 谓词恒 false，`return "gone"` 死码。疑似本意 `!tree.some(alive)`（root 死且无活后代→已没了）。现行为：已死树照走 SIGTERM 循环，150ms 轮询后误报 `"killed"`——调用方无法区分「我杀的」vs「本来就没」，回执/记账语义失真（低危：无数据损失，浪费一次 psExec＋150ms）。已由新测 §D 末断言锁**现行为**（killed）＋注释指本节；修复单落地后该断言改期待 `gone` 并可加「已死树零信号发送」断言。

## 5. 红绿证

- **红（变异四针，改实现→红→还原→绿）**：①parseCpuTimeMs days 因子 86400→8640：§A 1 红（DD-HH:MM:SS 断言）✓；②killTree 弃树只杀 root：Windows 不红（win32 走 taskkill /T，被改行属 POSIX 分支死码——恰证分支隔离），Linux 容器红（child 随树死透断言）✓；③boot-env 删进程 env 优先守卫：§C 2 红 ✓；④（口径）两模块修复前全仓零件执行其真实实现——补测面本身即未测路径。
- **绿**：Windows（PowerShell/taskkill 出口）两件 29+29 全绿×2 连跑；Linux node:22 容器（ps/SIGTERM 出口）同绿（见 PR checks 的 ubuntu matrix 实跑）；`tsc --noEmit`（含 cloud-bridge 依赖同装）零错；`check-ci-layers.mjs` 过。

## 6. 环境备注

- 扫描脚本为一次性件（未入库）；引号路径映射的已知局限：同 basename 异目录模块会互串（本批两模块名唯一，不受影响）。
- 复扫命令口径：`grep -rl "<module-name>" relay/tests/test-*.ts` 粗筛＋引号内路径精确匹配精筛＋边界件实读。

## 7. 批二（2026-12-10，覆盖批二·§2 下批候选三模块独立单测化）

对象＝§2 遗留候选前三位：quota-watch / watch-feed / commands/*。逐模块真实现全测试面核查（防误报）后补独立单测，落件三件＋matrix 三键（202 键/地板 160）。

### 7.1 原覆盖真实态（核查结论）

- **quota-watch（352 行）**：test-quota（38 断言）厚在模块周期行为——告警三态/onset-only/跨窗口重武装/降级护栏（I1-I6）/阈值配置（H1-H4）/start 幂等。**未触面**：readCurrentProvider 档案链与 resolveKeychainToken（生产数据源入口，全仓零行为执行——既有件全走 readProvider 注入缝）、CCR_QUOTA_API_BASE override 与 z.ai/bigmodel host 派生、GLM/DeepSeek 错误矩阵（HTTP 500/无套餐/clampPct/非数值/unit3 缺席回落）、abort→「查询超时」分类（仅「连不上」被测）、cycleOnce 无档案/无 API 零采集边路、**cloudPush 云桥直推腿（DEV-43，零覆盖）**、CCR_QUOTA_MS 档位。
- **watch-feed（451 行）**：test-watchagent（①~⑪）＋test-sqlitefix C 厚在主投递链/确认卡端到端/CLI 面/定时器生命周期。**未触面**：REPORT_LINE_KEEP 词族矩阵（BREAKER-RETRY/CONVERGE/ALERT-NO-TARGET 三词族零直测＋ALERTED 词边界负例）、三锚水位之③全滚动兜底（lastTs 严格新过滤——②部分滚动有测③无）、水位档读侧坏值过滤（loadState 三桶校验）、deliverDefault 缺省投递出口（既有件全走 deliver 注入缝）、全失败 hold 重投、readPatrolConfig 坏档回缺省、applyPatrolOverride 写失败路、start() 档位三态选择。
- **commands/*（八件 2414 行）**：mixin 工厂（createXxxCommands(mgr)）此前仅经真 SessionManager 集成驱动（w1b/m12/dispatch/bridge/cloud/xmsg-e2e 等），胶水层（ACK 形状/校验序/forbidden 直通）无隔离单测；随迁纯助手 peerKind/sanitizeImages/sanitizeFiles/isManagedMode 零直接单测；**COMMAND_CLOUD_INFO 全仓零覆盖**（任何测试件未出现该命令字）。

### 7.2 新件清单

| 新件 | 键（matrix） | 断言 | 覆盖面 |
|---|---|---|---|
| tests/test-quota-units.ts | `test:quota-units` | 37 | §A readCurrentProvider 七路＋resolveKeychainToken（homedir 沙盒＝env 先设再动态 import，先例 test-boot-env；前置断言锚定防读真家目录）；§B host 派生/override/错误矩阵；§C 无档案·无 API 零采集零帧＋abort 分类；§D 档位＋35s 相位＋CCR_QUOTA_MS=0 现行为锁；§E cloudPush 五断言 |
| tests/test-watchfeed-units.ts | `test:watchfeed-units` | 30 | §A 词族矩阵；§B 全滚动兜底＋同秒尾行已知局限锁；§C 水位档三桶坏值过滤；§D deliverDefault 双通道＋hold 重投＋桥缺席；§E config store 双路；§F 档位三态＋40s 相位 |
| tests/test-commands-units.ts | `test:commands-units` | 118 | §A 四纯助手矩阵；§B misc 胶水（PERM 翻译/EXT 族/TODO_HIDE）；§C session 胶水（CREATE 校验序/MODEL/DELETE 幂等/RENAME 落盘/ANSWER/STOP）；§D pairing（peerKind＋四命令）；§E cloud（CLOUD_INFO 首测＋IMPORT_PUSH 校验链）；§F notify/engine；§G board（forbidden 直通＋杂命令）；§H xmsg op 面 |

- 三件自包含（fake mgr＋mkdtemp＋fetch/URL 捕获桩，零口零 spawn 零网络），单件 0.6/0.8/1.7s；`check-ci-layers`（含 --base origin/dev 三向出层）过。
- 单测口径说明：mixin 以最小 fake mgr 直挂工厂——隔离 SessionManager 只测命令层胶水；action=start/verify（拉 tmux）与 role_default 预置降级（engine-catalog 环境依赖）不在此面，由 test-engine-login/test-75w 等既有件承接。

### 7.3 红绿证（变异针，改实现→红→还原→绿）

1. quota-watch：删 readCurrentProvider 的 `if (!baseUrl || !token) return null` 守卫 → A3/A5 红（2 红）✓
2. watch-feed：全滚动兜底过滤 `t > lastTs` 松化为 `>=` → B4/B5 红（2 红——同秒尾行被重投，证严格比较承载防轰炸）✓
3. commands：sanitizeImages `slice(0, 4)`→`slice(0, 3)` → §A 上限断言＋§B EXT_INPUT 下发断言红（2 红）✓
- 绿：Windows 双连跑 37+30+118 ×2；Linux node:22 容器（tar 拷贝＋容器内装依赖）同绿；`tsc --noEmit`（cloud-bridge 依赖同装）零错。

### 7.4 真 bug 记档（本批不改产品码，另立单）

- **bug2｜quota-watch start()「CCR_QUOTA_MS=0=关」逃生阀不可达**：`num("0", 300000)` 对 0 回缺省（`n > 0` 不满足）→ `ms <= 0` 守卫死码——显式 0 落缺省 5min 档继续采集，与注释「逃生阀（显式 0=关）」不符。低危（CCR_QUOTA=0 经 enabled 聚合闸仍可关——index.ts 装配面，只是本 env 旋钮失效）。D2 断言锁现行为（0 → 仍建 300000 档）＋注释指本节；修复后改期待零建档。
- 行为锁备案（非新 bug）：watch-feed 同秒尾行在全滚动兜底下漏投（R1-F3② 已知局限，audit 面可见）——B4 断言锁现行为；GLM unit3 缺席时 w5 回落 src[0]（week 百分比顶进 pct5h，widget 同款兜底）——B11 锁；resolveKeychainToken 带空格的 `@keychain:bad key!` 不匹配词表原样透传——A9 锁。
## 8. 批三续记（2026-12-10 夜班·coverage 批三，批一范式沿用）

**对象＝§2 次级候选（批二 quota-watch/watch-feed/commands 之外）复勘后的真缺口**。复勘先做（防误报双方向）：

### 8.1 §2 表复勘更正（扫描口径盲区，先于补测修正）

- **build-info 并非真零**：test-dev39 §C（2026-11-28 #167 起）已行为覆盖 buildRuntimeMatch 四态——扫描的「引号内路径精确匹配」对动态 import 带 `?q=` 查询串形态（`import("../src/build-info.js?a=")`)失明。批一的 boot-env 同理被 §A 覆盖过半（批一落件时未察，两件面互补无废笔）。
- **type-guard/engine-guard/engine-auth-watch 亦非「零直接」**：test-bridge:1591/:2540（type-guard）、test-engsec:32/:147（engine-guard）、test-engine-auth-watch.ts 专件——§2「零直接但集成覆盖」行三件全数过期（test-bridge 动态 import 直引形态亦超出扫描口径）。
- **修正后真缺口**：cli-path（123 行，全测试面零导入——CC_DECK_CLAUDE_PATH 仅被 test-codex/chaos 作 env 间接驱动，解析链零断言）、boot-time（31 行，test-dev39 E1 仅静态锚 index.ts import 行）、title-gen（68 行，SDK query 真调用绑定——无 mock 面基建，单测需产品面测试缝，超出「只补测试」边界，**本批不做**，留集成面候选）。

### 8.2 落件三件＋matrix 三键（202→205——批二 #420 先并，本批基线随 rebase 抬升）

| 新件 | 键（matrix） | 断言 | 覆盖面 |
|---|---|---|---|
| tests/test-cli-path.ts | `test:cli-path` | 17 | §A env 覆盖最高优精确返回；§B env 不可用落 PATH；§C win32 .exe>.cmd 扩展序/POSIX X_OK 拒面；§D .cmd→cli.js 固定布局；§E shim 文本解析（%~dp0 相对式＋绝对盘符式，#167 pnpm 布局）；§F 解析失败回落原 .cmd 现行为锁；§G knownLocations（APPDATA/HOME env 钉面）；§H 进程内缓存＋?q= 新实例重解析；§I musl 优先序源锚＋空串 env 等价缺席 |
| tests/test-boot-time.ts | `test:boot-time` | 16 | §A mark 累计→bootDone 单行汇总（段序/总耗时）；§B CCR_BOOT_TIME=0 关（mark 零动作零输出、计时仍返）；§C 仅 "0" 关（="1" 仍开）；§D 零打点仅 tail；§E 同 ms 打点守卫（m.at>prev 吞零宽段——重试构造确定性同 ms 对）；§F bootElapsed t0 锚 |
| tests/test-build-info.ts | `test:build-info` | 22 | §A mismatch 三行横幅；§B 一次性报警闩＋reset；§C ok 一行确认（无闩）＋unstamped 静默；§D 部分烙印；§E 非数值 ABI NaN 不虚报；§F node 主/次版本甄别（合成 major-only 差隔离单键）；§G import 期定形（define 编译期常量语义）；§H 三键全错配键序 |

- 三件均自包含（mkdtemp＋env 钉面，零口零网络零 CLI 依赖），单件 ≤2s；`check-ci-layers --base origin/dev` 过（202 键/地板 160）；tsc --noEmit 零错（cloud-bridge 依赖同装）。
- **红绿证（变异六针，改实现→红→还原→绿）**：①cli-path 删 env 候选 push：A1/H3 红（2 红）；②cli-path shim 正则断：E1/E2 红（2 红——D1 固定布局支路不受染，分支隔离恰证）；③boot-time 关闭键 "0"→"1"：B1/B3/C1 红（3 红）；④boot-time 守卫 >→>=：E1 红（1 红，y=0ms 零宽段现形）；⑤build-info 拆闩 !alarmed→true：B2 红（1 红）；⑥build-info 比较位 [0]→[1]：F2 红（1 红——落针前先把 F2 从 "99.0.0" 收紧为 major-only 差 `99.<同 minor>.<同 patch>`，否则此针不红）。口径针（⑦）：cli-path/boot-time 补测前真实实现全测试面零执行。

### 8.3 记档候选（不动手，另立单）

- **cli-path fromPlatformPackage 包族漂移**：模块解析 `@anthropic-ai/claude-code-<plat>-<arch>`，而仓内 SDK 0.3.241 依赖树安装的是 `claude-agent-sdk-<plat>-<arch>` 族（optionalDependencies 已改名）——本仓/CI 环境该分支恒 miss（测试因此得以确定性行至 PATH 分支）。若生产部署面 SDK 同款改名，bundle 部署机器上平台包兜底可能整体失效（env/PATH/knownLocations 三兜底仍在，非致命）。建议修复单核 SDK 0.3.x 的原生包解析名并同步 cli-path。**已修：#426**（族名对齐实装 agent-sdk 族＋musl 变体序随 libc 实况；test-cli-path §P 兜底断言翻转＋平台包测试缝）。考古补记：lock 自 M1 起即 agent-sdk-* 全家——旧名自 2026-09-16 诞生即失配，非 SDK 演进后漂移。
- **boot-time 同 ms 粒度竞态（记录性）**：mark 与 t0/前一笔同毫秒时零宽段被 `m.at > prev` 守卫吞掉——设计态（ms 粒度取证面），测试已按重试构造锁行为，非 bug。