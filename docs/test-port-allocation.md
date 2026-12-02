# 测试端口分配约定（DEV-130，2026-12-01）

> 背景：多套件固定端口（8797/8813/8823/8941 等）并行夜跑互撞两晚实锤——同机多个
> agent worktree 并行自测时，`EADDRINUSE` 直接把首轮拉起打崩（或更糟：静默串台）。
> 本文件是测试面回环端口的唯一分配事实源；新增/改动绑定端口的测试一律先查本表。

## 约定（按优先级）

1. **能随机就随机（新套件首选）**：绑定口用 `18000 + Math.floor(Math.random() * 2000)`
   （18000-19999 段），URL 从变量推导。先例：`tests/test-awaituser.ts:132`（注释在案：
   「固定 8799 实测被前次子进程泄漏占用」）。随机口对「同套件跨 worktree 并行」是
   **概率性隔离**（~1/2000/对，非零——18000-19999 带内有在住绑定者，见下注记），
   固定口对该场景无解。较旧带的改善幅度按口径可推导（互审 A P3-4 修正，原「15-100
   倍」下界无出处已废）：同式窗宽比 **5×~50×**（旧随机窗 40-400 槽→新窗 2000 槽，
   2000/400～2000/40）；对固定口撞口概率约 **19×~22×**（旧带固定口地带 22/400=5.5%
   （表建时点 19/400=4.75%）→新带固定在住 5/2000=0.25%）；**聚合轴与旧带同级、非
   改善轴**（在住者彼此全并行 ≈6.3%/轮，见下注记末句）。
   - 就绪探针必须验身份：spawn 子进程的套件，探活走 `GET /api/relay-name?token=<自家token>`
     （token 闸：错 token 401）——裸 TCP connect 验不了身份，口被他人持有时探针假绿、
     后续断言全打到别人的 relay 上（11-30 夜 272 实锤：8800+random(400) 抽中 8821 被
     bench-s3-r3-storm 持有，WS 连 soak relay 吃 401，审计红 1）。
   - 旧带迁移注记（2026-12-02 port-band-migrate）：`test-272-source-name.ts`
     （旧 `8800+random(400)`，与固定口地带重叠的肇事点）与 `test-lan-boot.ts`（旧
     `4200+random(3000)`，跨 4200-7199 未登记带）已迁入本段，探针同步改 token 握手。
   - 带内在住者注记（2026-12-02 port-band-88xx-sweep 实勘＋port-band-ledger-fix 补登，
     互审 B P2-①）：随机带非真空——**真绑定者 17**（绑定形态口径见约定 4；逐条 file:line
     复核于 2026-12-02）：
     ①固定口 5：18787（test-m-graceful，本表登记）/18899（test-retired-live）/
       18901（test-board-persist-channel）/18923（scripts/diag-blank-webkit.mjs）/
       18925（relay/scripts/diag-dev125-replay-ts.ts）；
     ②同带随机 8：`relay/tests/test-watchagent.ts:166-170`（18790+(pid%500)，in-proc
       startServer）/`test-linkquality.ts:162-166`（18300+random(500)，startServer）/
       `test-dutywire.ts:190-192`（18400+random(400)，startServer）/
       `test-reviewfindings.ts:246`（18800+random(400)，startServer）/`relay/scripts/
       repro-alive.ts:16`（18820+random(400)，脚本起真 relay、REPRO_PORT 可覆写）/
       `relay/tests/test-plugin-e2e.mjs:10-19`（19400+random(90)，spawn 子进程持
       CCR_PORT 绑定真 relay）/`scripts/test-release-supply.sh:51`（18000+random(2000)）/
       `deploy/ecs-cc-apk/test_serve.py:336`（18000+(pid+ts)%2000）——其中
       reviewfindings（[18800,19199]）与 repro-alive（[18820,19219]）随机窗覆盖 ①中
       4/5 固定口（每抽 ~1/400 命中各口）；
     ③同式约定-1 4：`test-awaituser.ts:132`（18000+random(2000)，startServer）/
       `test-272-source-name.ts:73`（spawn 真 relay）/`test-lan-boot.ts:56`（spawn 真
       relay）/`test-readonlykill.ts:100`（CCR_PORT 随机＋startServer）。
     互审清单中 18931/18731-33 当前 tip 实勘未命中（以实勘为准）。随机口与固定在住者
     互撞概率 ~1/2000/对——概率性隔离非免疫；**聚合轴（互审 B P3-①）**：12 个随机绑定者
     两两＋对 5 固定口，全并行时任一对撞 ≈（C(12,2)+12×5）/2000=126/2000≈**6.3%/轮**
     （粗口径 C(17,2)/2000≈6.8%），与旧带固定口地带撞口 5.5% **同级**——新带的改善在
     「新来者 vs 稀疏在住」轴，不在「在住者彼此」轴，带内真绑定者再增则聚合风险近似
     线性上升。在住者记账起单引用本注记。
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
| 8803 | test-settings-ws | matrix | C 块 spawn 真 relay（startServer 进程退出即释放）。原与 test-readonlykill（tmux 腿）同口两绑定者（DEV-136 实勘补登）——DEV-148 迁 readonlykill 去随机段（约定 1），复归一口一套件；boardlife cfg 字面量 8803 不绑定（约定 4，代码注记在案） |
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
| 18787 | test-m-graceful | 无脚本直跑 | 固定口落在随机带内（port-band-88xx-sweep 互审A P3-2 登记起；行号互审A P3-1 修正）；真绑定=:137 `net.createServer().listen(18787)`（CLI 探活依赖），:76 为 mock 参数值 |

## 留单（改不动/待办）

- **test-conn-stability spawn 路径断**：`tests/test-conn-stability.ts:37` 的
  `relayDir` 推导正则 `/\/scripts\/.*$/` 是从 scripts/ 时代拷来的，文件在 tests/ 下
  永不匹配 → spawn ENOTDIR。修复＝改 `tests/` 正则或迁回 scripts/（涉 CI 矩阵口径，
  非顺手改，留单）。
- **cfg 字面量 8797 大扫除**：17+ 套件 cfg `port: 8797` 不绑定但误导排障；统一改
  `port: 0` 或注释标注「非绑定」属机械批量，留单。
- **同套件跨 worktree 并行**：固定口对此无解（两 agent 各自 worktree 跑同一套件必撞）；
  随机口段是唯一概率性隔离形态（~1/2000/对，非免疫——见约定 1 带内在住者注记），
  新套件按约定 1 走。
- **88xx/89xx 未登记带随机口存量（已迁毕，2026-12-02 port-band-88xx-sweep 销项；
  口径与定量修正 2026-12-02 port-band-ledger-fix，互审 B P2-②/A P3-2·3）**：
  原 6 处——`8890+random(60)`（cardterm:34/cardlifer2:34/orphancard:149/dutybackoffr2:37）、
  `8930+random(40)`（seatlive:36）、`8950+random(40)`（cardterm-review3:45）——**经互审
  实勘均为非绑定者**：六文件无 startServer/.listen/startCloudServer，cfg.port 唯一消费点
  `resolveEnvScope`（permission-audit.ts:47）对 88xx 段与 18000 段同落 sandbox 分支
  （约定 4）。迁移搬的是惰性字面量，**价值＝式样统一＋防未来加绑定时引入真互撞面**
  （对 6 套件自身的现实互撞面为零）。原「撞固定口概率」句属「若绑定」的反事实口径，
  修正后留作对照锚：8890+random(60)∈[8890,8949] 对现行表覆盖 8893/8896/8897/**8941**
  （8941=test-conn-stability.ts:38 真绑定 spawn 口）＝**4/60≈6.7%**（原记 3/60=5% 低报，
  漏 8941）；真绑定者实锤对照＝272 案：现行登记表 [8800,9200) 固定口实数 **22**（8801-8803
  为 DEV-136 补登，表建时点 19）→ **22/400=5.5%**（建表时点 19/400=4.75%；原句 20/400=5%
  建表时点口径但与现行表不符且不可复现，已废）。已全部迁入约定 1 的 18000-19999 段
  （在住者全景与聚合轴见约定 1 带内在住者注记）。
  复扫口径（互审 B P3-②，可复现）：全仓纯子串 `8[89][0-9][0-9]` 扫描＋逐条甄别——剔除
  mDNS feed 数据字段（`test-lan-peers.ts:378`，非绑定不动）、cfg 字面量非绑定（约定 4）、
  ECS 远端面、UUID/SHA 干扰——→ 88xx/89xx 随机绑定残留为零。
  留观（互审 B P3-④）：6 迁移套件无 port 断言——日后若加 startServer/spawn 绑定口，
  撞口仅以偶发 flaky（EADDRINUSE/静默串台）显影，改动前先查本表登记。
