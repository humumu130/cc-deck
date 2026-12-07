# DEV-215 修复审查回执（s1ab-replay-proof）

- 被审：`agent/night-arch/dev-215` @ `3058c67a`（基线 `d2924597`＝本地 dev tip；harness 文件在 `2d329a0a..d2924597` 间零漂移，任务书行号引用经 dev tip 重勘后沿用）
- 改动面：仅 `relay/tests/test-dev198-s3r1-proc.ts`（+25/−5，其中非注释差异=2 处 inject 移位＋2 处断言措辞；其余为机制注释）
- 审查配置：常规 bug 修复批 → 2 审查者（R1 正审＋R2 反方视角，Agent 子代理只读席）
- 时间：2026-12-07 凌晨（网络故障窗，未 push）

## R1 正审结论：通过（P2×1、P3×1，均注释措辞，已随批修）

机制链五环全部对码成立：close handler `ws=null`（cloud-client.ts:540）先于 drop 账本行（:549，appendFileSync 同步）；onEnv 非 OPEN 首行拦截（:1446）；bus.emit 先入账本后播（event-bus.ts:43→54）；lastSeq 仅 OPEN 推送成功后推进（:1456）；重连 replayResumeOnOpen（:481→:867）→resumePhone→replayAfter（:902）→同步 drain 首达。S1A 检出→listen 间拓扑上不可能 OPEN（sever 停听，probe 只裸 connect）；S1B held 握手悬死不达 OPEN。hasText 无冒领后门（RECONCILE 载荷只含 session_ids）。141 口径静态核算一致（48 调用点＋1 定义行）。

- **P2-1（已修）**：S1B 注释「朴素黑洞期注入→断言确定性红」结论错误——帧丢失后手机 hello 腿（cloud-client.ts:1391-1399，按设备上报 last_seq 的 resumePhone）会救回，断言仍绿，只是证不了 relay 侧 resumeOnOpen 补发腿。night-arch 任务书同一推断只看了 resumeOnOpen 腿。
- **P3-1（已修）**：S1A 注释「实送达/补发两可」的实送达腿机械上不存在——sever 后帧写入将死 socket 必丢，同样靠 hello 腿救回；「勿回移」结论成立但失败模式表述不准。

处置：三处注释改写为双腿机制真口径（resumeOnOpen 腿同步 drain 首达 vs hello 腿救回），随批合入 `3058c67a`；改动注释级（diff 过滤验证零非注释行为差异），改后 tsc 0 错＋确认跑 141/0 全绿。

## R2 反方结论：攻不动（零 P0/P1/P2；P3×2 备忘）

六面攻击（close 全序/心跳判死/bootGuard+probe/守卫与 lastSeq/两路 resume 入口/hook 503 闸/S2p 相邻时序/口径核算）全部未破。要点：守卫是 readyState 制非 null 制（ws=null↔CONNECTING 摆动均被 :1446 拦截）；SNAPSHOT 退化不可达（事件量距 REPLAY_FAST_MAX=460 与 buffer 500 差两个数量级）；inject 的 await 链因果序保证事件入账先于一切恢复动作；15 条 auto-resume 与机制对账吻合（S4 新进程 resumeOnOpen 空、S2p 走 hello 入口不打此行）。

- P3-1（收下不改）：S1A 断言把投递归因到 resumePhone replayAfter——两入口（resumeOnOpen 腿/hello 腿）同为 resumePhone→replayAfter，不构成冒领，仅归因不排他；且固定注入位下 resumeOnOpen 同步 drain 先于 hello（≥60ms）首达，归因方向正确。
- P3-2（备忘）：测试有效性承重墙=「close handler 内 ws=null 先于 drop 行」源码序不变量（cloud-client.ts:540/:549）；现版成立，若将来 drop 记账改到 close 事件之前写则需重勘。
- P3-3（预存在）：ledgerRows() 不读滚档（.1），5MB 阈值 vs 本 harness ~20KB 不可达。

## 自测证据（详见 Multica DEV-215 回执）

- `npx tsc --noEmit`：0 错（修复版＋注释修正版各一次）
- harness 连跑 ×3：141 通过 / 0 失败、退出码 0（run3 显式捕获）；注释修正后再确认跑 ×1：141/0、退出码 0
- 补发路径直接证据：每跑 relay 日志 15 条 `auto-resume 1 device(s) after bridge reconnect`（=S1A6＋S1B3＋S2r3＋S3 3）
- 生产 relay pid 19708 开工前=收工后（零触碰）；FAKEPROJ 自清、无 dev198 残留进程
- 复跑前 `pgrep -f dev198` 四次全净（无并发实例互拆）

## 附带新发现（不入本单）

1. harness S1A 段注释「relay 腿无事件驱动快路径……恢复点落退避长尾」在 dev tip 已过时——DEV-205（ec4b8354）加了退避期 TCP probe 快路径，恢复时延口径叙述需另单刷新（不影响断言正确性，本跑数据长窗恢复 max≈2s 远低于旧叙述）。
2. R2 P3-2/P3-3 如上备忘。

已审查:review-dev215-fix-s1ab.md
