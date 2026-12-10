# 依赖批次 E 先审：major 大件逐件迁移分析（2026-12-10）

> 正本＝[dependency-audit-2026-12-09](dependency-audit-2026-12-09.md) §1 批次 E＋§7 C′ 大动项。本报告＝先审产物（主人已批「先审」口径）：**零代码零 lockfile**，只出分析与序列建议；每件按「收益/破坏性变更面/使用面核对清单/迁移步骤/验证计划/风险定级/批次切分」七节展开。执行仍按铁律 4 单件开批次单。
> 数据口径：changelog/migration guide/registry 实读（时点 2026-12-10 下午，来源脚注见文末）＋本仓 HEAD e0b1f64f 使用面 grep 实数；不确定处标**待核**，未虚构任何 API 面。

## 0. 结论速览

| # | 件 | 现状 → 目标 | 风险 | 批次建议 |
|---|---|---|---|---|
| E1 | better-sqlite3 | 11.10.0 → 13.2.0（三处副本同批） | **中** | **先动**：独立单批，根除 #158 事故类 |
| E2 | Expo SDK 58 捆绑 | SDK 57.0.15 → 58（17 包）＋async-storage 3＋webview 14＋TS 7 | **高** | 一件事一批：SDK 58 大捆绑（含 E3/E4 子项） |
| E3 | async-storage | 2.2.0 → 3.1.1 | 低-中 | **并入 E2**（SDK 58 配对版本自然覆盖） |
| E4 | react-native-webview | 13.16.1 → 14.0.1 | 低 | **并入 E2**（同上） |
| E5 | electron | 44.2.0 → 45.6.2 | 技术低 / **先决未决** | **缓**：先请 deck 拍板 Electron 壳存废（连带批次 C 前提） |
| C′-1 | zip（Cargo） | 4.6.1 → 9.x | —— | **不立项**：前提修正——当前无升级路径，登记接受风险＋盯上游 |
| C′-2 | glib/memmap2（Cargo） | 0.18.5→0.22 / 0.5.10→0.9 | 低 / —— | glib 随「tauri 2.13 栈刷新」机会批；memmap2 **不可达**，登记盯上游 |

风险分布：高×1（E2）、中×1（E1）、低×3（E3/E4/E5 技术面）、不可达×2（C′-1/C′-2b）。

---

## 1. E1：better-sqlite3 11.10.0 → 13.2.0（三处副本同批）

### 收益
- **维护性（主收益）**：v13.0.0 起改 **N-API**（node-addon-api ^8），预编译二进制跨 Node 大版本与 Electron 通用——#158 类「ABI 失配/dlopen 死」事故**结构性根除**（该类事故根因＝v11 为 V8/NAN 绑定，二进制与 node 档位一一对应）。
- **工具链**：dev 机 node 26.13.1 下 v11 无对应 prebuilt（v12.10 起 prebuilt 矩阵才含 node 26）；v13 一套二进制通吃。
- **依赖瘦身**：prebuild-install/bindings/file-uri-to-path 出树（v13 无 install 脚本，安装＝纯解包）。
- **引擎滚动**：SQLite 随版本到 3.54.1（v13.1.1）。CVE 面无已知驱动层通报（OSV 无 better-sqlite3 项）。

### 破坏性变更面
- **包形态大改**（对我们＝打包链破坏，不是 API 破坏）：prebuilt 全平台打进 npm 包本体（13.2.0 解包 27.8MB/69 文件 vs 11.10.0 10.2MB/29 文件），二进制位从 `build/Release/better_sqlite3.node` 移到 `prebuilds/<platform>-<arch>.node`；加载序＝显式路径 → build/Debug → build/Release（本地编译）→ prebuilds（lib/binding.js 实读，v13.2.0 本地编译优先于 prebuilt）。
- **engines: node >=22**：desktop.yml win job 现为 node 20（desktop.yml:55），须同批对齐 22（mac 已 22、relay CI 22、dev 26 ✓）。
- 运行时行为微变：关库后 `unsafeMode()` 显式抛错（v13.2.0）；参数绑定 v13.0.0 一度过严、v13.0.1 已修；musl 探测改读 /proc/self/maps（仅 Linux）。
- API 面纯增量：新增 `db.explain()`、`preparedStatement.toString()`（本仓未用，无感）。
- v12 为 NAN/V8 线（node 20+，prebuilt 矩阵窄）——**不建议 12 停留，直接 11→13**。

### 使用面核对清单（HEAD 实数）
- 调用 API 全集：构造器（动态 require＋:memory: 探针，relay/src/storage/sqlite.ts:49-68）、`pragma`（WAL/foreign_keys/synchronous/busy_timeout，sqlite.ts:99-109）、`prepare`/`exec`/`close`/`inTransaction`；语句方法仅 `.get`×11 / `.all`×2 / `.run`×1（sqlite.ts/schema.ts/read-mode.ts/import-session-task.ts 合计）。类型面 `import type Database` + @types 9.6.0。**v13 兼容性：零调用点需改。**
- 三副本：① relay/package.json `^11.10.0`＋lock；② desktop-tauri/src-tauri/resources/node_modules/better-sqlite3（入库物理副本，relay/scripts/build-plugin.mjs:126-146 gatherClosure 汇集 lib＋build/Release/*.node＋package.json＋bindings＋file-uri-to-path；desktop.yml:97-116 win prebuild-install 覆盖步；mac 走 runner npm ci 二进制＋逐字节比对＋ABI 闸 desktop.yml:352-384）；③ @types/better-sqlite3 ^9.6.0（**latest 仍 9.6.0，无需动**）。
- 连带面：build-plugin.mjs abi-gate（nativeMagic＋require 实测，:163-201）、test:sqlitefix/-poison、sqlite-resilience、storage-* 族、chaos-harness、doctor.mjs、build-info.ts。

### 迁移步骤（执行批次单用）
1. relay/package.json `^13.2.0` ＋ `npm ci`（本地与 CI 同源）。
2. build-plugin.mjs gatherClosure 改拷 **prebuilds/<目标平台>**（按目标裁剪控体积，勿带全平台 27.8MB）替代 build/Release；bindings/file-uri-to-path 出闭包。
3. desktop.yml win「Replace better-sqlite3 binary」步删除或改为从 prebuilds 拷贝（prebuild-install 已无意义）；ABI 闸/字节比对逻辑复核（加载序已变）。
4. desktop.yml win job node 20→22（engines 对齐）。
5. @types 9.6.0 维持（如后续用到 explain/toString 再议）。

### 验证计划
relay 全 storage/sqlite 测试族＋chaos（本地）→ build-plugin 出包五面闸 → CI 出 win/mac 包 → **真机装机首启 SQLite 落库与读模式降级路径回归（L4 口径，未真机不标 completed）**。

### 风险定级：中
运行时 API 面零风险（全兼容）；风险集中在打包闭包/CI 链改造面，属一次出包即可验清的机械面，且新链路比旧链更简单（少了 prebuild-install 网络步与 ABI 档位矩阵）。

### 批次切分建议
**独立单批、第一个动**：与 E2/Cargo 各批零冲突面；是批次 A（relay 安全刷新）之后的独立事项，不与 A 混批（A 动 lock 树、E1 动打包链，归因要分开）。

---

## 2. E2：Expo SDK 57.0.15 → 58（17 包联动）

### 收益
- **安全（主收益）**：SDK 57 内补丁余量未吃满（当前锁 57.0.15，@expo/cli 修复线 57.0.32+）＋ node-forge/shell-quote/undici/sharp 等 22 组通报的主要修复路径——SDK 58 一步到位并恢复「补丁余量」缓冲。
- **RN 0.86→0.88 两版跳**：中间积压的修复与 New Arch 稳定性；expo-modules-core 预编译（Android 构建提速）；fingerprint 新默认（无谓原生重建更少）。
- **维护性**：脱离「落后一个大版本 SDK」状态，@expo/cli 高危通报不再贴身。

### 破坏性变更面（changelog 实读，逐条对本仓命中）
| 变更 | 本仓命中 |
|---|---|
| RN 0.87 起 **Strict TypeScript API 默认**（`react-native/Libraries/*` 深导入＝类型错误；ref 类型改实例类型） | 深导入**零命中**（全 src/App/index grep）；类型形变风险留待 tsc 验；逃生门 `customConditions: ["react-native","react-native-legacy-deep-imports"]`（RN 0.89 后移除，仅作过渡） |
| **RN API 移除**：InteractionManager／Touchable root／NativeMethods／Modal `animated`／StatusBar 旧 props | **InteractionManager 命中**：DetailScreen.tsx:1924、NotifCenterPage.tsx:177（`runAfterInteractions` 渐进上屏）→ 迁 `requestIdleCallback`（2 文件 3 调用点）；其余未命中（Modal 无 animated；本仓用 expo-status-bar） |
| ImageBackground 弃用 | 未使用 ✓ |
| **Android R8/minify 默认开**（enableMinifyInReleaseBuilds=true） | 新风险面：release APK 混淆/缩减；可 expo-build-properties 关。首迁建议显式关或装机细验 |
| NODE_ENV 强制 development/production、.env 映射变 | 无 .env ✓；app.config 无 NODE_ENV 分支 ✓ |
| iOS 27 场景生命周期／iPhone Duo／macOS 不支持 | N/A（Android＋web 交付） |
| 工具链 node 22.13+/24.3+/26 | CI node 22 ✓、dev 26 ✓ |
| expo-file-system `/legacy` 子路径 | **存续已证**（sdk-58 分支包根 legacy.ts 实查在位；本仓 3 处 import 不改） |
| typescript 配对 6→~7（dev） | 随 `expo install --fix` 走 |

### 使用面核对清单（HEAD 实数）
react-native 36 import 点、safe-area-context 10、svg 9、async-storage 73 调用（31 get/40 set/2 remove）、clipboard 5、file-system/legacy 3、constants 3、expo 3（含 expo/fetch）、intent-launcher 2、sharing/linear-gradient/image-picker/image-manipulator/document-picker/crypto/camera 各 1、network（net-watch.ts/store.ts）、status-bar（App.tsx）、webview 1（见 E4）。

### 迁移步骤
1. 前置小修（独立先落 dev）：InteractionManager→requestIdleCallback（2 文件）。
2. 分支上 `npx expo install expo@^58.0.0 --fix`（17 包＋async-storage/webview/TS 配对一次收口）→ `npx expo-doctor@latest`。
3. R8 决策：首迁显式 `enableMinifyInReleaseBuilds=false`（expo-build-properties），稳定后再开。
4. tsc 全绿（strict API 面）→ expo export web＋wrangler 部署面 → Android CI nova APK → 装机验收单（L4，真机未过不 squash）。

### 验证计划
web 导出部署＋Android 出包装机＋手机「关于」通道版本显示＋主链路（列表/详情/通知/设置/交付物预览）真机走查；wrangler/updates 通道回归。

### 风险定级：高
17 包原生＋JS 联动、RN 跨两版、R8 新默认、构建工具链（AGP9/预编译 modules-core）皆行为面；但本仓无深导入/无 iOS/无 router/无 .env，破坏面收敛在上表三行。

### 批次切分建议
**单独批次单（一件事一个决策——审计原口径）**；E3/E4 作为其子项并入，不单独开批。前置小修（InteractionManager）可先行独立小笔落 dev。

---

## 3. E3：@react-native-async-storage/async-storage 2.2.0 → 3.1.1（并入 E2）

- **破坏性面**（v3.0.0 release notes 实读）：scoped storages（先建实例）；**默认导出＝挂 v2/v1 存储的 singleton（官方过渡通道）**；callback API 删；multi* 改名；`useAsyncStorage` hook 删；Android 曾多一步安装（3.1.0 起 Shared Storage 上 Maven Central 已消除）；iCloud backup 开关删。**3.0.0 勿用**（缺原生产物，3.0.1 修复）；直上 3.1.1。
- **使用面**：仅 getItem/setItem/removeItem、纯字符串值、键 `cc.*`/`ccr_*`、全走默认导出（store.ts、display-settings.ts、ListScreen/NewSessionModal/OrgTabs/SettingsPage/SetupScreen/source-switch 等）→ **零调用点需改，数据经 singleton 连续**。
- **验证**：装机后旧数据（连接配置/显示设置/device keys）读取真机实证一次。
- **风险**：单独动＝低-中（与 SDK 57 配对错位风险）；并入 E2＝低。**建议并入 E2 由 `expo install --fix` 配对定版。**

## 4. E4：react-native-webview 13.16.1 → 14.0.1（并入 E2）

- **破坏性面**（v14.0.0 notes 实读）：唯一 breaking＝**Android 最低 API 24**（删 <Nougat 旧上传路径/兼容代码）。本仓 minSdk＝SDK 57/RN 0.86 模板默认 24（expo gradle 插件注入，**待核**：执行时看一次 CI 构建日志即证）→ 预计归零。dist-tags 注意：latest=14.0.1，**next=17.1.0 勿碰**。
- **使用面**：唯一 1 处——DetailScreen.tsx:839 HTML 交付物预览（不可信 LLM 产出渲染面）：`source={{html}}`/`originWhitelist`/`javaScriptEnabled=false`/`allowFileAccess=false`/`setSupportMultipleWindows=false`/`onShouldStartLoadWithRequest`（首帧 about:/data: 放行、http(s) 转 Linking、其余丢弃）。**安全关键面，所用 props v14 全存续。**
- **验证**：HTML 交付物预览渲染＋外链跳系统浏览器两条手工链（验收单入项）。
- **风险**：低。**并入 E2。**

## 5. E5：electron 44.2.0 → 45.6.2（缓，先决＝壳存废）

- **破坏性面**（v45.6.2 docs/breaking-changes.md 全文实读，逐条对本仓 desktop/main.js＋preload.js API 面——app/BrowserWindow/Tray/Menu/ipcMain/nativeImage/nativeTheme/shell/setWindowOpenHandler/will-navigate/console-message（44 新签名 main.js:161 已兼容）/executeJavaScript/requestSingleInstanceLock/setAppUserModelId）：**全部不命中**。最接近一条＝sandboxed preload 移除 events/timers/url shims 与 Buffer——本仓 preload.js 仅 `require("electron")`（contextBridge＋ipcRenderer.invoke/send）✓。safeStorage 同步弃用（46 移除）未用 ✓。技术上近零破坏。
- **发版线事实（回传 deck）**：六个 workflow 无一构建 desktop/ Electron 壳；最新 Release v0.6.3 资产＝APK＋Tauri dmg＋Tauri NSIS exe（CC.Deck_0.6.3_x64-setup.exe 为 Tauri 命名形态；electron-builder 的 CC-Deck-Setup-*.exe 未出现）→ **Electron 壳大概率已退出发版线**。
- **建议**：**缓**。先请 deck 拍板壳的存废：留维护→升 45（近零破坏，随批次 C 顺手）；废→整域归档，且**批次 C（electron 44.12.2 安全线）前提同受影响，应一并复核**。
- **风险**：技术低；决策未决前不动。

## 6. C′-1：zip 4.6.1 → 9.x —— 前提修正：**当前不可达，不立项**

- **事实链**（crates.io＋OSV 实查）：zip 4.6.1 现存 **9 条 OSV 通报**（RUSTSEC-2026-0367/0368/0369：SUID/SGID 保留、symlink 逃逸、经 symlink 权限应用；0429：symlink 大声明尺寸 abort；**0545：AES HMAC 认证绕过，fixed 9.0.0；0548：双头解析差异 extract，fixed 9.0.5**；对应 CVE-2026-115905/906/909）。4.x 线**终于 4.6.1 无修复版**。
- **前提修正**：tauri-plugin-updater 2.11.0→2.14.1（stable 最新）乃至 **3.0.0-alpha.3 的 zip 约束全部 `^4`**——审计原文「zip 4.6.1→9.0 随 tauri-plugin-updater 升版」**不成立**，不存在放行 zip 9 的 updater 版本；且 zip 与 tar/flate2 捆在同一 default feature（macOS .app.tar.gz 更新包依赖 tar/flate2），关 default-features 会同时砍掉 tar.gz 解包，不能干净摘除。
- **缓解在位**：更新包先过 minisign 签名校验（TAURI_SIGNING_PRIVATE_KEY）再解压——通报面＝纵深防御层被削，非攻击者直达（需先破签名链）。
- **建议**：登记接受风险（附签名先验论证）＋盯 updater 上游 zip 放行动向＋每次发版 cargo audit/OSV 复查。**不强行 zip 9**（需 fork updater，得不偿失）。

## 7. C′-2：glib 0.18.5→0.22 ／ memmap2 0.5.10→0.9 —— 前者随栈滚动，后者不可达

- **glib**：仅 Linux 目标（webkit2gtk 2.0.2 ← wry 0.55.1/tao 0.35.3/tauri 2.11.5 的 GTK 链，Cargo.lock 反向依赖实查），**不进 win/mac 交付二进制**；OSV 仅 RUSTSEC-2024-0429（VariantStrIter unsound，非本仓路径）。升级路径实证：tauri 2.11.5→**2.13.0** → tauri-runtime-wry ~2.13 → wry 0.58.2 → gtk ^0.19/webkit2gtk ^3 → **glib 0.22 家族**（超出审计估的 0.20）。本仓 Cargo.toml 只写 `tauri = "2"`，一次 `cargo update` 全家到位。
- **memmap2 0.5**：反向依赖唯一链＝linicon 2.3.0 ← tauri-plugin-decorum 1.1.1（**已是各自 latest**，decorum 最新仍 pin linicon ^2.3→memmap2 ^0.5）。RUSTSEC-2026-0186（unchecked pointer offset，fixed 0.9.11）→ **树内不可修**，运行面为 icon 查找 unsoundness、非攻击者可控输入。**登记接受风险＋盯 decorum/linicon 上游，不立项。**
- **建议**：合一件「tauri 2.13 栈刷新」机会批：cargo update + cargo check + CI 出 win/mac 包＋真机更新链回归（C′ 验证口径）。无紧迫性（Linux-only、不进交付物），可排在 E1/E2 之后任意空档。

---

## 8. 建议执行序列

1. **E1（better-sqlite3 13）先动**：独立零联动、根除 #158 事故类、打包链反而变简单；中风险一次出包可验，验证面全在既有闸（build-plugin 五面闸＋装机验收）。
2. **E2（SDK 58 大捆绑）第二**：含 E3/E4/TS7；前置小修 InteractionManager 可先行落 dev；R8 首迁显式关；高风险长验证周期，出 -test 包走真机验收单闭环。
3. **E5（electron 45）缓**：等 deck 拍板壳存废（连带复核批次 C 前提）。
4. **tauri 2.13 栈刷新（glib 0.22）机会批**：低风险，任意空档。
5. **zip 9 / memmap2 0.9 不立项**（前提修正），登记接受风险＋上游盯梢＋发版 audit 复查。

## 9. 回传 deck 的审计勘误（四条）

1. §7 C′「zip 4.6.1→9.0 随 tauri-plugin-updater 升版」前提不成立：updater 全 2.x＋3.0.0-alpha.3 均 pin zip `^4`，4.x 线无修复版（修复线 9.0.0/9.0.5 不可达）——改登记接受风险。
2. §7 C′「memmap2 0.5→0.9」树内不可达：唯一链 decorum(1.1.1,latest)→linicon(2.3.0,latest)→memmap2 `^0.5`，无上游路径——改登记盯梢。
3. §7 C′「glib 0.18→0.20」实际目标 0.22：tauri 2.13/wry 0.58/webkit2gtk 3 栈实证（gtk ^0.19）。
4. 批次 C/E5 前提复核：Electron 壳无 CI 出包线、v0.6.3 资产全为 Tauri 形态——壳存废需拍板，批次 C 的「electron 44.12.2 CI 出包装机」口径受连带影响。

---

*数据来源：better-sqlite3/async-storage/react-native-webview GitHub Releases、electron v45.6.2 docs/breaking-changes.md、expo.dev/changelog/sdk-58、expo monorepo sdk-58 分支、crates.io API、OSV API、npm registry（npmmirror dist-tags）——均 2026-12-10 下午实读；本仓使用面＝HEAD e0b1f64f grep 实数。原始抓取过程见 worktree 根 progress.md（会话存档，不入库）。*
*署名：deck / Orca worker（task_0be5bcc0c012）· 2026-12-10*
