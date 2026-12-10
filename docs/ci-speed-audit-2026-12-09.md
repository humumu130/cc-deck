# CI 提速审计（2026-12-09，火力全开轮）

> 数据口径：relay 面取 6 个近期成功运行（PR 48299763841 / 48299414467 / 48285817706 / 48282433066 ＋ dev push 48288072756 / 48284534891），jobs API step 级 started_at/completed_at 全量统计（1173 条 test 腿）；出包面取 desktop 3 个 tag run（v0.7.1-test.39/40/41-nova）＋ android 同批 3 个。抓取时间 2026-12-09 20:3x（UTC 12:3x）。仓库 public → 标准 runner 免费不限分钟，**瓶颈不是账单，是并发排队与反馈延迟**。
>
> 拓扑速览：PR 路径只有 relay.yml（desktop/android 为 tag/dispatch 专用，PR 不触发）。relay.yml = matrix-guard（1 job，~12s）→ test 矩阵（ci.json 单源，196 键 = 196 腿）→ **合计 197 checks**。dev 分支无 branch protection（合并靠 deck squash 惯例），矩阵重构无 required-checks 联动成本。

## 1. 耗时画像

### 1.1 relay 面（PR/dev push，每 run 197 checks）

| run | 触发 | wall | guard | 腿 min/med/p90/max | 腿总时（≈计费） |
|---|---|---|---|---|---|
| 48299763841 | PR fix/sessionmutex-390 | 11.3 min | 12s | 14/21/33/348s | 1.4 h |
| 48299414467 | PR build/deps-batch-d | 8.5 min | 12s | 12/20/31/342s | 1.4 h |
| 48288072756 | dev push | 7.9 min | 10s | 11/20/30/346s | 1.3 h |
| 48285817706 | PR fix/287-keepalive | 8.8 min | 15s | 12/21/28/347s | 1.3 h |
| 48284534891 | dev push | 10.3 min | 12s | 13/20/30/343s | 1.3 h |
| 48282433066 | PR fix/sessionmutex-replay | 9.1 min | 13s | 13/21/30/342s | 1.4 h |

**结论一：wall 8-11min 与内容无关**——docs-only PR 与代码 PR 同价（48285665744 类）。wall 构成 = guard 12s ＋ **runner 并发排队**（标准 runner 每 repo 20 并发，实测峰值 18 腿并行、腿启动摊满 ~8min：30s 桶直方图 0-16 桶连续有腿入场）＋ 尾部两条慢腿。196 腿 ÷ ~20 并发 ≈ 10 波 × ~25s/波。

**结论二：88% 的腿在为 1 秒的测试付 20 秒的场租**。test step 耗时分布（6 run × 196 腿）：≤1s 696 条（59%）、≤5s 1034 条（88%）、≤10s 1109 条（95%）、>60s 仅 12 条（= 2 个键 × 6 run）。每腿固定开销中位数 ~15s：runner 引导 1s + checkout 2s + setup-node（含 npm cache restore）3s + relay npm ci 6s + cloud-bridge npm ci 1s + tsc --noEmit 2s。腿均值 24.8s，**单 run 腿总时 ~1.35h、日跑量 ~37 run（12-06 20:12→12-09 12:29 共 100 run，54 成功 21 被 concurrency 取消）≈ 日 ~7300 job**——纯基建翻搅，无覆盖面收益。

**Top 耗时腿（中位数）**：test:bridge **346s**（真定时器设计态，workflow 注释已知 ~25s/断言）、test:dev198-s3r1-proc **215s**、test:dutybackoff 62s、test:dev205-cloud-probe 57s、test:cloud 56s、test:dev216-turnspool 42s、test:dispatch 39s、test:dev219-turnspool-env 35s、test:s2b-devwatchdog / test:engwarm 34s。>30s 的腿共 ~24 个——**并行收益已到顶，慢腿只决定尾部**。

### 1.2 出包面（tag/dispatch）

| run | job | 总时 | 主导 step |
|---|---|---|---|
| test.41-nova | Tauri NSIS (win) | 467s | Build NSIS 341s（rust-cache 命中，增量链接+打包） |
| test.41-nova | Tauri dmg (mac) | 364s | Build dmg 298s |
| test.40-nova | NSIS / dmg | 412s / 295s | Build 298s / 237s |
| test.39-nova | NSIS / dmg | 595s / 356s | 冷缓存惩罚：setup-node 38s+post 64s、prebuild-install 32s、rust-cache post 71s |
| test.41-nova | android APK | 588s | gradle assembleRelease 543s |
| test.40-nova | android APK | 676s | gradle 631s |
| test.39-nova | android APK | 787s | gradle 648s（setup-java post 100s=冷 gradle 缓存的代价侧写） |

两平台双 job 天然并行，wall = max(NSIS, dmg) ≈ 5-10min；android 单 job 10-13min。缓存命中时（tag 间隔 ≤7 天）已接近增量底线；**冷缓存惩罚 ~2min/run**（test.39 与 .40/.41 差值），频率低（~1 tag/天），优先级整体靠后。

## 2. 缓存清点

| workflow / job | 现有缓存 | 评估 |
|---|---|---|
| relay / matrix-guard | 无（也无安装步） | ✔ 无漏点 |
| relay / test ×196 | setup-node npm cache（relay+cloud-bridge 双 lock 入键） | ✔ 已到位且热（npm ci 中位 6s/p90 7s，207 包提取为主） |
| android / build | npm cache（expo+relay lock）＋ setup-java gradle cache | 依赖缓存✔；**gradle 增量 build-cache 未启**（见 P2①） |
| desktop / build-tauri (win) | npm cache ＋ Swatinem/rust-cache | ✔；偶发 npm 冷缓存 38-64s（见 P2②） |
| desktop / build-tauri-mac | 同上 | ✔ |

**评估过并否决的缓存点**：
- ~~node_modules 整目录 actions/cache~~：relay 闭包 ~200MB 级，restore ≥10s ＞ 热缓存 npm ci 6s，且换不来正确性增益——不做。
- ~~tsc --incremental + cache~~：tsc 全腿仅 2s/腿，增量基础设施得不偿失——不做。
- testcontainers/docker layer：无 docker 面，不适用。

## 3. 并行化面

- **依赖图**：guard →(needs) 196 腿全并行，无腿间串行——图本身已最优，**真正的串行在 runner 池**（20 并发 × 196 腿 = 排队波次）。
- **重复安装面**：每腿各自 `npm ci` ×2（relay＋cloud-bridge）= **392 次 install/run**；tsc --noEmit 全项目编译也跑 196 遍（同输入同输出）。两者都是「每腿场租」的一部分，随腿数缩放。
- **矩阵分片机会**：88% 腿测试 ≤5s 是明确的快车道信号——分片（合腿）比再并行（已到并发顶）是唯一方向。

## 4. 方案分档

### P0 已实施（本 PR，零行为风险）

**npm ci 离线化**（relay.yml 两处 install step）：`npm ci` → `npm ci --no-audit --no-fund --prefer-offline`。--prefer-offline 命中 ~/.npm 缓存时跳过 registry 新鲜度往返，缺包自动回落在线（语义安全）；--no-audit/--no-fund 砍掉 audit POST 与 fund 面查询（android.yml 同位步已是此写法，本次对齐）。**预期**：每次 install 省 ~0.5-2s，单 run 392 次 install 合计省 ~3-13min 腿总时（−4~15%）；wall 影响≈0（每腿省 1-4s，被排队波次吸收）。诚实结论：**P0 是算力面小头，wall 提速全部押在 P1**。

### P1 方案（不动手，需设计评审）

| # | 方案 | 预期 | 风险/工作量 |
|---|---|---|---|
| ① | **快车道分片**：check-ci-layers.mjs `--emit-matrix` 输出面按历史耗时分层——测试 ≤5s 的 ~172 键并入 N 个 shard 腿（建议 N=12~16，`relay/scripts/ci-run-shard.mjs k1,k2,…` 顺序跑、逐键 PASS/FAIL 行标记），>5s 的 ~24 键保持单腿。**ci.json 三层语义/minMatrix/反向注册全不动**（分片是调度层关切，键账本照旧逐键）。 | 腿数 196→~40：排队波次 10→2，**wall 8-11min → ~3-4min**；日 job 量 ~7300→~1500；install 重复面 392→~80 次/run | 失败定位粒度从「腿名即键」变「shard 腿内看逐键标记」（exit-on-first-fail＋键名前置可缓解）；guard 需多输出一个分组信号；新脚本要处理「键新增时入哪个 shard」的稳定性（按 ci.json 序固定切分即可）；retry 粒度变粗（重跑整 shard ≈ +30s，可接受） |
| ② | **tsc 去重**：tsc --noEmit 挪进 matrix-guard（guard 需补 relay+cloud-bridge 两步 npm ci ~8s） | 每腿 −2s ×196 ≈ 单 run 腿总时 −6.5min；guard 12s→~30-40s | wall 轻微变差（全部腿晚 ~30s 启动）——**建议并入 P1① 一起做**（分片后 tsc 只在少数腿或 guard 跑，单独做不划算） |
| ③ | **慢腿治理**：test:bridge 346s（真定时器退避/心跳等待，设计态）与 test:dev198-s3r1-proc 215s 单独审视——bridge 按场景拆键（拆 3-4 键并行化）或 fake-timer 化改造；dev198 查等待锚 | 尾部 −2~4min（取决于拆分数）；对 wall 的收益在 P1① 落地前最直接 | 测试代码改动（非 workflow），拆键要进 ci.json＋过自包含双证；fake-timer 化动断言语义，需 owner 评审 |

### P2 低优先（备忘）
1. **android gradle build-cache**：现 setup-java `cache: gradle` 只缓存依赖+wrapper，不含增量编译产物；换 `gradle/actions/setup-gradle`（自带 build-cache 接线）预期 gradle 步 543-676s→~300-450s。改动在 release 线上、PR CI 验证不到——须 tag 出包验证后再收。
2. **desktop/android relay 重建步 npm ci 离线化**：与 P0 同款一行 flag（本 PR 未动这两个 tag-only workflow——PR CI 验证不到，避免未验证改动上 release 线；随手批可带）。
3. **matrix-guard checkout `fetch-depth: 0`（7s）**：理论可换 shallow+显式 base fetch，但迁出闸 merge-base 语义敏感（浅历史无关时 merge-base 失败=闸假红），7s 收益不值得冒闸可靠性风险——**明确不做**，仅记录评估结论。

### P1③ 落地记录（2026-12-10，慢键拆解 PR）

**test:bridge 346s → 拆五键（test:bridge-a/b/c/d/e，拆键路线）**。耗时画像（本地 Windows 全量 profile 276s 至 47b 段 + CI 三 run 腿读数 339-343s）：大头是 §45 防抢发守门族（9×8s 相位窗＋6×5.6s settle ≈ 115s，窗宽=产品 3s 主循节律的相位余量，文件内 2026-09 起多轮 flake 加固史——压缩窗宽=重开 flare 面，不取）、§36 无 hook 状态机（~52s，5s 轮询窗×6）、§29 看门狗（4×6.5s「无补发」证伪窗）、§39 发送可靠性（2×~10s）。**fake-timer 化被否**：3s 主循（bridge.ts:1465，用户可见转轮刷新率）与 15s scheduleStuckFail 宽限均硬编码无 env 旋钮，动它们=产品面触碰＋断言语义弱化（审计明示需 owner 评审）；拆键零产品触碰、零 assert 文本改动。

- 拆法：同文件 `--seg=` 段门切执行流（a=§0-28d2 协议/审批/队列/子代理；b=§29-33 看门狗/双端作答；c=§34-44 孤儿扫描/无 hook/晋升过滤/注入器；d=§45 守门族；e=§46-189 pin/liveness/归档/恢复）。段界只落自含式切口：a 段整段持有 cli-1 生命周期；b 段起各段自种（b/c/e 段首各补一行状态对齐——c 段收掉 preamble ws 对齐「§33 尾零客户端进 §34」、e 段种一张 cli-1 供 46b pin/47 段 notify 消费；均为全量口径既有状态的显式重建，非新行为）。
- 等价证明：断言集五段并集 ≡ 拆前全量——①机械面：504 条 assert 文本零改动（段门只包 `{}`）；②实证面：拆前 CI 腿（run 48423617948 test:bridge，504 ok）断言序列 vs 五段本地跑并集逐条 diff 为空（a=128＝基线前缀逐字同、b=42＝基线 [128:170] 逐字同、c/d/e 见 PR 正文 CI 腿复核）；③tsc 全量把关跨段标识符（pendOf 跨段引用即被抓住提升共享）。
- 注册面：ci.json matrix 一进五出（196 键期口径 → 拆后五键）；原 test:bridge npm 键**整键退役**（check-ci-layers matrix→void 三居其一的合法路，闸日志点名可见）——全量本地回归＝`npx tsx tests/test-bridge.ts` 无参直跑（缺省 all 段）。端口台账 8798 行同步（五键同钉同口，CI 五腿独立 runner 无互撞，本地并行走 CCR_TEST_PORT）。

**test:dev198-s3r1-proc 215s → 加速时钟（CCR_CLOUD_HB_MS=300，零产品触碰）**。容器内基线 profile：199.2s 里 **S1B 黑洞检出 138.9s（70%）**——三轮 ×（~42s 心跳判死等待）＝主耗时源；恢复/切换/重启各指标全部亚秒-2s。产品侧已有测试旋钮 `CCR_CLOUD_HB_MS`（cloud-client.ts:684 注释明示「可收紧（测试用）」；test:cloud 用例 24 对哑链路判死即用它＝仓内先例）。收紧后判死节律＝5s tick×3 连窗 ≈ 12-15s/轮，「连续 N 窗零回包才断」的等待结构与非 close 路径断言不变（chaos heartbeat CCR_WS_HEARTBEAT_MS=400 同款加速口径）；健康期真桥照常回 hb_ack（cloud-bridge/src/index.ts:275）零误杀，S1A/S2/S3/S4 全场景不受触（它们走 close/RST 路径）。预期 199s → ~110s（S1B 三轮省 ~90s）。**语义边界（PR 正文记 owner 知悉）**：生产节律下黑洞判死先走协议层 pong-miss（24s×N=2≈48s）分支，加速后改走应用层 3×hb 分支——pong-miss 生产窗宽的行为锚收窄至 test:cloud-hbthrottle（pongMissLimit 单元＋接线锚）；若 owner 要求保留行为级真节律锚，后续可仿 chaos-heartbeat 加容器档真节律腿（~65s 量级）。

**wall 读数（PR #433 run 48494142020 实收）**：拆前分片 CI（三 dev run）wall 6.5-7.5min、两慢键腿 339-343s/208-215s；拆后 **wall 3.1min（185s）**，五 bridge 腿并行 47/60/92/131/86s（max=d 131s），dev198 腿 116s（S1B 检出 med 12.0s，141 ok/0 fail），55 checks 全绿；等价证明 CI 实证收口——五腿并集 504 条 vs 拆前 504 条逐位比对，唯一差异两处断言消息内嵌实测时间戳（111 毫秒值/157 epoch 值，运行间天然漂移）。耗时表随 PR 刷新（fetch-ci-durations 6-run 窗口）。


## 5. 一句话总结

relay 矩阵的缓存已接近最优（npm cache 热、install 6s、无漏点）；**8-11min 的 wall 是 196 腿 ÷ 20 并发的排队波次结构**，88% 的腿跑 ≤5s 测试却付 ~15s 固定场租——提速主战场是 P1① 快车道分片（wall −60%±），P0 快赢只收算力面小头；出包链（tag 面）缓存已就位、频率低，gradle build-cache 是唯一值得记的后续。
