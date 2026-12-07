# DEV-217 审查回执：artifactsDir 第四口闸＋test-org 污染源钉死

- 日期：2026-12-07
- 分支：`agent/night-fixer-2/dev-217` @ `180dcc75`（基线 `2d329a0a`，51 文件 +363/-16）
- 审查者：2 路（正方：正确性/完整性；反方：对抗性找茬），均 general-purpose 子代理，只读审查
- 结论轨迹：**两路一致退回 → 返修 → 复验通过（放行）**

## 一轮结论（退回，P1×1 / P2×5）

- **P1-1（两路同发现，退回主因）**：静态 grep 扫漏了「构造 SessionManager 间接到 appendDispatch 终态」的套件群。审查者以基线树 A/B 实跑（真机武装态 + node22）证明 ≥12 套件基线绿→分支红：import-dispatch-lesson（CI matrix 键）、r1b-org、prreview、reviewseat、relfix-s1、role-builder、sessions、dutybackoff、approval-pm、dispvis、leader、v8-m2-s2。
- **P2-3/P3-3**：archiveDispatchPrompt 吞闸错（warn 后静默跳任务书快照）——与咽喉前置「真拦=红」口径自相矛盾。
- **P2-4**：test-data-guard ⑥ 第四钉首断言无条件比对，外层预设非生产钉时假红。
- **P2-5**：dotfile 排除无活体断言（原用例锁的是冻结不是过滤）。
- **P2-1（反方）**：spawn 型 relay 子进程（argv=src/index.ts）四口闸全静默，5 个 harness 的 child env 未传 CCR_ARTIFACTS_DIR。
- **P2-2（反方）**：生产家边界纯词法比对，大小写变体（macOS APFS 不敏感）可穿透 pinSandbox 条件钉与闸——四口闸共有既有语义。

## 返修处置（全部落地于 180dcc75）

| 项 | 处置 | 复验 |
|---|---|---|
| P1-1 | 12 套件＋rethrow 显形的 test-beads 共 13 套补 `CCR_ARTIFACTS_DIR=mkdtemp`（累计 40 套件） | node22 真机武装态 13/13 绿；空 HOME+node22 13/13 绿 |
| P2-3 | `isTestProdGuardError` 谓词＋archiveDispatchPrompt catch 内 rethrow | test-beads 由崩转绿；7 个 prompt 面套件复跑绿 |
| P2-4 | ⑥ 首断言改条件式（钉到沙盒 **或** 保留外层非生产绝对钉） | test-data-guard 42 ok / 0 FAIL（node22） |
| P2-5 | ③a⑫ 新家纯 dotfile 先备再首判（活体断言） | 同上 |
| P2-1 | 5 harness child env 补 `CCR_ARTIFACTS_DIR`（conn-stability/lan-boot/272/dev198/settings-ws） | tsc 过；重网络 harness 留 CI 矩阵验证（本地不跑） |
| P2-2 | 不随批修（改共享面影响四口闸家族），记回执「新发现」供 leader 排产 | — |

## 复验证据（node v22.23.1＝生产/CI 同 ABI，真机生产家在场＝闸武装）

- `tsc --noEmit`：PASS（node22 与 node24 双跑）。
- 修前红：基线树跑 test:org → `~/.cc-deck/artifacts/dispatch-runs/d1/terminal-stats.json` sha `23407113→2de854ff`、mtime `01:18:52→01:50:49`。
- 修后绿：分支树跑 test:org（111 passed/0 failed）＋test-boardtruth → d1 指纹与 mtime 两轮不变（D1-INVARIANT ✓）。
- 40 钉档套件＋data-guard＋核心消费者（harvest/quota/wakeup/artifacts 族/patrol2/m-board 等）真机全绿；残余红（notify2 E③词表、ratelimit429 B2/B3、p81-wiring zcode、m-observ A6、patrol、artifacts、import 链基线环境红）逐一与基线孪生一致（fail-set diff IDENTICAL），非本批引入。
- CI 形态（空 HOME）：51 套件 gate 命中仅 test-org/test-data-guard 镜像段自证报错文本，其余零命中。
