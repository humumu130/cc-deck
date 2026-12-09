# chaos 线首轮基线 —— 四类注入行为画像（2026-12-09）

> Orca chaos 线首轮（任务：relay↔agent↔console 链路 harness 级 chaos 测试线）。
> 套件入口 `relay/tests/chaos/`（跑法见其 README）；本档=首轮实测行为基线：每类
> 注入的**恢复/部分恢复/不恢复**结论＋源码锚点＋findings 清单。复跑对账：容器内
> 逐断言 JSON 落 `relay/tests/chaos/reports/`（gitignored），`summary.txt` 汇总。
>
> 环境：Docker node:22-bookworm-slim + `--init` + `--cap-add=NET_ADMIN` +
> `--tmpfs /chaos-fs:size=16m`；relay 以 tsx 真子进程直跑 `src/index.ts`，agent 腿
> = `fake-cli.js`（SDK stream-json 同形，`CC_DECK_CLAUDE_PATH` 拉起——真 pid 可杀），
> console 腿 = ws 生产握手。**一切注入只落容器/限额 tmpfs/自起子进程**（红线兑现：
> 宿主盘零写入、云桥恒禁用 `CCR_CLOUD_URL=""`、生产 relay 19708〔DEV-288〕零接触）。

## 总览

| # | 注入类 | 首轮判定 | 一句话结论 |
|---|---|---|---|
| ① | 杀进程中途（agent/relay） | **恢复 ✓** | 双向符合设计：agent 死=翻态+放行换代；relay 死=陈锁接管+孪生守卫拦孤儿 resume，孤儿清场后闭环（PR #392 语义实证） |
| ② | 断网/半开 | **恢复 ✓（含设计性容忍）** | 半开 65s 原地复活零重连；黑断恢复即 SNAPSHOT；黑洞期消息延迟送达（实测 40.5s，TCP 重传退避形态）不丢 |
| ③ | 盘满 | **部分恢复** | 在线服务连续性 ✓＋释放后零重启自愈 ✓；但追加写静默弱化（广播到而落不下、释放后不回补）＋满盘启动 fail-fast（冷/热双面） |
| ④ | 配置损坏 | **大分恢复 ✓＋1 个 fail-open** | 锁/事件流/队列/粘滞位四损坏面全部安全回落；**token 截断为空=鉴权 fail-open（C1，P1 finding；已修 #414，2026-12-10——空值重生成＋启动非空闸，C1 断言转绿）** |

首轮计数：kill9 28 ok/0 red；netcut 18 ok/0 red；diskfull 16 ok/0 red；config
16 ok/2 red（两红=C1 finding 故意钉红，修复即绿）。

---

## ① 杀进程中途（chaos-kill9）

### K1 agent 子进程事务中途 kill -9

- **场景**：会话回合 stall 挂起（assistant 已发、result 缺席——fake-cli 台账红证
  「事务中途」），`kill -9` agent 真子进程。
- **观察**：relay 不陪葬（单会话死≠进程死）；console 收到
  `SESSION_ERROR{"message":"Claude Code process terminated by signal SIGKILL"}`——
  失败面**用户可见**，无静默。
- **恢复验证**：`state.cli_pid` 死透 → `sessionTwinWhy` 判 `null`（A4 判据：
  pid 已死=无孤儿放行）→ 续跑消息直接接、换代实例新 pid、全程零孪生日志。
  两代 cli_pid 不重叠、kill 在前 spawn 在后（无双活窗口）。
- **锚点**：`src/lifecycle/revive.ts`（sessionTwinWhy）；agent-adapter pump 的
  stream-error → onTurnEnd(false) 面（`src/agent-adapter.ts:702-720`）。

### K2 relay 本体 kill -9、agent 留活（1104 撞车三部曲形态 / PR #392 被测面）

- **场景**：agent `keepAlive`（relay 死管道关不退场=detached 孤儿）；只杀 relay
  真身（tsx 两层：`relay.lock` 内 pid 为准——wrapper 死不算）。孤儿活、陈锁在。
- **观察与恢复链**（五步全绿）：
  1. 重启 → 单实例锁验活发现死 pid → `已死（信号验证，陈旧锁——#37）接管继续`
     （`src/index.ts:96` 面）→ 端口复用就绪；
  2. console 重连 → SNAPSHOT 从 `events.ndjson` 完好前缀重建会话（回放源有效；
     中断 WORKING 回放为 DONE 态＋「发送消息即可继续」族语义）；
  3. **孤儿活期间** resume 被孪生守卫拦：ack 干净拒绝——`会话进程已断且无法自动
     恢复，消息未投递：同 sid 已有活进程（orphan-…）`；零新 spawn；孤儿不被误杀
     （守卫只拦不杀，renewable 面才杀旧——`#390` E 组语义）；
  4. 孤儿清场（kill -9）→ resume 放行；
  5. 换代实例新 pid、回合收口——**孤儿回收语义闭环**。
- **结论**：PR #392（W-SESSIONMUTEX 孪生守卫）在 harness 级真链上行为符合设计。

## ② 断网/半开（chaos-netcut）

### N1 半开（四元组 silent DROP，65s > 2 心跳轮）

- **注入**：lo 面按受害腿本地源端口双向 DROP（无 RST/FIN——真半开形态）。
- **观察**：受害腿零 close/error 上抛（静默黑洞）；**对照腿全程健康**（单连接
  黑洞不外溢，relay 事件循环不堵）；relay 跨 2 心跳轮不 terminate 受害腿
  （`HEARTBEAT_MISS_LIMIT=20`＝10min 容忍，`src/ws-server.ts:369`——手机后台停摆
  不误杀的设计面，本轮只验 2 轮不杀，10min 全程未烧墙钟）。
- **恢复验证**：摘规则后**原地复活**（不重连即恢复收发——miss 归零语义）；黑洞期
  发出的消息延迟送达不丢（实测 **40.5s** 到达——TCP 重传退避（RTO 指数回退）把
  未 ACK 帧补投，**基线数据点**：黑断窗后首帧延迟可达数十秒，端上体验=「卡一下
  然后连收」）。
- **锚点**：心跳 sweep `src/ws-server.ts:2062-2077`；PING/PONG 应用层心跳
  （`ws-server.ts:1980` PING 分支）。

### N2 黑断（端口级 DROP）

- **注入**：relay 端口双向 DROP——新连接 SYN 静默丢弃。
- **观察/恢复**：黑洞期新 connect **超时**（静默丢弃形态，非 ECONNREFUSED 快失败
  ——断网与端口死的可辨识差异）；relay 本体健康；摘规则后新连接立即成功且拿到
  SNAPSHOT；**存量连接跨黑断窗存活**且恢复收发（连接韧性）。

## ③ 盘满（chaos-diskfull）——部分恢复

活教材：2026-12-09 20:0x 宿主 C: 0MB 可用事件（生产实况=追加写静默弱化族）；
`docs/pipeline-audit.md:158` 旧账「dispatch-queue 落盘失败 warn 后无重试」已由
W-RESTARTDESIGN ⑥ 收编为原子写+指数退避（本场景不重复验证该面——队列写入触发
需编制触顶编排，留二轮）。

- **注入**：DATA 落 16MB 限额 tmpfs，逐级榨干（64KB→1B）至 ENOSPC（新名 canary
  双证）。**红线兑现：宿主盘零风险——只写限额挂载**。
- **页粒度语义（首轮新知）**：榨干后**既有文件尾页（≤4KB）余量仍可吃少量追加**
  ——events.ndjson 冻结前实测有 1-4 拍「尾页缓冲期」（每拍 ~800B 帧照落）。套件
  以「驱赶回合至尺寸稳定」定冻结点，红证取稳定拍「console 收帧 × 盘上无 seq」。
- **观察**：满盘期**服务连续性 ✓**——回合照收口、WS PONG 照答、relay 不崩
  （EventBus.emit 的落盘 catch 吞面保住了在线广播，`src/event-bus.ts:47-53`）；
  但追加写静默弱化：广播到而落不下的帧，**释放后也不回补**（不可逆静默丢失——
  与 pipeline-audit:158 同族、events 流版本）。
- **恢复验证**：删填充物 → canary 即复写 → 新事件重新落盘（**零重启自愈 ✓**）。
- **启动面**：满盘冷启（无 token）fail-fast——进程退出 code=1＋ENOSPC 栈可见
  （非僵尸）；满盘热启（存量 token）**同样 fail-fast**（现状记录：启动期种子写
  ——雇员家 CLAUDE.md/settings——无吞面，改善候选：启动关键路径写失败降级为
  无种子启动）。
- **锚点**：`src/event-bus.ts:47-53`（appendLine catch 吞）、`src/history.ts:182`
  （同步追加写）、`src/config.ts:92-97`（首启 token 写）、`src/index.ts:112-114`
  （锁写 try/catch 吞）。

## ④ 配置损坏（chaos-config）

| 面 | 注入 | 行为基线 | 判定 |
|---|---|---|---|
| C1 | token 截断为空 | `loadConfig` 读空文件得 `token=""`；鉴权比较 `(get("token") ?? "")` 对**无凭据请求**（null→""）空对空相等=**放行**：HTTP 200＋WS upgrade 双面 | **fail-open（P1 finding，红钉）** |
| C2 | relay.lock 垃圾（非数字/二进制） | `Number→NaN→跳过验活→接管重写自家 pid`；不堵门 | 恢复 ✓ |
| C3 | events.ndjson 尾行截断 | 损坏行跳过、完好前缀重建会话；截断后新事件照常追加；**但新帧接在残行尾=拼行，二次重启该行整体不可解析**（实测追加窗 12 帧丢 1） | 部分恢复（记录性 finding：双重启放大） |
| C4 | dispatch-queue.json 截断 | 坏 JSON 容忍为空态（读侧防御），boot 不炸、服务照常 | 恢复 ✓ |
| C5 | last-cwd 二进制垃圾 | 启动容忍；无 cwd 建会话走污染粘滞位——**污染串被洗**（CREATED.cwd 落 /root 家目录兜底），会话正常终态不挂起 | 恢复 ✓ |

- **锚点**：C1 `src/config.ts:90-97`＋`src/ws-server.ts:1732`（upgrade 鉴权行）/
  `:767`（HTTP 同型）；C2 `src/index.ts:87-96`；C3 `src/history.ts:18-34`
  （loadEvents 损坏行跳过）＋ `:182`（appendLine 追加不截残行）；C4
  `src/dispatch-queue.ts:31-38`；C5 `src/config.ts:103-107`（三级来源）。

## findings 清单（首轮产出，修复后对应断言自然转绿）

| id | 级 | 内容 | 建议落点 |
|---|---|---|---|
| CHAOS-C1 | **P1** | **token 文件截断为空=鉴权 fail-open**（HTTP+WS 无凭据放行）。触发链：盘满/截断把 `data/token` 打空 → `loadConfig` 吃 "" → `?? ""` 比较空对空。真实威胁面：LAN 内任意设备无凭据全权（会话/命令/配置读写）。**已修（#414，2026-12-10）**：loadConfig 空/截断重生成（token+bridge-token 双面）＋index 启动非空 fail-closed 闸；C1 红绿证=未修 17ok/5red → 修后 23ok/0red（容器双跑），test:chaos-config 迁 watch 层 | `loadConfig`：token 文件存在但 trim 后为空 → 视为损坏，重生成并打高危日志（或拒启动）；两比较面（ws upgrade/http）叠空值拒判 |
| CHAOS-D1 | P2 | events.ndjson 盘满静默丢失不可逆（广播到而落不下、释放不回补）——重启回放缺口，手机/网页「历史少了」的根因族 | 二轮议题：落盘失败计数器＋恢复后补写标记帧（端上可提示「此窗历史缺失」）；非阻塞改造 |
| CHAOS-D2 | P3 | 满盘热启 fail-fast：存量 token 也起不来（启动种子写无吞面） | 启动关键路径写失败降级为无种子启动（种子是增强不是门槛——同 relay.lock 先例） |
| CHAOS-C3 | P3 | events 尾行截断+新追加=拼行，二次重启窗内帧全丢（双重启放大） | appendLine 前若末字节非 \n 先补换行（或截残行）——一处小改 |

## 二轮候选（本轮明示不做）

- dispatch-queue 盘满面（W-RESTARTDESIGN ⑥ 原子写+退避）需编制触顶编排触发——
  单独立场景。
- 云桥断连面（relay↔cloud）——本套件红线禁连生产桥，需本地起 cloud-bridge 假桥
  （test-cloud 基建可复用）后注入。
- 10min 心跳容忍全程烧穿验证（netcut N1 只验 2 轮）——可选长档。
- 手机端退避表（expo-app）为端上面，另线（test-halfconn/test-reconnect 已覆盖
  单元面）。
