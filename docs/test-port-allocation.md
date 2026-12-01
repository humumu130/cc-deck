# 测试端口分配约定（DEV-130，2026-12-01）

> 背景：多套件固定端口（8797/8813/8823/8941 等）并行夜跑互撞两晚实锤——同机多个
> agent worktree 并行自测时，`EADDRINUSE` 直接把首轮拉起打崩（或更糟：静默串台）。
> 本文件是测试面回环端口的唯一分配事实源；新增/改动绑定端口的测试一律先查本表。

## 约定（按优先级）

1. **能随机就随机（新套件首选）**：绑定口用 `18000 + Math.floor(Math.random() * 2000)`
   （18000-19999 段），URL 从变量推导。先例：`tests/test-awaituser.ts:132`（注释在案：
   「固定 8799 实测被前次子进程泄漏占用」）。随机口对「同套件跨 worktree 并行」也免疫
   ——固定口做不到这一点。
2. **必须固定口（可复现/断言引用口值）**：在 8790-8899 段取**无主口**，在本表登记，
   一口一套件。同口第二使用者即互撞事故。
3. **8787 永远不占**：生产 relay 口。`loadConfig()` 缺省 `CCR_PORT ?? 8787`——未钉
   `CCR_PORT` 就 `startServer()` 的套件在开发机上会撞生产（CI runner 无生产不受影响）。
   开发机上 `~/.cc-deck/relay-env.json` 若带 `CCR_PORT` 会被 `loadConfig` 吃进（历史
   「test-bridge 默认 8798」 folklore 的真实来源），套件自钉 env 才是确定性来源。
4. **cfg 字面量 `port:` ≠ 绑定**：`{ port: 8797, ... }` 只构造 `RelayConfig` 不监听；
   只有 `startServer()` / `startCloudServer()` / spawn 真 relay（`CCR_PORT` 注入子进程
   `src/index.ts`）才占口。排查互撞时只看绑定者。

## 当前固定口登记表（绑定者为准，2026-12-01 实勘）

| 端口 | 绑定者 | 层 | 备注 |
|---|---|---|---|
| 8787 | （保留生产） | — | `loadConfig` 缺省口；测试禁占 |
| 8792/8793 | test-delta-projection | matrix | 桥/relay |
| 8795/8796 | test-relfix-s4 | 无脚本直跑 | 桥 8795＋LAN relay 8796 |
| 8797 | test-cloud | matrix | 桥；17+ 套件 cfg 字面量 8797 但**不绑定**（ folklore，见约定 4） |
| 8798 | test-005-cloud | watch | 桥；test-bridge 在开发机经 relay-env.json 落此口（非仓库内绑定） |
| 8799 | test-ws | matrix | `CCR_PORT` 口；原 8799 五家互撞（account/approve-card/clidead/fb14/snapshot-parity），DEV-130 已迁出五家（snapshot-parity 的 8799 relay 腿同批迁 8842——DEV-130 审查 P3-1 记数笔误，DEV-136 改） |
| 8801/8802 | test-settings-ws | matrix | spawn 真 relay 三块之 A/B（startServer 进程退出即释放）；DEV-136 实勘补登 |
| 8803 | test-settings-ws＋test-readonlykill | matrix＋无脚本直跑 | **同口两绑定者**（DEV-136 实勘补登，DEV-130 审查「无第二使用者」口径不实）：settings-ws C 块 spawn 真 relay；readonlykill tmux EXT_INPUT 注入实链（tmux 缺席整段跳过不绑）。顺序跑无碍（退出即释放），并行/跨 worktree 互撞候选——迁移留单 |
| 8813 | test-s2b-devwatchdog | matrix | 桥 |
| 8814 | test-delidem | 无脚本直跑 | |
| 8816 | test-s2b-resume-yield | watch | 桥 |
| 8819 | bench-s2b-resume | bench | 桥（bench 非套件，登记备查） |
| 8823 | test-s3-r1-netfail | matrix | S3 链云桥；inject-revive 原此口互撞，DEV-130 迁 8847 |
| 8841/8842 | test-snapshot-parity | watch | 桥/LAN relay；原 8798/8799（DEV-130 迁） |
| 8843 | test-approve-card | matrix | 原 8799（DEV-130 迁） |
| 8844 | test-clidead | matrix | 原 8799（DEV-130 迁） |
| 8845 | test-fb14 | 无脚本直跑 | 原 8799（DEV-130 迁） |
| 8847 | test-inject-revive | 无脚本直跑 | 原 8823（DEV-130 迁，与 S3 云桥夜间互撞实锤口） |
| 8848 | test-t1a-relay-tenant | 无脚本直跑 | 桥；原 8795 与 relfix-s4 互撞（DEV-130 迁） |
| 8851 | test-account | matrix | 桥；原 8799（DEV-130 迁） |
| 8871 | test-tauritrust | 无脚本直跑 | |
| 8893 | test-artifacts | 无脚本直跑 | |
| 8896 | test-artifact-view | 无脚本直跑 | |
| 8897 | test-subfanout | matrix | |
| 8941 | test-conn-stability | 无脚本直跑 | spawn 真 relay；**该套件当前无法从 tests/ 直跑**（`relayDir` 正则按 `scripts/` 路径拷贝残留→spawn ENOTDIR，见判定表），修单留账 |
| 8942 | test-tauritrust | 无脚本直跑 | cfg 口（是否绑定待修 conn-stability 时一并核） |

## 留单（改不动/待办）

- **test-conn-stability spawn 路径断**：`tests/test-conn-stability.ts:37` 的
  `relayDir` 推导正则 `/\/scripts\/.*$/` 是从 scripts/ 时代拷来的，文件在 tests/ 下
  永不匹配 → spawn ENOTDIR。修复＝改 `tests/` 正则或迁回 scripts/（涉 CI 矩阵口径，
  非顺手改，留单）。
- **cfg 字面量 8797 大扫除**：17+ 套件 cfg `port: 8797` 不绑定但误导排障；统一改
  `port: 0` 或注释标注「非绑定」属机械批量，留单。
- **8803 同口两绑定者**：test-settings-ws C 块与 test-readonlykill（tmux 腿）共用 8803
  （DEV-136 实勘，登记见上表）。顺序跑无碍；并行夜跑/跨 worktree 互撞候选——按约定 2
  「一口一套件」应迁一家到无主口（readonlykill tmux 腿改随机段更顺——它本就环境可选段）。
  另 test-boardlife.ts:72 cfg 字面量 `port: 8803` 不绑定（约定 4 形，同 8797 folklore）。
- **同套件跨 worktree 并行**：固定口对此无解（两 agent 各自 worktree 跑同一套件必撞）；
  随机口段是唯一免疫形态，新套件按约定 1 走。
