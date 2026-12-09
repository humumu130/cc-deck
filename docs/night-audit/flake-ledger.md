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
