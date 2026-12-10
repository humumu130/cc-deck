# cc-deck flake 台账（夜队巡检）

> **夜队巡检台账，记录性档案非行动单**：只记事实与既有口径，不开修复单、不提行为变更主张；条目按再现续记（追加日期＋CI run 链接），不据此改判任何历史定性。
> 立册：2026-12-03（misc-pool-sweep，#239 收割轮入池件）· 证据源＝夜队台账 12-02/12-03 记录（引文原口径不改判）＋仓内锚点实勘。

## FK-1｜28d-2 段负载调制 flake（test-bridge #183 水合幽灵守卫）

- **现象**：`relay/tests/test-bridge.ts` 28d-2 段（:776 起，#183 水合幽灵守卫——relay 重启回放历史窗口，「use+result 同窗且已结束的 fg」不建条）在 CI 负载下偶发假红；夜队台账将其与 30 段（:852 起，AskUserQuestion 双端任一作答）并称「28d-2/30 段负载调制 flake 面仍在」。负载调制机理未另行定性。
- **定性**：既有 flake，非回归。
- **证据引文**（夜队台账 12-02/12-03，原口径）：
  - 「28d-2 已知竞态面，回执已定性负载调制既有 flake 非本批回归」
  - 「28d/28d-2/30 段负载调制 flake 面仍在（CI rerun 可消化，再现即入 flake 台账」
- **处置口径**：CI rerun 可消化，不改断言不动产品；再现即续记本台账。

## FK-2｜45g 真时钟 15s 刀锋竞态（stuckFail 宽限定时器）

- **现象**：`relay/tests/test-bridge.ts` 45g 段（:1791 起注释自述「15s 为产品硬编码（无 env 压缩旋钮，bridge scheduleStuckFail 的 15_000 字面量），走真时钟」）——产品侧宽限窗 15s 硬编码于 `relay/src/bridge.ts:4558`（`}, 15_000);` stuckFail 定时器，宿主函数 scheduleStuckFail——符号锚防再漂；基线 7a937b99 实勘位 :4556，本册同批 bridge.ts 注释 +2 行后落 :4558）；测试真时钟驱动（中窗 8s 断「仍在 pending」＋到期轮询预算防负载迟到假阴），负载尖峰下存在刀锋竞态面（ARM/FIRE 探针实录）。
- **定性**：既有刀锋竞态，非本批回归。
- **证据引文**（夜队台账 12-02/12-03，原口径）：
  - 「45g 真时钟 15s 产品硬编码无压缩旋钮（bridge.ts:4556）」
  - 「45g 刀锋竞态（ARM/FIRE 探针实录，既有非本批）」
  - 「45g 时长面留产品旋钮单候选」
- **处置口径**：CI rerun 可消化；时长面（15s 硬编码）留「产品旋钮」单候选——仅备案不开单，动它需产品拍板；再现即续记本台账。

## 续记 2026-12-09（Flake 深扫矩阵，docs/night-audit/flake-matrix-sweep-2026-12-09.md）

- **FK-1 续记（28d-2 定量闭合＋修法落地）**：全矩阵深扫 17 轮复现 1 次（r8），机械定性完成——水合建后台历史条目 started_at 取转录行时刻（恒过去）＋无子 Agent 转录 → sweepSubagents 回落 started_at 判 TTL 恒超 RUN_TTL(3s)，3s 巡检 tick 落进「hook 建条→断言」窗即清 → hb undefined 假红。与 DEV-302（PR #381）已修的 28d 同族同根。修法（测试侧，DEV-302 同款 subagentAlive 种子）随深扫批出 PR（fix/bridge-28d2-alive-seed，修后 3/3 绿）。30 段 0/17 未再现。本条不改判历史口径，仅补定量与根因。
- **FK-2 扩面续记（45e2a 新落点）**：45 相位族新落点 `45e2a given_up + WORKING → sweep gate skips` 复现 2/17（r16/r17）——test-bridge :1806 注已自述「giveup 落窗⇔此处红」（四跑实证先例）。同根（scheduleStuckFail 15s 产品硬编码 bridge.ts:4558 无 env 旋钮），测试侧确定性修法不可得（排空/种子先例已尽）。台账口径维持：CI rerun 可消化＋15s 产品旋钮单候选挂账待拍板。

## 续记 2026-12-10（watchagent 单键定向深扫 20 轮——12-10 00:0x CI 偶发红的机械定性＋修法落地）

- **FK-3 新立（test-watchagent ⑤-d CLI 探针口自撞——1/500 pid 调制，非产品缺陷）**：
  - **现象**：PR #410 CI run 48335478877（job 148424003768，2026-12-09T15:40Z＝12-10 00:0x 段）test:watchagent 单键红一次、rerun 即绿；形貌＝`FAIL: ⑤ CLI 发卡执行轨迹全对…［null ++ curl -sS --max-time 25 -X POST 'http://127.0.0.1:18995/api/org?token=…'］`（全套唯一 FAIL；前一行 ok 到 FAIL 恰 15.01s＝spawnSync timeout 15_000 全额吃满）。
  - **定向深扫语料**：Docker node:22-bookworm-slim（flake-matrix-sweep 同配方）单键顺序 20 轮**全绿**（wall ~1.4-1.6s/轮，每轮 fresh pid）；20 轮 pid%500 均非 205——自然语料零红，**发生率上限 <1/20**；与 1/500 机理定量自洽（12-09 矩阵 17 轮未检出的原因同此：单轮命中概率 1/500，17 轮 P[命中]≈3.3%）。
  - **机械定性（红证法，DEV-302 范式）**：CLI 探针口 18995 落在本件**自家服务窗 [18790,19289]**（:169 `18790+(pid%500)`）内——`pid%500==205` 时自家 ws-server 即监听 18995，而 `spawnSync`（同步调用）阻塞事件循环 → org.sh 的 curl 连上自家服务（内核 backlog 收下连接）**永无应答** → 15s timeout SIGTERM `status=null` 假红、trace 止于 curl 步＝CI 实红形貌。强制 `PORT=18995` 复现：exit 1、wall 17.5s、FAIL 逐字同形（含 140 字符截断点）。**产品零缺陷**（spawnSync 阻塞语义与 org.sh curl 行为均按设计，缺陷在测试侧探针口选址）。
  - **修法（测试侧，随批 PR fix/watchagent-probe-port-window）**：探针口迁 8790-8899 段无主口 **8898**（全仓 grep 零命中；test-port-allocation 约定 4 补「客户端定位 env 同须避窗」＋登记表 8898 行）；**绿证**＝同强制 `PORT=18995` 条件下仅迁口后 ALL PASS 68/68（wall 1.9s，rc=7 秒回语义恢复）。
  - **同型候选留观（不动）**：约定 4 客户端定位 env 中 permerr:78 18999／inject-probe:36 18996／gatefix:27 18997 等仍落 18xxx 随机带，各自对宽带套件理论撞面 ~1/2000/对口；未实红不立案，日后实红按 FK-3 范式（探针口避窗）定性即可。

## 续记 2026-12-11（dutybackoff 单键定向深扫 20 轮——12-10 #435 收割窗 CI 偶发红的机械定性＋修法落地）

- **FK-4 新立（test-dutybackoff B4/B4b「WORKING 合并门静默吞轮」——100ms 定窗负载调制假红，非产品缺陷）**：
  - **现象**：PR #435 CI run 48535357553（job 149113281312，2026-12-10T11:26Z attempt-1，rerun 绿）test:dutybackoff 单键红一次；形貌＝`FAIL: B4 同 top 第 2 轮退避（result=continue reason=undefined）`＋`FAIL: B4b 审计记级数（）`（全套仅此两 FAIL，39 ok/2 FAIL；B5 弱断言 vacuous 过；A5-A7 面〔PR #432 新断言〕全绿——红面在 B 组既有面，非 G2 新面回归）。
  - **定向深扫语料**：Docker cc-deck-chaos:latest（fresh archive @8b0d1f7a、LF 干净）单键顺序 20 轮**全绿**（wall 44-45s/轮，41 ok/0 FAIL×20）——自然语料零红，发生率上限 <1/20（空闲容器无负载调制源，与 CI 单发低概率自洽；FK-3 同款结论形态）。
  - **机械定性（红证法，FK-3 范式）**：feedPM 全链唯一**静默零回合**返回＝WORKING 合并门（session-manager.ts:7932「PM WORKING 时合并 feed 上下文而不追加回合」——其余全部分支均 appendDutyRound 落账，红形貌可反推必经此门）。B 组时序：feed1（turn_end）注入值守回合→resumeAgent **同步**直写收口 WORKING（:5087 transition）→fake factory 回合终态（onInit+5ms onTurnEnd）＋终态处理；测试 100ms 定窗后 feed2——终态处理超窗（CI 负载调制）时 feed2 撞 WORKING 门**静默返回零落账**，rounds 末行仍是 feed1 的 continue（result=continue/reason=undefined＝B4 实红形貌逐字段吻合；B5 reason≠no_progress_backoff 因零落账 vacuous 过）。**红证**：容器内强制第 2 spawn 起 onTurnEnd 延迟 400ms（越过 100ms 定窗）→**39 ok/2 FAIL 逐字复现 CI 红**（含 B4b detail 空、B5 vacuous 形貌全同）。**产品零缺陷**（WORKING 合并是 019 §3.3 设计语义；缺陷在测试侧定窗竞速）。
  - **修法（测试侧，随批 PR fix/dutybackoff-working-merge-window）**：B4 第 2 轮喂活前等 leader 离开 WORKING（20ms 轮询×250 次 5s 封顶；resumeAgent 的 WORKING 直写与 feed1 同拍，poll 起点必见 WORKING＝确定性等至终态；超时放行不遮真红）。**绿证**＝同强制 400ms 延迟条件下仅修后 41 ok/0 FAIL（B4 result=sleep reason=no_progress_backoff）；修后自然回归 3/3 绿（44s/轮）。
  - **同型候选留观（不动）**：R2a（`n1 === n0 + 1` 同以 feedPM 落账为前提、300ms 定窗同竞速面——fuse 更长未实红）与 R3 循环（60ms 间隔连喂，静默吞轮只弱化 reason 序列、断言容忍）——未实红不立案，日后实红按 FK-4 范式（喂前等离 WORKING）定性即可。

## 续记 2026-12-11 二批（dutybackoff FK-4 修法升级——waitDutyIdle 五落点，R2a/R3 留观面收口）

- **FK-4 新立（test-dutybackoff B4/B4b WORKING 早退读 stale 轮——CI 负载定时器滞后调制，非产品缺陷）**：
  - **现象**：PR #435 CI run 48535357553 attempt 1（job 149113281312，2026-12-10T11:26Z＝#435 收割窗）test:dutybackoff 单键红一次、attempt 2 rerun 即绿；形貌＝`FAIL: B4 同 top 第 2 轮退避（result=continue reason=undefined）`＋`FAIL: B4b 审计记级数（）`（全套仅此两条；同跑 B5 `reason=?` 空过）。
  - **定向深扫语料**：cc-deck-chaos 容器（LF 干净 archive）单键顺序 20 轮**全绿**（wall ~44.2s/轮）——自然语料零红，发生率上限 <1/20；与负载调制机理自洽（红需 setTimeout 滞后 ≳95ms，静容器不出现；同 FK-1/FK-3 的「CI 负载面」家族）。
  - **机械定性（红证法）**：B 组 factory 回合收口链＝onInit(setTimeout 0)→onTurnEnd(+5ms)；实红日志时序实证 CI 负载下 onInit 的 setTimeout(0) 滞后 ~95-100ms（resume-backlog drops 行 11:26:46.4127 vs 100ms 固定等待耗尽 11:26:46.417）＝测试 100ms 等待被吃穿，第 2/3 次 feedPM 落在 onTurnEnd(+5ms) 收口窗内 → 撞 session-manager.ts:7932 PM WORKING 合并语义（019 §3.3「PM WORKING 时不追加值守回合」）**静默早退零轮追加** → B4 读到第 1 轮 continue 轮（`reason=undefined` 系 continue 轮天然无 reason 字段、B4b detail 空）＝CI 实红逐字同形。强制复现：B factory onTurnEnd 延迟 5→400ms，未修测试 **38 ok / 3 FAIL**（B4/B4b 逐字同形＋R2a 连坐 rounds +2）。
  - **产品零缺陷**：WORKING 合并语义按设计工作（托管回合终态 :4800 必触发 turn_end 重算，轮不丢）；缺陷在测试侧——固定等待假设事件循环调度时机。
  - **修法（测试侧，随批 PR fix/dutybackoff-fk4-idle-poll）**：`waitDutyIdle` 轮询助手（值守目标 status 离开 WORKING 再喂，15s 超时闸），B3 前/B4 前/B5 前/R2a 前/R3 每轮 5 处喂前落点；**绿证**＝同 400ms 延迟 factory 下 **41 ok / 0 FAIL**（B4 真跑 sleep·no_progress_backoff、B5 真读 reason=empty、R2a 恢复恰 +1）；无延迟语料 2/2 绿、wall 44-45s 与基线持平（轮询快路径零开销）。

## 续记 2026-12-10 二批（portwin/Orca 夜班·FK-3 同型候选清偿）

- **留观三候选机械定性收口：全部不落窗，安全**：
  - **定性（三候选同构）**：permerr 18999（`test-permerr.ts:83`）／inject-probe 18996（`test-inject-probe.ts:36`）／gatefix 18997（`test-gatefix.ts:31`）均为 cfg 字面量（`RelayConfig.port`）——三件全件零 startServer/listen/spawn（r2 ③ 类实勘复核）→ **无自身服务窗，「落自家窗」前提不成立，无需复现红/换口**；值的进程内消费仅 `resolveEnvScope` 审计域分类（session-manager.ts:3435/:11684/:11699 三处），全部网络味消费（URL/QR/mDNS/bridge JSON）在 `index.ts` spawn 入口、三件均不涉——**零连接零监听，FK-3 机理（探针口落自家绑定窗自撞）结构性不适用**。基线绿（dev tip b783b8b7 直跑：permerr 24/0、inject-probe 14/0、gatefix 9/0）。
  - **口径纠偏（续记不改判首记）**：首记将三处归「客户端定位 env」系口径偏差——实为约定 4 ③ 类 cfg 字面量，无探针/连接行为；首记「~1/2000/对口理论撞面」为「若为探针口」的反事实口径，实况撞面为零。三处行尾「非绑定」标注随批落地（cfg-8797-sweep 同款），test-port-allocation ③ 同批注记核毕、行漂引用修正（permerr :78→:83／gatefix :27→:31）。
  - **同型真险清零结论（全仓复扫，r2 三模式口径：宽式＋下划线式）**：187xx-192xx 段当前**无任何「固定探针目标口落绑定窗」活险**——唯一曾落窗者 18995 已迁 8898（PR #416）；watchagent:317 `?? "18790"` 回退字面量零连接语义（⑩ usage 腿 org.ts:1418 参数闸先于 body 构造与尾部 curl，且 :171 已置 CCR_PORT 回退支为死码）。
  - **副产·台账漂移登记（非同型险，随批入 test-port-allocation ②增记）**：test-wakeup B2 [19100,19899]／B3 [19900,20699] 两窗（12-06/12-07 入库晚于 r2 清点——下划线式基址 `19_100`/`19_900` 恰为 r2 复审 P3 点名的结构性失明形态）＋dev198-s3r1-proc／dev218-r2-realform 全带抽口者（12-09/12-06）——FK-3 型探针落窗险均不成立（wakeup fetch 用自家 cfg 变量口自洽，无固定探针口），聚合轴撞面增量留下次清点批收口。数值巧合新增归类三项：18798（dev198:73 注释内历史撞口引文，Set 去重修法同注释在案）／18930（bench baseline「kept=18930」compacted 会话计数）／19236（dev218 证据档 bridge 日志引文）。

