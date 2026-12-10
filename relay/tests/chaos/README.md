# chaos —— 混沌/故障注入套件（relay↔agent↔console 链路）

> 2026-12-09 首轮（Orca chaos 线）；2026-12-10 二轮扩三面（派单队列盘满/本地假云桥/
> 10min 心跳全程）；2026-12-10 三轮扩一面（组帽排队）；2026-12-10 四轮 G3 修批
>（gcap 增 LD.G3 断言族——回执复活×收口边排水竞速红绿证）。八场景 × 「场景→注入
> →观察→恢复验证→红绿证」五段式；基线报告：`docs/night-audit/chaos-baseline-2026-12-09.md`
>（首轮四类＋文末二轮三节/三轮一节/四轮一节续记）。

## 跑法

**标准入口（容器隔离，本地与 CI 同源）**——需要 Docker：

```bash
bash relay/tests/chaos/chaos-run.sh                       # 全八场景
bash relay/tests/chaos/chaos-run.sh kill9 config          # 场景子集（kill9|netcut|diskfull|config|dqfull|cloudb|heartbeat|gcap）
npm run test:chaos-all                                    # 同上（relay/ 下）
```

首跑 `docker build` 烤 deps 层约 6 分钟（lockfile 漂移时重跑 build）；场景本体
kill9 ~10s / netcut ~2min（含 65s 半开窗）/ diskfull ~30s / config ~10s /
dqfull ~15s / cloudb ~35s / heartbeat ~90s（含 65s 真节律锚腿）/ gcap ~2min
（含 ~30s TTL 撤单窗）。

**裸 Linux 直跑**（kill9/config/cloudb/heartbeat 不需要特权面；netcut 需
iptables+NET_ADMIN，diskfull/dqfull 需 `CHAOS_FULL_DIR` 指向限额挂载——缺能力
=红跳过不假绿）：

```bash
cd relay && npm run test:chaos-kill9 && npm run test:chaos-config
CHAOS_FULL_DIR=/path/to/limited/tmpfs npm run test:chaos-diskfull
```

CI 可选档：`.github/workflows/chaos.yml`（workflow_dispatch 手动触发，不进必跑
矩阵——relay.yml 零增量）。键登记在 `relay/tests/ci.json` **quarantine** 层；例外
`test:chaos-config`（C1 修复后 2026-12-10 迁 **watch** 层——本地/容器盯守腿，
sweep:watch 或 `chaos-run.sh config` 跑）。

## 八场景

| 场景 | 文件 | 注入 | 核心恢复断言 |
|---|---|---|---|
| ① 杀进程中途 | `chaos-kill9.ts` | K1: agent 子进程 stall 挂起中 `kill -9`；K2: relay 本体 `kill -9`（agent 留活=孤儿） | K1: pid 死透面 resume 放行、换代不叠实例；K2: 陈锁接管(#37)+孪生守卫拦孤儿活期间 resume（PR #392 语义）+孤儿清场后放行 |
| ② 断网/半开 | `chaos-netcut.ts` | N1: 四元组 silent DROP（半开，65s>2 心跳轮）；N2: 端口级 DROP（黑断） | N1: 对照腿不受外溢、relay 不 terminate、摘规则原地复活+黑洞期消息延迟送达；N2: 新连接超时（非快失败）+恢复即 SNAPSHOT |
| ③ 盘满 | `chaos-diskfull.ts` | 16MB tmpfs 逐级榨干至 ENOSPC（**只写限额挂载，绝不碰宿主盘**——硬红线） | 服务连续性（广播照发/PONG 到）+追加写跨尾页冻结（静默丢失红证）+释放自愈（零重启）+满盘冷启/热启 fail-fast 面 |
| ④ 配置损坏 | `chaos-config.ts` | C1 空 token / C2 垃圾锁 / C3 events 尾行截断 / C4 坏 JSON 队列 / C5 垃圾 last-cwd | 损坏不炸启动、完好前缀重建、污染不透传；**C1 已修（#414：loadConfig 空/截断 token 重生成＋启动非空 fail-closed 闸）——现为回归绿面（ci.json watch 层）** |
| ⑤ 派单队列盘满（二轮） | `chaos-dqfull.ts` | 编制触顶编排（stall worker 派到帽满）＋**ORG 落限额 tmpfs**——排队写穿 `dispatch-queue.json` 打在 ENOSPC 上（首轮只烧了 DATA/events 面） | ACK 仍 queued:true（内存权威受理）＋退避梯 1s/4s/16s×3 error 高噪＋盘上恒旧态＋梯内释放重试补写（W-RESTARTDESIGN ⑥ 绿证）＋ org满≠data满 面隔离＋**梯尽重启零丢单（#427 已修：写穿失败即落 dataDir 影子副本，boot 对账补账——Q2.8/Q4.4/Q4.5 绿证）** |
| ⑥ 本地假云桥（二轮） | `chaos-cloudb.ts` | 进程内 **stub 假桥**（协议同形 cloud-bridge：/cloud 升级＋{to,data} 转发＋hb_ack＋ROUTE_MISS）可控故障钮：断连/停听/黑洞（协议 pong 照答应用帧全吞）/miss/延迟——**零接触生产桥**（CCR_CLOUD_URL 指向 127.0.0.1 stub） | 断连降级（LAN 零受累）＋down 窗退避爬档→probe 快路径提前唤醒（DEV-205）＋断窗事件 hello last_seq 补账（全量/增量两态）＋miss×3 park→hello unpark＋黑洞 app-hb 判死（#146：协议 pong 骗不过应用层探活）＋延迟容忍 |
| ⑦ 10min 心跳全程（二轮） | `chaos-heartbeat.ts` | 客户端 `autoPong:false`（App 冻结/后台停摆形态——OS 活 TCP 活事件循环死，与 N1 网络黑洞互补）烧穿 #85 心跳容忍窗；**加速时钟口径**：`CCR_WS_HEARTBEAT_MS=400` 只压 tick，LIMIT=20 与判死逻辑零改动（20 轮≈8.4s≡10min 窗全程），另配缺省 30s 拍 65s 真节律锚 | 静默腿 17+ 轮不早杀→第 21 拍 terminate（close 1006 硬掐无 close 帧）＋12 轮处解冻原地复活（miss 归零＋功能完好）＋对照组全程存活＋烧穿后重连即 SNAPSHOT |
| ⑧ 组帽排队面（三轮；四轮 G3 修批） | `chaos-gcap.ts` | 建组＋`cap-set` 组级 headcount_cap=2 编制编排（stall worker 占席）烧 **enqueueCapDispatch 组帽分支**（dqfull 只烧全局帽）：触顶受理/调帽·除名释放/patrol 刀2 TTL 撤单（加速口径）/ORG 落限额 tmpfs 满盘写穿；**LD 段**低全局帽 3 烧 Leader 驻留席边界（恒占算术/kill 释放/FIFO 竞争/换代回占）；**LD.G3 段**（四轮）kill w1→failed 回执注入复活 Leader×收口边排水竞速（sweep 关） | 撞组帽 ACK queued:true seats-busy（台账 cap-queue＋真态分叉文案）＋cap-set/除名释放即排水（同 id 收敛 running＋入编）＋TTL 撤单驱逐（boardtruth 审计）＋满盘 ACK 仍受理/梯内补写/台账不对称＋Leader spawned=cap−1、释放席流向排队单（CHAOS-G3 修：kill 边收口即排水）、新到者排队（FIFO 公平）、回执复活回合收口接续排队单（LD.G3.3 红绿证）、换代回占 running 4>cap |

## 构件

- `chaos-harness.ts` —— 共享底座：真 relay 子进程（tsx 两层 pid，`relay.lock` 为
  身份锚）、console 腿（生产握手 `/ws?token=&last_seq=`）、断言账本 Recorder（JSON
  报告落 `reports/`）、events.ndjson 直读。
- `fake-cli.js` —— 「真 agent」腿：经 `CC_DECK_CLAUDE_PATH` 被 SDK 以 node 子进程
  拉起，stream-json 协议同形（init/assistant/result + control_response）。会话 cwd
  下 `.chaos-fake.json` **每回合重读**控制形态：`{mode:"stall"}` 回合挂起（kill
  目标态/占席态）、`{mode:"normal"}` 正常收口、`{keepAlive:true}` relay 死后不退
  （孤儿形态）。台账 `CHAOS_LOG` 每行带 pid——「事务中途」红证源。
- `chaos-cloudb.ts` 内嵌 **StubBridge**（假云桥）＋ **FakePhone**（tweetnacl 密封
  手机腿，`src/e2e.js` 同源 seal/unseal）——二轮云桥面全链构件，零外部依赖。
- `Dockerfile` + `chaos-run.sh`（宿主驱动）+ `run-container.sh`（容器内编排）——
  注入能力面：`--cap-add=NET_ADMIN`（iptables）、`--tmpfs /chaos-fs:size=16m`（盘满
  限额）、`--init`（kill -9 僵尸回收保真）。
- `reports/`（gitignored）—— 每场景 JSON（逐断言明细）+ `summary.txt`。

## 红线（写死在构件里）

- 一切注入只在容器/本套件自起子进程/限额 tmpfs：**不写真写满宿主盘**
  （diskfull/dqfull 无 `CHAOS_FULL_DIR` 即红跳过）、**不碰生产 relay/云桥**
  （harness 缺省 `CCR_CLOUD_URL=""` 钉死云桥禁用；cloudb 场景显式指向**本套件进程内
  127.0.0.1 stub 桥**）、**只杀自起进程**（kill 对象一律来自本套件的 spawn/lock 解析）。
