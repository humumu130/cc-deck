# 远端旧分支台账清偿（备料 H）——逐条证据台账

- 执行日期：2026-12-09 ｜ 执行者：Orca worker（orca_session_id:14a19915-e240-46ca-a491-7b927edb0628，task_0af26077e725）
- 仓库：humumu130/cc-deck ｜ 基线：`git ls-remote --heads origin` 实读 148 条 ＝ dev/main/legacy/v0.6 三保护件 ＋ 145 条候选
- 入树：2026-12-09 正本入树 docs/operations/（源：工位 ledger/branch-audit/，执行日志全文随行）
- 证据工具链：origin 全量 fetch 后的 `merge-base --is-ancestor` 亲缘核证；`gh pr list --state all`（334 笔）mergeCommit 亲缘；dev/main 全量 commit 全文 #N 引用扫描；blob `rev-parse`/`--find-object` 内容级核证；清理批一~七 issue（#367/#368/#369/#372/#374/#375/#376）文檔化裁決交叉。

## 裁决口径（家规红线落地）

只删有硬证据的分支，证据分五类：
- **A（22 条）**：分支 tip commit 可达 origin/dev（传递闭包＝分支全部提交都在 dev 历史内，零丢失；含 release/test-75 与三条 base-* 暂存腿）。
- **B（72 条）**：PR 台账 state=MERGED 且 mergeCommit 可达 origin/dev（GitHub 合并记录＋dev 亲缘双证）。
- **C+（22 条）**：PR 显示 CLOSED（本仓手工 squash 收割惯例）＋ dev 落地锚逐条人工核验：字面「收编 PR#N 手工 squash」收编笔（linkquality/boardrecon/treegc/watchdogperm/ratelimit429）、dev commit 与 PR 标题逐字同题（dev-30/dev-31/w26/patrolfix/prchip/prbackflow/revexcl/halfconnr1 等）、R0+R1 合笔收口正文收录（halfconn/inboxv1/planlane/prbackflowr2）、返修链同日同主題同文件集（dispatchfix 12/12）、stacking 祖先链（engsec→engsec-r1、orphancard-r1→orphancard）、pickaxe 签名（cardlifer2 cardlife-pr-merged）。
- **D+（16 条）**：无 PR 的 agent/杂项腿，内容级核证：blob byte-exact 或 `--find-object` 全数入 dev 历史（deck-arch 三件/dev-59/borrow-wave2/replay-ts-diag/org-pin-sweep/native-pager/wsrc2/conn-ux-p0/cutover-b2/b3/b4 等）、DEV-NN 任务号同文件集收口（dev-131/dev-258）、文檔化清理批收录＋tag 产物锚（chore/bump-0.7.1-test.39，#376 批七按版本单一事实源吸收，tag v0.7.1-test.39-nova 指向 tip）。
- **留置（13 条）**：见下表，任何证据缺失/部分落地/语义不明/活 PR 头/备案池在案者一律留置。

## 与夜队清理批（一~七，#367-#376）的关系

- 清理批一~七全部为 **Mac 本地分支清偿**（零远端零 push，174 条本地删除），远端 145 条候选即本任务对象。
- 备案池 16 件（deck 时代未收割真工作，转用户裁决）中远端在位 8 件，本审计：6 件留置（collab/v0.7、org-msr-334aa34d、dispatchappend、org-cli-win、relay-single-conn、cutover-p1）；2 件按**更硬的机械证据**删除并在此记档供 deck 转呈用户——fix/orphancard（PR#88 MERGED，mergeCommit 1b81bf47d∈dev，签名法对 squash 合并有盲区）与 feat/p2tail（PR#110 MERGED，mergeCommit 0d6cad619∈dev）。
- fix/cutover-p1 特别注记：备案池裁为分歧态（6/8 签名中），但本审计取得 **15/15 文件 byte-exact@81baa180**（2026-10-28 cutover 审查批终笔）之反证——尊重在案用户裁决留置，反证记档。

## 删除执行表（132 条）

```
branch | tip | 日期 | 证据类 | 锚点
agent/night-arch/s3-r1-harness | ea2dd02d0 | 2026-11-30 | A | [ANCESTRY_DEV] tip ea2dd02d0 reachable from origin/dev; [PR_MERGED_DEV] PR #198 MERGED; mergeCommit f7b0bf220 in dev; dev f7b0bf220 refs #198: Merge pull request #198 from humumu13
agent/night-fixer-3/f6-firstboot | 5ae88c7d2 | 2026-12-01 | A | [ANCESTRY_DEV] tip 5ae88c7d2 reachable from origin/dev; [PR_MERGED_DEV] PR #197 MERGED; mergeCommit 87d8e354d in dev; dev 87d8e354d refs #197: Merge pull request #197 from humumu13
base-awaituser-b7979176 | b79791768 | 2026-11-04 | A | [ANCESTRY_DEV] tip b79791768 reachable from origin/dev; [NO_PR] no PR with this head branch
base-halfconn-0927565f | 0927565f2 | 2026-11-04 | A | [ANCESTRY_DEV] tip 0927565f2 reachable from origin/dev; [NO_PR] no PR with this head branch
base-planlane-47bf7911 | 47bf79112 | 2026-11-04 | A | [ANCESTRY_DEV] tip 47bf79112 reachable from origin/dev; [NO_PR] no PR with this head branch
feat/connv4a | 1b4fa5b94 | 2026-11-18 | A | [ANCESTRY_DEV] tip 1b4fa5b94 reachable from origin/dev; [PR_MERGED_DEV] PR #143 MERGED; mergeCommit cd89a34f3 in dev; dev cd89a34f3 refs #143: Merge PR#143 feat/connv4a：W-CONNV4A 批
feat/copyaudit | bf1cfc393 | 2026-11-17 | A | [ANCESTRY_DEV] tip bf1cfc393 reachable from origin/dev; [PR_MERGED_DEV] PR #139 MERGED; mergeCommit 509e3605a in dev; dev 509e3605a refs #139: Merge PR#139 feat/copyaudit：W-COPYAUD
feat/dens-domains | 14080f9cd | 2026-11-17 | A | [ANCESTRY_DEV] tip 14080f9cd reachable from origin/dev; [PR_MERGED_DEV] PR #141 MERGED; mergeCommit 048ebfa01 in dev; dev 048ebfa01 refs #141: Merge PR#141 feat/dens-domains：W-DENS
feat/dens-notify | fa6e8f46c | 2026-11-17 | A | [ANCESTRY_DEV] tip fa6e8f46c reachable from origin/dev; [PR_MERGED_DEV] PR #140 MERGED; mergeCommit b4a444f39 in dev; dev b4a444f39 refs #140: Merge PR#140 feat/dens-notify：W-DENSN
feat/review-enginefix-a-pr-15 | 18224c304 | 2026-11-24 | A | [ANCESTRY_DEV] tip 18224c304 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/acctmulti | df98dcb96 | 2026-11-17 | A | [ANCESTRY_DEV] tip df98dcb96 reachable from origin/dev; [PR_MERGED_DEV] PR #142 MERGED; mergeCommit 26f1e10d9 in dev; dev 26f1e10d9 refs #142: Merge PR#142 fix/acctmulti：W-ACCTMULT
fix/create-by-source | 3951f44c5 | 2026-10-28 | A | [ANCESTRY_DEV] tip 3951f44c5 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/detail-keepalive-remove | 666cafe39 | 2026-10-28 | A | [ANCESTRY_DEV] tip 666cafe39 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/engine-chip-slim | 706a0877e | 2026-10-28 | A | [ANCESTRY_DEV] tip 706a0877e reachable from origin/dev; [NO_PR] no PR with this head branch
fix/mobile-settings-plus | da5e517fa | 2026-10-28 | A | [ANCESTRY_DEV] tip da5e517fa reachable from origin/dev; [NO_PR] no PR with this head branch
fix/settings-copy-decline | b581ce16a | 2026-10-26 | A | [ANCESTRY_DEV] tip b581ce16a reachable from origin/dev; [NO_PR] no PR with this head branch
fix/source-name-edit | 18cf8bdc6 | 2026-10-26 | A | [ANCESTRY_DEV] tip 18cf8bdc6 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/source-popover-anchor | 7f8ea2b05 | 2026-10-28 | A | [ANCESTRY_DEV] tip 7f8ea2b05 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/targeted-render | 44b6de227 | 2026-10-28 | A | [ANCESTRY_DEV] tip 44b6de227 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/team-create-redesign | 8db4824b2 | 2026-10-27 | A | [ANCESTRY_DEV] tip 8db4824b2 reachable from origin/dev; [NO_PR] no PR with this head branch
fix/wild-session-onboarding | 5fe6fab04 | 2026-10-27 | A | [ANCESTRY_DEV] tip 5fe6fab04 reachable from origin/dev; [NO_PR] no PR with this head branch
release/test-75 | 17e1d239c | 2026-10-30 | A | [ANCESTRY_DEV] tip 17e1d239c reachable from origin/dev; [NO_PR] no PR with this head branch
agent/deck-fixer-1/dev-21 | 4efb25902 | 2026-11-28 | B | [PR_MERGED_DEV] PR #162 MERGED; mergeCommit 55cc1892a in dev; dev 55cc1892a refs #162: fix: 夜间缺陷台账批 A（relay 侧+链路基建，DEV-21）(#162)
agent/deck-fixer-1/dev-49 | 3b62ad018 | 2026-11-28 | B | [PR_MERGED_DEV] PR #173 MERGED; mergeCommit db3182f88 in dev; dev ea9e3f853 refs #173: fix: 红基线丙类 8 族 29 键定性修复＋005-blankset color-mix 兜底 @supports 
agent/deck-fixer-1/dev-supply | 1a4dbbafb | 2026-11-29 | B | [PR_MERGED_DEV] PR #182 MERGED; mergeCommit 3f5e3b645 in dev; dev fd7e3e56c refs #182: fix: ECS :8888 复活＋桌面 test 通道收进出包链＋APK_FILE 旁路版本闸（DEV-73） (#1
agent/deck-fixer-1/s2a3-selfheal | 805bc32b3 | 2026-11-30 | B | [PR_MERGED_DEV] PR #189 MERGED; mergeCommit 0ec49a52d in dev; dev b8e13f4bc refs #189: [任务] v8-M3-S3：pr_checks 谓词（PR 真值采集腿＋gh 代理口径统一＋定向唤醒分区） (#272)
agent/deck-fixer-1/w21-usage | c641e9dd7 | 2026-11-30 | B | [PR_MERGED_DEV] PR #187 MERGED; mergeCommit 0b86a9c1b in dev
agent/deck-fixer-2/dev-38 | ee8599b30 | 2026-11-28 | B | [PR_MERGED_DEV] PR #168 MERGED; mergeCommit 0eceeba66 in dev; dev 324f477a4 refs #168: fix: S2-W1 端上守卫＋状态词汇表六态 glyph（DEV-40）(#169)
agent/deck-fixer-2/dev-52 | 7cc3956bd | 2026-11-29 | B | [PR_MERGED_DEV] PR #183 MERGED; mergeCommit cb6448b9e in dev; dev cb6448b9e refs #183: feat: wakeup fire/expire 外发必达重试——fired≠投达，对齐 patrol 必达位（DEV-
agent/deck-fixer-2/p21-followup | ef8495c09 | 2026-11-30 | B | [PR_MERGED_DEV] PR #188 MERGED; mergeCommit ac97cb553 in dev; dev cc0644b60 refs #188: fix: S2-A1 手机网络事件驱动重连——WiFi↔蜂窝切换秒级发现（DEV-75 W1/P0·R1，DEV-79）
agent/deck-fixer-2/s2a1-netevent | 03cf5bd40 | 2026-11-30 | B | [PR_MERGED_DEV] PR #190 MERGED; mergeCommit cc0644b60 in dev; dev cc0644b60 refs #190: fix: S2-A1 手机网络事件驱动重连——WiFi↔蜂窝切换秒级发现（DEV-75 W1/P0·R1，DEV-79）
agent/deck-fixer-2/s2b-bridgewatch | 00f493047 | 2026-12-01 | B | [PR_MERGED_DEV] PR #196 MERGED; mergeCommit b32e707ac in dev; dev c5b65148d refs #196: fix: test.28 实锤五刀——图钉右簇真锚定（时间恒定对齐）/聚合+项目卡源标签（self 抑制反噬+桥层打标）
agent/deck-fixer-2/w2-batch-a | f112298e9 | 2026-11-30 | B | [PR_MERGED_DEV] PR #186 MERGED; mergeCommit 678e6eb72 in dev; dev 509e3605a refs #186: Merge PR#139 feat/copyaudit：W-COPYAUDIT 全站文案批（#186 一次到底）
agent/deck-fixer-2/w22-lightcal | 2ca8451ad | 2026-11-30 | B | [PR_MERGED_DEV] PR #191 MERGED; mergeCommit d5e5c00da in dev; dev a108dfde2 refs #191: [正经立项] fix: 手机详情 head 审批/权限开关移除+分隔线微信基准+状态行去重（#218，W-MOB2）
agent/deck-fixer-3/dev-62 | 9f8394829 | 2026-11-29 | B | [PR_MERGED_DEV] PR #181 MERGED; mergeCommit fde360296 in dev; dev fde360296 refs #181: test: DEV-42 尾池清账——cbs 冷启动窗加宽＋watch 出处补齐＋cloud-bridge 测试依赖口径
agent/deck-fixer-3/outbound-fix | dde642274 | 2026-11-30 | B | [PR_MERGED_DEV] PR #184 MERGED; mergeCommit fd7e3e56c in dev; dev fd7e3e56c refs #184: fix: ECS :8888 复活＋桌面 test 通道收进出包链＋APK_FILE 旁路版本闸（DEV-73） (#1
agent/deck-fixer-3/s2-a2-service | 0c220a6d3 | 2026-11-30 | B | [PR_MERGED_DEV] PR #192 MERGED; mergeCommit 59ae6b984 in dev; dev c1783d34e refs #192: [正经立项] 设置页连接状态卡整卡移除（#192，W-RMCARD）
agent/night-arch/m4-draft | b71d1f9b9 | 2026-12-06 | B | [PR_MERGED_DEV] PR #278 MERGED; mergeCommit eb352001f in dev; dev eb352001f refs #278: [设计] v8-M4 候选草案：队列中断保护自动化（PRD §6 机器化——备拍板不立项） (#278)
agent/night-fixer-1/dev-210 | 0f49721df | 2026-12-07 | B | [PR_MERGED_DEV] PR #297 MERGED; mergeCommit 0623f2416 in dev; dev 0623f2416 refs #297: 守门快照在途 abort/WAITING 竞态收口＋test:bridge 断言 29/45g/30a flake 加固
agent/night-fixer-1/dev-224 | 05d2048b9 | 2026-12-07 | B | [PR_MERGED_DEV] PR #302 MERGED; mergeCommit c01cbfdf5 in dev; dev 7e075eb9d refs #302: test: B1-1 修红批——五件裸测试定性＋修锚＋注册入 watch（DEV-239，DEV-234 B1 池首批）
agent/night-fixer-1/dev-292 | 52a9aa407 | 2026-12-08 | B | [PR_MERGED_DEV] PR #329 MERGED; mergeCommit 73b1f1cfc in dev; dev 73b1f1cfc refs #329: docs: wave2 选型卡入树——DEV-68 纸面产出补录（DEV-292，PR #329 squash；nigh
agent/night-fixer-1/f8-doctor | 39102ae43 | 2026-12-01 | B | [PR_MERGED_DEV] PR #194 MERGED; mergeCommit e552c9307 in dev; dev 24fae757b refs #194: [正经立项] polish: 自动消息折叠行改完全居中系统提示形态（#194 渲染精修追加件）
agent/night-fixer-1/pq-causal | 31aecd3bc | 2026-12-06 | B | [PR_MERGED_DEV] PR #281 MERGED; mergeCommit b8cbcc583 in dev; dev 3db6a6d05 refs #281: [任务] plan-gate：plan 面 batch 长度闸≤64＋RR-3 披露域切片＋F11 typeof 闸＋F
agent/night-fixer-1/replay-id-converge | 3ea892127 | 2026-12-01 | B | [PR_MERGED_DEV] PR #207 MERGED; mergeCommit 122bf5a2f in dev; dev 122bf5a2f refs #207: fix: 重推 id 收敛为内容寻址稳定 id——重启重推顶替旧条（DEV-133，#73 债转正） (#207)
agent/night-fixer-1/serve-range | f77f7eb58 | 2026-12-01 | B | [PR_MERGED_DEV] PR #199 MERGED; mergeCommit 4f7f2102e in dev; dev d2924597c refs #199: turnspool-isolation：drainTurnSpool 落点改本实例 dataDir——封测试/沙盒实例删
agent/night-fixer-1/t10-l4c-flake | 4976c40aa | 2026-12-02 | B | [PR_MERGED_DEV] PR #215 MERGED; mergeCommit 37fd7e43e in dev; dev 37fd7e43e refs #215: fix: settleReady 收口幂等闸——verify/轮验双探针并发重推根修，t10 L4c flaky 钉死（
agent/night-fixer-2/dev-225 | e059140ca | 2026-12-07 | B | [PR_MERGED_DEV] PR #301 MERGED; mergeCommit b81d65394 in dev; dev b81d65394 refs #301: DEV-225：submit-enter 双重挂环封顶——guarding-conflict/aborted-defer
agent/night-fixer-2/diag-bootexit | dc40f0957 | 2026-12-06 | B | [PR_MERGED_DEV] PR #284 MERGED; mergeCommit b5e00fd5f in dev; dev b5e00fd5f refs #284: diag-bootexit：boot 窗 wakeup 两态分诊＋org CLI ok:false 映射 exit 码（
agent/night-fixer-2/testcloud-flake | 300f79283 | 2026-12-01 | B | [PR_MERGED_DEV] PR #201 MERGED; mergeCommit 23c6cacfd in dev; dev f4bf246fb refs #201: [正经立项] fix: 桌面 CSS 微调六件——附件钮裸化/气泡去描边/选中换灰/团队灯裸点化等（#201，W-CSS
agent/night-fixer-3/anchor-fromedge | dcf5310e0 | 2026-12-06 | B | [PR_MERGED_DEV] PR #286 MERGED; mergeCommit 63a28c58a in dev; dev 63a28c58a refs #286: [任务] anchor-fromedge：from 端内沿正向锚＋非跨午夜 to 端锚（DEV-185） (#286)
agent/night-fixer-3/dev-227 | 411dfd1a9 | 2026-12-07 | B | [PR_MERGED_DEV] PR #304 MERGED; mergeCommit cab1e15ad in dev; dev cab1e15ad refs #304: test: inject-revive 修锚＋注册入 watch 层——bootfast2 三行 runBootScan
agent/night-fixer-3/dev-246 | 0a8d7e2d9 | 2026-12-07 | B | [PR_MERGED_DEV] PR #312 MERGED; mergeCommit 710f78061 in dev; dev ca58b30c9 refs #312: test: B1-6 收官批——cmode-batch2＋m-observ 两件修锚注册入 watch（DEV-269，
agent/night-fixer-3/dev71-p3 | 8d4e7972f | 2026-12-01 | B | [PR_MERGED_DEV] PR #200 MERGED; mergeCommit 041a66f05 in dev; dev 041a66f05 refs #200: fix: DEV-71 P3×5 批修（DEV-126）——告警风暴护栏＋哨兵开关对称＋toast await＋G1 真
agent/night-fixer-3/plan-zombie | cd140fa17 | 2026-12-06 | B | [PR_MERGED_DEV] PR #279 MERGED; mergeCommit 5be79d633 in dev; dev ff6786387 refs #279: [任务] anchor-winedge：执行器窗闸 to 端测试锚＋quota 谓词窗锚＋僵尸链措辞笔修（DEV-177
deck-arch/dev-74-reconnect | 7ac1bd006 | 2026-11-29 | B | [PR_MERGED_DEV] PR #185 MERGED; mergeCommit 984791396 in dev; dev 984791396 refs #185: docs: DEV-74 跨网跨设备断联根因诊断＋修复施工图（reconnect-resilience） (#185)
feat/aggred | f8e9e7f86 | 2026-11-09 | B | [PR_MERGED_DEV] PR #93 MERGED; mergeCommit ca0e8e270 in dev; dev 1b81bf47d refs #93: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/aggred-r1 | 82bf7b595 | 2026-11-11 | B | [PR_MERGED_DEV] PR #96 MERGED; mergeCommit 62fb2218c in dev; dev 70d8cbbd2 refs #96: [任务] W-P2BATCH5 P2 批五：OPEN_KEY 死写点清账+CI 文案 51+阈值注释（三行级） (#96
feat/alivelamp | ac992bc49 | 2026-11-11 | B | [PR_MERGED_DEV] PR #115 MERGED; mergeCommit 731619bbe in dev; dev 2e4d27ffb refs #115: [任务] W-T11CIFIX：test11 CI 红修——test:alivelamp yml 注册补（PR#115 
feat/ctxclamp | e676e882f | 2026-11-09 | B | [PR_MERGED_DEV] PR #95 MERGED; mergeCommit c71e8dc4c in dev; dev fba4b4d2b refs #95: [任务] W-LDLOCK：leader-dispatch 错误路径漏锁收口——die 放锁+review-of 校验前
feat/detailbug | 70b29fe0c | 2026-11-10 | B | [PR_MERGED_DEV] PR #107 MERGED; mergeCommit 73d98205f in dev; dev 1b81bf47d refs #107: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/drainfix | 698cc87be | 2026-11-11 | B | [PR_MERGED_DEV] PR #112 MERGED; mergeCommit 6c76edb46 in dev; dev c7583a488 refs #112: [任务] W-GATEPROBE-R1 #113 解并：断档 holder 席位回收 delta 重放于 dev 新基座
feat/engcodexfix | 0e2b84c65 | 2026-11-10 | B | [PR_MERGED_DEV] PR #98 MERGED; mergeCommit 21c259d96 in dev; dev 1b81bf47d refs #98: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/engdista | c7fd775b8 | 2026-11-10 | B | [PR_MERGED_DEV] PR #101 MERGED; mergeCommit 2b7944548 in dev; dev 692dc9892 refs #101: [任务] W-COPYAUDIT 全站文案批：巡检+分级清单+落地+六套回归（#186 一次做到底） (#101)
feat/enginefix-qwen-auth-type | 529b1175c | 2026-11-24 | B | [PR_MERGED_DEV] PR #154 MERGED; mergeCommit 1470278fa in dev; dev 1470278fa refs #154: [任务] enginefix：异引擎新建会话两报错治本——codebuddy 模型分档回落（全局 Claude 串不再白
feat/engrestfix | f1617e361 | 2026-11-10 | B | [PR_MERGED_DEV] PR #97 MERGED; mergeCommit bf8befb08 in dev; dev 1b81bf47d refs #97: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/engsec-r1 | 44899e717 | 2026-11-10 | B | [PR_MERGED_DEV] PR #104 MERGED; mergeCommit 0a08d4167 in dev; dev 1b81bf47d refs #104: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/engtraeup | ab75f433f | 2026-11-10 | B | [PR_MERGED_DEV] PR #100 MERGED; mergeCommit e29ef7f46 in dev; dev 1b81bf47d refs #100: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/fzone-b1 | 24e0eca15 | 2026-11-11 | B | [PR_MERGED_DEV] PR #109 MERGED; mergeCommit ec03cd7b3 in dev; dev e83d60304 refs #109: [任务] W-FZONE-R2：工作区切会话暂存恢复——右侧分栏常驻语义补齐 (#117)
feat/fzone-b2 | 5691207b8 | 2026-11-11 | B | [PR_MERGED_DEV] PR #114 MERGED; mergeCommit 6e1bf753c in dev; dev e83d60304 refs #114: [任务] W-FZONE-R2：工作区切会话暂存恢复——右侧分栏常驻语义补齐 (#117)
feat/fzone-r5 | c55557eda | 2026-11-15 | B | [PR_MERGED_DEV] PR #134 MERGED; mergeCommit 6553b6cd1 in dev; dev 6553b6cd1 refs #134: [任务] W-FZONE-R5 工作区真第四列：主面板外扩+底色融合+顶栏线去除（#167 #168 · PR#134）
feat/navbar-p2 | d2b0f7c58 | 2026-11-15 | B | [PR_MERGED_DEV] PR #133 MERGED; mergeCommit 6a5b5e6b1 in dev; dev 6a5b5e6b1 refs #133: [任务] W-NAVBAR-P2 期二：动效对标原版+悬浮窗融合+加高+避让+fisheye 跟随放大（#166 · P
feat/p2tail | eb2c36f50 | 2026-11-11 | B | [PR_MERGED_DEV] PR #110 MERGED; mergeCommit 0d6cad619 in dev; dev 0d6cad619 refs #110: [任务] W-P2TAIL 笔1：trae onContext 水位混列修——per-call 口径一行修（engdis
feat/pairloop | c0bbae39e | 2026-11-10 | B | [PR_MERGED_DEV] PR #108 MERGED; mergeCommit 89d1f9a26 in dev; dev 1b81bf47d refs #108: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/standbykill | aad9db5b0 | 2026-11-10 | B | [PR_MERGED_DEV] PR #105 MERGED; mergeCommit 37079554f in dev; dev 7e075eb9d refs #105: test: B1-1 修红批——五件裸测试定性＋修锚＋注册入 watch（DEV-239，DEV-234 B1 池首批）
feat/uiclean2 | 2ed216a56 | 2026-11-10 | B | [PR_MERGED_DEV] PR #106 MERGED; mergeCommit 112273889 in dev; dev 1b81bf47d refs #106: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
feat/v8-m3-s4-wakefreeze | 83931cb69 | 2026-12-05 | B | [PR_MERGED_DEV] PR #271 MERGED; mergeCommit 4e355fd69 in dev; dev 953c9c295 refs #271: chore: bump 0.7.1-test.41（test 通道：#271–#274 v8-M3 四片：plan-qu
fix/animfast | 05c6b6e75 | 2026-11-23 | B | [PR_MERGED_DEV] PR #152 MERGED; mergeCommit b45249ca3 in dev; dev 242a59feb refs #152: feat: 通知抽屉化+四域切换跟手过渡动画（W-NOTIFY2，#152）
fix/connv4b | 3d787e997 | 2026-11-19 | B | [PR_MERGED_DEV] PR #144 MERGED; mergeCommit c2a1a9115 in dev; dev 786ebac8f refs #144: [任务] W-BOARDCLEAN：看板页净化——PM 工作流迁出泳道区+确认卡 JSON 人话化 (#122)
fix/connv4c1 | 98ae0d88f | 2026-11-19 | B | [PR_MERGED_DEV] PR #145 MERGED; mergeCommit 1b9042798 in dev; dev 58e1c678c refs #145: fix: 移除 W-BLANKSET2 环境探针诊断 UI——设置页复活后临时脚手架显形（#145 收尾）
fix/connv4c2 | fd5b882fc | 2026-11-20 | B | [PR_MERGED_DEV] PR #146 MERGED; mergeCommit 40de1eec5 in dev; dev 5eba22326 refs #146: #146 修复聚合模式输出物 tab 跟活动源误藏（deliverables 改 per-源口径）
fix/connv4d | af35c60e4 | 2026-11-20 | B | [PR_MERGED_DEV] PR #147 MERGED; mergeCommit d875427c9 in dev; dev fbe86ba77 refs #147: docs: 团队工作模式系统性优化设计方案（W-PMOPT2，#147）
fix/connv4e | 1611dd633 | 2026-11-22 | B | [PR_MERGED_DEV] PR #148 MERGED; mergeCommit d383b12d2 in dev; dev 8b583e7d8 refs #148: [任务] W-DOCKIDLE：输入区状态栏空闲态绿行常驻根修（投影滤终态+渲染闸锚会话真相） (#64)
fix/connv4f | a184779af | 2026-11-22 | B | [PR_MERGED_DEV] PR #150 MERGED; mergeCommit e37c167ed in dev; dev 7c3c537f8 refs #150: feat: 状态灯颜色调整+壳层两副作用治理（W-STATLIGHT+W-SHELLSIDE，#150/#162）
fix/drainfix | 390792bf4 | 2026-11-22 | B | [PR_MERGED_DEV] PR #151 MERGED; mergeCommit 59d815b00 in dev; dev fba4b4d2b refs #151: [任务] W-LDLOCK：leader-dispatch 错误路径漏锁收口——die 放锁+review-of 校验前
fix/msglayout | 3890226b1 | 2026-11-15 | B | [PR_MERGED_DEV] PR #132 MERGED; mergeCommit d29778b97 in dev; dev d29778b97 refs #132: [任务] W-MSGLAYOUT：PM消息居中根修+tabpage页头退役（#164 #165 · PR#132）
fix/navr4 | 6c503947f | 2026-11-15 | B | [PR_MERGED_DEV] PR #137 MERGED; mergeCommit 54a1f295f in dev; dev 54a1f295f refs #137: [任务] W-NAVR4 导航条五修：避让输入框底栈+展开态全量滚动（#172 · PR#137）
fix/navr5 | 7d56cb4fa | 2026-11-15 | B | [PR_MERGED_DEV] PR #138 MERGED; mergeCommit cae5ebdbe in dev; dev cae5ebdbe refs #138: [任务] W-NAVR5 导航条密度档：行高 22→16px（PR#138）
fix/notifydead | e27bf0b10 | 2026-11-27 | B | [PR_MERGED_DEV] PR #159 MERGED; mergeCommit 6e2678a2b in dev; dev 6e2678a2b refs #159: [任务] notifydead：通知面板行动钮死钮二现治本——HttpOrigin 活连接兜底（cfg 空窗回落死源根修
fix/offline-source-honesty | ad4fef88b | 2026-11-27 | B | [PR_MERGED_DEV] PR #160 MERGED; mergeCommit 45e282c89 in dev; dev 45e282c89 refs #160: [正经立项] offlineui：源离线说谎面治本（t-0b360983 三刀+调研） (#160)
fix/orphancard | 8b449cf9b | 2026-11-11 | B | [PR_MERGED_DEV] PR #88 MERGED; mergeCommit 1b81bf47d in dev; dev 1b81bf47d refs #88: [任务] W-ORPHANCARD：孤儿卡源头治理键链三断口——续跑复用原卡/闭链基族扩尾/对账兜底 (#88)
fix/p3sweep | f26834d23 | 2026-11-15 | B | [PR_MERGED_DEV] PR #136 MERGED; mergeCommit 8b408b50f in dev; dev 8b408b50f refs #136: [任务] W-P3SWEEP 1115 审查 P3 沉淀清账四件（PR#136）
fix/pq-tie-guard | 34c60b37e | 2026-12-06 | B | [PR_MERGED_DEV] PR #277 MERGED; mergeCommit 7bdde14c5 in dev; dev b8cbcc583 refs #277: pq-causal：mergePending 平局因果序修复（#277 P3-1）＋clearTimeout 时序锚（P
fix/testlock-wording | d434a5fa1 | 2026-12-05 | B | [PR_MERGED_DEV] PR #270 MERGED; mergeCommit ffc944a6a in dev; dev b75f646d6 refs #270: chore: bump 0.7.1-test.40（test 通道：#257–#270 v8-M2 五片＋datasrc
fix/uip2 | 3c0633192 | 2026-11-15 | B | [PR_MERGED_DEV] PR #135 MERGED; mergeCommit 52a22c461 in dev; dev 52a22c461 refs #135: [任务] W-UIP2 导航条四修+悬停门+小屏列表让位+会话文件直开工作区（#169 #170 #171 · PR#1
agent/deck-fixer-1/w26-review-struct | 99acb9911 | 2026-11-30 | C+ | dev cfdb042f feat: W2-6 审查回执结构化四段式（DEV-104）——与 PR#193 标题逐字同题 ｛PR#193 CLOSED(squash-harvest)｝
agent/deck-fixer-2/dev-30 | 259651a53 | 2026-11-28 | C+ | dev 6a55a4824 [任务] dev30：UI 走查遗留清账批…(#165)——PR#165 手工 squash 落地（主题逐字吻合，tip==PR head 无漂移） ｛PR#165 CLOSED(squash-harvest)｝
agent/deck-fixer-3/dev-31 | c3ecbd266 | 2026-11-28 | C+ | dev a27fde25 fix: DEV-31 relay 侧清尾批——codebuddy 文案 20→17+engine-auth qwen vertex+updated_at 收编 (#166)——与 PR#166 标题逐字同题 ｛PR#166 CLOSED(squash-harvest)｝
feat/cardlifer2 | 71835e897 | 2026-11-06 | C+ | dev 5ff5d2da cardlifer2 R3（PR#46 MERGED, mergeCommit∈dev）+ 签名 cardlife-pr-merged 经 pickaxe 在 dev 历史；3ed1b93f bump「cardlife 强制版」 ｛PR#43 CLOSED + R3 #46 MERGED｝
feat/engsec | 2600aef8d | 2026-11-10 | C+ | tip 為 feat/engsec-r1 祖先（stacking 实证）；PR#104 MERGED mergeCommit 0a08d4167∈dev ｛PR#102 CLOSED + R1 #104 MERGED｝
feat/gateprobe | 5e0545ba2 | 2026-11-11 | C+ | PR#113 MERGED mergeCommit c7583a488∈dev；PR 关闭后仅 1 空 commit（diff 为空，CI 重触发） ｛PR#113 MERGED｝
feat/inboxv1 | 6b9895346 | 2026-11-06 | C+ | PR#47 MERGED mergeCommit ca2d2b9f2∈dev，其正文整段收录 R0 工作描述（W-INBOX-V1 三刀全文） ｛PR#45 CLOSED + R1 #47 MERGED｝
feat/linkquality | 6de01358b | 2026-11-05 | C+ | dev 20945c665 chore: 收编 linkquality R1（PR#20 手工 squash…）——字面收编凭证 ｛PR#20 CLOSED(squash-harvest)｝
feat/prbackflow | 2b7c2ecbb | 2026-11-04 | C+ | dev 570f18df4 [任务][用户问] PR 评论回流+R1/R2——与 PR#11 标题逐字同题 ｛PR#11 CLOSED(squash-harvest)｝
feat/prchip | 9c1931e07 | 2026-11-04 | C+ | dev 48ae70b71 [任务][用户问] 审查中卡面 PR 徽章+R1——与 PR#10 标题逐字同题 ｛PR#10 CLOSED(squash-harvest)｝
feat/revexcl | 94569dc08 | 2026-11-09 | C+ | dev e4c9ebef [任务] revexcl：审查单误派实施者第二现收口 (#83)——与 PR#68 标题逐字同题 ｛PR#68 CLOSED(squash-harvest)｝
fix/boardrecon | 461aa1ee0 | 2026-11-05 | C+ | dev 52997b034 chore: 收编 boardrecon R2（PR#19 手工 squash…） ｛PR#19 CLOSED(squash-harvest)｝
fix/dispatchfix | 58c5075ff | 2026-11-23 | C+ | dev 1f6038cf fix: W-DISPATCHFIX 派单链状态一致性根治（三现+fix1/fix2）——分支 4 commit 返修链同日同主題，12/12 檔案集全同 ｛PR#149 CLOSED(squash-harvest); tip 后续 4 commit 均被收口覆盖｝
fix/halfconn | 54dc449d9 | 2026-11-04 | C+ | dev 3f22f6e0（halfconnr1 的 squash）正文完整收录 R0 工作描述（发送失配受理重试+徽标诚实）且 A 入 test-halfconn.mts/probe 文件 ｛PR#8 CLOSED + R1 #12 squash 3f22f6e0｝
fix/halfconnr1 | 731f130ec | 2026-11-04 | C+ | dev 3f22f6e0 本尊 squash，正文与 PR#12 标题逐字同题（徽章死码接线+RN源寻址+抖动窗源过滤） ｛PR#12 CLOSED(squash-harvest)｝
fix/orphancard-r1 | c63631aee | 2026-11-09 | C+ | tip 为 fix/orphancard 祖先（PR#89 MERGED into fix/orphancard 实证）；PR#88 于其后 MERGED，squash 1b81bf47d∈dev ｛PR#89 MERGED + #88 MERGED｝
fix/patrolfix | 877ccaf5d | 2026-11-09 | C+ | dev 70aa1e4a [任务] W-PATROLFIX：桌面巡检沉淀 P1×4+P2×3——与 PR#70 标题逐字同题 ｛PR#70 CLOSED(squash-harvest)｝
fix/planlaner1 | 741a2f173 | 2026-11-04 | C+ | dev db4c71e9 [任务]「规划中」泳道+R1：板卡词表第六态…R1 返修…——R0+R1 一笔收口，与 PR#7 标题同题 ｛PR#7 CLOSED(squash-harvest)｝
fix/prbackflowr2 | 1708fe8f0 | 2026-11-04 | C+ | dev 570f18df4 正文含「R2 test-codex 读桩竞态 until 补」——R2 返修并入同笔 squash ｛PR#13 CLOSED(squash-harvest)｝
fix/ratelimit429 | 0cb539184 | 2026-11-05 | C+ | dev ae730dff chore: 收编 ratelimit429 R1（PR#22 手工 squash…）且 A 入 test-ratelimit429.ts ｛PR#22 CLOSED(squash-harvest)｝
fix/treegc | 66a5ec853 | 2026-11-05 | C+ | dev 46d35eba4 chore: 收编 treegc R1（PR#18 手工 squash…） ｛PR#18 CLOSED(squash-harvest)｝
fix/watchdogperm | a264ba7b6 | 2026-11-05 | C+ | dev 2e8a7749e chore: 收编 watchdogperm（PR#30 手工 squash…） ｛PR#30 CLOSED(squash-harvest)｝
agent/deck-arch/dev-46 | fd71afdc1 | 2026-11-28 | D+ | dev 7f89b4b3 docs: session-manager 分域拆解①施工图入树（DEV-46）——1/1 文件 byte-exact ｛DEV-46 收口｝
agent/deck-arch/dev-58 | 27dba5672 | 2026-11-28 | D+ | dev ba6c2c89 设计三件入树（DEV-58/59/60）——1/1 byte-exact ｛DEV-58 收口｝
agent/deck-pm/dev-60 | 7e2dd5e14 | 2026-11-28 | D+ | dev ba6c2c89 同上——1/1 byte-exact ｛DEV-60 收口｝
agent/deck-research/borrow-wave2 | 18ec48a5f | 2026-11-29 | D+ | docs/product-review/borrow-wave2.md 与 dev 现树 byte-identical；issue #370（DEV-292）文档化「cherry-pick 18ec48a5→PR→dev」，18ec48a5=分支 tip ｛#370 文档化收录｝
agent/deck-research/dev-59 | c01e78d62 | 2026-11-28 | D+ | dev ba6c2c89 同上——1/1 byte-exact ｛DEV-59 收口｝
agent/night-arch/replay-ts-diag | 500690a4d | 2026-12-01 | D+ | 两文件 blob 均入 dev 历史（1ff2e35b 2026-12-01 收录） ｛blob find-object｝
agent/night-fixer-3/dev-131 | 4b891e12d | 2026-12-01 | D+ | dev 0290629e fix: DEV-131 test-c4 F2 干净基线红收口 (#204)——4/4 同文件集，收口版为演化终版 ｛DEV-131 收口 #204｝
agent/night-fixer-3/dev-258 | 8dbb20c94 | 2026-12-07 | D+ | dev b2e17c44 test: B1-4 修红续批（DEV-258）——9/9 代码文件覆盖（6 byte-exact+3 演化）；分支独有仅 4 件 review 过程 md ｛DEV-258 收口｝
agent/night-fixer-3/org-pin-sweep | 024d27b08 | 2026-12-08 | D+ | dev 2451d2a1 test: org-pin-sweep 十套件统一补…（DEV-274）——10/10 byte-exact，slug 在 dev commit 标题 ｛DEV-274 收口｝
chore/bump-0.7.1-test.39 | 3fec40091 | 2026-12-04 | D+ | tag v0.7.1-test.39-nova 指向 tip 3fec4009（产物锚保全）；清理批七（#376）按版本单一事实源吸收（dev VERSION=test.41≥test.39）——文档化清理批收录 ｛type-3: 清理批七台账｝
fix/conn-ux-p0 | af0196d67 | 2026-10-28 | D+ | dev 1a4ad0b6 [正经立项] feat: 连接域P0 状态可见性（同日）——5/5 代码文件 byte-exact；分支另有任务书 md 未入树（脚手架件，台账注记） ｛1a4ad0b6｝
fix/cutover-b2 | 5fc1d27b7 | 2026-10-28 | D+ | 代码 blob 全数入 dev 历史（5064f977/0d5b1c54 2026-10-28）；dev 0d5b1c54 自述「cutover 四批代码面全毕」 ｛cutover 系列收口｝
fix/cutover-b3 | c91819dc3 | 2026-10-28 | D+ | 5 文件 SAME@0d5b1c54 + relay.mjs 双副本 blob 入 dev@0d5b1c54 + session-manager blob 入 dev@c8bddae9 ｛cutover 系列收口｝
fix/cutover-b4 | da12db549 | 2026-10-28 | D+ | 全部代码文件 SAME@0d5b1c54（byte-exact） ｛cutover 系列收口｝
fix/native-pager | 7ed6273bc | 2026-11-02 | D+ | dev d8de9a24 [P0·六修终章] 翻页器换原生（同日）——1/1 byte-exact ｛d8de9a24｝
fix/wsrc2-source-badge | 21b036f57 | 2026-10-30 | D+ | dev b77668d6 W-SRC2 聚合源标签四路收口（同日）——4/4 文件覆盖（3 byte-exact+1 演化） ｛b77668d6｝
```

## 留置表（13 条）

```
branch | tip | 日期 | 留置原因
agent/night-arch/s3-r3 | 54b2417fa | 2026-12-01 | 三个测试/压测文件（agg/bench/soak-s3-r3）从未入 dev（blob NOT-FOUND），无任何收口锚——证据缺失
agent/night-fixer-2/dev-255 | b85f9624b | 2026-12-08 | 部分落地：30 个分支文件仅 7 件入 dev（ea15e4a9，DEV-255）；其余由 session-src 线（PR#319 CLOSED 并集重放）承接，无完整落地证据
collab/v0.7 | 4a36e700b | 2026-10-19 | 备案池分歧态（清理批五 #374 裁决转用户）：191 文件差异的全 D 态旧协作线，无吸收锚——语义不明
docs/org-msr-334aa34d | e79ef64fa | 2026-10-27 | 备案池（清理批五转用户）：A 路独立出稿未入树（dev 仅收 B 路 org-msr-18265972.md），删除即丢失 A 路设计稿
feat/cardterm-review3 | 357f11f8f | 2026-11-12 | PR#123 自述「审查件·不并」——按设计不合并的审查夹具；清理批核验评论将其列为远端悬空保护件
feat/review-enginefix-b-pr-15 | 11d4b3861 | 2026-11-24 | PR#155 为 PR#154 追审（路B）review 分支，dev 无对应收口锚——审查件语义，证据缺失
feat/ui-followup | f3fb80dfd | 2026-10-30 | 部分落地：18 分支文件 9 件 blob 入 dev；web-console 六件与三测试文件未证落地
fix/cutover-p1 | 4a265e4b5 | 2026-10-28 | 备案池分歧态（清理批五转用户，6/8 签名中）；本审计另获 15/15 文件 byte-exact@81baa180 之反证——尊重在案用户裁决留置，反证记档供 deck 转呈
fix/dispatchappend | 90797d577 | 2026-11-05 | 备案池（清理批五裁决未吸收转用户）；本审计证实代码主体（appendOnly 续读, tag t-a5e9f79e）已入 dev@2cd3b489 但 test-dispatchappend.ts 未入——部分落地
fix/org-cli-win | e23e6bf47 | 2026-10-29 | 备案池（清理批五裁决未吸收转用户）；test-org-cli-win.ts 从未入 dev——证据缺失
fix/pm-keepalive | 5c6d838f8 | 2026-10-28 | adopt.ts 分支改动后 dev 无后续触碰、test-287 blob 未入 dev——证据缺失
fix/relay-single-conn | a27c931ce | 2026-10-29 | 备案池（清理批五裁决未吸收转用户）——15 文件 release 型分支无收口锚
fix/sessionmutex | 51fdc8c9b | 2026-11-05 | PR#29 OPEN（全仓唯一在开 PR）——活 PR 头，零触碰
```

## 复核对账

```
基线（执行前实读）      ：148 条 ＝ dev/main/legacy 三保护件 ＋ 145 条候选
删除执行（逐条单删）    ：132 条全部成功（git push origin --delete ×132，含 DNS 间歇重试），0 失败
留置                    ：13 条（见留置表），复核全部在位
执行期间新出现（非本任务）：2 条——agent/deck/dev-135-runbook、fix/turnspool-env-aware（其他会话活跃工作，未触碰）
执行后远端实读          ：18 条 ＝ 13 留置 ＋ dev ＋ main ＋ legacy/v0.6 ＋ 2 新增
对账                    ：148 − 132 ＋ 2 ＝ 18 ✓；删除集残留 0；留置集缺失 0
执行日志                ：remote-branch-cleanup-2026-12-09-deletions.txt（132 条 OK 逐条留痕，随本台账全量入树；仓规 *.log 不入库故转 .txt，内容即工位 deletions.log 原文）
```