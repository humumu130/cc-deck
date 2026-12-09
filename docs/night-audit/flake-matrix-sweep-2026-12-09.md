# cc-deck 全矩阵 flake 深扫报告（Flake 深扫矩阵 12-09）

> 派活：Jarvis 12-09 任务②（Flake 深扫矩阵）。范式先例：DEV-83（PR #382，t10 双向量稳化）、DEV-302（PR #381，相控探针红证法）、#389（287-keepalive 锚漂移出隔离）。
> 扫描基线：dev@4ce0f68b（matrix 196 键，minMatrix 地板 160）。
> 环境：Docker node:22-bookworm-slim（容器名 flakebox，16 核，--init）+ 全仓 git-archive 副本（`git -c core.autocrlf=false archive HEAD`＝raw index 字节，与 CI ubuntu checkout 同源）+ 容器内 npm ci（relay+cloud-bridge，better-sqlite3 原生可用）+ 非 root 用户 runner(uid 1001)＋apt 补齐 CI ubuntu 常备件（bash/git/lsof/procps/python3/python3-yaml/jq/curl）。
> 语料：**18 有效轮**（r1-r18；另 r0＝环境校准期，其 22 红全数定性为 harness 伪影，见 §一）＝4 顺序轮（conc=1，CI 单 job 独立形态近似）＋14 并行轮（conc=6，负载调制近似）。每键每轮记 exit／墙钟／全量日志（worktree `flake-scan/rounds/`，不入库——单轮 ~1.3MB×196 键）。逐轮台账：`flake-scan/flake-rounds.md`。

## 一、方法与口径

- **判定口径**：flake（非确定性红）＝任一轮红、其余轮绿；恒红＝确定性红（本扫 pristine dev 上 CI 全绿，恒红只应出自容器环境差——全部落入 §三环境伪影簇，逐键定性闭合）；并行轮红＋顺序轮恒绿＝负载调制面（CI 慢机同类机理，仍计 CI 真实风险）。
- **相控探针（红证法）**：flake 键单键 N 连跑（顺序）取红率＋失败形貌；修后同条件复跑证绿（DEV-302 口径）。负载敏感受体另加 `yes` 占核负载复跑。
- **CI 侧证据并轨**：gh 拉近 30 次 relay.yml run 的 job 级红（§三 boardv2 行）——容器扫描与 CI 实测红互证。

### 环境校准史（方法论沉淀——容器跑 CI 矩阵的四前提）

r0 及三次 r0-reds-retry 的「红」全部是 harness 伪影，逐层修正后 22 键全绿才开扫（细节台账同上）：

1. **全仓副本**：matrix 键大量直读 `../web-console` 等兄弟目录（boardtruth ENOENT 实证）——只拷 relay+cloud-bridge 不够。
2. **raw index 字节**：Windows worktree（autocrlf=true）是 CRLF；**`git archive` 在 Windows 同样施加 autocrlf smudge**（archive 走 checkout 转换链）——必须 `git -c core.autocrlf=false archive HEAD`。CRLF 副本上多行字面锚（005-route-fix A3 `\n`＋22 空格针）失配红、`.sh` shebang `bash\r` 127 红。
3. **slim 缺 CI ubuntu 常备件**：bash／git／lsof／procps／python3／python3-yaml／jq／curl——缺件形态见 §三伪影簇分层。
4. **非 root＋--init**：root 下 chmod 0o555「盘满」模拟失效（root 可写任意权限位）；PID1=sleep 不收尸 → `kill(pid,0)` 对僵尸 pid 恒成功。

**校准判定标准**：22 个初始红键在修正后环境**全数转绿且逐键独立定性**（plan-queue 127/0、conn-stability 0 FAIL、console-guardrails 40/0、dev198 141/0 等），方宣布环境=CI 同源、开扫。

## 二、分轮统计

| 轮 | 模式 | 并发 | 总时长(s) | 红 | 红键 |
|----|------|------|-----------|----|------|
| r1 | 顺序 | 1 | 1184.7 | 0 | — |
| r2 | 并行 | 6 | 333.4 | 1 | cardlifer2 |
| r3 | 并行 | 6 | 340.4 | 2 | cardlifer2, engwarm |
| r4 | 并行 | 6 | 335.1 | 1 | engwarm |
| r5 | 并行 | 6 | 333.4 | 3 | boardv2, cardlifer2, engwarm |
| r6 | 并行 | 6 | 333.1 | 2 | cardlifer2, engwarm |
| r7 | 顺序 | 1 | 1088.7 | 1 | engwarm |
| r8 | 并行 | 6 | 278.3 | 1 | bridge |
| r9 | 并行 | 6 | 333.6 | 1 | engwarm |
| r10 | 并行 | 6 | 332.1 | 0 | — |
| r11 | 并行 | 6 | 332.3 | 2 | boardv2, engwarm |
| r12 | 并行 | 6 | 332.9 | 0 | — |
| r13 | 顺序 | 1 | 1092.2 | 0 | — |
| r14 | 并行 | 6 | 332.1 | 0 | — |
| r15 | 并行 | 6 | 332.0 | 2 | engwarm, dev198-s3r1-proc |
| r16 | 并行 | 6 | 285.5 | 2 | bridge, engwarm |
| r17 | 并行 | 6 | 294.6 | 2 | bridge, engwarm |
| r18 | — | — | — | void | Docker daemon 全局重启杀停于 168/196（非任务侧动作），作废 |

**非确定性红键红率（r1-r17 有效语料）**：engwarm **10/17**、cardlifer2 **4/17**（机制性前段 G,R,R,G,R,R＋逐轮擦家后恒绿）、bridge **3/17**（28d-2×1 ＋ 45e2a×2）、boardv2 **2/17**、dev198-s3r1-proc **1/17**。**其余 191 键 17 轮全绿**（含 3 顺序对照轮中 r1/r13 全绿）。

## 三、红族分类

### 甲、真 flake 族（非确定性红，机械定性＋确定性修法）

1. **engwarm——A3 marker TOCTOU 墙钟竞态（修④）**
   - 形貌：`✗ A3 慢桩未被同步拉起（marker 缺席=零 spawnSync）`，A1 恒亚秒绿（20-27ms）。
   - 机理：A1 `engineCatalogSummary`→`engineAuthWarmRead` 冷缓存**按设计**异步探针（engine-auth.ts `warmSpawnProbeAsync` execFile 派生慢桩），桩脚本「启动即 touch marker」；A3 的 marker 缺席断言依赖「异步 spawn 的 touch 晚于 A1→A3 两语句间到达」的微秒级胜负——r7 顺序隔离轮也红（非负载调制专属），CI 直接暴露面。
   - 修法：桩 touch 后移 3s（`sleep 3; touch; sleep 6`，总 9s＞5s 超时桩语义不变）——A3 得 3s 确定性净空；同步 spawnSync 形态由 A1 elapsed≥3s≫500ms 红证覆盖，断言零弱化。**产品零缺陷。**
2. **boardv2——bootfast3 shadow 导入 checkpoint 失配重灌竞态（修②）**
   - 形貌：`✗ 投影 last_event 为黑板事件词`，紧前一行 `[read-mode] org 源 checkpoint 失配→联动十表全清+全域重灌`。**双源红证**：CI run 47904089147（12-07，日志存 flake-scan/ci-boardv2-fail.log）＋本扫 r5/r11 容器复现（逐字同链）。
   - 机理：B5/B6 投影直查前 org 源后台导入未排空；慢机上其 checkpoint 失配触发十表全清+全域重灌，落进「组单 running→投影直查」断言窗，重灌后 last_event 为重放路径词（白名单四词外）→ 假红。
   - 修法：投影直查前双轮 `ensureStore+flushShadowImportForTest` 栅栏（test-c3/-c4 等 8 件既定范式；单轮有合并丢唤醒窗须双轮）。**产品无缺陷**（导入异步化是有意设计，栅栏是测试侧排空惯例）。
3. **bridge 28d-2——巡检 TTL 误清水合后台条目（修⑤，FK-1 台账键定量闭合）**
   - 形貌：`FAIL: 28d-2 hydration keeps running background history`（r8，1/12+）。
   - 机理：水合建 `call_histbg` 条目 started_at 取转录行时刻（now-58s 恒过去）＋历史场景无子 Agent 转录 → `sweepSubagents` 回落 started_at 判 TTL 恒超 RUN_TTL(3s)，3s 巡检 tick 落进「hook 建条→断言」窗即清 → hb undefined 假红。与 DEV-302（PR #381，a007e7e1）已修的 28d **同族同根**——台账 FK-1「负载调制」的机械定性。
   - 修法：断言前 `subagentAlive` 种子（DEV-302 28d 逐字同款惯例，「回执已到、等 notification 重放收尾」的缺位事实补位）。**产品零缺陷。**
4. **cardlifer2——R4⑫ 生产家写→第四口闸自武装（修③，order/repeat 调制）**
   - 形貌：`[test-data-guard] 测试进程解析artifactsDir到生产数据面` 硬闸崩（r2/r3/r5/r6；r7 起逐轮擦家后恒绿）。
   - 机理：R4⑫ 块跑在 `f.cleanup()` 之后（env 已还原），`appendDispatch` 终态归档腿解析 artifactsDir() 落缺省生产家——**冷 HOME 首跑静默并把 dispatch-runs/d-chain 写进真生产家**（r1 find 实证）→ 同 HOME 复跑第四口闸 marker 冻结为真 → 拒跑红。CI 每 job 冷 HOME 不可见；**本地 sweep 二跑必红**（真实顺序敏感 flake 面）。
   - 修法：块内钉一次性沙盒 `CCR_ARTIFACTS_DIR`（guard 报错指引口径），断言零改动。**产品零缺陷**（guard 行为按设计；首跑写生产家是测试侧漏钉）。

### 乙、环境伪影簇（harness 层，非产品非测试缺陷——已定性闭合）

r0（CRLF+缺件+root+无 init 复合环境）22 红全数归此，修正后 22/22 绿。分层：**CRLF/副本族**（boardtruth→副本、005-route-fix/282→锚字节）、**缺件族**（c1-cli/c3-cli/p1-build/board-persist-channel→bash、dispatchfix/aggregatev2/leader-dispatch→git、hookfail/watchagent/engdista/swapguard/org→bash/python3 桩、console-guardrails→python3-yaml、boardv2→teardown python3、conn-stability→lsof）、**root 族**（plan-queue B 组 24 红）、**僵尸族**（conn-stability 死透/接管、dev198-s3r1-proc 单实例锁让位、org-defects pid 验活面）。逐键复核路径见 flake-rounds.md。

### 丙、测试侧可观测性缺陷（非 flake 本体，随扫修复）

- **plan-queue FAIL 行静默吞（修①）**：B/C 组 monkeypatch `console.error` 捕获产品噪音（:260-292/:368+），补丁窗内 `ok(false)` 的 `  FAIL …` 行并入 errs[] **零诊断输出**（root 环境 24 红实测零 FAIL 行）——CI 侧同样存在，该键未来任何 flake 都将以「N pass / M fail＋无一行诊断」形态出现。修＝FAIL 行直通 origErr、产品噪音仍捕获。

### 丁、台账既有族对照

- FK-2（45g 真时钟 15s 刀锋竞态）：本扫 18 轮 **0 红**——窗口窄未再现，台账口径不变（CI rerun 可消化；15s 产品旋钮候选仍挂账）。
- FK-1（28d-2/30 段）：28d-2 已定量（1/17）＋机械定性＋修⑤（DEV-302 同族同法）；30 段 0/17。
- **FK-2 扩面**：45 相位族新落点 45e2a（giveup 落窗⇔红，台账注已自述）本扫 **2/17**（r16/r17）——与 45g 同根（scheduleStuckFail 15s 产品硬编码 bridge.ts:4558 无旋钮），测试侧确定性修法不可得（排空/种子先例已尽），维持台账口径：CI rerun 可消化＋产品旋钮单候选挂账待拍板。
- DEV-302 已修面（28d async-launch）：18 轮 0 红——先例修法经受住本扫复检。

## 四、修法清单（PR）

| # | 键 | 修法 | 分支 | 红绿证（终值回填） |
|---|----|------|------|---------------------|
| ① | plan-queue | FAIL 行直通 | fix/planqueue-failline | 注入探针：修前吞（127/1 零诊断行）→修后 FAIL 行可见；修后净跑 **127/0** |
| ② | boardv2 | 双轮 shadow 栅栏 | fix/boardv2-shadowfence | 红＝CI 47904089147＋本扫 r5/r11（逐字同链）；绿＝修后负载 **4/4** |
| ③ | cardlifer2 | artifacts 沙盒钉 | fix/cardlifer2-artifacts-pin | 修前同 HOME 二跑＝绿→红＋生产家 d-chain 实写；修后二跑 **43/43×2**＋**零生产家写** |
| ④ | engwarm | 桩 touch 后移 3s | fix/engwarm-marker-race | 红＝扫 10/17；绿＝修后负载 **6/6** |
| ⑤ | bridge 28d-2 | subagentAlive 种子 | fix/bridge-28d2-alive-seed | 红＝r8（FK-1 键）；绿＝修后 **3/3**（28d-2 点位零红） |
| ⑥ | dev198 | 三口同带去重重抽 | fix/dev198-port-redraw | 红＝r15（bridge=relay=18798 自撞实证）；绿＝修后 2 连跑（banner 三口互异） |

## 五、不可修族记档与缓解建议

- **FK-2（bridge 45g）**：本扫未再现（0/18），不新开修单；维持 flake-ledger 口径（rerun 可消化；产品旋钮候选待拍板）。
- **容器-本机差异面**（对后续本地深扫的用户）：并行共 HOME 会把「冷 HOME 静默写」类漏钉放大成武装红（cardlifer2 形态）——本地 sweep 前后清 `~/.cc-deck/artifacts/dispatch-runs` 或保持逐键冷 HOME，可避免误诊。
- CI 门禁口径零改动（matrix 键与隔离策略不动；本扫未产生需出隔离的键）。

## 六、残余风险

- 语料 18 轮对 P(红)≈1/50 量级的低频 flake 置信有限（bridge 45g 类）——本扫 0 红只证「≤1/18」，不证无。
- boardv2 重灌竞态的容器复现率 2/12 偏低频，修②栅栏为范式修法（8 件先例），残余=栅栏未覆盖的后续新增直查点（新写直查断言时沿用栅栏惯例即可）。
- cardlifer2 修③只钉本块；若未来新增「cleanup 后跑归档腿」的测试段，同型漏钉会复现——guard 报错文案已指引自愈路径。
- 并行轮 conc=6 是负载近似非 CI 复刻（CI=每 job 独立 2 核）；时延敏感面（45g 类刀锋）在 CI 慢机上的实际发生率本扫不可直接外推。
