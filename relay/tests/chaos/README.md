# chaos —— 混沌/故障注入套件（relay↔agent↔console 链路）

> 2026-12-09 首轮（Orca chaos 线）。四类注入 × 「场景→注入→观察→恢复验证→红绿证」
> 五段式；首轮基线报告：`docs/night-audit/chaos-baseline-2026-12-09.md`。

## 跑法

**标准入口（容器隔离，本地与 CI 同源）**——需要 Docker：

```bash
bash relay/tests/chaos/chaos-run.sh              # 全四场景
bash relay/tests/chaos/chaos-run.sh kill9 config  # 场景子集
npm run test:chaos-all                           # 同上（relay/ 下）
```

首跑 `docker build` 烤 deps 层约 6 分钟（lockfile 漂移时重跑 build）；场景本体
kill9 ~10s / netcut ~2min（含 65s 半开窗）/ diskfull ~30s / config ~10s。

**裸 Linux 直跑**（kill9/config 不需要特权面；netcut 需 iptables+NET_ADMIN，
diskfull 需 `CHAOS_FULL_DIR` 指向限额挂载——缺能力=红跳过不假绿）：

```bash
cd relay && npm run test:chaos-kill9 && npm run test:chaos-config
CHAOS_FULL_DIR=/path/to/limited/tmpfs npm run test:chaos-diskfull
```

CI 可选档：`.github/workflows/chaos.yml`（workflow_dispatch 手动触发，不进必跑
矩阵——relay.yml 零增量）。键登记在 `relay/tests/ci.json` **quarantine** 层；例外
`test:chaos-config`（C1 修复后 2026-12-10 迁 **watch** 层——本地/容器盯守腿，
sweep:watch 或 `chaos-run.sh config` 跑）。

## 四类注入

| 场景 | 文件 | 注入 | 核心恢复断言 |
|---|---|---|---|
| ① 杀进程中途 | `chaos-kill9.ts` | K1: agent 子进程 stall 挂起中 `kill -9`；K2: relay 本体 `kill -9`（agent 留活=孤儿） | K1: pid 死透面 resume 放行、换代不叠实例；K2: 陈锁接管(#37)+孪生守卫拦孤儿活期间 resume（PR #392 语义）+孤儿清场后放行 |
| ② 断网/半开 | `chaos-netcut.ts` | N1: 四元组 silent DROP（半开，65s>2 心跳轮）；N2: 端口级 DROP（黑断） | N1: 对照腿不受外溢、relay 不 terminate、摘规则原地复活+黑洞期消息延迟送达；N2: 新连接超时（非快失败）+恢复即 SNAPSHOT |
| ③ 盘满 | `chaos-diskfull.ts` | 16MB tmpfs 逐级榨干至 ENOSPC（**只写限额挂载，绝不碰宿主盘**——硬红线） | 服务连续性（广播照发/PONG 到）+追加写跨尾页冻结（静默丢失红证）+释放自愈（零重启）+满盘冷启/热启 fail-fast 面 |
| ④ 配置损坏 | `chaos-config.ts` | C1 空 token / C2 垃圾锁 / C3 events 尾行截断 / C4 坏 JSON 队列 / C5 垃圾 last-cwd | 损坏不炸启动、完好前缀重建、污染不透传；**C1 已修（#414：loadConfig 空/截断 token 重生成＋启动非空 fail-closed 闸）——现为回归绿面（ci.json watch 层）** |

## 构件

- `chaos-harness.ts` —— 共享底座：真 relay 子进程（tsx 两层 pid，`relay.lock` 为
  身份锚）、console 腿（生产握手 `/ws?token=&last_seq=`）、断言账本 Recorder（JSON
  报告落 `reports/`）、events.ndjson 直读。
- `fake-cli.js` —— 「真 agent」腿：经 `CC_DECK_CLAUDE_PATH` 被 SDK 以 node 子进程
  拉起，stream-json 协议同形（init/assistant/result + control_response）。会话 cwd
  下 `.chaos-fake.json` **每回合重读**控制形态：`{mode:"stall"}` 回合挂起（kill
  目标态）、`{keepAlive:true}` relay 死后不退（孤儿形态）。台账 `CHAOS_LOG` 每行
  带 pid——「事务中途」红证源。
- `Dockerfile` + `chaos-run.sh`（宿主驱动）+ `run-container.sh`（容器内编排）——
  注入能力面：`--cap-add=NET_ADMIN`（iptables）、`--tmpfs /chaos-fs:size=16m`（盘满
  限额）、`--init`（kill -9 僵尸回收保真）。
- `reports/`（gitignored）—— 每场景 JSON（逐断言明细）+ `summary.txt`。

## 红线（写死在构件里）

- 一切注入只在容器/本套件自起子进程/限额 tmpfs：**不写真写满宿主盘**
  （diskfull 无 `CHAOS_FULL_DIR` 即红跳过）、**不碰生产 relay/云桥**
  （harness 恒设 `CCR_CLOUD_URL=""` + 隔离 `CCR_DATA_DIR/CCR_ORG_DIR` tmp 目录）、
  **只杀自起进程**（kill 对象一律来自本套件的 spawn/lock 解析）。
