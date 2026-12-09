# relay 性能基准线＋代码级内存画像（2026-12-09）

> 性能基准线批（Jarvis 派活·火力全开轮）。三件：bench harness（`bench/`）＋首档基线
> 数据＋代码级内存画像。**边界**：只加 bench/画像产物，零改产品行为码；发现的真实
> 嫌疑只记档建议另开修复单，本批不动手修。
>
> 互补关系：本档画像回答「**哪里可能漏**」（静态走查＋量级推算），DEV-288（issue
> #366，生产 relay pid 19708 的 72h RSS/heap 观察轮）回答「**是否真漏**」（活体曲线）。

## 1. 摘要

- **Harness**：`bench/relay-core.bench.ts`，7 套件 25 基准，覆盖每帧事件扇出、boot
  重放、派单锁面、spool 补账、孪生守卫、bridge 纯变换、转录增量读。全量 ~60s
  （Windows 本机），tmpdir 隔离零触达生产。
- **首档基线**：`bench/baselines/baseline-2026-12-09.win32-Me-Pro.{json,md}`
  （Node v26.13.1，Ryzen 7 255×16，NTFS）。含样本数与离散度（cv）。
- **最重发现（bench）**：Windows 上 `cliHostAlive` 进程探测单次 **~0.4s**
  （tasklist spawn）——W-SESSIONMUTEX 孪生守卫在 revive 扫描/bridge pid 分支是
  秒级阻塞源；同步 fs 开销（append ~0.4ms/条）比 Linux 常态高 1~2 个数量级。
- **最重发现（画像）**：无单一「无上限大泄漏」；主驻留面是**有上限但高水线**的
  会话窗（20 会话 × 1500 log × 15KB 级条目 ≈ 数百 MB 理论顶），与 DEV-288 的
  28h 246→937MB「上带缓涨」形态吻合（驻留填窗 ≠ 真泄漏，等观察轮收窗判读）；
  另有 8 个**零清理/零逐出的慢速账面**（每次会话 churn 泄几十字节，月级累积）。

## 2. bench harness

### 2.1 选点依据（读码后定的真热点）

| 套件 | 被测面（代码锚） | 为什么是真热点 |
|---|---|---|
| eventbus | `EventBus.emit`（event-bus.ts:35）＋`appendLine`（history.ts:182）＋`replayAfter`（event-bus.ts:91） | relay 每帧事件的唯一咽喉：buffer 推进＋JSON.stringify＋**同步落盘**＋订阅者广播；重连补发扫描是断线恢复路径 |
| history | `bootReplayFile`（history.ts:520）vs 旧三遍（loadEvents→compactEvents→reduceHistory）；`compactEventsFile`（:108） | boot 主耗时（W-P0-FIX P0-3 三放大器架构修的验收面）；6h 运行期压缩批 |
| dispatch-lock | `acquireWorktreeLock`/`claimWorktreeLock`/`readWorktreeLock`/`scanClearWorktreeLocks`（dispatch-lock.ts） | 每次派单/收口的 fs 互斥面（W-ORG-DEFECTS O_EXCL/link 原子锁） |
| turnspool | spool 写档（append-only）＋drain 消费（session-manager.ts:1904 同形） | #199 断电窗外报补账；boot drain 与 CLI 钩子回合末落档 |
| twin-guard | `twinAuditPairs` 查表（bridge.ts:441/1329）＋`sessionTwinWhy`（lifecycle/revive.ts:306）＋`cliHostAlive`（injector.ts:355） | W-SESSIONMUTEX 守卫链：revive 扫描每候选一次探测、bridge handleEvent pid 分支每事件最多两次 |
| bridge-pure | `deriveStreamFrame`（bridge.ts:201）＋`mapBridgeActivity`（:87） | 外部会话每流帧/每 hook 事件的纯变换（900ms 流捕获 tick 内） |
| transcript-delta | `pushAssistantTexts` 同形增量读（bridge.ts:3149 的 stat+偏移 read+行扫） | 外部会话转录 5s 轮询×每会话的稳态 IO 成本 |

**未入 harness 的面（诚实性备案）**：`SessionManager.dispatchWorker`/`drainDispatchQueue`
整链、`Bridge.handleEvent` 全链——需要 org+agent 进程 fixture，伪 stub 测出的数字不
代表真实成本。其成本可由已测件分解：org 状态文件读（`relay/scripts/bench-read-mode.ts`
已有四读函数基线）＋dispatch-lock＋eventbus＋twin-guard 探测。

### 2.2 方法论

对齐 `relay/scripts/bench-read-mode.ts` 先例：冷样本单独计时弃出统计；热样本 ROUNDS
（5）轮取**中位轮**报 P50/P95/mean/cv；批式吞吐按批均摊；ms 级昂贵操作（进程探测
spawn）样本压到 10×2 轮。进程内启动即清洗全部 `CCR_*` env；fixture 全 `mkdtemp`
即清。全部细节与跑法（含 Linux 容器同源命令、CRLF 注意）见 `bench/README.md`。

### 2.3 环境口径（铁则）

- **绝对值只与同机同 Node 大版本可比**。首档是 win32/NTFS：同步 fs 单次
  （append ~0.4ms、小文件 read ~0.8ms）比 Linux 常态高 1~2 个数量级——fs 类
  基准跨平台**不可比绝对值**，看比值（加速比/千倍差/cv 形态）。
- 跨平台基线出法：`bench/README.md` 的 node:22 容器命令（~30s 预估）。
- 本机两跑实测 fs 型漂移 ±30%（Windows 后台任务所致），纯 CPU 型（查表/帧变换）
  漂移 <10%。

## 3. 基线表（首档 2026-12-09，win32）

完整 25 行＋离散度见 `bench/baselines/baseline-2026-12-09.win32-Me-Pro.md`；
关键行摘录（P50，中位轮）：

| 基准 | P50 | 读数 |
|---|---|---|
| EventBus.emit＋落盘＋3 订阅者 | **403 µs/op** | fs 主导（mem-only 1.16µs——落盘占 99.7%）；持续事件率上限 ~2.5k 帧/s |
| EventBus.emit 纯内存 | 1.16 µs/op | 广播+buffer 推进本体的成本 |
| replayAfter（500 帧缓冲扫描） | 14.3 µs/op | 重连快路径可忽略 |
| bootReplayFile 流式（7.7MB / 26.6MB 生产量级档） | 197 ms / 572 ms | ~40-47MB/s（fs 读+parse 主导） |
| 旧三遍串联（同两档） | 194 ms / 543 ms | **wall 持平**（0.95-0.98×）——流式改法的收益在堆驻留不在 wall（见 §4.3） |
| compactEventsFile 压缩批（26.6MB 档） | 547 ms | 6h tick 一次的量级，事件循环内同步可接受（与源码注释口径一致） |
| dispatch-lock acquire→clear | 4.4 ms/op | mkdtemp+write+link+rm 全链（NTFS） |
| 陈锁接管 takeOverStale | 10.6 ms/op | 多一次 rename+回读 |
| readWorktreeLock | 817 µs/op | 派单预检热路径（NTFS 小文件读） |
| scanClearWorktreeLocks（8 目录） | 406 µs/op | 收口边 O(目录数) |
| turnspool 写档 / drain 消费 | 416 / 435 µs/rec | 断电窗补账两侧，fs 对称 |
| twinAuditPairs 查表 | **140 ns/op** | 纯 Map 查表，完全不是瓶颈 |
| sessionTwinWhy 无 pid 纯路径 | 699 ns/op | 前置闸成本可忽略 |
| **cliHostAlive 探测（win32）** | **~0.4 s/op** | tasklist spawn——**全档最重单点**（见 §4.2） |
| deriveStreamFrame / mapBridgeActivity | 175-215 / 496 ns/op | 帧变换纯 CPU，无瓶颈 |
| 转录首读水合（512KB 尾窗） | 2.12 ms/op | 重启后每外部会话一次 |
| 转录增量读（+2 行） | 1.42 ms/op | stat+open+read+close（NTFS）；每 5s×每会话 |

## 4. bench 读数发现

### 4.1 relay 帧率天花板由同步落盘决定（Windows 上尤甚）

`EventBus.emit` 的成本 99.7% 是 `appendLine` 的同步 `writeFileSync`（win32 ~0.4ms；
Linux 预期 ~10-30µs）。按生产形态（心跳 5s/忙会话＋流式帧）远够用，但意味着：
**Windows 上任何帧风暴（重连 SNAPSHOT 补发、多会话并跑）的事件循环占用主要在 fs**。
若日后要提帧率，优化点单一明确（appendLine 批量化/异步化）——本批不动手。

### 4.2 cliHostAlive 单次 ~0.4s（win32）——孪生守卫的隐性阻塞源

`cliHostAlive`（injector.ts:355）win32 走 `tasklist` spawn（posix 走 `ps`，预期
~5-10ms）。生产消费点：
- `reviveEligible`→`sessionTwinWhy`（revive.ts:341）对**每个有陈旧 cli_pid 的候选**
  探测一次——autoRevive/`#36`/激活器扫描 N 会话＝N 次 0.4s 同步阻塞（30 候选=12s
  事件循环冻结窗）；
- `Bridge.handleEvent` pid 分支（bridge.ts:1317/1324）pid 不同时最多**两次探测/事件**
  （~0.8s）——resume 换代窗口的每条 hook 事件都付。
查表本身（twinAuditPairs 140ns）与守卫纯路径（699ns）都是噪声级——**瓶颈全在进程
探测的 spawn**。建议（另开单）：win32 批量探测（一次 tasklist 全表＋内存过滤，procSnap
memo 已有先例 bridge.ts:498）或探测结果短 TTL 记忆化。posix 形态建议 Linux 容器
复跑本档确认量级后再定。

### 4.3 流式 boot 重放的收益在堆不在 wall

生产量级档（26.6MB）流式 vs 旧三遍 wall 持平（0.95×）——W-P0-FIX P0-3 的改法在
fs+parse 主导的输入上不省时间，省的是**prior 全量数组驻留**（粗测堆摆动 ~40-80MB
级，无 --expose-gc 取证的粗值）。与该改法的事故动机（boot 内存尖峰）一致，非回归。
真要压 boot wall，方向在 parse 面（如逐行 JSON.parse 的替代方案）——收益上限即
当前 ~47MB/s。

### 4.4 转录轮询稳态成本

每外部会话每 5s 一次增量读 win32 ~1.4ms（stat+open+read+close 四连的 fs 固定开销，
读量本身 KB 级）。10 个外部会话=每 tick ~14ms——可接受；Linux 上预期低一个量级。

## 5. 代码级内存画像（嫌疑点分级）

方法：静态走查 `relay/src` 全部长生命周期容器（类字段 Map/Set、模块级缓存、定时器、
监听器），逐个核对**写点/清理点/上限**三元组；量级推算用类型上界（FULL_TEXT_CAP
10KB、MAX_DETAIL 4KB，summarizer.ts:38/135）。与 DEV-288 互引见 §5.4。

### 5.1 P1——结构性驻留（有上限、高水线；最可能对应 DEV-288 上带爬升）

| # | 嫌疑点 | 锚 | 机理与量级 |
|---|---|---|---|
| P1-1 | **会话窗整体驻留**：`sessions` Map（≤20 会话，`MAX_SESSIONS` session-manager.ts:612＋`evictOldSessions` :14785）×每会话 `logs` 滚动窗 1500 条（单口裁剪 :2233/:3657 等）×LogEntry 上界（text+full≤10KB+detail≤4KB+diff） | session-manager.ts:833；裁剪锚 :3657 | 理论顶 ~20×1500×15KB≈450MB；实际混合远低，但活跃外部会话（转录驱动 tool_use/result 带 detail）会数周把窗填满——**RSS 上带缓涨到平台**的形态正由此出（≠无界泄漏） |
| P1-2 | **idle 归档不释放**：`sweepIdleArchive` 只翻 `historical` 标记（bridge.ts:706-719），会话与 logs 全量留内存，等容量驱逐/用户删卡 | bridge.ts:706 | 放大 P1-1 的驻留时长：闲置外部卡占满 1500 窗直到被驱逐 |
| P1-3 | **容量驱逐不调 `bridge.forget`**：`evictOldSessions` 只删 `sessions`+`lastStoreTodos`＋收挂单（:14796-14798），对照用户删卡路径有 `bridge?.forget(id)`（:3500） | session-manager.ts:14785 vs :3500 | 被驱逐外部会话的 **Bridge 侧 29 键位+定时器遗留**；速率=会话 churn（bounded by MAX_SESSIONS 进出），月级累积——慢速真泄漏（条目小） |

### 5.2 P2——零清理/零逐出的慢速账面（无上限，但速率与单条都小）

| # | 嫌疑点 | 锚 | 说明 |
|---|---|---|---|
| P2-1 | `Bridge.twinAuditPairs` | bridge.ts:441（写 :1329/:1336） | **全仓零 delete、forget() 未收录**——恰是本批 bench 的「孪生审计查表」本尊；每 ext sid 一条（pid 对+计数），twin 场景才有，速率极低 |
| P2-2 | `Bridge.transcriptOffsets` | bridge.ts:3023（写 :3157/:3176） | forget() 未收录；每会话一个 number，churn 累积 |
| P2-3 | `SessionManager.titleRequested` | session-manager.ts:837 | Set，零清理；每会话一条标记 |
| P2-4 | `SessionManager.deletedExtIds` | :841（add :3500） | 墓碑集，**语义有意**（防删卡复活）但内存面零上限（盘面有持久化对应物） |
| P2-5 | `SessionManager.turnReportSeen` | :1586（写 :1529-1531） | 每 sid 一条覆写；sid 集随 churn 无界 |
| P2-6 | `SessionManager.assemblyObserved` | :7227 | 1h TTL 只影响读（过期返 null），**条目不逐出**；tools/kinds 小 Set |
| P2-7 | `assemblyProbeNegative`／`dutyReceiptStaleNotedAt`／`frameAgeCache` | :7273／:8129／:12663 | 同型：sid keyed 覆写、键集随 churn 无界，单条 number |
| P2-8 | evict 路径的 SessionManager 侧同类残键（P1-3 的 mgr 半边） | :14785 | turnReportSeen/workerBoardSeen 等在 evict 时不删（对照 lastStoreTodos 有删） |

量级判断：P2 全家加总在**月级长跑**也就 KB~低 MB 级（每条几十字节×churn 数千），
不是 DEV-288 937MB 的解释项；但「账面无上限」违反库内既有纪律（sysRate 500 clear、
orphanProbe 200+TTL、processedCommands FIFO 1000 都是先例），值得一张小修复单
统一收口（forget/evict 两口补 delete＋惰性 TTL 逐出）。

### 5.3 P3——核对过健康的面（对照组，不立项）

- `EventBus`：buffer 500 环形（event-bus.ts:44）✓；listeners 三处订阅（ws-server
  :2049 close 即退订 :2110；cloud-client :275 stop :1651；agent-activator 单例常驻）
  ✓——**无订阅泄漏**。
- 通知账裁到已决 200（session-manager.ts:1378）✓；命令去重 FIFO 1000（:3826）✓；
  recentDispatchClosed 按 ts 裁（:6090）✓。
- Bridge 防抖账上限：sysRate 500（bridge.ts:3071）、orphanProbe 200+30min（:905）、
  recentUserMsgs 内层 >40 按 10min 裁（:1822）✓。
- CloudClient：wbSightings 200+TTL（cloud-client.ts:814）、phones/pairFails/
  pendingAcks/watchPairings 连接与决议生命周期清理（18 处 delete）✓。
- ws-server：连接态随 socket 回收（onlineDeviceIds close 即删 :1836，connUa 用
  WeakMap）✓；maxPayload 1MB 护接收缓冲 ✓。
- 定时器：Bridge per-session 定时器族（streamCap/resumeClosures/verifyTimers/
  stuckFailTimers/submitEnterTimers/injectProbeTimers）在 forget/streamDeltaStop
  全清（:338-389）✓；模块级 interval 均 unref（index.ts:357/:383/:153 等）✓。
- 僵尸/排水嫌疑账有全清扫描（zombieSuspects :14221、drainfixDeadSuspects :13344）✓；
  board-projection 有 LRU 式 cache（:371）✓。

### 5.4 与 DEV-288（issue #366）的互引判读

观察轮对象：生产 relay 0.7.1-test.41 pid 19708，前窗 28h RSS 246→937MB（3.8×），
72h 窗 12-11 晚收窗。画像侧预测：
- 若曲线是**锯齿顶部包络缓涨→平台**：与 P1-1/P1-2 的「窗填满」模型吻合（正常驻留，
  非 leak）——平台应出现在会话窗×logs 稳态处（估数百 MB 内）。
- 若**谷值同步上爬且无平台**：P1/P2 均不足以解释（它们的量级/速率都太小），指向
  本画像未覆盖的动态面（sqlite 缓存、SDK 子进程、V8 外部内存）——届时需要 S4 科目
  heap snapshot 取证（观察轮铁律已列）。
- 本画像的可检验预言：**重启后 relay RSS 应在数天内爬回同量级平台**（窗重填），
  且平台高度与会话数×活跃度相关、与运行天数弱相关——收窗数据可直接对表。

## 6. 建议后续（另开修复单，本批不动手）

1. **win32 进程探测批量化/记忆化**（§4.2）——收益最大最确定（0.4s→µs 级）；
   posix 侧先容器复跑本档确认基线再定。
2. **evict/forget 收口小单**（P1-3＋P2-1/2/3/5/6/7/8）：evictOldSessions 补
   `bridge.forget`＋mgr 侧 per-sid 键清理；twinAuditPairs/transcriptOffsets 入
   forget()；churn 键账统一加惰性 TTL 逐出（sysRate 先例同款）。
3. **DEV-288 收窗对表**：按 §5.4 预言判读；判驻留→关观察；判泄漏→S4 heap 取证单。
4. Linux 容器基线档补录（`bench/README.md` 命令，~30s）——跨平台比值面归档。

## 7. 复跑指引

```bash
cd relay && npm ci
env -u CCR_TOKEN -u CCR_ORG_DIR -u CCR_DATA_DIR -u CCR_PORT -u CCR_STUB_MODE \
  ./node_modules/.bin/tsx ../bench/relay-core.bench.ts            # 全量 ~60s
# 详细参数/容器跑法/环境口径：bench/README.md
```

---
*署名：deck / Orca（性能基准线批，2026-12-09）。基线数据为本机首档，跨机比较遵循
§2.3 口径。*
