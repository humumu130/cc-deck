# DEV-246 审查闸回执：B1-2 五件定性＋修锚独立核验（PR #312）

- 审查席：night-reviewer（独立复跑，不采信 worker 日志——worker run 死于 finalize 段，按单内预告免重跑）
- 对象：PR #312 · 分支 `agent/night-fixer-3/dev-246` · commit `0a8d7e2d` · 基线 `a76d8bdf`（=origin/dev tip，#308 并集后）
- 环境：独立 detached worktree（`git worktree add --detach /tmp/dev253/wt 0a8d7e2d`）＋relay/cloud-bridge 双 npm ci（156＋10 包装齐，对齐 CI）；跑毕 worktree 已删并确认
- 生产零触碰：全程 `~/.cc-deck/**` 无写入（收尾 marker 比对：artifacts 目录零新文件；org/ 仅生产 relay 巡检自写集 pr-truth-cache/quota-report/events.ndjson；生产 dispatch-log mtime 21:35 早于本闸首跑 22:26——红复刻派单被第四口闸在写前拒绝，实锤零污染）
- R3' 观察窗纪律：本闸未碰 relay/哨兵/launchd；回执只落仓库侧本文件，`~/.cc-deck` 镜像留收割时补

## 一、权威链与静态对账（验收点 1/2）

| 项 | 回执主张 | 独立核实 | 结果 |
|---|---|---|---|
| PR head | `0a8d7e2d` | gh PR #312 headRefOid＝远端分支头＝本地 fetch SHA 三方一致 | ✅ |
| 提交拓扑 | 单 commit、父 `a76d8bdf` | `rev-list --count` =1；父＝origin/dev tip | ✅ |
| diff 面 | 8 文件 +101/−28 | 逐文件 numstat 全吻合（5 测试件＋package.json＋ci.json＋台账） | ✅ |
| watch | 107→112 | JSON 字典比对：removed=0、added=恰本批 5 键、**既有 107 键值零改** | ✅ |
| scripts | 314→319 | 同口径：仅 +5 键，其余字段零变 | ✅ |
| matrix/quarantine/minMatrix | 零变 | matrix 190 逐项 identical、quarantine 5、minMatrix 160；ci.json 顶层唯一变量=watch | ✅ |
| 台账 8795 行 | pmwave 8796 同款注记 | 同行追加「cfg 8795 非绑定字面量…勿因撞数改值」，与 DEV-239 注记同格式、行守恒 | ✅ |

## 二、独立复跑（验收点 3/7）

- 新键直跑（cc-bare 口径）各 ×1：**delivercb 46/0、localtoken 30/0、watchdogperm 26/0、p81-wiring 82/82、ctxwm 12/12**——五件断言数与回执逐一相符
- watchdogperm 25→26 主张核实：B 组旧锚 `bizRole === "watchdog" ? "plan" : "bypassPermissions"`（1 断言）拆为 Set 成员锚＋`PLAN_CEILING_ROLES.has(...)` 机制锚（2 断言），+1 与计数吻合
- `sweep:watch --filter` 五腿全 1/1 PASS
- `check:ci-layers` 双面：无 base＝「矩阵 190／quarantine 5／watch 112／三层皆无 0」；`--base origin/dev`＝三向差集全数合规
- `tsc --noEmit`：**0 错**（cloud-bridge 依赖装齐后）

## 三、变异防伪（验收点 5，≥2 键达标）

1. 删 ci.json watch `test:ctxwm` 行 → 闸红「test:\* 键未入任何层: [test:ctxwm]」→ 还原绿 ✅
2. 删 package.json `test:delivercb` 脚本键 → 闸红「ci.json 键未在 package.json 注册」→ 还原绿 ✅（双向都咬，注册非摆设）

## 四、红复刻（验收点 4，≥2 件达标）

1. **delivercb 整件逆补丁**（回修前形态）：实锤 `orgAction("dispatch")` 派单被第四口闸拒——错误原文 `[test-data-guard] 测试进程解析artifactsDir到生产数据面：/Users/xdd/.cc-deck/artifacts` → `t1rows` 空读 `TypeError: Cannot read properties of undefined (reading 'target')`——与回执「缺 artifactsDir 钉＋TypeError 崩」定性逐字吻合；还原后 46/46 回绿 ✅
2. **p81 S4 口径迁移段手术式回退**（仅把 S4 两断言还原为旧 forbidden 期望）：80/82 红——证明现行产品确实 ok:true＋effective=plan，语义翻转是真实产品行为而非测试单方面改口；还原后 82/82 回绿 ✅

## 五、口径迁移重点核（验收点 6——回执自评最高风险段）

| 迁移 | 锁的现行口径证据 | 核实 |
|---|---|---|
| p81 S4（review_pm 派单 forbidden→plan） | specs/081 §5.3 第 3 条原文「review_pm 是例外角色…**只接受 plan 或受限 edit-auto**」——旧断言 forbidden 本就与规格相悖；产品 `session-manager.ts:11581-11584` `PLAN_CEILING_ROLES = new Set(["reviewer","watchdog","review_pm"])`＋requested=null 物化（R3 P2-1 死键 review 修复注记在场） | ✅ 锁的是规格口径 |
| S9.5/9.6（授权撤销面退役） | #205＝用户 1021 拍板「勾选跳过权限确认=授权本身」（决策记录在案）；#232＝1023 口径③「派单=授权」，`session-manager.ts:11593-11599` dispatch 腿代填 `skip_confirm_checked:true`；`permission-policy.ts:312-326` 双通道 materialized 命名（`*_bypass_user_authorized` ↔ `*_skip_confirm_authorized`），两者皆无才回 `*_bypass_denied` 拒面 | ✅ 双拍板在案、命名通道在产品代码 |
| S3 拒面文案 | `permission-policy.ts:414` `zcode_fail_closed: "该引擎暂不开放权限管理…"` 与断言前缀一致（W-PERMERR 可操作文案） | ✅ |
| localtoken M3 30000→15000 | `web-console/js/settings-domain.js:2748` 封顶 15000（W-LINKQUALITY 提速②注记）；cloud-client 侧 `cloud-client.ts:441/542` 同 15s；20945c66＝PR#20 squash 实存 | ✅ |
| ctxwm 200K→1M | `relay/src/context-limit.ts` 按模型查表（#166 头注推翻 #72 一刀切；`glm-5*` → 1M；证据链 866906 峰值/867K→117K 骤降与回执一致）；216a613e 实存；S3 帧值反转写法保「不信任历史帧」意图——`history.ts:325` 重算覆盖实锤 | ✅ |
| delivercb 回执路径锚 | `artifacts.ts:33` artifactsDir()＝`CCR_ARTIFACTS_DIR || ~/.cc-deck/artifacts` 单源——生产无 env 逐字节同值，断言随钉走沙盒根是收紧不是放松 | ✅ |

## 六、问题清单

- **P0/P1/P2：无**。
- **P3-1（回执精度）**：回执改动清单两处行号引用是 **rebase 前树**的行号——`package.json:265-269` 实落 321–325、`ci.json:263-267` 实落 318–323（#308 并集后整体下移约 56 行）。实质描述全对，仅行号未随 rebase 刷新；建议后续批回执行号以推送树为准。
- **P4 记账**：①worker run 死于 finalize 段（单内已知，交付物经 leader 与本闸双重独立核实完好，免重跑成立）；②回执「新发现」ctxwm import 期 orgDir 警线（仅钉 DATA 未钉 ORG/ARTIFACTS 族）已随批补钉并提示后续批按族查——有效的池级情报；③回执零密钥零配置原文复核通过（引用均为沙盒路径/错误文案）。

## 七、结论

**通过**。五件定性（锚漂移/缺钉，零产品回归）经红复刻、口径溯源、独立复跑三面交叉成立；注册三处（scripts/watch/台账）真实且被分层闸双向咬合；PR #312 可收割。

——night-reviewer · 2026-12-07 22:5x · 独立复跑全程未依赖 worker 侧 /tmp/dev246 日志
