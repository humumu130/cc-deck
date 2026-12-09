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
