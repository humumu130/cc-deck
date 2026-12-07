# DEV-207 正审闸回执：org 生产写旋钮收口独立核验（86951688·本地ref模式）

- 审查席：night-arch（架构审视，只读核验）
- 日期：2026-12-07 01:20–01:35 (+0800)
- 被审对象：`869516882f4bc0cc4971512c75efb7c9d7a72311`（`origin/agent/night-fixer-2/dev-207`，本地 ref）
- 方式：双 detached worktree（修后 86951688 / 修前基线 2d329a0a＋借入新测试文件）独立复跑，跑毕已清理，主检出零扰动
- 网络约束遵守：全程零 fetch/push/gh

## 结论：PASS（四项必查全过，无新增问题）

## 必查一：等价性 ✅

| 核验点 | 实测 | 判定 |
|---|---|---|
| 单提交基于真 merge-base | `merge-base(86951688, origin/dev)` = `2d329a0a` = dev tip；`origin/dev..86951688` 恰一条 | ✅ |
| diff 3 文件 +91 | `relay/src/org.ts +14`、`relay/tests/test-org.ts +73`、`relay/tests/test-data-guard.ts +4`，共 91 insertions、0 deletions | ✅ 与回执清单一致 |
| 对 dev tip merge-tree CLEAN 复算 | `git merge-tree --write-tree 86951688 origin/dev` exit 0，树 OID `0ab68f36`，无冲突 | ✅ |

## 必查二：独立复跑 ✅（本机 darwin，node/tsx 取自仓库依赖位）

| 套件 | 预期 | 实测 | 判定 |
|---|---|---|---|
| test:org（修后 86951688） | 119/0 | **PASS: 119 passed, 0 failed** | ✅ |
| test:org（修前红锚：基线 src × 新测试） | 113/6，六红恰为 K1/K1-b/K2a/K2b/K2c-b/K2-b | **FAIL: 113 passed, 6 failed**，六红逐条对号：K1（未抛直写）/K1-b（哨兵被覆写）/K2a/K2b（两口未抛）/K2c-b（三口不同判）/K2-b（零触碰失效）；对照锚 K1-c/K1-d/K2c/K2-c/K2-d/K2-e 全绿 | ✅ 精确复现 |
| `tsc --noEmit` | 0 错 | **exit 0**（注：初跑报 7 错均在 `../cloud-bridge/src/index.ts` 缺 `ws`——系我方 worktree 只克隆了 relay/node_modules 的环境性红，补克隆 cloud-bridge/node_modules 后 0 错，与提交无关） | ✅ |
| test:data-guard | 32/0 含两条新接线锚 | **32 ok / 0 FAIL**，两条新锚在案（「⑤ orgDir 隔离分支挂闸」「⑤ ensureOrgCli 显式/隔离分支挂闸」） | ✅ |
| 相邻六套件（要求抽两件以上） | 全绿 | watchagent ALL PASS；leader 113/0；272-source-name 28/0；lan-boot 11/0；settings-ws PASSED(A/B/C/D)；dev198-s3r1-proc 141/0——**六件全跑全绿** | ✅ 超额 |

## 必查三：三闸同判抽核 ✅

六处闸全部收敛到**同一闸函数** `assertTestNotTouchingProd`（`relay/src/test-data-guard.ts:80`，四条件：非豁免 × test-* 语境 × productionDataPresent × insideProduction）——同 env 同判由构造保证，K2c-b 锚行为实证：

| 闸位（修后行号） | 分支 | 判定 |
|---|---|---|
| org.ts:124（既有） | orgDir 显式 CCR_ORG_DIR | 同闸函数 ✅ |
| org.ts:133（新） | orgDir 隔离分支 | 镜像 resolveDataDir（config.ts:67 对裸 CCR_DATA_DIR 挂闸；本处对 `join(CCR_DATA_DIR,"org")` 挂闸——insideProduction 前缀判定下两者同判） ✅ |
| org.ts:1678（既有，DEV-200） | ensureOrgCli 缺省 | 同闸函数 ✅ |
| org.ts:1660（新） | ensureOrgCli 显式 CCR_ORG_BIN_DIR | `if (target)` 空串禁用语义在闸外（空串非路径，语义保留） ✅ |
| org.ts:1667（新） | ensureOrgCli 隔离分支 | 同 orgDir 隔离镜像（`join(CCR_DATA_DIR,"bin","org")`） ✅ |
| config.ts:67（既有锚 K2c） | resolveDataDir | 三写口同 env 全抛，K2c-b 实证 ✅ |

**抛点位置**：三处新抛均在 `ensureOrgCli` 的物化 try 桶**之外**（try 始于 org.ts:1683，仅裹 readFileSync/mkdirSync/writeFileSync 的 IO 失败→console.warn+return null 静默桶）；orgDir 本身纯解析零写。fail-fast 直达调用方，不落静默桶 ✅（K1-b/K2-b 以替身哨兵字节+mtime 不变实证「抛先于写」）。

**收口完整性**：org 家族全部生产写口清单复核——orgDir 三分支（124/133/141）、ensureOrgCli 四分支（1660 显式/CCR_ORG_DIR 覆盖态 return null 无写/1667/1678）全挂闸或无写；ensureOrgClaudeMd/ensureOrgDir 经 orgDir() 解析继承闸；ensureUserClaudeBroadcast 为用户家（~/.claude）面、隔离态跳过（DEV-197 件①，本次测试 8 锚全绿）。**org 家族已无未挂闸的生产写旋钮** ✅

## 必查四：fail-fast 透传＋生产零触碰 ✅

- **透传链路**：闸抛 → `ensureLeader` try 桶（session-manager.ts:5436-5438）→ `{ok:false, error:"org 目录不可用: [test-data-guard] 测试进程解析…拒跑"}`——具名透出、可定位、非吞错 ✅
- **bin/org 指纹**（跑前 01:08 / 跑后 01:19 两点锚定）：
  - sha256 `acbd57f8e0ce7bd9bff62e3b2463d8abf5cafa7f53c01a1ace3d2b0eab9ff709`
  - size 33774 / mtime Dec 6 21:09:05 2026
  - **跑前后三要素完全一致** ✅
- **归因备注**（防收割误读）：核验窗口内 `~/.cc-deck/data/events.ndjson` mtime 持续走动，只读归因为生产 relay 常驻进程（PID 778 `CC Deck Nova.app …/relay.mjs`）在记录本机活跃会话流——tail 内容全为在跑会话的 SESSION_LOG/assistant_text，非测试写入；sqlite3 mtime 同源。与本次核验无关。

## 问题分级

- P0/P1/P2：**无新增**。
- 既备案不重立（按单约确认未越界）：`.mts` 词表 P4、insideProduction 词法前缀比较 P3 池、测试节还原块 try/finally P3 有界、HOME 覆写 POSIX 专属——本次复跑未见上述各项产生新行为。

## 收割建议

**建议收割**：等价性、红绿锚、类型检查、六件相邻回归、三闸同判、零生产触碰全部独立复现，与回执自测口径一致且无超额声明。可按正常流程合入 dev（merge-tree CLEAN 已复核）。

---
*环境备注：核验用 worktree 已 `git worktree remove --force` 清理；主检出仅存核验前既有的 untracked `artifacts/review-dev209-red.md`（非本单产物，未动）。*
