# DEV-125 施工图：relay boot 链重放时间戳塌陷（db 切源丢时间线）

> 诊断单：DEV-125（备案池解冻 A2，源 DEV-71/72 审查尾池 P2）。
> 诊断报告全文：`~/.cc-deck/artifacts/diagnose-dev125-replay-ts.md`（复现证据/排查矩阵）。
> 本文只承载行为级修复方案与排产建议——诊断代码已随分支提交（`relay/scripts/diag-dev125-replay-ts.ts`）。

## 问题（一句话）

`CCR_BOOT_FROM=db` 切源态下，relay 每次 boot 把**所有库行已知会话的内存时间线整条清空**（回放侧 logs 被 `dbRowsToReplayed` 的空数组覆盖），随后只剩 boot 后重推的「当前时刻」条目——web-console 历史回放面塌成「现在」。

根因三件套（缺一不塌，合起来必塌）：

1. **死代码兜底**：`relay/src/index.ts:407` 意图「库行覆盖时回落回放 logs」，但读的是 `prev.state.logs`——`SessionState` 无 `logs` 字段（types.ts:251 起，0 命中），条件恒 false，**永不生效**。正确引用是 `prev.logs`（ReplayedSession 顶层字段，history.ts:190-193）。生产 boot 日志侧证：`[boot-from-db] 切源：库 100 行（…覆盖 29，runtime 域回放兜底 0）`——「兜底 0」即死代码签名。
2. **设计前提落空**：`dbRowsToReplayed` 恒返 `logs: []`（session-write.ts:261，注释明说「timeline 留 events.ndjson，客户端重连走内存 replay 补 timeline」）——但 web-console 冷载/重连走 SNAPSHOT 路径（`last_seq=0` → `bus.replayAfter` 不触发，ws-server.ts:1793-1799），SNAPSHOT 的 logs 来自被清空的内存态（`mgr.buildSnapshotLogs`，ws-server.ts:1813），「内存 replay 补 timeline」只覆盖 ≤500 帧缓冲内的活连接，**救不了冷载**。
3. **重推洗时间戳**：清空后唯一回填源是 bridge 首读重推（bridge.ts:3372-3374 只重放最后一条正文），走 `emitTranscriptEntry` → `pushExternalLog`（bridge.ts:3476-3480）**不带 `occurred_at`** → `ts: Date.now()`=启动时刻（pushExternalLog 恒现在时打戳，session-manager.ts:3441）。web-console 对话视图按 `entry.ts` 分组渲染「今天 + HH:MM」（session-domain.js:179-190），`occurred_at` 只喂 `last_tool_use_at`（session-domain.js:1141）不进显示——于是用户看到的每一条都是「现在」。更糟：重连快照按「尾条 ts 新者胜」整组替换本地时间线（session-domain.js:816-823），boot 后的新鲜尾条恒胜——**跨重启保持打开的页面也被塌陷波及**。

复现（真 boot 链 A/B，同种子同代码只差灰度 env 文件，`relay/scripts/diag-dev125-replay-ts.ts`）：

| 组 | storage-boot | boot-from-db | SNAPSHOT logs | 判定 |
|---|---|---|---|---|
| events（缺省） | 写=shadow 导入=on boot=events | — | 3 条 @48h 前（2879/2878/2877 min） | TS_PRESERVED |
| db（镜像生产四键） | 写=db 导入=off boot=db | 库 1 行（覆盖 1，**runtime 域回放兜底 0**） | **[] 空** | TIMELINE_EMPTY |

生产态（2026-12-01 10:26 boot）：`切源：库 100 行（新收养 71，覆盖 29，runtime 域回放兜底 0）`——100/100 会话时间线被清。

## 方案

### Fix A（P0，必修）：修活 logs 兜底 + 合并块出舱可测

- `index.ts:383-411` 的 db 合并块抽成 `session-write.ts` 导出函数 `mergeDbOverReplayed(port, replayed)`（与 `dbRowsToReplayed` 同域），`index.ts` 留一行调用。抽出动机：现状合并逻辑内联在启动序里，**隔离单测够不着**——这正是「隔离单测不复现」的结构性原因（test-c4:222 只断言了 `logs.length===0` 的设计态，test-c5:189-207 只测字段级回退，合并组合面零覆盖）。
- 函数内修 :407：`(prev.state as {logs?:unknown}).logs` → `prev.logs`（条件与赋值两处）。
- 回归测试（新增 `tests/test-boot-from-db-logs.ts`）：种子 events.ndjson（旧 ts SESSION_LOG）+ `shadowWriteSession` 落行 → `mergeDbOverReplayed` → 断言覆盖行 `logs` 保留回放份且逐条 ts=原值；dbOnly 行 logs 仍 `[]`（对齐 events 模式「压缩掉=不出现」语义）；title/stats 字段回退行为不回归（沿用 test-c5 断言）。

### Fix B（P1，同单顺修）：首读重推带真实时刻

- `bridge.ts:3453-3481` `emitTranscriptEntry` 增加 `occurred_at` 入参（首读路径传扫描侧 `lastTs`——与同函数族 `hydrateAt`（bridge.ts:3386）同源；增量路径不传=维持当下时戳语义）。web-console 显示侧同步消费 `occurred_at ?? ts` 做气泡时刻与日分组（session-domain.js:179-190 dayKey/fmtHM 取值点、:3432 hhmm 同步）。
- 效果：即使时间线只剩重推条目，也标转录真实时刻；顺带修掉 events 模式下既有的「末条消息重启后重复且洗成启动时刻」小疣（重推新 id `xstream-<BOOT>-n` 不顶旧条，旧份保留+新份现在时——Fix B 后新旧两份都带原时刻，配合 #73 同 id 替换语义收敛为一条可另立 P2 备案，不在本单强并）。

### Fix C（P2，备案不动工）：relay-env.json 机器级耦合

`relayEnvFilePath()` 缺省 `~/.cc-deck/relay-env.json`（boot-env.ts:33-35）——本机任何仓库内拉起的 relay（开发/测试/诊断）**静默继承生产灰度四键**（诊断 harness 首跑即被污染：events 对照组打出 `[boot-from-db] 切源` 行）。建议后续：CCR_DATA_DIR 显式隔离（沙盒判定已存在，config.ts:67-75 同源）而 env 文件走缺省全局路径时打一行 warn，或 CI/测试基线统一 `CCR_RELAY_ENV_FILE` 指空。备案入债，不占本单。

## 影响面

- Fix A：`relay/src/index.ts`（-28/+1 行）、`relay/src/storage/session-write.ts`（+~35 行含函数搬运，逻辑零改只修 :407 字段引用）、新增测试文件。不触 cloud-client.ts（DEV-107 红线）、不触 web 设置页（W2-2 错峰件）。
- Fix B：`relay/src/bridge.ts`（±10 行）+ `web-console/js/session-domain.js` 显示取值两处（±4 行，web 面改动走 `scripts/deploy-web.sh` 同步纪律）。

> **DEV-133 落地注记（2026-12-01）**：上文「#73 同 id 替换语义收敛可另立 P2 备案」已转正交付——重推 id 从 `xstream-<BOOT>-n`（boot 戳＋计数）改为内容寻址纯函数 `xstreamLogId(sid, msgId, kind)`（sha256 前 16 hex），跨 boot 确定性稳定；配 `pushExternalLog` 顶替时刻口径（顶替条 ts/occurred_at 全套取被顶替条原值）＋回放层 payload ts 优先，重推顶替旧条且不被洗成 boot 时刻。回归件 `relay/tests/test-xstream-boot-id.ts`（28 断言，A-E 五节）。
- 数据面：**无需迁移**——events.ndjson（及 `CCR_EVENTS_ARCHIVE=on` 的归档段）本就是 timeline 权威，Fix A 只是让 boot 重新读到它；历史「塌陷」显示不可逆但源数据未损失。

## 成本与收益

- Fix A：~0.5 人日（含测试）。收益：每次 relay 重启不再清空全会话时间线（当前 100% 会话命中）；「历史回放=现在」主诉根治；切源灰度的最后一块行为 parity 补齐（库行管结构列、回放管 timeline 的既定分工恢复）。
- Fix B：~0.5 人日。收益：重推条目时刻真实；events 模式末条重复疣收敛的前置。
- 不修的利息：每次重启用户侧「丢历史」感知一次；审计面（何时发生）失真；切源路线可信度持续受损（boot-reconcile 报「零差异」但行为差异巨大——对账面不含 logs 维度，见排查矩阵 R6）。

## 分期建议

1. **独立修单**（P0）：Fix A 单独成单先行——`fix/replay-ts-cutover-logs`，验收锚=诊断 harness 双模式复跑（events/db 双绿：db 组 TS_PRESERVED）+ 新增回归测试入 CI 矩阵（relay/package.json `test:` 键 + tests/ci.json + check-ci-layers minKeys 登记，对齐 DEV-79 P3-1 惯例）。
2. Fix B 可并入同单（触碰面小、同一验收场景覆盖）或紧随其后单独一笔。
3. Fix C 备案入债池，随下次存储域批次捎带。

## 验收锚（修单用）

- `tsx scripts/diag-dev125-replay-ts.ts <sandbox> db` → verdict=TS_PRESERVED（3 条 48h 前条目在，ts 原值）。
- `tsx scripts/diag-dev125-replay-ts.ts <sandbox> events` → 仍 TS_PRESERVED（对照组无回归）。
- 生产灰度文件不动（`~/.cc-deck/relay-env.json` 四键维持），修复合入后重启 relay 即恢复。
