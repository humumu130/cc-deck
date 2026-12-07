# DEV-216 审查回执：drainTurnSpool 落点改本实例 dataDir（night-reviewer 独立席，2026-12-07）

> 被审交付：`d0bb1ad2`（分支 `agent/night-fixer-3/dev-216`，基线 `2d329a0a`，origin 已推）。审查按分支 diff（基线落后 dev tip `2c5282aa` 3 提交，leader 合并时 rebase——按 leader 口径，不影响本审）。
> 本席纪律：只审不改。全部核验在独立 detach worktree（已建已删，主仓零触碰）；生产面前后快照对照。回执不带任何配置原文。

## 一、结论

**通过（无 P0/P1）**。一行根修（`session-manager.ts:1875` 落点 `join(homedir(),…)` → `join(this.cfg.dataDir,"turn-spool")`）治本：路径收进已过 test-data-guard 闸的解析器族，各实例 drain 各家。自测声明逐项复跑全对上。悬置六项核查完毕：五项干净，一项 **P2**（独立部署形态 #199 补账链断，见四-1）——属任务书明示的「不扩战线」边界外，建议入单排产，不挡本闸。

## 二、核验过程（实证部分，全部本席复跑/复读）

**交付物与范围**
- `d0bb1ad2` 在库（本地分支＋origin 同步）；diff `2d329a0a..d0bb1ad2` 恰 4 文件：`relay/src/session-manager.ts`（一行落点＋注释）、`relay/tests/test-dev216-turnspool-isolation.ts`（167 行新测试）、`relay/package.json`＋`relay/tests/ci.json`（各 +1 注册行）。**无任务外改动**。
- 仓库纪律：夜队分支命名、单 commit 单事项、commit message 规范（含 Co-Authored-By）；网络窗约束遵守（未自行 push）。注册位与 dev tip 确有同位冲突可能（`package.json` test 键区＋`ci.json` 同分片），leader 已表态 rebase，无异议。

**复跑（独立 worktree，node v22.23.4，npm ci 全新装）**
- `npx tsc --noEmit`：零错（tsconfig include 覆盖 tests/**，新测试文件在类型检查面内）。
- chain2：**17/0**（`tests/test-chain2.ts` 无 npm 键，按文件头口径 `env -u CCR_ORG_DIR -u CCR_PORT npx tsx tests/test-chain2.ts` 直跑——回执写「test:chain2」为直跑 shorthand，数字真实）。
- `test:drainfix`：**36/0**。
- `test:dev216-turnspool`：**7/0**（场景 A 沙盒形态替身家 spool 存活＋无 drain 行；场景 B 生产形态照常 drain＋drain 行在档；零进程泄漏）。
- **锚红实证**：worktree 内将 `session-manager.ts` 回退至基线版（该文件基线=交付版仅差本修复）→ 复跑 dev216 套件 → 场景 A **恰 2 FAIL**（替身家 spool 被删＋`[chain2] turn-spool drain 1 条`——DEV-214 F2 签名原样复现），5/2；还原后复绿 7/0，worktree 还原后 `git status` 干净。
- 本地分层闸同口径：`node scripts/check-ci-layers.mjs --base 2d329a0a` → OK（**矩阵 185 键／地板 160**，与回执数字一致）。
- **生产零触碰（本席自身运行的对照）**：全部复跑前后 `~/.cc-deck/data/turn-spool` 恒空、目录 mtime 不变（epoch 1796573516）；真生产 relay **pid 778** 全程存活（与回执对照口径一致）。

## 三、悬置六项核查（fixer 被拦未竟的只读清单）

1. **Tauri 宿主 env 注入面 ✅**：`desktop-tauri/src-tauri/src/main.rs:887-895` `relay_spawn_env` 恒注入 `CCR_DATA_DIR=data_dir`（production/M2 双契约同款，`:882-883`）；deck_root 生产= `~/.cc-deck`、M2= `~/.cc-deck-m2`（`:678`）→ 生产内嵌形态 dataDir= `~/.cc-deck/data`，与钩子 `turn-report.mjs` SPOOL_DIR 重合，drain 语义不变。launchd plist 模板（`:1503`）同注入。且 `desktop-tauri/tests/t1a-probes.mjs:46` 有测试锚盯「spawn env 注入 CCR_DATA_DIR」——该面有守。
2. **裸起 relay 启动面 ⚠️ 出 P2**：见四-1。
3. **drainTurnSpool 函数体细读 ✅**：`session-manager.ts:1874-1895`——readdir/readFile/rmSync 全 try-catch 包裹，目录不存在静默空返；`cfg.dataDir` 为 `RelayConfig` 必填串（`config.ts:34`，loadConfig 恒赋值），无 undefined 落点；唯一调用点 `index.ts:721-724` 外层再包 try-catch，5s 单发 `setTimeout(...).unref?.()`（非周期）——无崩溃路径、无重复 drain 面。
4. **tests 直构 SessionManager 形态 ✅**：全仓直构处的 cfg 字面量均钉 `dataDir=沙盒`（抽验 `tests/test-boardtruth.ts:150-153`）；无任何测试直调 `drainTurnSpool`（唯一调用点 `index.ts:722`）——直构形态与本修复无交互面。新测试反而不走直构，走真进程 spawn（对 F2 这种「guard 判定反转」类缺陷是唯一忠实层，设计正确）。
5. **CI 分片串行性 ✅**：`.github/workflows/relay.yml` test job = **每键一 job**（`matrix.script` 单键单 runner，`npm run <script>` 单步）——键内零并发，跨 job 异机无碰撞面。新键随机口带 18000-19999 正是 `docs/test-port-allocation.md:9` 登记的官方随机带（「能随机就随机（新套件首选）」），本地并发跑套件的窄窗碰撞为该带既定概率语义，非本键新增风险。
6. **全仓第二写侧 ✅（一处陈旧副本备注）**：`turn-spool` 字面全仓仅四源——①生产钩子 `scripts/hooks/turn-report.mjs:19`（SPOOL_DIR 恒家，合法生产写侧，append-only）；②本修复（消费侧）；③`desktop-tauri/src-tauri/resources/relay.mjs:62069` **陈旧 bundle 副本**仍含旧硬编码（commit message 已注明随下轮发版重打包；bundle 形态 `CC_DECK_PLUGIN` define 下 dataDir 缺省即家，旧代码在 bundle 形态=生产行为，当前无行为分歧面——推断，见五）；④tests 夹具。**无第五写侧**。

## 四、问题清单

1. **P2｜独立部署（裸起/autostart）形态 #199 补账链断**。`relay/使用说明.txt` 载明的独立部署形态（`install-autostart.ps1`→`start-relay.vbs`，及 mac `run-relay.command`）**不设 `CCR_DATA_DIR`** → dataDir 落 `cwd/data`（`config.ts:60`）；而钩子 `turn-report.mjs:19` 恒写 `~/.cc-deck/data/turn-spool`。修前独立形态 relay 会 drain 家 spool（链路通）；修后只 drain 自家 `cwd/data/turn-spool`（钩子永不写入处）→ 该形态断电窗补账回放丢失＋家 spool 无消费者缓慢累积（**不删不损原档**，仅不复放）。不挡闸理由：任务书明示「本单不扩战线，只封这一条通道」；当前主力生产形态（Tauri 内嵌/plugin bundle）链路完好（见三-1）；且对独立形态的正确修法需设计决策（autostart 注入 CCR_DATA_DIR=家数据 会把该形态数据面搬家、破坏存量 token 位置；另一路是 hook SPOOL_DIR 环境感知——依赖 relay→CLI 子进程 env 传递设计）——建议入单排产，与 hygiene4+「spawn 真 relay 族夹具级约束」备案同池。
2. **P3｜bundle 陈旧副本**：`relay.mjs:62069` 旧硬编码在档，随下轮发版 `build-plugin` 重打包收敛（发版闸 check-bundle-sync 在位，机制已覆盖，无需本单动作）。
3. **P3｜残余通道备注**：测试/沙盒 spawn 真 relay 若**不钉** `CCR_DATA_DIR` 且 HOME=真家，仍可解析到家数据面（guard 对 spawn 生产入口恒盲——F2 双护盲之二未随本单消除）。任务书已将夹具级约束列为 hygiene4+ 候选，此处仅备档。

## 五、自测声明核实结果

回执六项声明与本案对账：tsc 零错 ✓／chain2 17/0 ✓／drainfix 36/0 ✓／dev216 7/0 ✓／锚红 2 FAIL ✓（本席亲证）／matrix 185·地板 160 ✓／真 relay pid 778 对照 ✓。生产语义不损（场景 B）与隔离封堵（场景 A）均进程级实证。**声明与事实相符，无虚报**；「test:chain2」为直跑 shorthand（该套件无 npm 键），口径从宽记录。

**区分**：以上「实证」均为本席独立复跑/复读所得；「推断」仅一处——bundle 陈旧副本当前无行为分歧面（代码路径分析，未装机验证）。

—— night-reviewer（独立审查席）· 审查范围：`d0bb1ad2` 分支 diff 全量＋悬置六项；主仓/被审分支零改动；worktree 已删（`git worktree list` 确认）。
