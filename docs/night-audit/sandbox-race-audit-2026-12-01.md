# 44 套件 read-mode 同族竞态排查判定表（DEV-130，2026-12-01）

> 背景：DEV-127 根修（`23c6cacf`）封掉 test-cloud 的 org/tasks 源竞态后，night-reviewer
> P2-2 记账：44 个只钉 `CCR_DATA_DIR` 的既有套件是同款 flake 候选。本表逐套落判。
>
> **暴露机理**（DEV-127 已定性，此处只列判定所需）：read-mode `resolveDirs()` 的
> orgDir/tasksDir 缺省指真实 `~/.cc-deck/org`＋`~/.claude/tasks`（与 org.ts `orgDir()`
> 的「CCR_DATA_DIR→org 联动」不同步）。生产缺省 sqlite 档下任何 `viaReadMode`/`ensureStore`
> 读都触发后台影子导入——真实源实测 **导入 1977-2493ms**（org 34 文件＋tasks 3562 文件），
> 外部写者再触即「checkpoint 失配→十表全清+全域重灌」，打断 4-15s waitFor 断言窗。

## 判定方法（金丝雀实证）

外层 env 注入**金丝雀源**（`CCR_ORG_DIR`=空目录、`CCR_TASKS_DIR`=400 个 canary task
文件）跑每套件：套件只钉 CCR_DATA_DIR 时金丝雀即被继承为导入源；导入完成打
`[read-mode] importAllForShadow 完成 Xms`（>50ms 另打快进行）。命中＝套件确实触达
导入路径且源来自继承 env＝开发机上就是生产源。金丝雀 400 文件导入 52-54ms，套件
存活期（5s+）内必完成——**0 命中可判「不触达」**。红套件另做无金丝雀基线对照。

真实代价锚点（无金丝雀基线跑）：test-sessions 导入 **2493ms**、test-273-askuser-e2e
**1977ms**——真竞态套件在开发机上每次跑都在吃 2-2.5s 生产源导入＋外部写者连坐风险。

## 判定表 · 真竞态 15（全部已按 `23c6cacf` 同式补钉：dataDir 内 mkdir org/tasks 空沙盒＋钉双 env）

| # | 套件 | CI 层 | 金丝雀证据 | 处置 |
|---|---|---|---|---|
| 1 | test-sessions.ts | watch | 3 命中（52ms） | 已钉（mkdtemp 直钉） |
| 2 | test-005-cloud.ts | watch | 1 命中 | 已钉（json 档钉死仍触达——桥/云链路径有 sqlite 读腿） |
| 3 | test-273-askuser.ts | matrix | 1 命中 | 已钉 |
| 4 | test-273-askuser-e2e.ts | watch | 3 命中（54ms） | 已钉；套件本身 pre-existing 红（见红注③） |
| 5 | test-account.ts | matrix | 1 命中 | 已钉两处（顶部＋makeRelay 每 relay 重钉） |
| 6 | test-artifacts.ts | 无脚本直跑 | 3 命中（52ms） | 已钉（startServer 腿触达） |
| 7 | test-artifacts-dead.ts | matrix | 1 命中 | 已钉 |
| 8 | test-codex-adoption.ts | watch | 1 命中 | 已钉 |
| 9 | test-decision-notify.ts | matrix | 1 命中 | 已钉（SM 手动通知块内，save/restore 对称） |
| 10 | test-engine-auth-watch.ts | matrix | 1 命中 | 已钉（部分 2 集成块内，finally 对称 delete） |
| 11 | test-engine-rollouts.ts | watch | 1 命中 | 已钉 |
| 12 | test-resume-breaker.ts | 无脚本直跑 | 1 命中 | 已钉 |
| 13 | test-relfix-s4.ts | 无脚本直跑 | 1 命中 | 已钉 |
| 14 | test-snapshot-parity.ts | watch | 3 命中（53ms） | 已钉（B0/M13 两段共用 root 沙盒，old* 对称恢复） |
| 15 | test-t10-login-loop.ts | matrix | 1 命中 | 已钉 |

CI 影响面：matrix 6／watch 6／无脚本直跑 3。钉位对 CI 语义中性——CI runner 无生产源，
空沙盒导入与现状（不存在的缺省源）同为 ms 级。

## 判定表 · 假红候选 29（0 命中＝不触达导入路径，不钉）

| 免疫机理 | 套件 |
|---|---|
| json 档钉死（viaReadMode 短路） | test-conn-stability.ts（套件自身另有 spawn 断路径问题，红注①） |
| 自建库＋显式导入源（createSqlitePort 直连） | test-duty-boundary、test-import-artifact、test-import-dispatch-lesson、test-import-notification、test-import-board-task |
| CLI 子进程自管沙盒 | test-c1-cli、test-c3-cli、test-cli-scripts、test-c2-report |
| 纯 dataDir 域/文件直读（不经 viaReadMode） | test-acceptance、test-artifact-fetch、test-artifact-view、test-cloud-reflux、test-deliver-session、test-deliver-chain、test-engdista、test-history、test-patrol-escalate、test-snaplogs、test-resume-degrade、test-tauritrust、test-settings、test-t1a-relay-tenant、test-waiting-deadlock |
| org.ts 联动消费＋board 文件直读（org 源恒随 dataDir，无 read-mode 读腿） | test-boardtruth7（红注②） |
| history/事件域直读 | test-ctxwm（红注④）、test-fragment（红注⑤） |
| dataDir 域＋startServer 未触 org 读 | test-inject-revive（红注⑥） |

## 红注（基线对照后确认均非金丝雀引入、非本批钉位引入）

1. **test-conn-stability**：`relayDir` 推导正则 `/\/scripts\/.*$/` 拷自 scripts/ 时代，
   文件在 tests/ 下永不匹配 → spawn ENOTDIR，**从 tests/ 直跑必崩**（与端口/竞态无关）。
   留单见 `docs/test-port-allocation.md`。
2. **test-boardtruth7**：缺省形态 5/5 绿；外层注入 CCR_ORG_DIR 时 5 FAIL——其消费走
   org.ts 联动（org 随 dataDir 走），外层 env 会覆盖联动值。本批钉位模式（钉到
   `<dataDir>/org`＝联动同值）不受影响。教训：**给依赖联动的套件注入外层
   CCR_ORG_DIR 会翻转行为**——并行编排时勿全局导出该变量。
3. **test-273-askuser-e2e**：金丝雀/基线两形态同红（timeout 迟到注入腿），watch 层
   2026-11-28 定罪口径「本地绿」已不成立——pre-existing 红，需另立修单（导入 1977ms
   竞态是其候选根因之一，钉位后仍红说明另有因）。
4. **test-ctxwm**：两形态同红（9 过/3 败）——pre-existing。
5. **test-fragment**：两形态同崩（:86 TypeError）——pre-existing。
6. **test-inject-revive**：两形态同红（① boot 自愈 1 败）——pre-existing。

## 遗留（不在本批范围）

- **P2-1（read-mode 无闸）**：`resolveDirs()` 是第三个目录解析单点但不经
  `assertTestNotTouchingProd`——review-dev127 建议另立任务在 resolveDirs/ensureStore
  入口补闸。本批只治了套件侧（钉位），闸的盲区仍在。
- **145 个完全无钉套件**：靠 test-data-guard 硬闸在开发机拒跑兜底（未钉即拒），
  不在本批 44 口径内。
- 红注 3/4/5/6 的 pre-existing 红修单。
