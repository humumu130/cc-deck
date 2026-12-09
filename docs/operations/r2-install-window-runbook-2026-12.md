# R2 装机窗预备 runbook（#338 / #356 / #378 三单联动）

> **性质**：预备档，2026-12-09 按当前实况重出（替代 DEV-146 12-01 底稿——该底稿版本锚/设备清单已过时，见 #339 关单意见）。本文只写「开窗时怎么跑」，**不代主人裁决任何等裁决项**；凡标注 **【待主人裁决】** 处开窗时逐项拍板，凡标注 **【开窗重核】** 处快照可能过时、以现场实读为准。
>
> **红线**（沿用 #338/DEV-146 口径）：装机窗未开前零执行——不动 relay、不出包、不装机、不碰 Mac/Windows 部署态。agent 陪跑取证，动作需用户在场拍板。

---

## 0. 三单联动总览

| 单 | 定位 | 当前态（2026-12-09） | 装机窗内角色 | 关单条件 |
|---|---|---|---|---|
| **#338**（DEV-135） | R2 复跑前置装机单：relay 换装＋APK＋重配对等 6 项 | backlog，待用户开窗 | **主单**：本 runbook 的执行对象 | 6 前置项全 ✓ 且同窗收割项落地 |
| **#356**（DEV-241） | win 装机（winhome/ME-PRO 已装 0.7.1-test.41-nova） | in_review，待用户真验回流 | 同窗回流腿：真验 4 项（启动/版本/内置服务/老数据） | 用户真验 4 项 ✓ |
| **#378**（DEV-75） | 断联治理专项总控（S4 装机验收在身） | in_review，R2 真机轮被 #338 卡住 | **受益方**：前置齐后跑 R2 真机卡＋S4 收官判定 | 验收线承诺真机侧量化回收 |

**联动关系**：#338 的 6 项前置 = #378 R2 真机轮的生产面就位条件（NF-1：被测对象必须在产）；#356 的 win 真验与装机窗同窗回流（一次打扰用户收两单）；同窗还能收割 DEV-128 Fix B 真机验收（#334，代码腿已关，差换装后真机显示面确认）＋NF-3 定性（手机端日志/用户问询）＋114s 桥腿野外断窗观察。

**推荐时序**（总目标沿用 DEV-146：用户窗口压缩到拍板＋配合动作 15–30 分钟）：

```
前一晚（agent，晚间重载窗内）
  P1 预检（§2：版本位／relay 现态只读核验／APK 环境／备份点）
晨间装机窗（用户在场）
  P0 开窗拍板 → P3 relay/console/桌面换装腿（agent 执行、用户监督）
                → P4 APK 装机（adb）→ P5 重配对固定身份
                → P6 用户配合窗＋R2 真机卡（验收单跑卡）
                → P7 C4 桥重启窗（约定时段，与 P6 可并行/错峰）
窗后（agent）
  P8 winhome 真验回流陪跑 → P9 回流处置＋收官判定
```

---

## 1. 实况快照（2026-12-09 采集；全部【开窗重核】）

| 面 | 实况 | 重核命令 / 出处 |
|---|---|---|
| origin/dev tip | `a007e7e1`（VERSION＝0.7.1-test.41） | `git fetch origin && git log origin/dev -1` |
| 换装锚 tag | `v0.7.1-test.41-nova`＝`953c9c29`（12-06），**含 `b32e707a`（S2-B 三件）与 `d51ed9ad`（验收单版本锚）**；test.39/.40 同含 | `git merge-base --is-ancestor b32e707a v0.7.1-test.41-nova` |
| Mac relay 运行位（~/.cc-deck/relay-service） | DEV-218 换包已报 → 0.7.1-test.41（#348 口径） | `curl -s http://127.0.0.1:8787/health` 看 `versions.relay` |
| Mac console 面②③⑤（Nova Resources / relay-service / cc-plugins 副本） | 0.7.1-test.40 残留（DEV-222 遗留，待 deploy-web） | 同上 `versions.console005/consoleLegacy` |
| CF 线上（cc.humumu.online /app2） | 0.7.1-test.41（12-09 实测，#348 评论） | `curl -s https://cc.humumu.online/app2/` 查 `__ccDeck005Version` |
| ECS :8888 APK 清单 | latest-test.json＝**0.7.1-test.40**（12-05） | 见 `deploy/ecs-cc-apk/README.md`（地址口径以该档为准） |
| Android CI 产物 | tag run 47552322380（v0.7.1-test.41-nova，12-05，success），artifact `CC-Deck-v0.7.1-test.41-nova` | Actions 页 / `gh run view 47552322380` |
| win（winhome/ME-PRO） | 已装 0.7.1-test.41-nova（注册表 DisplayVersion 实锤，#356） | `ssh winhome` 注册表核对（配置史见 #356 破局记录） |
| 手机设备身份 | 旧 `ph-6b87…` 10-10 失联；现役 `ph-9ba3…` 12-01 14:27 后静默（**12-01 快照，必重核**） | relay events 流 / 手机端关于页 |
| Mac Nova App 二进制版本 | **未知**（DEV-218 只换 relay.mjs；面② Resources 刷新不换壳二进制）——桌面侧修复（#192 服务化/退出挽留等）在壳内，须 ≥ test.39 | `defaults read "/Applications/CC Deck Nova.app/Contents/Info.plist" CFBundleShortVersionString` |

> NF-1「生产 relay bundle 11-28 构建」的原始判词出自 12-01 回执；DEV-218（≤12-06）已动 relay 运行位——**开窗时以 /health 实读为准，不代判是否已达标**（见 §6 裁决项②）。

---

## 2. 前置检查清单（P1，agent 可前一晚跑，只读零改动）

### 2.1 版本位
- [ ] `git fetch origin`；确认 `v0.7.1-test.41-nova` tag 在、且含 `b32e707a`（§1 命令）。
- [ ] 仓内版本自洽：`node scripts/version.mjs --check`（九落点全绿；DEV-222 已核 12-09，预期仍绿）。
- [ ] CF 面版本（§1 命令）＝0.7.1-test.41；ECS 清单版本读到（值本身见 §1，无需动）。

### 2.2 relay 现态
- [ ] `curl -s http://127.0.0.1:8787/health`：`ok:true`、`versions.relay ≥ 0.7.1-test.41`（即含 `b32e707a`）、`storage` 段非降级态（降级则记录，不阻塞装机但入窗报）。
- [ ] 拼盘检查：`console005`/`consoleLegacy` 若 ≠ `relay` → 与 §4 P3 的 deploy-web 一并收敛（DEV-222 遗留正是此形态）。
- [ ] 云桥连接健康：relay 日志（`~/.cc-deck/data/` 下运行日志）无持续重连刷屏。

### 2.3 APK 出包/装机环境
- [ ] Android tag run 47552322380 artifact 仍在保留期（12-05 出，默认 90 天，开窗期无虞）；过期则 `workflow_dispatch` 重跑 android.yml（注意：无 tag 构建走 dev 后缀通道，版本显示不同——见 §6 裁决项③）。
- [ ] adb 在位：`~/Library/Android/sdk/platform-tools/adb version`；无线调试发现 `adb mdns services`（连接端口会漂移，先发现再连）。
- [ ] 手机可连：`adb devices` 见设备（配对史见全局环境备忘）。

### 2.4 回退备份点（每项先确认存在再动生产面）
- [ ] relay：换装走 `graceful-restart.sh` 自带 `relay.mjs.pre-graceful.<ts>` 旧版备份＋探活失败自动回滚（退出码 4）——确认目标盘余量足够放新旧两份 bundle。
- [ ] Mac Nova App：换装前记录现装版本号（§1 命令）；回退物＝旧 tag 的 CI dmg（重装即回）。
- [ ] 手机 APK：ECS :8888 上 test.40 APK 即天然回退包（直链在 latest-test.json）。
- [ ] win：per-user NSIS 安装自带卸载器；重装物＝Actions run 47552322329 artifact（#356 交付记录）。
- [ ] CF 桥：`wrangler` 部署历史即回退链（`rollback` 可回上一部署；DO 状态不丢）。

### 2.5 环境怪癖备忘（执行时踩坑预防）
- Mac 侧 git 走仓库本地 `http.https://github.com/.proxy` 代理；gh CLI 需 export 同款代理。
- wrangler 远端操作一律走 `scripts/wrangler-remote.sh`（直连优先/代理回落）；**kv 子命令必须带 `--remote`**（默认 local 静默空列表）。
- 文件同步 ≠ 进程换新：任何面刷完后必须重启对应进程才算部署完成（10-11 P0 案）。
- 多会话共用 Mac 工作区时禁止构建/热部署（worktree 铁律）；部署前工作区必须干净（deploy-web.sh 自带 git-clean 闸）。

---

## 3. 分步操作

> 每步格式：**前置 → 动作 → 验证点 → 失败回退**。执行人标注：〔主〕用户拍板/配合，〔agent〕陪跑执行。

### P0 开窗拍板〔主〕
- 前置：P1 预检全绿（或已知豁免）；§6 裁决清单过一遍。
- 动作：用户确认开窗；定 C4 桥重启窗的时段（P7 前置）、定用户配合窗时段。
- 验证点：无——这是拍板本身。
- 失败回退：不开窗＝一切不动，无成本。

### P3 relay / console / 桌面换装腿〔agent 执行，主监督〕（Mac，避让用户活跃窗）

**P3-a relay 运行位核验/换装**
- 前置：`/health` 实读（§2.2）；Mac 工作区干净、无并行会话构建（多会话共用机器时用 `git worktree add` 于 tag 锚独立目录跑构建）；构建机 node 为 22 档（build-plugin 的 abi-gate 缺省档，DEV-222 口径）。
- 动作：
  - 若 `versions.relay ≥ 0.7.1-test.41`：**只验不换**，跳到 P3-b。
  - 否则换装（权威口径 `deploy/mac-relay-launchd/README.md`）：
    ```sh
    git checkout v0.7.1-test.41-nova          # 或 ≥ 该锚的最新 test tag
    cd relay && node scripts/build-plugin.mjs # 产物：../cc-plugins/plugins/cc-deck/scripts/relay.mjs
    cd .. && ./deploy/mac-relay-launchd/graceful-restart.sh cc-plugins/plugins/cc-deck/scripts/relay.mjs
    ```
    （build-plugin 是产物唯一合法写口；graceful-restart 等在跑派单归零再换新，不硬杀。）
- 验证点：`curl -s http://127.0.0.1:8787/health` → `versions.relay`＝新版本、`ok:true`；`scripts/check-deploy-complete.sh`（部署完整性五面闸）过；手机/桌面客户端自动重连（验收线：秒级）。
- 失败回退：graceful-restart 退出码语义——3＝活单窗满不硬杀（人工决策）；4＝新 bundle 探活不过**已自动回滚旧版续服务**；5＝预检失败原进程未动。手动回滚＝对 `relay.mjs.pre-graceful.<ts>` 备份再跑一次 graceful-restart。

**P3-b console 四面收敛（同窗收 DEV-222 遗留＋DEV-128 Fix B 前置）**
- 前置：P3-a 完成（或已达标）；Nova 已装机；出外网可达 CF。
- 动作：`scripts/deploy-web.sh`（S1 build-plugin 重建 → S2 Nova 面 → S3 relay-service 面 → S4 CF 幂等重刷；逐面验证锚自动收尾）。**随后重启 Nova 进程与 relay 进程**（文件同步 ≠ 进程换新）。
- 验证点：脚本自身锚全绿（CONSOLE_VERSION 四面全等＋哨兵文件 sha）；重启后 relay 启动日志**版本拼盘警告消失**；`/health` 三指纹同版＝0.7.1-test.41。
- 失败回退：单面失败按脚本报错面重跑该面（脚本幂等）；CF 面走 `wrangler-remote.sh` 双路重试。console 位回退无风险（旧面只是旧版本号，不影响数据）。

**P3-c Mac Nova App 壳换装（条件执行）**
- 前置：§1 重核现装版本 **< test.39** 才做（桌面侧修复在壳内，C3 系列卡需要）。
- 动作：取 CI tag run 的 mac dmg → `scripts/swap-nova.sh <产物路径>`（安全换装脚本：换文件先行＋复活段脱组跑＋全程落日志；**绝不手搓 kill＋open**——11-24 60h 死寂事故根因）。
- 验证点：退出码 0；App 关于页显示 ≥0.7.1-test.39；启动后 relay 让位/接管正常（设置行 relay 状态：端口 ✓）。
- 失败回退：退出码 3＝换装成功但 health 未转绿（人工跟进日志 `~/.cc-deck/data/swap-nova.log`）；4＝换装阶段失败；回退物＝旧 tag dmg 重装。

### P4 APK 装机〔agent 执行，主在场〕
- 前置：§2.3 全绿；产物已定（§6 裁决项③，缺省建议＝tag run 47552322380 artifact）。
- 动作：
  ```sh
  gh run download 47552322380 -n CC-Deck-v0.7.1-test.41-nova -D /tmp/apk41   # 自动解包，目录内定位 *.apk
  adb connect <adb mdns services 发现的 ip:port>
  adb install -r "$(find /tmp/apk41 -name '*.apk' | head -1)"
  ```
- 验证点：安装成功；手机 设置→关于 显示 `0.7.1-test.41-nova`（与桌面一致才开验——验收单口径）；`adb devices` 复测在列；**D-5 白名单核**（口径在 DEV-129 回执 §6／12-01 底稿，Mac 侧 artifacts，本档不复录——开窗时取原稿对照）。
- 失败回退：`adb install` 失败先 `adb devices` 重连（端口漂移）再试；包级回退＝ECS test.40 APK 覆盖装（≥A1/A3 仍满足，但两端版本一致性口径让位于可用性——需在窗内说明）。

### P5 重配对固定身份〔主操作，agent 取证〕
- 前置：P3/P4 完成；现役/失联设备态已重核（§1）。
- 动作：手机 App 重新扫码配对（设备身份换代——验收单「验前就位 ③」）；agent 从 relay events 流录取新 `ph-` 设备 ID。
- 验证点：新身份上线后手机收发正常；**后续 R2 任务书设备 ID 更新为现行身份**（#338 第 3 项原文义务）。
- 失败回退：配对失败＝手机端重扫码；旧身份（已失联/静默）无需清理即无害，是否清理由主人定（§6 裁决项④）。

### P6 用户配合窗＋R2 真机卡〔主配合，agent 记录〕
- 前置：P3/P4/P5 全 ✓，两端版本一致。
- 动作：按 `docs/acceptance/dev75-reconnect-2026-12-04.md` 跑卡（**不在此复录**，卡表以该单为唯一权威）。#338 列的配合动作与卡的映射：飞行模式×2→C1-1/C1-2；双网互切×10→C2-1（含慢速 C2-2/C2-3）；强杀 App→C3-3a/b/c；锁屏挂机 30min→C7-1；Mac 合盖 10min→C7-2。桌面首次退出＝C3-2a 本身（一次性，勿为复验重演）。
- 验证点：每卡按「通过标准」独立判 ✓/✗/未测；已知非缺陷（冷启动首窗）勿报 ✗。
- 失败回退：✗ 写入「问题」列回流开修复单；未测改期补验不阻塞。测试消息用可弃会话。

### P7 C4 桥重启窗〔主约定时段，agent 执行〕
- 前置：与用户定人定时（#338 第 4 项）；P6 高峰卡（跨网切换）已跑或错峰。
- 动作：`cd cloudflare && ../scripts/wrangler-remote.sh deploy`（重部署即重启窗；桥见 E2E 密文，DO 状态留存）。窗内用户照常使用手机（C4-1 卡场景）。
- 验证点：C4-1 通过标准——断联感最多短暂转圈、15s 内自动恢复、窗内消息不丢；relay 侧云桥 register 重连事件可见。
- 失败回退：`wrangler rollback` 回上一部署版本（同样走 wrangler-remote.sh）；桥只做路由不见明文，回退无数据面代价。

### P8 winhome 真验回流陪跑〔主真验，agent 取证〕
- 前置：win 机（ME-PRO）在场可用；ssh 通道按 #356 破局记录（host 别名 `winhome`）。
- 动作：用户按 #356 验收单 4 项真验：①启动 ②版本显示（关于＝0.7.1-test.41-nova）③内置服务健康 ④老数据兼容。agent 陪跑取证（ssh 只读：注册表 DisplayVersion、进程/健康检查记录）。
- 验证点：4 项 ✓ → #356 关单；已知遗留（系统 Node v26 与内置 better-sqlite3 ABI 不匹配→JSON 存储降级）**不挡验收**，产品侧另单跟踪。
- 失败回退：装坏＝NSIS 卸载器卸净后用 run 47552322329 artifact 重装（#356 交付路径）；老数据兼容 ✗ 则停止验收回流，开修复单。

### P9 回流处置与收官判定〔agent〕
- 全 ✓：#356 关单；#338 六项逐项销项关单；#378 按 R2 结果出 S4 收官判定（验收线三承诺的真机侧量化数字回收进单）。
- 同窗收割销项：DEV-128 Fix B 真机验收（P3-b 后 web 时间线显示面确认，#334）、NF-3 定性（手机端日志＋用户问询）、114s 桥腿野外断窗观察（P6/P7 窗内顺带记录）。
- 任何 ✗：现象＋取证入对应单开修复；**不顺手在生产面留调试态**。

---

## 4. 全窗验收锚汇总

| 锚 | 命令/位置 | 期望 |
|---|---|---|
| relay 指纹 | `curl -s 127.0.0.1:8787/health` | relay＝console005＝consoleLegacy＝0.7.1-test.41，ok:true |
| 部署完整性 | `scripts/check-deploy-complete.sh` | 五面全绿 |
| 手机版本 | 设置→关于 | 0.7.1-test.41-nova（与桌面一致） |
| 桌面版本 | Nova 关于页 | ≥0.7.1-test.39（壳内修复在场） |
| win 版本 | 注册表 DisplayVersion | 0.7.1-test.41-nova |
| CF 面 | `__ccDeck005Version` | 0.7.1-test.41 |
| R2 卡表 | `docs/acceptance/dev75-reconnect-2026-12-04.md` | 逐卡 ✓/✗/未测留痕 |

---

## 5. 回退路径汇总

| 面 | 回退动作 | 代价 |
|---|---|---|
| Mac relay | graceful-restart 自动回滚（退出码 4）或对 `.pre-graceful.<ts>` 备份重跑 | 派单零中断设计；最坏＝短暂重连窗 |
| Mac Nova 壳 | 旧 tag CI dmg 重装（swap-nova.sh 再走一遍） | 用户桌面配置保留（per-user 数据不动物） |
| console 四面 | deploy-web.sh 对旧版本重跑（面幂等） | 仅版本号回退，无数据面 |
| 手机 APK | ECS test.40 APK 覆盖装（`adb install -r`） | 版本一致性口径降级，需窗内说明 |
| CF 桥 | `wrangler-remote.sh rollback` | 无（桥无状态明文） |
| win | NSIS 卸载＋run 47552322329 artifact 重装 | 重装耗时；老数据不卸用户目录 |
| 重配对 | 手机重扫码即可重做 | 无破坏性；旧身份本就失联/静默 |

---

## 6. 风险与存疑点（待主人裁决清单）

1. **开窗时间**：#338 定位晨间（DEV-112 wakeup 08:37 触发对齐，#332）；agent 重活（构建/部署/取证）按 DEV-75 额度纪律排晚间重载窗 18:00–23:30，晨窗只留拍板＋配合——两窗衔接由主人定。
2. **NF-1 时效**：relay 运行位 DEV-218 已报 test.41，12-01「生产面无被测对象」判词可能已部分过时——开窗时以 /health 实读判定（P3-a 只验不换的分支即为此设）。
3. **APK 产物通道**：缺省建议 tag run 47552322380 artifact（test.41，与桌面一致）；备选 ECS test.40（同含全部修复）。是否顺手 publish test.41 APK 上 ECS（`scripts/publish-test-apk.sh`，Mac 侧）＝顺带把 ECS 清单对齐，属可选动作，主人拍板。
4. **设备身份清理**：旧 `ph-6b87…`/静默 `ph-9ba3…` 是否 retire 清账（全链数据层记账口径），待主人定；不清理不影响开窗。
5. **C4 桥重启窗定人定时**：P7 前置，必须主人拍板。
6. **D-5 白名单口径**：在 Mac 侧旧底稿/回执（DEV-129 §6），本档未复录——开窗时取原稿，若口径已随版本演进失准，需主人重认。
7. **win 真验排期**：P8 与晨窗是否同窗由主人定（win 机在场即可，无技术耦合）。
8. **Mac Nova 壳版本未知**（§1 末行）：若实读 < test.39，P3-c 换壳是否入窗（多一步 5–10 分钟）待主人定；不换则 C3 系列卡缺桌面侧修复，须在卡表标注。

---

## 7. 出处

- 单：#338（装机单正文）、#356（win 装机现状＋破局记录）、#378（DEV-75 专项总控）、#339（12-01 底稿关单意见）、#334（DEV-128 Fix B）、#332（DEV-112 晨间 wakeup）、#348（DEV-222 版本收敛＋Mac 面实测经验）。
- 仓内权威：`deploy/mac-relay-launchd/README.md`（relay 服务化/热部署）、`scripts/deploy-web.sh`（console 单源同步）、`scripts/swap-nova.sh`（Nova 安全换装）、`deploy/ecs-cc-apk/README.md`（ECS 文件面）、`cloudflare/README.md`＋`cloudflare/wrangler.toml`（云桥）、`docs/acceptance/dev75-reconnect-2026-12-04.md`（R2/S4 卡表）、`scripts/check-deploy-complete.sh`、`scripts/wrangler-remote.sh`。
- 快照采集：2026-12-09（gh API tag/run/release 实读＋ECS 清单 curl＋origin/dev fetch）。
