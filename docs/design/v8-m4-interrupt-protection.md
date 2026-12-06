# 队列中断保护自动化（PRD §6 机器化）——v8-M4 候选

> DEV-171 · 2026-12-06 · night-arch（架构审视席纸面单）· v8-M3 全收官（#271-#274＋收口批 #275-#277）后 dispatch-queue PRD 余量 §6/§7 的 M4 候选设计。
> 输入：①`docs/specs/dispatch-queue-prd.md` §1（手工形态痛点）/§3（snapshot 字段）/§6（中断保护）/§7（UI 面）/§9（开放问题）；②`docs/design/v8-orchestration-semantics.md` §4（与现 wakeup 基建映射——M4 挂点延续该映射）＋§6 M3 收编口径；③现实代码：`relay/src/plan-queue.ts`（pqRetry 腿＝中断保护的手工前身与单写失败级前身）、`relay/src/wakeup.ts`（executor/窗闸/quota 谓词）、`relay/src/org.ts:1396-1540`（queue 命令族）、`relay/src/session-manager.ts`（releasePlanQueue 编排单点/closeOpenDispatches/park 族）、`relay/src/quota-watch.ts`（额度探针）。
> 边界：**纯纸面，不替用户拍板**——M4 立项与否、UI 面是否随行均为拍板项（§5）。动刀等设计过审拆单。

## 0. 一句话结论

把「额度撞墙/紧急刹车」从**手工损毁场**（PM 逐 worker 手记 PROGRESS.md、进度靠人肉抢救）变成**一次命令/一条规则的事实迁移**：停 worker → 自动快照（worktree git 态＋resume_note）→ 队列项回退 queued → 恢复窗 release 时任务书＋快照拼装续作。两级中断保护各守一层：已落地的 pqRetry 腿守「单次写失败」，本设计守「整场停止」——写口同一、粒度不重叠、语义接力（§2.4）。

## 1. 问题与现状手工形态

**损失面**：额度窗口撞墙（5h 窗满）或紧急刹车（1111 全员急停类）时，在途 worker 的半成品（worktree 里未提交改动、已推分支、进行到一半的任务步骤）是唯一不可再生资产——重开一单从头跑＝双倍 token＋丢上下文。1029 手工实战已验证「被停 worker 中断快照＋条件批」可救回（PRD 头注），本设计将其机器化。

**今日手工形态与痛点**：PRD §1 已述（PM 手写任务书→手记 PROGRESS.md 中断快照→手工 README 派发序；「手工记账易丢，用户两次纠正不要丢失进度」），此处不重写。补两条 PRD 未展开的**机制层现状缺口**（皆有代码实证）：

1. **队列生命周期 dispatch 后开环**：`QUEUE_TRANSITIONS` 有 dispatched→done|failed 出边（`plan-queue.ts:72`），但收割回写钩子不在 M3 批（`plan-queue.ts:66`「dispatched→done/failed 的 worker 收割回写钩子不在本批」）——transitionItem 生产调用面（relay/src）只有两处：release 的 dispatched 迁移（`session-manager.ts:8597`）与 hold/unhold（:9356；测试锚在 test-plan-queue.ts）。**dispatched 项今天无任何路径回写终态**：worker 收工后 queue 项永远停在 dispatched，快照回退（§2.2）若不配终态闭环，生命周期仍是半开环。
2. **park/断档路径已经在停 worker，但进度无载体**：组挂起链 `parkGroupMembers→closeOpenDispatches("failed","回合中断")→retireSession/haltSessionStream`（`session-manager.ts:13542-13571`；停流=stop+killTree＋代际守卫 :13584 起）、断档兜底（:13070）、僵尸看门狗（:13956）——这些边停掉 worker 后，plan-queue 侧对应项停在 dispatched（缺口 1），worktree 进度只活在树里，无 resume_note、无队列态承接。

**结论**：M4 不是从零建「停场」能力（停的机械早已多处存在），而是给「停场」补**进度承载与恢复语义**——这决定了设计的重心在快照数据面与生命周期闭环，不在停流本身。

## 2. 语义设计

### 2.1 触发链：手动刹车＋额度自动刹车（两入口一编排）

**编排单点**（对齐 releasePlanQueue 先例，`session-manager.ts:8569-8616` 由 orgAction case 与 executor 两入口同调）：新增 `snapshotAllPlanQueue(opts)` 方法，手动/自动两入口都调它——

- **手动**：`org queue snapshot-all [--batch B]`（org.ts:1396-1540 命令族新 sub，落点同 release：`session-manager.ts:9360-9363` 同款薄转发）。
- **自动（额度撞墙）**：**新谓词 `quota_exhausted`＋新 action kind `queue-snapshot`，走 M3 executor 链，不复用 quota_recovered，也不在 quota-watch 探针上直挂副作用**。论证：
  - quota_recovered 语义是「回落」（pct5h ≤ maxPct，`wakeup.ts:76-81`）＝油门；刹车要的是「撞墙」（pct5h ≥ stopPct）＝反方向。复用会得一个 maxPct 语义反转的怪胎谓词，词表闸（`wakeup-api.ts:118`）与 plan 命令层 `--quota` 的心智模型全污染。
  - quota-watch 的 stop 边已有事实信号（`quota-watch.ts:271-287`：pct5h ≥ stop → `quotaHealth(level:"stop")`＋云推），但**直挂副作用**（在 stop 边回调 snapshot-all）＝绕开 M3 建成的一切：无 chainKey 去重、无 F1 启动对账（`wakeup.ts:943-963` reconcileFiredOnBoot 崩溃窗补跑）、无 P2-1 先落盘再外发、无 E4 防风暴。M3 的架构要点就是「事实→规则→执行器」单链（v8-orchestration-semantics.md §4 映射表），M4 挂点延续该映射，不开旁门。
  - 形态对称：`quota_recovered { maxPct, window }` ↔ `quota_exhausted { minPct, window }`，facts 面同吃 `facts.quota.pct5h`（`index.ts:923` 已有采集；缺席/null 恒 false——fail-open 宁可漏刹车不误杀整场，同 :76-81 口径）；action 对称：`{ kind: "queue-release", batch }` ↔ `{ kind: "queue-snapshot", batch }`（WakeupAction 词表 `wakeup-api.ts:148` 扩双值）。arm 面=plan 命令族增 `--quota-stop <pct>` 形（与现 `--quota` 互斥），chainKey `plan-quota-stop:<batch>`。
  - **刹车/油门并存语义**：撞墙规则 fire（刹车）后**不重 arm**（撞墙事实持续真，重 arm＝每拍重刹；与 quota 一次性形 `wakeup.ts:1035-1067` 的批空退役同理——刹车链 fired 即终态，恢复靠油门链 quota_recovered 的既有重 arm）。两链一个停场一个放行，窗语义对偶互不接管。

### 2.2 快照动作：逐在途项四步（停→采→注→退）

对每个 status=dispatched 的目标项（--batch 过滤；含从未起跑的下游排队项，见步④b）：

- **① 停**：按 dispatch_id 定位 worker 会话 → `closeOpenDispatches(sid, "failed", "额度急停，回合中断（快照续作）", true, false, undefined, "backlog")`（签名 `session-manager.ts:5923`；backlog 板卡回位＝可重派形态，对齐断档兜底 :13070）。停流机械复用 haltSessionStream（stop+killTree＋代际守卫防假终态帧）。**快照必须在停确认后**（killTree 异步补刀，见 §5 拍板点 1 的时序裁量）。
- **② 采（worktree 快照）**：worktree 路径解析＝dispatch-lock 锁记录（`dispatch-lock.ts:24-31` WorktreeLock 带 slug/dispatch_id；扫描根 CCR_WT_ROOT 缺省 /private/tmp，:210-217）＋台账行兜底。采集三件：`git log --oneline -10`（commits）、`git status --porcelain`（uncommitted_files）、`git diff --stat` 摘要；树缺席（外部会话/云端无树）＝结构化降级占位（先例 `session-manager.ts:10054` 云端 worktree 缺席占位不炸）。
- **③ 注（resume_note 生成）**：模板化生成（非 LLM 生成——刹车场景恰是额度耗尽，不再烧 token）：中断时刻＋进行到哪（commits 尾行＋未提交文件清单）＋续作第一步提示（「先读 worktree 现状核对再动工」）＋原任务书验收点复读。注入 `QueueItem.snapshot`（schema 已占位：`plan-queue.ts:52-53`「Q2 占位：中断快照——本批只存不消费」——M4 就是消费它的批）。
- **④ 退（队列状态回退 queued）**：`QUEUE_TRANSITIONS` 增边 `dispatched → queued`（现状 dispatched 只出 done|failed，`plan-queue.ts:67-75`），迁移走 transitionItem 状态机闸＋patch 带 snapshot 与 interrupted_at（**不得**走 pqRetry merge 落盘的绕闸路——见 §2.4 判据 3）。
  - **④b 下游排队项（从未起跑）**：dispatched 项若还坐在下游 dispatch-queue（编制触顶排队，`dispatch-queue.ts:16-29`）＝无 worker 无树可采：`dequeueDispatch(dispatchId)`（:91）召回＋直接回退 queued，snapshot 记 `{resume_note: "从未起跑，直接重放"}` 形占位。撞墙时把排队单留在下游＝席位一空就自动派发，恰与急停动机相反——**召回是必须项不是可选项**。

**幂等**：重复 snapshot-all 对已 queued/终态项零动作（状态机闸自然拒 dispatched→queued 以外的形态）；全场无在途＝响亮返回「无可快照项」零噪声（对齐 release 空场语义 `session-manager.ts:8573`）。

### 2.3 恢复拼装：release 续作（S3）

- **prompt 拼装**：releasePlanQueue 派发循环（`session-manager.ts:8591` 现传 `it.brief`）升级——项带 snapshot 且本次为续作（interrupted_at 在场）时，prompt = 任务书原文＋续作段（worktree 路径/尾 commits/未提交清单/resume_note/续作纪律行）。快照随项存续留档（审计面），二次中断由新快照覆盖（旧快照不挂）。
- **worktree 接力**：续作单应落**同一 worktree**（未提交改动在那）——dispatchWorker 已有 worktree 入参与锁认领（`session-manager.ts:11025`/`:11906-11923`）。拦路虎＝收口边「**脏树不清锁**」守卫（`:6832-6856` W-TREEGC：中断收口遇 worktreeDirty 锁留守 2h 防裸奔＋wt-guard 审计）——急停的中断收口必然脏树（半成品在树）→ 锁留守 → 续作派发撞 worktree-busy 预检（`:12281-12289`）。**解法**：snapshot-all 在快照采集成功后按 slug 显式清锁（`clearSlugWorktreeLock`，`:137` 已 import；清锁合法性＝快照已把「占位牌」职责接管进 queue.json，裸奔风险由 queued＋snapshot 承载）。快照采集失败则不清锁（保守——树进度未入账前锁继续留守）。
- **期望账自动闭环（零新代码语义）**：①停边 closeOpenDispatches("failed") 天然走 cancelExpectationRule（park 链同序实证 `wakeup.ts:48-50`）→ 期望规则随撤；②续作 dispatchWorker 建卡即重 arm（arm-on-dispatch `wakeup.ts:1082-1103`）→ 新期望随建。刹车/续作对期望账的记账是既有机械的自然结果。
- **终态闭环（收割回写）**：续作完成边（closeOpenDispatches）回写 queue 项 dispatched→done|failed（缺口 1 的闭合一并落 M4——判据见 §5 拍板点 5）。

### 2.4 与 pqRetry 腿的边界（关键设计点）

pqRetry（`plan-queue.ts:141-231`，#275 A 路 R2/R3＋#277 pq-tie-guard）是「**单次写失败**」粒度的中断保护：savePlanQueue 抛错→挂起快照 pqRetry{attempt,dir,pending}→指数退避 1s/4s/16s 永不停手（:216-222）→merge 落盘（R3① :200-213）＋读合并（R3② :130-132）＋涵盖判据才清腿（R3③ :185-190 itemsSig）。snapshot-all 是「**整场停止**」粒度。两级关系＝**保护对象不同、写口同一、语义接力**：

| 维度 | pqRetry 腿（已落地） | snapshot-all（本设计） |
|---|---|---|
| 保护对象 | 队列文件**写迁移**（内存→盘的 fs 可靠性） | worker**工作进度**（worktree→队列文件的跨进程保全） |
| 触发 | fs 异常自动（catch 块 :192） | 人工命令/额度事实 |
| 粒度 | 单笔/单批 status 迁移 | 整场在途（多 worker 多项） |
| 存续 | 进程内（pqRetry 单槽，重启即弃——盘面停最后成功态） | 落盘 snapshot 字段（重启/换壳不丢） |
| 涉 worker/树 | 否 | 是（停流＋git 采集） |

**不重叠不互踩四判据**（验收点 2 的行锚实证）：

1. **写口同一（铁律）**：snapshot-all 的队列回写必须走 savePlanQueue→（失败时）pqRetry 兜底——它**享受**第二级保护而不自建重试；禁止第二写口。反向 pqRetry 也不感知 snapshot 字段（mergePending 逐 slug 整项 LWW，`plan-queue.ts:159-168`，snapshot 随项走无需特判）。
2. **闸路分工**：pqRetry 的 merge 落盘**绕过** transitionItem 状态机闸（:157-158 头注自认——pending 平局盘面赢正是防绕闸路径复活终态单）；snapshot-all 的 dispatched→queued 回退**必须走** transitionItem 新边。两路永不互换：绕闸腿只还原已发生的迁移，状态机腿才发起迁移。
3. **LWW 接力实证（互踩防护）**：正向——pqRetry 挂着旧 pending（dispatched 态，updated_at 旧）时 snapshot-all 回退 queued 落盘（updated_at 新）→ 后续 merge LWW 判 queued 胜（:161-164 `p.updated_at > d.updated_at` 才 pending 赢）；同毫秒平局盘面赢（:156-158 F1）→ 回退不丢。反向——snapshot-all 自身写失败进 pending（queued 新值）→ 重试腿 merge 落盘带回回退迁移——**两级接力而非互踩**。
4. **单槽无特判**：pqRetry 单槽＋跨 dir 守卫（F2 :197-213）对 snapshot-all 零改动生效；snapshot-all 不新增 dir、不触碰 pqRetry 结构。

```
写口唯一：savePlanQueue（tmp+rename 原子写）
  ├─ 成功 → 落盘（snapshot-all 回退 / enqueue / release 迁移 …全走此路）
  └─ 失败 → pqRetry 腿（L1 单次写失败保护：退避重试＋merge 落盘）
              ↑ 兜底对象包含 L2 自身的回写——L2 不自建重试
停场语义：snapshot-all（L2 整场停止保护：停 worker→采树→注 snapshot→退 queued）
              └─ 队列回写 ──→ 同一写口（判据 1）
```

### 2.5 CCR_WAKEUP=0 退化形

与 M1 验收条 4 同款口径（v8-orchestration-semantics.md §6）：**手动 snapshot-all 照常**（orgAction 链不依赖 wakeup 装配，同 release）；**自动刹车不可 arm**——`--quota-stop` 形 plan 在 wakeup 服务缺席时响亮拒（对齐现 plan 的 `session-manager.ts:9374-9375`「条件唤醒服务未装配（CCR_WAKEUP=0）——plan 不可用」）。已 armed 的急停规则随服务停评而冻结（armed 态留盘，复通即续评——DEV-43 既有语义）。全链开关回滚语义保留。

### 2.6 与 S4 组挂起的边界（防双停）

S4 定谳口径：park=**收口不是暂停**（`wakeup.ts:46-53`——parkGroupMembers 先 closeOpenDispatches("failed") 再冻结规则，派单类期望在更早一跳已终局）。M4 与 park 是**同向不同层**：park 停的是「组编制」（成员退休/板冻结/规则冻结），snapshot-all 停的是「队列批次」（项回退＋进度承载）。边界判据：**组已 parked 时 snapshot-all 对该组 dispatched 项仍可执行**（成员已被 park 链停掉、快照采集照常——worktree 还在）但**不重复停流**（closeOpenDispatches 对已收口会话零单自然零动作）； revive 后组内 queued 项经 release 续作（§2.3），与规则解冻墙钟补偿（`wakeup.ts:609-658`）正交不互踩。反向：snapshot-all 不冻结规则、不动编制——它是批次级急停，不是组休眠。

## 3. 分期建议（M4 内部三切片，每片独立可验收）

| 片 | 内容 | 量级 | 依赖 |
|---|---|---|---|
| **S1 手动命令面** | snapshotAllPlanQueue 编排单点（①-④ 步＋④b 召回）＋状态机 dispatched→queued 新边＋snapshot 字段消费面（list 展示）＋org CLI sub＋slug 清锁 | M | 无（纯编排＋域件） |
| **S2 探针自动触发** | quota_exhausted 谓词＋queue-snapshot action 词表＋plan --quota-stop 形＋executor 接线（刹车链 fired 不重 arm） | S-M | S1（编排单点已在）；M3 executor 链（已落） |
| **S3 release 续作拼装** | prompt 拼装＋worktree 锁接力验收＋收割回写闭环（dispatched→done/failed 钩子，缺口 1 闭合）＋二次中断覆盖 | M | S1（snapshot 数据面） |

顺序论证：S1 先行＝自动化的动作体先可人工验证（S2 只是把手指从扳机换成规则）；S3 后置＝续作拼装依赖快照数据面稳定，且收割回写与续作天然同批（都在「dispatch 之后的生命周期」面）。UI 面（PRD §7）不随行（拍板点 3）。

## 4. 验收条草案（每片可独立复核）

**S1**：
1. 双 worker 在途跑批 → `org queue snapshot-all --batch B` → 两 worker 进程退出（真活性 dead 实证）、台账 failed 中断口径、板卡回 backlog、queue 项回 queued 且 snapshot 四字段非空（commits/uncommitted 与树上 `git log/status` 实测一致）；
2. 下游排队项（编制触顶形态构造）被召回：dispatch-queue.json 无该 id、queue 项回 queued 带占位 resume_note；
3. 幂等：重复执行对已 queued 项零动作；空场响亮返回零噪声；
4. `CCR_WAKEUP=0` 下手动命令照常（orgAction 链不依赖装配）；
5. **两级接力实证**：savePlanQueue 失败注入（盘故障桩）→ snapshot-all 回写失败进 pqRetry pending → 腿 merge 落盘带回 queued＋snapshot（§2.4 判据 3 反向）；
6. 脏树清锁时序：快照采集成功→slug 锁清（续作可派）；采集失败→锁留守＋wt-guard 审计（保守面）。

**S2**：
1. 沙盒桩 pct5h ≥ stopPct → 急停规则 fire → executor 执行 snapshot-all（wakeup-report EXECUTED 行＋链审计帧）；
2. chainKey 去重：重复 plan 同批不双链（REARM-DEDUPED 同族）；
3. **崩溃窗**：fire 落盘后 executor 前杀 relay → 重启 reconcileFiredOnBoot 补跑（快照不丢，`wakeup.ts:943-963` 既有腿承接）；
4. 刹车/油门并存：同批 quota_recovered 链与急停链并存，撞墙→停场→恢复窗→放行全链走查互不抢跑；
5. `CCR_WAKEUP=0` → `--quota-stop` arm 响亮拒。

**S3**：
1. 带 snapshot 项 release → 新 worker prompt 含续作段（任务书＋snapshot 拼装实证）；新单落同一 worktree（锁接力：旧锁已清、claim 成功）；
2. 续作 worker 收工 → queue 项回写 done/failed（收割闭环——缺口 1 消失）；
3. 二次中断 → snapshot 被新值覆盖（旧快照不留挂）；
4. 回归：无 snapshot 项 release 行为零变（prompt=brief 原样）。

## 5. 开放问题＋拍板点清单（用户逐项拍）

1. **停止手段边界（PRD「ccops stop」的安全性）**：现机械＝haltSessionStream 硬停（stop+killTree，`session-manager.ts:13584` 起）＋killTree 异步补刀窗。两个子项：①硬停 vs 宽限停（给 worker 一回合自行 commit——进度更干净但多烧一回合 token，与急停省额度动机相悖；**推荐硬停＋快照兜底**——快照本来就是为未提交态设计的）；②停确认时序：killTree 后轮询 pid 退出（kill-0，上限 ~10s）再采快照 vs 直接采（未提交清单可能与垂死进程的最后一写竞态；**推荐轮询后采，超时带「may-race」标注照采**）。
2. **快照存域**：queue.json 内嵌（PRD §3 缺省，**推荐**——单一事实源＋pqRetry 兜底＋无跨文件一致性问题；体积帽：commits≤10 行、uncommitted≤50 行、resume_note≤2000 字）vs 旁文件 snapshots/<slug>.json（队列文件精瘦但第二写口＋自己的原子写/重试面＋跨文件一致性——违背 §2.4 判据 1 的精神）。
3. **UI 面（PRD §7）是否随行**：**推荐不随行**——M4 纯编排面（CLI＋规则），队列 tab 卡片/快照查看独立立项（跨端同构军规下单做一批反而干净）。
4. **既有停场边是否挂最小快照**：park/断档兜底/僵尸看门狗（§1 缺口 2 三边）今天也在停 worker 且进度无载体——M4 只罩 snapshot-all 命令面，还是把「dispatched 项非正常收口边→自动最小快照（无 resume_note，树态自动采）」一并挂上？**推荐 M4 不扩**（守批界），单开跟进单排产。
5. **收割回写闭环是否并入 M4-S3**（§2.3 终态闭环/§1 缺口 1）：**推荐并入**——回退边落地后 dispatched 项生命周期若仍无终态回写，「快照续作→done」与「从未快照→永久 dispatched」两形态并存，list 视图语义割裂；并入成本小（closeOpenDispatches 边一处挂钩）。
6. **M4 立项与否**：本单只备草案。若立项，建议随下一 test 通道批次出验证窗（§3 三片可拆 2-3 批）。

## 附：证据索引

- 队列域件：`relay/src/plan-queue.ts`——snapshot 占位 :52-53、状态机 :67-75（dispatched 无 queued 回边）、pqRetry R2/R3 :141-231（退避 :216-222、merge 落盘 :200-213、读合并 :130-132、清腿判据 :185-190）、mergePending LWW＋平局盘面赢 :156-168、收割钩子缺席注记 :66。
- 编排层：`relay/src/session-manager.ts`——releasePlanQueue 单点 :8569-8616（prompt=brief :8591、dispatchWorker :8591、逐单落盘 :8599-8601）、plan-queue case :9318-9449（release 薄转发 :9360-9363、plan 服务缺席拒 :9374-9375）、closeOpenDispatches 签名 :5923、脏树不清锁守卫 :6832-6856、park 族 :13542-13571、haltSessionStream :13584 起、断档兜底 :13070、worktree 锁认领 :11906-11923、busy 预检 :12281-12289。
- 唤醒链：`relay/src/wakeup.ts`——quota_recovered :76-81、谓词族 :59-81、WakeupAction :89-101、park=收口不是暂停口径 :46-53、reconcileFiredOnBoot :943-963、mkPlanExecutor（quota 一次性形/批空退役）:985-1070、arm-on-dispatch :1082-1103、冻结/补偿 :609-658；`relay/src/wakeup-api.ts` 谓词/action 词表闸 :118/:148。
- 额度探针：`relay/src/quota-watch.ts`——stop/warn 阈值判定与 quotaHealth :267-303、payload :326；facts 接线 `relay/src/index.ts:923`；装配序注记 :859-863。
- 队列/锁配套：`relay/src/dispatch-queue.ts`（QueuedDispatch :16-29、dequeueDispatch :91）、`relay/src/dispatch-lock.ts`（WorktreeLock :24-31、claimWorktreeLock :109、clearSlugWorktreeLock :195、CCR_WT_ROOT 扫描 :210-217）。
- 上游文档：`docs/specs/dispatch-queue-prd.md` §1/§3/§5/§6/§7/§9；`docs/design/v8-orchestration-semantics.md` §2.3（W3 额度恢复唤醒源）、§4（基建映射与 E1-E5 扩展位）、§6（M1-M3 分期与 M1 验收条 4 退化口径）。
