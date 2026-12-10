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

## 二轮候选（首轮备案——已于 2026-12-10 二轮全部落地，见下方二轮三节）

- dispatch-queue 盘满面（W-RESTARTDESIGN ⑥ 原子写+退避）需编制触顶编排触发——
  **已落地＝⑤ chaos-dqfull**。
- 云桥断连面（relay↔cloud）——本套件红线禁连生产桥，需本地起假桥后注入——
  **已落地＝⑥ chaos-cloudb（进程内 stub 桥，非 cloud-bridge 真桥——注入钮 finer）**。
- 10min 心跳容忍全程烧穿验证（netcut N1 只验 2 轮）——**已落地＝⑦ chaos-heartbeat
  （加速时钟口径，未烧 10min 墙钟全窗）**。
- 手机端退避表（expo-app）为端上面，另线（test-halfconn/test-reconnect 已覆盖
  单元面）——**仍留端上线**。

---

# chaos 线二轮基线 —— 三面扩容（2026-12-10 续记）

> Orca chaos 线二轮（任务：按首轮「二轮候选」扩混沌面）。三场景入
> `relay/tests/chaos/`（chaos-dqfull / chaos-cloudb / chaos-heartbeat），沿用首轮
> harness 与五段式；跑法/登记见套件 README。环境同首轮（Docker node:22-bookworm-slim
> ＋--init＋NET_ADMIN＋16m tmpfs）。红线兑现不变：注入只落限额 tmpfs/自起子进程/
> 进程内 stub 桥（云桥面零出网零接触生产桥，CCR_CLOUD_URL 显式指向 127.0.0.1 stub）。

## 二轮总览

| # | 注入类 | 二轮判定 | 一句话结论 |
|---|---|---|---|
| ⑤ | dispatch-queue 盘满 | **部分恢复（梯内恢复 ✓／梯尽重启丢单）** | ACK 恒 queued 受理（内存权威）＋退避梯 1s/4s/16s×3 高噪在案；梯内释放→重试补写绿证，梯尽后重启丢单红证（仅日志留痕）——W-RESTARTDESIGN ⑥ 实测闭环。**［#427 已修（2026-12-10）：写穿失败即落 dataDir 影子副本＋boot 对账补账——「梯尽重启丢单」翻绿（chaos-dqfull Q4.4 零丢单绿证），本行红证存档为修前基线** |
| ⑥ | 本地假云桥全链 | **恢复 ✓（多故障形态）** | 断连/停听/黑洞/miss/延迟五钮全过：降级面 LAN 零受累＋probe 快路径唤醒（DEV-205）＋断窗 seq 补账（全量/增量）＋miss×3 park→hello unpark＋黑洞走 #146 应用层判死（协议 pong 骗不过） |
| ⑦ | 10min 心跳全程 | **设计符合 ✓** | 加速时钟口径（tick 400ms×LIMIT 20≡10min 窗）＋真节律锚：17+ 轮不早杀→第 21 拍 terminate(1006)；12 轮处解冻原地复活（miss 归零＋功能完好）——#85 两态承诺实证 |

二轮计数：dqfull 27 ok/0 red（~11s）；cloudb 24 ok/0 red（~33s）；heartbeat
14 ok/0 red（~86s，含 65s 真节律锚腿）。

## ⑤ dispatch-queue 盘满（chaos-dqfull）

- **注入**：编制触顶编排——stall 形态真 worker（fake-cli 只回 assistant 不回
  result=恒 WORKING 占席）逐笔派到全局并发帽（CCR_WORKER_CONCURRENCY_CAP=3）满，
  末笔走「排队不拒收」分支打穿 `<orgDir>/dispatch-queue.json`；ORG 落 16MB 限额
  tmpfs 逐级榨干至 ENOSPC，DATA 留正常盘（面隔离对照）。
- **行为基线**：
  - 满盘窗撞帽派单 **ACK 仍 queued:true seats-busy**（session-manager 全局帽
    排队分支无视落盘结果——内存权威受理，服务不拒单）；
  - 退避梯实测：第 1 次写穿失败 warn（1s 后重试）→ 第 2 次（4s）→ 第 3 次
    **error 高噪「写穿失败 x3…重启将丢」**（dispatch-queue.ts W-RESTARTDESIGN ⑥
    的原子写+指数退避——静默弱化不可再现面在案）；
  - 盘上恒旧态：满窗入队单不落 dispatch-queue.json（内存/盘面分叉红证）；
  - 服务连续性：relay 不崩、WS PONG 照答、普通会话照常建/收口；
  - **面隔离红证**：同窗 events.ndjson＋chain-audit.jsonl（DATA，正常盘）照写
    ——org 满 ≠ data 满 的落盘拓扑实测；
  - **梯尽重启丢单红证**：x3 后无 timer，释放空间也无人补写 → kill+重启 →
    满盘窗 ACK 收下的 queued 单**蒸发**（仅 x3 error 日志留痕）；对照：健康盘期
    排队单跨重启 reloadDispatchQueue 重载在队（持久化链完好）——丢单/持久化
    成对可见。**［#427 已修（2026-12-10）：写穿失败即落 dataDir 影子副本
    （dispatch-queue.shadow-*.json），boot reconcileDispatchQueueShadow 对账补写——
    本红证存档为修前基线，chaos-dqfull Q4 断言已翻「梯尽重启零丢单」绿证］**；
  - **梯内恢复绿证**：首退避拍（1s）内释放 → 重试定时器携最新 items 补写成功
    （无新派单、文件即含该单）且不触发 x3（dqRetry 复位清梯）。
- **首轮基线新知（帽口算术）**：**Leader 驻留席恒占 1 个并发帽**——空 prompt 的
  parked 形态（#49）=WORKING+agent 在即计入 activeManagedCount；低帽部署时有效
  worker 帽 = cap−1（编排类场景须预留）。
- **锚点**：`src/dispatch-queue.ts:42-70`（saveDispatchQueue 梯）、
  `src/session-manager.ts:11301-11344`（全局帽排队分支）、`:13149-13192`
  （编制帽排队分支同语义）。

## ⑥ 本地假云桥全链（chaos-cloudb）

- **注入**：进程内 **stub 假桥**（协议同形 cloud-bridge：/cloud?token=&dev= 升级＋
  {to,data} 不透明转发＋{t:hb}→{t:hb_ack} 回显＋ROUTE_MISS 回发），故障五钮：
  terminateAll（部署踢连接）/down（停听=TCP refused，退避爬档面）/blackhole
  （**协议层 ping/pong 照答、应用帧全吞**——「CF edge 活着、源站死了」的 #146
  事故原型）/miss（一切定向帧回 ROUTE_MISS）/delayMs（可控延迟）。手机腿=
  FakePhone（tweetnacl 密封，`src/e2e.js` 同源 seal/unseal），配对经 LAN
  COMMAND_PAIR_START（ack 帧顶层 cloud 字段携 relay_dev/pubkey）。
- **行为基线**：
  - **断连降级**：桥硬掐→relay「bridge disconnected＋退避重试」不崩不退；断窗内
    LAN 面 PING/PONG 照答、会话照常建/收口——云桥死≠relay 死；
  - **退避爬档＋probe 快路径**：down 窗烧完 1/2/4s 三拍（退避到 8s 档）→恢复
    监听→「bridge probe ok … reconnecting early (backoff 8000ms skipped)」→
    ~0.1s 重连——DEV-205 语义实证（本场景收紧 CCR_CLOUD_PROBE_MS=250：缺省 1s
    探测拍与退避拍**同瞬相撞时 retry timer 恒先注册恒先跑**，probe 链被 connect()
    的 stopProbe 掐死——快路径只在拍间有缝隙时取胜，记录性口径）；
  - **补账链（断窗事件不丢）**：断窗内建的会话在桥恢复后手机 hello last_seq=0 →
    SNAPSHOT 全量含断窗会话；hello last_seq=N → 增量 replay 补投断窗 DONE 帧
    （seq 缺口 5→41 闭合）——bus seq 缓冲补账两态 ✓；恢复链无新事件时只发
    SESSIONS_RECONCILE 对账尾帧（合法形态，勿误判丢帧）；
  - **miss→park→unpark**：桥路由烂（miss 钮）→下行全 miss→「route miss mark
    inactive」→连续三振「device parked early (miss x3)」（per-device 隔离不换桥）
    →恢复后 hello「device unparked on hello」＋推送恢复；
  - **黑洞判死分诊**：协议 pong 照答骗不过应用层探活——「app heartbeat dead
    (3x hb unacked), terminating」触发，协议层 pong-miss 分支零触发（两探活
    各司其职，#146 红证）；解除后重连复活、手机链路完好；
  - **延迟容忍**：1200ms 注入下 ping/pong 往返 2.4s 仍达（不丢）。
- **锚点**：`src/cloud-client.ts:431-555`（connect/close/退避）、`:588-645`
  （DEV-205 probe 链）、`:657-700`（双探活）、`:1085-1155`（ROUTE_MISS/park）、
  `:884-1028`（resumePhone 补账）。
- **findings（二轮产出）**：

| id | 级 | 内容 | 建议落点 |
|---|---|---|---|
| CHAOS-CB1 | P3 | SNAPSHOT 首帧偶发 ~15s+ 延迟（容器内三现；test-cloud #258 批注同族——SNAPSHOT 组装同步现算偶发阻塞事件循环，端上体验=云通道恢复后首帧卡十秒级） | SNAPSHOT 组装异步化/热缓存（既有备案族，非阻塞） |
| CHAOS-Q1 | P2 | dispatch-queue 满盘窗「ACK queued:true＋内存续命」与梯尽重启丢单的组合：端上已感知「已排队」，重启后单没了仅日志留痕（感知/事实分叉面）。**已修（#427，2026-12-10）：影子副本补账——梯尽重启零丢单；「ACK 附落盘失败标记」端上提示面仍留为后续增强** | enqueueCap ACK 附落盘失败标记（端上提示「排队未持久化」）或 x3 error 时通知账记一行；非阻塞改造 |
| CHAOS-Q2 | P3 | 满盘窗两账韧性不对称：队列文件有退避梯、台账 ndjson（appendDispatch）写失败无重试——重启后 drain 重放写新行可收敛，但 queued 历史行缺席（记录性） | 台账追加失败与队列同梯重试，或接受现状（收敛语义已在） |

## ⑦ 10min 心跳容忍窗全程（chaos-heartbeat）

- **注入口径（与首轮 N1 互补）**：不砍网——客户端 `new WebSocket(url,
  {autoPong:false})` 压掉协议层自动 pong，模拟「App 冻结/后台停摆」（OS 活、TCP
  活、事件循环死——#85 注释里 doze 原型）；N1 是网络黑洞路径，本轮是端上冻结路径。
- **加速时钟口径（注明）**：随本轮把 ws-server 的 HEARTBEAT_MS/MISS_LIMIT env 化
  （`CCR_WS_HEARTBEAT_MS`/`CCR_WS_HEARTBEAT_MISS_LIMIT`，缺省 30s×20 不变——
  cloud-client pongMissLimit 同款「纯函数导出供测试直测」先例）。压缩的**只有
  tick 间隔**（30s→400ms，75×）：miss 计数、判死阈值（LIMIT=20）、terminate
  行为逐字同源——烧穿 8.2s ≡ 10min 窗全程。另配**真节律锚**：缺省 30s 拍下静默
  腿 65s（2 轮）不杀，把压缩结果钉回真实节奏。
- **行为基线**：
  - 静默腿 17+ 轮不被早杀（容忍窗宽度红证）→ **第 21 拍 terminate 烧穿**（t+8.2s，
    21×400ms 档）——「20 轮容忍尽」的全程行为在案；
  - terminate 形态=close code **1006**（硬掐 TCP 无 close 帧——冻结端无从感知，
    正是 #85「踢人是卫生动作、恢复靠客户端自身探测」的设计语境本体）；
  - **中途解冻原地复活**：第 12 轮恢复 pong（_autoPong 动态翻回）→ miss 归零、
    跨过烧穿线仍活、应用层 PING/PONG 功能完好——「停摆 <10min 解冻即复活」
    承诺实证；
  - 对照腿全程存活（同窗互不外溢）；烧穿腿重连即得 SNAPSHOT（清场不毒化）。
- **锚点**：`src/ws-server.ts` 心跳 sweep（wsHeartbeatMs/wsHeartbeatMissLimit——
  本轮 env 化口，缺省行为零变化）＋ `:1820-1823`（pong→isAlive）。

## 二轮遗留（三轮候选）

- probe 快路径拍撞（CHAOS-CB1 邻面）：CCR_CLOUD_PROBE_MS 缺省 1s 与退避 1/2s 档
  同瞬时恒输给 retry timer（注册序）——可做「probe 拍相位错开」微改或接受口径。
- dispatch-queue 满盘窗的**编制帽排队分支**（enqueueCapDispatch）与全局帽分支
  行为同语义，本轮烧的是全局帽面（同一条 saveDispatchQueue 梯）；组帽面留三轮
  对象化（需建组+headcount_cap 编排）——**已落地＝⑧ chaos-gcap（见三轮节）**。
- 手机端退避表（expo-app）仍留端上线（首轮备案原样）。

---

# chaos 线三轮基线 —— 组帽排队面（2026-12-10 续记）

> Orca chaos 线三轮（任务：二轮遗留的组帽对象化＋「Leader 驻留席恒占 1 帽」边界）。
> 场景 ⑧ chaos-gcap 入 `relay/tests/chaos/`，沿用 harness 与五段式；GC 段烧组帽
> （enqueueCapDispatch）受理/释放/超时/盘满写穿四面，LD 段独立低全局帽 relay 烧
> Leader 驻留席边界。环境同前（容器+--init+NET_ADMIN+16m tmpfs）；红线不变。

## 三轮总览

| # | 注入类 | 三轮判定 | 一句话结论 |
|---|---|---|---|
| ⑧ | 组帽排队面 | **恢复 ✓（含 2 修 1 记档）** | 触顶受理（ACK queued＋真态分叉文案＋落盘）＋释放三口（调帽/除名/排水钩）即时接续＋TTL 撤单驱逐＋满盘内存权威/梯内补写（组帽面全链）；Leader 驻留席恒占=cap−1 算术、释放需形态受控（直杀被三重回占链拉回）、换代不受帽闸回占——**cap-set 双面死路（CHAOS-G1，本轮已修）** |

三轮计数：gcap 41 ok/0 red（~75s）；全八场景同跑 GREEN（kill9 28/netcut 18/
diskfull 16/config 23/dqfull 27/cloudb 24/heartbeat 14 零回归）。

## ⑧ 组帽排队面（chaos-gcap）

- **编排**：真实 WS 建组链（trust_light 种子→轻立项直通 active）＋cap-set 组级
  headcount_cap=2；两个 stall 真 worker 占席→第三笔 gid 派单过全局帽（缺省 6
  未触）撞**组帽**（genericWorkerCount≥headcountCapOf）→trim 无过期席→
  pickIdleRosterWorker 全忙→groupHasLiveWorker→enqueueCapDispatch 排队分支。
- **行为基线**：
  - **触顶受理**：ACK queued:true seats-busy active_workers=2；台账 cap-queue
    queued 行带 W-DISPATCHFIX 真态分叉文案「编制已满（真活 2/2）且无空闲
    worker——席位忙排队等待空闲名额（不自动扩编）」；健康盘排队即落盘；第二单
    FIFO 文件序（q1→q2）。
  - **释放三口**（排队单即时接续，台账同 id 收敛 queued→running）：①cap-set 2→3
    上调即排水＋承接 worker 入编 3/3；②member-retire 除名即排水＋新 worker 入编
    回 3/3（退休者出册、队列空）；③LD 段组动作排水钩（cap-set 的 drain 经双桶
    回退捞无 gid 桶单——drain("gid") 的 `?? find(!gid)` 面）。
  - **排队超时**（patrol 刀2 TTL，加速口径 CCR_UNCLAIMED_TTL_H=0.005＋
    CCR_PATROL_FULL_MS=2500＋CCR_DUTY_USER_ACTIVE_MIN=1）：台账 failed「未认领
    超时撤单」＋evictQueuedDispatch 同步驱逐（cap-queue 重放队列清、台账/队列无
    矛盾链）＋boardtruth-queue-evict/unclaimed-ttl 审计帧落 DATA 面。
  - **帽面×ORG 盘满**（组帽路径写穿，衔接 dqfull 同梯）：满盘窗撞组帽 ACK 仍
    queued:true（内存权威不拒单）＋写穿退避梯第 1 次 warn＋盘上恒旧态＋1s 首拍内
    释放重试补写（无 x3）；**台账韧性不对称红证**（补写只救队列文件，台账 queued
    行无人补——CHAOS-Q2 的组帽面证）。附带观察：满盘窗 gid 派单**未触顶**时
    spawn→addMember「索引写入失败」响亮拒（编制写面无吞——与排队路径的内存权威
    分层清晰）。
  - **Leader 驻留席边界**（LD 段，独立 relay：CCR_WORKER_CONCURRENCY_CAP=3 无组，
    CCR_PM_DUTY=0＋CCR_PM_KEEPALIVE=0 隔离回占链）：
    - 恒占红证：boot 后 workers_running=1（空 prompt parked=WORKING+agent 计帽）；
      散单派到 queued 的 spawned=**cap−1=2**（有效 worker 帽算术）；
    - 释放需形态受控：kill 前把 orgDir fake 形态翻 normal→SESSION_ERROR 翻态＋
      「未回显消息重放链」复活回合 normal 收口落 DONE＝workers_running 稳定 2
      （**直杀不翻形态＝复活即回占**，6s 观察窗 running 不回落——驻留席恒占是
      三重机制：stall 在回合＋pmKeepalive 3s 拉回＋回执/重放复活）；
    - 释放后排队单不醒（Leader 无在途单→closeOpenDispatches 空队早退→零排水
      事件）；释放席被**新到者**直吃（非 FIFO 排队者）；
    - 换代回占：消息唤醒 Leader→新 cli pid（两代不重叠）→resume 不受帽闸
      （workers_running 4>cap 3）→新单再排队（释放是暂态，恒占回归）。
- **锚点**：`src/session-manager.ts:13149-13193`（enqueueCapDispatch）、
  `:11636-11662`（组帽闸）、`:10577`（cap-set case）、`:13236-13288`（drain 双桶）、
  `:11301-11345`（全局帽分支——对照面）、`patrol.ts:442-483`（刀2 TTL）、
  `:4836-4871`＋`lifecycle/revive.ts:449`（pmKeepalive）、`:7106-7118`（failed
  回执注入）、`duty-feed.ts:90-126`（duty 活跃窗判据）。
- **分层注记**：组帽核心语义在单测 `tests/test-headcount.ts`（agentFactory 进程内
  缝，H1-H11）已厚覆盖（且 ci.json 记其排队接续 2 断言行为红）；本场景的增量面=
  真子进程/真派单链/真 patrol 周期的 harness 层＋Leader 驻留席边界（ensureLeader
  真链单测无覆盖）＋chaos 注入面（TTL 撤单/盘满写穿）。

## findings 清单（三轮产出）

| id | 级 | 内容 | 建议落点 |
|---|---|---|---|
| CHAOS-G1 | **P2（已修——本批随场景两面放行）** | **cap-set 组帽上调在 WS 咽喉与 HTTP 白名单双双不放行**（orgAction case 自 #125 就在，外部全收 `unsupported org action: cap-set`——源码自嘲的 #212 坑第 N+2 犯）：生产全部「先调 headcount_cap」指引文案（addMember 触顶拒语/队列满 200 拒语）实际无路可走，唯 CCR_ORG_HEADCOUNT_CAP env 重启。红绿证=GC1.3/GC3.1（修前 unsupported→修后受理＋调帽排水）。headcount-trim 同族（boot/定时有覆盖）本批未动 | 已修：session-manager WS 直通清单＋ws-server ORG_HTTP_ACTIONS 各加一行（member-add 同信任级——可逆执行动作＋case 内自带排水） |
| CHAOS-G2 | **P2（已修——2026-12-10 修批，GC5b 红绿证随批）** | **失败回执注入被当「真实用户话语」**：`[派单失败回执]` 注入 Leader 落 kind=user_message，W-DUTYBACKOFF 刀1 据此判「PM-用户对话活跃」→**每条失败回执把 patrol runFull 整轮静音 10min**（缺省窗）——失败风暴=巡检全暗（刀2 TTL 撤单等治理链全部延迟）。场景内以 CCR_DUTY_USER_ACTIVE_MIN=1＋计时窗烧穿取证（GC5.2 诊断直方图：leader_um×1 且文本=失败回执）。**已修：判据按消费面分流——patrol 面（`dutyUserActiveSkip`）改严格变体 `lastRealUserUtteranceAt`（`duty-feed.ts` isSystemInjectedEcho 八类机制注入回显族全排除：派单失败/blocked/question 回执＋[worker 已交付]＋[PM 上线补投＋[唤醒卡＋【审批路由＋（Leader 上岗引导），前缀 startsWith＋派单回执正则锚定）；feedPM 刀1 维持含回执面 `lastRealUserMessageAt`（worker_done 边值守让位反双轰炸——test-pm-duty-product P2② 语义零波及，A6 锚）。红绿证=GC5b（member-retire→在途单 failed 收口→回执落 Leader um→观察窗内「活跃窗跳过」行计数）：修前容器跑 43 ok/1 red（唯一红=GC5b.2，GC5b.1 注入面红证非空转）→修后 44 ok/0 red；gcap 总时长 78.9s→36.2s（刀2 自 boot 可达——上岗引导窗不再延迟撤单）。单测锚 test-dutybackoff A5-A7** | 已修：严格面排除表（新增机制注入须同步登记 isSystemInjectedEcho——与 session-manager 注入面同账） |
| CHAOS-G3 | P3（已修——2026-12-10 四轮修批，LD.G3 红绿证随批） | **紧帽（cap=席位数）下的排水竞速**：收口边的 drain 微任务与「failed 回执注入→resumeAgent 复活 Leader」同边（注入在 closeOpenDispatches 内、drain 在其后微任务），复活者同步置 WORKING 先占帽口→单发排水恒错过；sweep 关（测试态 CCR_NO_DISPATCH_SWEEP=1）时排队单无事件出口，生产 5min 周期 sweep 兜底（W-DRAINFIX 双触发语义实证）。附带：kill 边排水同为单发早火（当口帽未真释放即错过）——净事件边=回合收口。**已修（四轮）：回合收口边无条件排水（onTurnEnd 尾微任务＋drainEpoch 世代去重）——复活回合收口即接续，连带根除「排队单不醒/释放席被新单直吃」两红证面；红绿证=修前 46 ok/1 red→修后 48 ok/0 red，见下方四轮节** | 接受口径（sweep 兜底在）；如要治=排水延迟一拍重试或回执注入异步化——四轮实际修法取第三路：排水挂点补全（回合收口升格为无条件排水边，确定性优于延迟重试/注入异步化两案） |

## 三轮遗留（四轮候选）

- ~~CHAOS-G2 修复面~~ **已修（2026-12-10 修批）**：判据按消费面分流（patrol 严格面
  lastRealUserUtteranceAt / feedPM 含回执面维持）——见上表 G2 行红绿证（GC5b＋
  test-dutybackoff A5-A7）。~~CHAOS-G3 修复面仍留四轮对象化~~ **已修（2026-12-10
  四轮修批）**：回合收口边无条件排水——见下方四轮节。
- headcount-trim 外部面死路同族（CHAOS-G1 邻面，boot/定时有覆盖故低急）。
- 手机端退避表（expo-app）仍留端上线（首轮备案原样）。

---

# chaos 线四轮基线 —— G3 对象化修复＋P3×2 处置（2026-12-10 续记）

> Orca chaos 线四轮（任务：三轮 G3 修复面对象化＋dqfull/cloudb 两 P3 记档项按证据
> 处置）。无新场景——⑧ chaos-gcap 增 LD.G3 断言族（红绿证载体）；环境同前（容器
> ＋--init＋NET_ADMIN＋16m tmpfs），红线不变。

## 四轮总览

| # | 主题 | 四轮判定 | 一句话结论 |
|---|---|---|---|
| G3 修 | 紧帽下回执复活×收口边排水竞速 | **已修（确定性收口，含一次全回归返修）** | 「回合收口」升格为无条件排水边（onTurnEnd 尾微任务＋drainEpoch 世代去重＋**持久化降级守卫**——满盘窗不排防「已派发只留内存」跨重启蒸发）——复活回合收口即接续排队单，不再依赖 5min sweep；连带根除三轮 LD.8「排队单不醒」/LD.9「释放席被新单直吃」两红证面（同一空队早退洞） |
| P3×2 | CHAOS-Q2 / CHAOS-CB1 | **维持记档（证据不足改档）** | Q2 功能丢失已由 #427 影子副本收口、余为记录性缺口且 appendDispatch 热咽喉不宜加梯；CB1 无稳定复现器、修向为既有备案族重构——均按「强证据才改记档」口径维持 |

四轮计数：gcap 修前 46 ok/1 red（唯一红=LD.G3.3 竞速错过）→ 修后 48 ok/0 red
（30.4s）；全八场景同跑 GREEN（kill9 28/netcut 18/diskfull 16/config 23/
dqfull 29/cloudb 24/heartbeat 14/gcap 48 零失败——dqfull 29 含 #427 批断言）；
单测回归 headcount 62/0、dutybackoff 41/0、pm-duty-product 39/39、dutywire 47/0。

## G3 修法：回合收口边无条件排水（session-manager.ts）

- **病灶（三轮记档形态）**：收口边排水挂点只在 closeOpenDispatches 尾（有在途单的
  收口才排）——「failed 回执注入→resumeAgent 复活 Leader」与收口排水同边竞速：注入
  在 closeOpenDispatches **内同步**跑（resumeAgent 即置 WORKING 先占帽口），drain 在
  其后微任务＝恒错过；复活回合自身收口时 Leader 无在途单→closeOpenDispatches 空队
  早退→零排水事件——净释放边无出口（sweep 关时永久，生产等 5min 周期兜底）。kill
  边同族（排水单发早火）。
- **修法**：onTurnEnd 尾（终态翻面 DONE/ERROR 之后）挂排水微任务
  `drainQueuedBucketsOnSettle()`——按队列在场 gid 键控逐组＋无 gid 桶兜排（sweep A
  腿同款迭代；drain("") 对带 gid 单全盲不能单独当全局排水用）。**两道护栏**：
  ①空队 no-op 零成本（回合收口是高频边——队列空时只一次 length 判，免
  readDispatchLog/saveDispatchQueue 读写放大）；②drainEpoch 世代去重——
  drainDispatchQueue 真身每次执行 +1（重入 no-op 不计），收口链里
  closeOpenDispatches 尾排水已跑过的边（世代已推进）不重复试（触顶回队每试一次落
  一行 queued 台账行，同边双试＝纯刷屏）。
- **红绿证（LD.G3 断言族，relay2 关 sweep：CCR_NO_DISPATCH_SWEEP=1——绿证不借
  sweep 兜底）**：
  - 红（修前容器跑）：LD.G3.1 注入面红证 ✓（kill w1〔在途单 actor=leader 的 stall
    席〕→failed 收口→[派单失败回执] 注入 Leader 落 user_message）；LD.G3.2 settle
    边锚 ✓（回执复活回合收口 Leader 落 SESSION_DONE）；**LD.G3.3 红**——12s 窗排队
    单 queued 永悬（收口边单发排水被复活者先占错过＋sweep 关无人补拍），由旧
    LD.10 排水钩断言救场（三轮基线形态吻合）；
  - 绿（修后）：LD.G3.3 排队单 nl 在回执复活回合收口边接续（queued→running，无组
    动作/无 sweep）。
- **修法连带根除的两红证面**（同一空队早退洞，测试随修重构为修后语义）：
  - 三轮 LD.8「排队单不醒」（Leader 无在途单→closeOpenDispatches 空队早退→零排水
    事件）→ 四轮 LD.8 释放席流向排队单**绿证**（kill 边 failed 回合收口即排水——
    qL queued→running）；
  - 三轮 LD.9「释放席被新单直吃（非 FIFO 排队者）」→ 四轮 LD.9 新到者排队**绿证**
    （settle 边排水先于新到者拿到席位，新单 queued:seats-busy——FIFO 公平随修法
    恢复）。
- **四轮口径修正（新知）**：LD 段 keepalive 关（CCR_PM_KEEPALIVE=0）时 kill 后
  **无自动拉回**——三轮 LD.7 叙述的「复活回合（重放链 respawn ~3s）」是 keepalive
  =ON 的生产形态；四轮诊断实证：kill 后 Leader 事件仅 SESSION_ERROR×1、无新
  cli_pid。settle 边＝kill 边 failed 回合收口本身（三轮旧断言 running===2 碰巧两种
  形态都过，未区分）；LD.7 改锚 SESSION_ERROR（keepalive 关口径），.chaos-fake.json
  形态翻转的服务面移至 LD.G3.1 注入复活回合（须收口才有 settle 边）。
- **锚点**：`src/session-manager.ts` onTurnEnd 尾排水微任务（drainEpoch 捕获＋
  drainQueuedBucketsOnSettle）、`drainDispatchQueue` 世代计数、
  `drainQueuedBucketsOnSettle` 本体（drainDispatchQueue 邻域）。
- **四轮返修（全回归抓出的真回归，全链在案）**：修法首版（仅「收口边无条件排水」）
  被 dqfull 全八场景回归打红——修前 3/3 绿 vs 首版 3/3 红（Q4.4/Q5.2：基线单跨重启
  蒸发，台账仍 queued）。插桩溯源（容器内 decision-point trace）：满盘窗内对照组会话
  （normal 锚、无在途单）回合收口边触发 settle 排水 → 重放基线单**派发成功**（REPLAY
  ok=true queued=undefined）——「已派发」只留内存：dispatched/running 台账行与队列
  文件同写不进（ORG 同盘满，CHAOS-Q2 不对称面），影子只携余单 → 重启对账按影修复
  →基线单从队列蒸发且账面无痕。修法=**降级守卫**：`dispatchQueuePersistDegraded()`
  （写穿退避梯在飞＝最近一次 save 失败）时 settle 边不排——等梯清（盘恢复）后下一
  收口边再排；排队单有内存权威＋#427 影子兜底，不因等待受损。既有六事件边排水维持
  原语义（释放边即时接续价值高于该窗账面风险，与 sweep 不同拍面）。配套加固：
  drain 拒收/异常收口行 appendDispatch 返 false（满盘吞 warn）时**回插队首**——凭据
  不在场不得弃单（「内存出队＋账面无痕」静默丢单的通用闸）。修后 dqfull 3/3 绿＋
  gcap 48/0 绿＋全八场景 GREEN。

## P3×2 处置（维持记档——证据面）

- **CHAOS-Q2（满盘窗两账韧性不对称：队列文件有退避梯、台账 ndjson 追加无重试）——
  维持记档**。证据判断：①功能性丢失已由 #427 收口（队列文件＝恢复源，有梯＋dataDir
  影子副本；台账行的缺席是显示/审计面缺口，重启后 drain 重放写新行可收敛——二轮
  原话「收敛语义已在」）；②三轮 GC6.6 组帽面复证未出新破坏形态（仍是同一记录性
  缺口）；③修向「台账追加与队列同梯重试」要动 appendDispatch——最热记账咽喉
  （S3-P4 幂等逐写同步读全台账＋writeDispatchToDb 同步导入＋dispatchTerminal/
  Closed/AnchorLock 三钩子），重试梯引入钩子双触发/行序/写放大三面风险，P3 记录性
  缺口不抵。若后续要修，吸收进「梯内补写时一并补台账 queued 行」（dispatch-queue
  梯的 saveDispatchQueue 成功回调侧），不独立加梯。
- **CHAOS-CB1（SNAPSHOT 首帧偶发 ~15s+ 延迟）——维持记档**。证据判断：①无稳定
  复现器（二轮容器内三现，本轮未获新证——强证据不成立）；②修向＝SNAPSHOT 组装
  异步化/热缓存：`ws-server.ts` SNAPSHOT 面（sessions/boards/experience/logs 预算
  /devices/quota 十余数据源同步现算）的重构，test-cloud #258 同族批注的既有备案族，
  非阻塞；③#408 已治帧体积面（日志预算化），残余是 CPU 面偶发阻塞——重构风险 ＞
  P3 收益。端上体验缓解已存在（boot.phase=loading 渐进标记）。

## 四轮遗留（五轮候选）

- headcount-trim 外部面死路同族（CHAOS-G1 邻面，boot/定时有覆盖故低急——三轮遗留
  原样）。
- 手机端退避表（expo-app）仍留端上线（首轮备案原样）。
- G3 修后新面：回合收口边排水在高频收口×队列常满的极端形态下会每边一试（事件边无
  退避——与既有事件边口径一致）；若生产出现 queued 台账行刷屏再议事件边退避。
