# 依赖体检报告（2026-12-09，只读盘点）

> 满负荷队列 ④预防性批。零改动单：本报告是唯一产物，未触碰任何依赖文件/锁文件/安装。
> 数据口径：installed 版本 = 各域 package-lock.json（lockfileVersion 3）；latest = registry.npmmirror.com dist-tags（2026-12-09 抓取）；漏洞 = `npm audit --package-lock-only` 直连 registry.npmjs.org bulk advisory 端点（npmmirror 未实现该端点，404）。未运行 `npm outdated`（worktree 无 node_modules；lockfile+registry 比对口径等效且不触盘）。npm 版本 12.2.2 / node 26.13.1。

## 0. 依赖面清点

npm 域 6 个（各有独立 package-lock.json）：`relay/`、`cloud-bridge/`、`cloudflare/`、`desktop/`（Electron 壳）、`desktop-tauri/`（Tauri 壳 npm 侧）、`expo-app/`。
非 npm 面 3 个：`desktop-tauri/src-tauri/`（Cargo.toml + Cargo.lock，576 crates，tauri 2.11.5 / wry 0.55.1 / tauri-runtime-wry 2.11.4）、`desktop-tauri/src-tauri/resources/node_modules/`（**入库的物理副本**：better-sqlite3@11.10.0 + bindings + file-uri-to-path）、`wear-app/`（Gradle：compose-bom 2024.09.00 + wear-compose 1.4.0 **有意冻结**——源码注释明证升级会破坏 ScalingLazyColumn 变换；okhttp 4.12.0、play-services-wearable 19.0.0；无 gradle lockfile）。
无 go.mod；web-console/、mobile/、scripts/ 为纯 HTML/JS/shell，零 npm 面。cc-plugins/ 下 web-console 副本无 package.json（构建产物，不算依赖面）。

## 1. 分域汇总

| 域 | 直接依赖 | 锁内包数（传递规模） | 过时 major | 过时 minor | 过时 patch | 当前 | 漏洞（crit/high/mod） | 域内同名多版本 |
|---|---|---|---|---|---|---|---|---|
| relay | 11（6 dep+5 dev） | 207 | 1 | 3 | 3 | 4 | 2/5/4 = 11 组 | 1 |
| cloud-bridge | 5 | 54 | 0 | 2 | 2 | 1 | 0/1/0 = 1 组 | 0 |
| cloudflare | 7 | 151 | 0 | 4 | 2 | 1 | 0/5/0 = 5 组 | 28（27 个为 esbuild 平台二进制族） |
| desktop | 3 | 289 | 1 | 1 | 1 | 0 | 1/4/12 = 17 组 | 18 |
| desktop-tauri | 1 | 12 | 0 | 1 | 0 | 0 | 0 | 0 |
| expo-app | 25 | 601 | 20* | 4 | 1 | 2 | 2/12/8 = 22 组 | 32 |

\* expo-app 的 20 个 major 落后里 17 个（expo 本体+15 个 expo-\* 子包+react-native 0.86→0.88）是**同一个决策**：Expo SDK 57→58；真正独立的大件是 async-storage 2→3、webview 13→14、typescript 6→7（dev，跟随 Expo 官方配对，不建议单独动）。
另注：expo 系在 SDK 57 内部还有**未用尽的补丁余量**——`~57.0.15` 范围内 latest 已到 57.0.34（`@expo/cli` 高危通报修复线在 57.0.32+），当前锁在 57.0.15。

## 2. 过时分层明细（直接依赖，installed → latest）

**relay**：better-sqlite3 11.10.0→13.2.0（**落后 2 major**，native）；ws 8.21.3→8.23.1（minor，安全修复）；@types/node 26.2.0→26.6.11、@anthropic-ai/claude-agent-sdk 0.3.241→0.3.337（0.x 内落后 96 个 patch，安全修复载体）；tsx 4.23.12→4.23.15、@types/ws 8.18.1→8.18.2（patch）；bonjour-service/qrcode-terminal/tweetnacl/@types/better-sqlite3/typescript 7.0.2 当前。
**cloud-bridge**：ws 8.21.3→8.23.1、@types/node 26.2.0→26.6.11（minor）；tsx、@types/ws（patch）；typescript 当前。
**cloudflare**：wrangler 4.125.0→4.172.x（**47 个 minor 漂移**，audit 修复线 4.172.1）；@cloudflare/workers-types 5.20260823→5.20261207（日更版本落后 ~4 个月）；ws 8.21.3→8.23.1（minor）；tsx、@types/ws（patch）；bonjour-service/typescript 当前。
**desktop**：electron 44.2.0→45.6.2（**major 落后 1**；major 内安全修复线 44.12.2）；electron-builder 26.15.3→26.18.0（minor）；electron-updater 6.8.9→6.8.11（patch，安全修复）。
**desktop-tauri**：@tauri-apps/cli 2.11.4→2.13.0（minor）。
**expo-app**：见上注；react 19.2.3→19.3.1、safe-area-context 5.7.0→5.11.1、@types/react 19.2.18→19.3.3、wrangler 4.128.0→4.172.x（minor）；svg 15.15.4→15.16.2（patch）；tsx/tweetnacl 当前。

## 3. `"latest"` 规格问题（结构性风险）

relay（6 处：agent-sdk、ws、@types/node、@types/ws、tsx、typescript）、cloud-bridge（5 处全部）、cloudflare（6 处）共 **17 个 direct 槽位**用裸 `latest` 规格——安装不可重现，fresh install 会静默跳 major（lockfile 是唯一防线，而 lockfile 恰恰在重装/修锁时会被重算）。expo-app/desktop 已正确用 `~`/`^`/精确钉。建议收敛为 `^` 范围（见批次 D）。

## 4. 重复依赖收敛点

**跨域工具链漂移（可收敛，8 个工具）**：

| 工具 | relay | cloud-bridge | cloudflare | desktop | expo-app | latest |
|---|---|---|---|---|---|---|
| typescript | 7.0.2 | 7.0.2 | 7.0.2 | – | **6.0.3** | 7.0.2 |
| tsx | 4.23.12 | 4.23.12 | 4.23.12 | – | 4.23.15 | 4.23.15 |
| wrangler | – | – | **4.125.0** | – | 4.128.0 | 4.172.x |
| ws | 8.21.3 | 8.21.3 | 8.21.3 | – | 8.21.3（另有 dev 链 7.5.13） | 8.23.1 |
| @types/node | 26.2.0 | 26.2.0 | – | – | – | 26.6.11 |
| better-sqlite3 | 11.10.0（+Tauri vendored 物理副本 11.10.0） | – | – | – | – | 13.2.0 |

（bonjour-service、tweetnacl、@types/ws 各域已一致且当前。）
**域内多版本**：expo-app 32 组（重灾区 ws×3 版本、hermes-parser×3、supports-color×4，RN/metro 遗产树，上游结构决定，非本仓可收敛）；desktop 18 组（fs-extra×6、minimatch×4、semver×4，electron-builder 遗产树，同上）；cloudflare 28 组里 27 组是 esbuild 0.28.1|0.28.2 平台二进制对（wrangler 与 tsx 各拉一版，无害）；relay 仅 content-type 1.0.5|2.1.0（express 5 链内部）。**结论：域内重复基本是上游树的固有形态，真正值得动手的收敛点是跨域表里的 6 行。**

## 5. 漏洞明细（npm audit，按修复路径分组）

### relay（11 组：crit 2 / high 5 / mod 4）——全部经由依赖树传入，本仓代码零直用
- **来源① @anthropic-ai/claude-agent-sdk@0.3.241 的树**（落后 96 patch 是根因）：@modelcontextprotocol/sdk 1.30.0（high×4+mod×2：会话隔离/内存耗尽/bearer 串用/body 无上限）、hono 4.13.3 + @hono/node-server 2.1.1（mod×13 合并两组：静态路径绕过/ECONNRESET 崩进程/挂载绕过等）、zod 4.4.3（high：超大集合校验内存耗尽）、express 5.2.1 链（body-parser 2.3.0 high、qs 6.15.3 mod、proxy-addr 2.0.7 **crit** IPv4-mapped IPv6 信任子网 IP 欺骗、ip-address 10.5.0 mod SSRF 类）、fast-uri 3.1.6（high：authority 注入）。
- **cross-spawn 7.0.6（crit：Windows 批处理命令注入；另两条 high）**——relay/desktop/expo-app 三域同中。本仓主力开发机即 Windows，命中场景真实。修复 7.1.1，在现有 ^7.0.5 范围内。
- **ws 8.21.3（high：自动 pong 无上限内存耗尽 DoS，8.23.0 修复）**——relay 直依赖（spec=latest，升级零阻力）；同一包在 cloud-bridge/cloudflare 同中；expo-app 另有 7.5.13（react-native/metro/dev-middleware dev 链，修复 7.5.14）。
- 修复路径：agent-sdk → 0.3.337 + 锁刷新（绝大多数修复在语义版本范围内）；ws → 8.23.1。relay 是生产常驻进程（WebSocket 服务面），DoS 类通报优先级应按生产面计。

### cloud-bridge（1 组）
- ws 8.21.3 同上（直依赖，spec=latest）。

### cloudflare（5 组，全部 devDependencies 面）
- wrangler 4.125.0 + 其树 miniflare 5.20260820-alpha / sharp 0.35.2（libheif/librsvg CVE）/ undici 7.29.0（TLS 校验绕过×2、缓存投毒等 19 条）/ ws 8.21.3。修复线 wrangler 4.172.1（audit 判 FIX-BREAKING 仅因 spec=latest 的重装语义，实际同为 4.x minor）。

### desktop（17 组：crit 1 / high 4 / mod 12）
- **electron 44.2.0（high：含 eMudhra 受损中级证书缓解、HID/USB 权限错归因；major 内修复线 44.12.2）**——这是发到用户机器的运行时，最高优先。
- cross-spawn 7.0.6（crit，同上）、tar 7.5.22（high×N：符号链接逃逸/PAX 注入——**构建时**解包面）、undici 7.29.1（high：@electron/get 与 node-gyp 链）、brace-expansion 5.0.9（high：嵌套花括号栈耗尽）、fast-uri 3.1.7（mod）。
- **electron-builder 链 6 组 moderate（@electron/asar、@electron/universal、app-builder-lib、dmg-builder、electron-winstaller、electron-builder 本体）无前向修复**：受影响区间覆盖到 27.0.0-alpha.15，连 latest 26.18.0 仍在区间内；npm audit 建议的「降级 25.1.0」是错误方向。均为构建宿主上的 DoS/绕过类，建议登记接受风险 + 盯上游。

### desktop-tauri（0 组）✔ 唯一完全干净的 npm 域。

### expo-app（22 组：crit 2 / high 12 / mod 8）
- crit：cross-spawn 7.0.6（@expo/cli 链）、shell-quote 1.10.0（`quote()` 命令注入，修复 1.11.0 在范围内）。
- high：@expo/cli 57.0.17（**SDK 57 内修复线 57.0.32+**，锁在 57.0.15——补丁余量未吃满）、node-forge 1.4.0（TLS/PKI 类 20+ 条，@expo/cli 与 code-signing-certificates 链，修复 ≥1.4.3）、compression 1.8.1（内存泄漏 DoS）、js-yaml 4.3.1、source-map-js 1.2.1、brace-expansion 5.0.9、undici 7.29.0、ws 7.5.13（dev 链）、wrangler 4.128.0+miniflare+sharp 组（同 cloudflare）。
- mod：uuid 7.0.3、terser 5.50.0、glob 13.0.6、minimatch 10.2.6、xcode 3.0.1、@expo/config-plugins、@expo/fingerprint 等。
- 修复路径：SDK 57 内补丁刷新（expo→57.0.34 + `npx expo install --fix`）可清大半；wrangler→4.172.1 清 miniflare/sharp/undici 组。

## 6. Top 风险 5 条

1. **relay 生产常驻进程拖着一条高危传递树**：agent-sdk@0.3.241 落后 96 patch，其树贡献了 relay 全部 11 组通报（含 proxy-addr critical IP 欺骗、MCP SDK 高危×4）；relay 是本产品生产服务面，WS/HTTP 伺服代码就在这些包上跑。一次 SDK bump + 锁刷新可清绝大部分（多为范围内修复），是全仓性价比最高的一笔。
2. **cross-spawn critical（Windows 命令注入）三域同中**（relay/desktop/expo-app）：本仓在 Windows 上开发+构建，命中面真实；修复 7.1.1 在全部现有范围内，随各域锁刷新顺带清零。
3. **desktop electron 44.2.0 高危链 + electron-builder 树 6 组无前向修复**：electron major 内修复线 44.12.2（含证书缓解）必须吃；electron-builder 链连 latest 都在受影响区间，只能登记接受风险并盯上游——升级批次里要把「降级 25.1.0」这个 audit 建议显式否决掉，防止后人误采。
4. **17 个 `latest` 裸规格**（relay/cloud-bridge/cloudflare）：安装不可重现，fresh install 静默跳 major；叠加跨域工具链漂移（typescript 7 vs 6、wrangler 4.125 vs 4.128、tsx 三版本），排障时「同一工具不同域不同版本」已成现实摩擦。收敛规格+对齐版本是纯基建收益。
5. **better-sqlite3 11.10.0 落后 2 major 且有三处副本**（relay 锁 + desktop-tauri/src-tauri/resources 物理入库副本 + @types 9.6.0）：native 模块，Node 大版本演进时 ABI/预编译二进制覆盖是硬风险；升级时三处必须同批动，且 Tauri vendored 副本走的不是 npm 流程、容易漏。

## 7. 建议升级批次切分（供后续批次单取用；本单不执行）

| 批 | 范围 | 风险 | 验证面 |
|---|---|---|---|
| **A. relay 生产面安全刷新** | ws→8.23.1；agent-sdk→0.3.337；锁刷新（清 cross-spawn/proxy-addr/MCP/hono/zod/express 链） | 中：SDK 是团队模式引擎，行为面大 | relay 全测试套（test:bus/dispatch/leader/subagent…）+ 真机装机验证（L4 口径），出包带验收单 |
| **B. expo-app SDK 内补丁 + wrangler** | expo 系 →57.0.34（`expo install --fix`）；wrangler→4.172.1；锁刷新（清 node-forge/shell-quote/undici/sharp 组） | 低-中：patch 级为主 | expo export/web 部署 + Android CI 出包 + 手机装机验收 |
| **C. desktop 壳安全** | electron→44.12.2（major 内修复线）；electron-updater→6.8.11；electron-builder→26.18.0（缩面不归零，登记接受）；锁刷新清 cross-spawn/tar/undici | 中：NSIS 出包行为 | CI 出 Windows 包 + 装机验证（L4，不可标 completed 直至真机） |
| **D. 规格收敛 + 工具链对齐** | 17 个 `latest`→`^` 范围；tsx/wrangler/@types/node 跨域对齐；typescript 6 vs 7 维持「expo-app 跟 SDK 配对、其余域 7」的显式决策并注释 | 低 | 全域测试 + build-plugin + deploy-web 五面闸 |
| **E. major 大件（逐件独立设计先审）** | better-sqlite3 11→13（三处副本同批）；Expo SDK 57→58（17 包联动）；async-storage 2→3；webview 13→14；electron 44→45 | 高：native/SDK 联动 | 每件按铁律 4 走多路分析→设计审→拍板表，单独开批次单 |
| **C'. Cargo 面安全（安全审计② F2-4 新立项，见 PR #400 §2.2）** | 补丁级 8 包已执行（2026-12-09）：rustls 0.23.43→0.23.46（CVE-2026-123609/123610/123611/123613，更新通道 TLS 栈）、rustls-webpki→0.103.16、webpki-root-certs→1.0.10、serde_json→1.0.157、tokio→1.53.3、url→2.5.9、cookie→0.18.3、rustix→1.1.6（`cargo update -p … --precise`，OSV 复查全零）。**大动项另立单未执行**：zip 4.6.1→9.0（major，随 tauri-plugin-updater 升版，更新包解压面）；glib 0.18→0.20、memmap2 0.5→0.9（0.x 跨档=breaking，GTK 链传递，非攻击者直达面）；RUSTSEC unmaintained 组（chrono/proc-macro-error/unic-*/zbus_names/zvariant，维护性通报非漏洞，随 tauri 上游滚动） | 低：补丁级零 API 面；zip major 前置=minisign 签名链先验（分层缓解在位） | cargo check＋CI 出 Windows/mac 包＋真机更新链回归（L4 口径） |

顺序建议：A→B→C 可并行（互不冲突面），D 随任何一批顺手带或单独小批，E 按需单独立项。wear-app Gradle 冻结为有意设计，不入任何批次。

---
*口径与复核：installed 取自各域 lockfile（本 worktree HEAD 27d55749）；latest/audit 时点 2026-12-09 ~19:00 CST；audit 端点直连 npmjs 成功（npmmirror 不支持 bulk advisory，已注记）。原始数据（分域 JSON+audit JSON）存于 depaudit 工位 chat-scratch out/ 目录（本机，按敏感自查规则不入库）。*
