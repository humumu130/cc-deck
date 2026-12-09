# bench/ —— relay 核心路径基准 harness

> 性能基准线批（2026-12-09，Jarvis 派活）：relay 热路径可复跑微基准＋基线数据成档。
> 方法论/结论/内存画像见 **docs/perf-baseline-2026-12-09.md**（主报告）。

## 文件

- `relay-core.bench.ts` —— 唯一入口，7 套件 25 基准（tsx 直跑，无 watcher 无 CI 依赖）。
- `baselines/baseline-<日期>.<标签>.json` —— 机器可读基线（含环境元数据、样本数、离散度）。
- `baselines/baseline-<日期>.<标签>.md` —— 人读表（由 JSON 生成，勿手改）。

## 跑法

```bash
# Windows（Git Bash）／Linux ／ macOS 通用
cd relay
npm ci                       # 依赖未装时
env -u CCR_TOKEN -u CCR_ORG_DIR -u CCR_DATA_DIR -u CCR_PORT -u CCR_STUB_MODE \
  ./node_modules/.bin/tsx ../bench/relay-core.bench.ts

# 常用参数
#   --suite eventbus,history,dispatch-lock,turnspool,twin-guard,bridge-pure,transcript-delta
#   --rounds 5          # 中位轮降噪轮数
#   --out <dir>         # JSON 落点（缺省 bench/baselines/）
#   --tag <标签>        # 文件名环境标签（缺省 <platform>-<host>）
```

注意：**必须用 `./node_modules/.bin/tsx` 直跑**。`npx tsx` 会命中全局缓存里的 tsx，
模块解析不到 `relay/node_modules`（@anthropic-ai/claude-agent-sdk 等）直接崩。

### Linux 容器同源跑法（跨机对比用）

Windows 本机与 Linux CI 的**绝对值不可比**（见下「环境口径」）；要出 Linux 档基线，
用容器跑一份：

```bash
docker run --rm -v "$(pwd):/repo" -w /repo node:22 bash -lc '
  cd relay && npm ci --no-audit --no-fund &&
  env -u CCR_TOKEN -u CCR_ORG_DIR -u CCR_DATA_DIR -u CCR_PORT -u CCR_STUB_MODE \
    ./node_modules/.bin/tsx ../bench/relay-core.bench.ts --tag linux-container'
```

CRLF 坑（先例：flake 路 12-09）：仓库 `core.autocrlf=true` 下 Windows 工作区检出为
CRLF；容器内 tsx 解析 .ts 不受影响（TS 词法器吃 CRLF），但**若往容器挂 .sh 脚本必须
保证 LF**。bench harness 全部为 .ts，无此问题。

## 环境口径（读数前必看）

1. **绝对值只与同机同 Node 大版本可比**。CPU 主频/缓存/page cache/文件系统/杀毒软件
   过滤器全部进数——本仓首档基线（win32，NTFS+Defender）的同步 fs 开销比 Linux
   常态高 1~2 个数量级（appendFileSync ≈ 400µs/条 vs Linux 典型 ~10µs）。
2. **跨机/跨平台看比值不看绝对值**：流式 vs 三遍的加速比、probe 与查表的千倍差、
   cv（离散度）形态，这些是结构性的；µs 级绝对值是机器的。
3. fs 类基准（eventbus/turnspool/dispatch-lock/transcript）在 Windows 上跑建议关掉
   其他重 IO 任务；两次全量跑之间 ±30% 的 fs 型漂移属正常（首档两跑实测）。
4. 纯 CPU 类基准（twin-guard 查表/bridge-pure）跨机漂移小（同轮内 cv 4~12%）。

## 方法论（对齐 relay/scripts/bench-read-mode.ts 先例）

- **冷样本单独计时弃出统计**：首次调用含 fs 冷缓存/JIT 解释态。
- **热样本 ROUNDS 轮 × N 次，取中位轮**报 P50/P95/mean/cv——单轮微基准分布受调度
  噪声主导，多轮中位降噪。
- **批式吞吐**（emit/spool/lock 循环）以「一批 N 次操作」为计时单位，per-op=批均摊；
  单操作微基准（读锁/查表/probe）逐次计时。
- **进程内启动即清洗全部 `CCR_*` env**；fixture 全部 `mkdtemp` 临时目录，跑完即清，
  生产 `~/.cc-deck` 与 8787 端口零触达；`relay/src` 零改动（只 import 现有函数）。
- ms 级昂贵操作（cliHostAlive 探测=spawn 子进程）样本数压到 10×2 轮，防总时长爆炸。
- **cliHostAlive 探测口径**（修项一批后）：twin-guard 套件的「冷」行用 `CCR_PROBE_TTL_MS=0`
  关掉映像/锚事实记忆化（=修前全价形态）；死 pid 行走 kill(0) ESRCH 短路（与记忆化无关的
  恒快路径）；「revive 扫描」行模拟 autoRevive 候选研判形态（多死 pid＋少数活 pid 带锚）。

## 套件选点（为什么是这七个）

| 套件 | 被测面 | 生产对应 |
|---|---|---|
| eventbus | `EventBus.emit`（buffer+落盘+订阅者）与 `replayAfter` | 每帧事件扇出核心；重连补发扫描 |
| history | `bootReplayFile` 流式 vs 旧三遍；`compactEventsFile` | boot 重放；6h 运行期压缩批 |
| dispatch-lock | `acquire/claim/read/scanClear` | 派单 worktree 互斥锁面（W-ORG-DEFECTS） |
| turnspool | spool 写档与 drain 消费 | #199 断电窗外报补账（turn-spool/*.jsonl） |
| twin-guard | `twinAuditPairs` 查表＋`sessionTwinWhy`＋`cliHostAlive` | W-SESSIONMUTEX 孪生守卫（revive 扫描/bridge pid 分支） |
| bridge-pure | `deriveStreamFrame`/`mapBridgeActivity` | bridge 每事件/每流帧纯变换 |
| transcript-delta | stat+偏移读+行扫（pushAssistantTexts 同形） | 外部会话转录 5s 轮询增量读 |

`SessionManager.dispatchWorker`/`drainDispatchQueue` 整链未直接入 harness：其成本由
上表可分解（org/projects 状态文件读取已有 bench-read-mode.ts 基线 + 本档 dispatch-lock
+ eventbus），完整链需要 org+agent 进程 fixture，伪 stub 测出的数字不代表真实成本
（诚实性取舍，详见主报告 §5）。

## CI 口径

bench **不进 CI 必跑面**（194 项 checks 不受影响）。跨平台基线用上面的容器命令人工
触发归档；如未来要挂 workflow_dispatch 手动 job，预算：全量 ~60s（Windows）/ ~30s
（Linux 容器预估），单机单并发。
