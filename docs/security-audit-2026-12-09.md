# 安全审计报告（2026-12-09，四面：密钥历史／依赖 CVE／CI workflow／miniproxy）

> Jarvis 派活·火力全开轮。先例：Jarvis 同日在 cc-widget 揪出硬编码 SSH 口令——本单给 cc-deck 同款待遇。
> 口径：只读取证，零改动运行面；唯一代码改动 = CI 权限收紧（PR #396）。审计基线 HEAD `9b4e55a1`（dev tip，含当日并入的批次 D）。
> 密钥纪律：疑似活密钥一律掩码（前 4 后 2）上报待主人轮换，不进本报告全文。**本单结论：未发现任何活密钥，无 P0。**

## 0. 结论速览

| 面 | 结论 | 分级 |
|---|---|---|
| ① 全仓密钥（现树＋全历史 2,843 commits／10,859 blobs） | **零活密钥**。全部命中为 SDK 自带检测代码与测试假值 | PASS |
| ② 依赖 CVE 全链（npm 六域＋**Cargo 576 crates 新覆盖**） | relay 生产树 2 crit＋electron 高危链＋**Rust 更新通道 TLS 栈 4 CVE**（基线未覆盖面） | P1×3 / P2×1 |
| ③ CI workflow（3 个 yml） | relay.yml 缺 permissions 块（fork PR 跑不可信代码）——**已修 PR #396**；第三方 action 未锁 SHA 等 2 项建议 | P2×1（已修）/P3×2 |
| ④ miniproxy 暴露面（本机 127.0.0.1:4784，CcWidget.exe） | 绑定面仅 loopback ✔、密钥 DPAPI 加密落盘 ✔、上游 https ✔、日志无密钥 ✔；**无鉴权**（本机任意进程可耗主人 LLM 额度） | P3×1 |

修复归属：CI 权限已出 PR #396；依赖升级按 docs/dependency-audit-2026-12-09.md 批次 A/B/C 执行（行为面大，不入本单）；miniproxy 归 Jarvis/主人（cc-widget 仓）。

---

## 1. 全仓密钥扫描（现树＋git 全历史）

**方法**：自写 Node 扫描器（gitleaks 不可用），`git cat-file --batch-all-objects` 单流过全部对象去重扫描（等效于全历史 diff 的内容并集）：10,859 blobs＝10,433 文本全模式扫＋346 二进制按路径名筛＋90 个 >3MB 大件（构建产物/打包 bundle）补 token 模式抽查；路径面另查全历史 `.env*/.pem/.key/id_rsa/*.p12/*.pfx/credentials*` 增删记录。模式集：私钥块、`ghp_/gho_/ghu_/ghs_/ghr_`、`github_pat_`、AKIA/ASIA、AIza、`sk-ant-`/`sk-`/`sk-proj-`、xox、npm_、telegram、JWT、sshpass、URL 内嵌凭据、DB 连接串凭据、`password|secret|token|api_key|…` 赋值、Authorization: Bearer/TOKEN。扫描器与命中明细存工位 chat-scratch（密钥可疑值不落仓）。

**结果：零活密钥、零疑似**。

| 命中类 | 数量 | 定性 |
|---|---|---|
| relay.mjs bundle（cc-plugins + desktop-tauri resources 两副本，历史多版）内 `access_token:`/`apiKey`/`authToken` | 483 | **误报**：Agent SDK 打包产物里的 OAuth 凭据*处理代码*（读 OS 凭据文件、探测字段的分支判断），非密钥本体 |
| bundle 内 `xoxb-[0-9]{10,13}-…` | 90 个大件各 1 处 | **误报**：SDK 自带密钥检测器的*检测正则字面量*（`{id:"slack-bot-token", …}`） |
| `relay/tests/test-doctor.ts:29` `Bearer sk-ant-api-987654321` | 2 | 测试假值（打码函数 maskSecrets 的自测夹具，`987654321` 序列一眼假），全文引证安全 |
| `relay/tests/test-doctor.ts:222` `const SECRET = "supersecrettokenvalue_0123456789abcdef"` | 2 | 同上，测试夹具 |
| `relay/tests/test-engine-auth.ts:208` `api_key: ""` | 5 | 空模板值（测 needs_auth 引导态） |

**辅助证据**：
- 全历史从未新增过任何 `.env*`/`.pem`/`.key`/`id_rsa*`/`*.p12`/`credentials*` 文件（`git log --all --diff-filter=A --name-only` 空）。
- `.gitignore:40` 已覆盖 `.env*`（白名单 `!.env.example`，仓内无该文件）。
- GitHub 侧凭据：TAURI 更新签名私钥只经 repo Secrets→env 进 CI（见 §3），从未入库。

**附带观察（P3，非密钥）**：历史里有 `build/070test5/` 下的 APK/DMG 安装包二进制（~55MB，最大单件 32.5MB）——仓库膨胀问题，非安全问题；后续可用 BFG/历史重写清理（需全员协调，收益有限，仅登记）。

---

## 2. 依赖 CVE 全链（承 docs/dependency-audit-2026-12-09.md 基线，CVE 级细查）

基线当日已并入批次 D（`989e4cb4`：17 个裸 `latest` 收敛＋工具链对齐）；D 后重跑 `npm audit --package-lock-only`（直连 npmjs）六域计数与基线**完全一致**（D 只动规格不动版本面）：relay 11（2c/5h/4m）、cloud-bridge 1（1h）、cloudflare 5（1h→5h dev 面）、desktop 17（1c/4h/12m）、desktop-tauri 0、expo-app 22（2c/12h/8m）。

### 2.1 CVE 编号补全（OSV 交叉，npm 关键链）

**relay 域（生产常驻进程，最高优先）**——全部经 `@anthropic-ai/claude-agent-sdk@0.3.241` 树传入：

| 包@版本 | 通报 | CVE | 修复 | 利用条件面 |
|---|---|---|---|---|
| **proxy-addr@2.0.7** | **critical** | CVE-2026-90711 | 2.0.8 | IPv4-mapped IPv6 解析可骗过信任子网判定→`req.ip` 伪造。前置：express 侧配置 trust proxy 且攻击者可控 X-Forwarded-For（MCP SDK streamable HTTP transport 若暴露于代理后才可触） |
| @modelcontextprotocol/sdk@1.30.0 | high×4 | CVE-2026-111767（实验性 tasks 会话隔离）、111768（HTTP 请求无大小上限）、111771（server bearer 认证串用）、104850 | 1.32.0 | 会话隔离类需多会话共用 transport；内存类需攻击者能打到 SDK 伺服的 HTTP/WS 面 |
| zod@4.4.3 | high | GHSA-mrhx-c7xc-m3w5 | 4.6.6 | 校验超大受限集合→内存耗尽；需把攻击者输入喂给 zod 校验路径 |
| body-parser@2.3.0 | high | CVE-2026-111181 | 2.4.0 | 尾部字节 DoS，需请求可达 |
| ws@8.21.3 | high | CVE-2026-140009 | 8.23.0 | 自动 pong 无上限→内存耗尽 DoS；**relay 直依赖且自身是 WS 服务面，命中面真实** |
| hono@4.13.3 | mod×3 组 | CVE-2026-84363/84364/84365、126355-57、126359、109955 | 4.13.16 | 静态路径绕过/parseBody 无界嵌套/查询解析 |
| qs@6.15.3 | mod | CVE-2026-82417/82562/110816 | 6.16.1 | 数组上限绕过/DoS |
| fast-uri@3.1.6 | high | CVE-2026-84292/84394/86472 + 4 条 | 3.1.9 | authority 注入/host 混淆——需把不可信 URI 传入解析 |
| ip-address@10.5.0 | mod×5 | CVE-2026-101910~101913、111997 | 10.7.4 | NAT64/link-local 误判→SSRF 类判址错误 |

**cross-spawn@7.0.6（critical，relay+desktop+expo-app 三域同中）**：CVE-2026-137197/137198/137199（`.bat/.cmd` 命令注入、反斜杠参数注入、第三变体），修复 7.1.1 在现有 `^7.0.5` 范围内。利用条件：Windows 上把含攻击者影响的参数传给 spawn 且命令解析到批处理文件——本仓主力开发/构建机即 Windows，命中场景真实。

**desktop 域**：electron@44.2.0（high×3：GHSA-fw47 HID/USB 权限错归因、GHSA-2p8c SameSite 窗口绕过、GHSA-x562 指针锁）→ **major 内修复线 44.12.2 必吃**；tar@7.5.22（符号链接逃逸×3，构建期解包面）；undici@7.29.x（CVE-2026-84947/84933/85024 等 8 条，@electron/get 链）；brace-expansion（CVE-2026-102276/277/278）；electron-builder 链 6 组 moderate 无前向修复（基线结论维持：登记接受＋盯上游，勿采「降级 25.1.0」建议）。

**expo-app 域**：cross-spawn（同上）；shell-quote@1.10.0（**critical** `quote()` 行终止符命令注入，修复 1.11.0 在范围内，@expo/cli 链）；@expo/cli 57.0.17（修复线 57.0.32+，SDK 57 内补丁余量未吃满）；node-forge@1.4.0（TLS/PKI 类 20+ 条，CVE 含 GHSA-4642/6wvx/525v，修复 ≥1.4.3）；wrangler 4.128 树（miniflare/sharp CVE-2026-114111/114112/undici 组，dev 面）。

### 2.2 Cargo/Rust 面（**新覆盖**——基线只清点了 576 crates 未扫 CVE）

OSV 全量 576 crates 批查：**21 包命中**。关键链（反向依赖自 Cargo.lock 逆推，全部落到 **tauri-plugin-updater / tauri / wry** 面上）：

| 包@版本 | 通报 | 修复 | 落点与利用条件 |
|---|---|---|---|
| **rustls@0.23.43** | CVE-2026-123609（**Debug impl 泄漏 TLS master secret/PSK**）、123610（Brotli 证书解压认证前可分配至 1GiB）、123611（未认证 ServerHello 污染密钥交换记录→后续连接降级经典 KX）、123613（TLS1.3 握手消息跨加密级接受） | 0.23.45/0.23.46 | ← tauri-plugin-updater/reqwest/hyper-rustls——**桌面端自动更新通道的 TLS 栈**。利用条件：对更新端点（cc.humumu.online）有网络中间人位；123609 需 Debug 打印会话值。`cargo update -p rustls` 补丁级即可 |
| rustls-webpki@0.103.15 ＋ webpki-root-certs@1.0.9 | CVE-2026-111943（信任了已除名 emSign 中级） | 0.103.16 / 1.0.10 | 同上证书校验面；`cargo update` 可达 |
| zip@4.6.1 | 8 条：CVE-2026-115905（双头不一致解析差分）、115906（AES 项 HMAC 绕过）、115909（符号链接目标无界）＋ SUID/SGID 保留、symlink 逃逸等 | 9.0.x（major） | ← 仅 tauri-plugin-updater（更新包解压面）。**有分层缓解**：tauri 更新器先验 minisign 签名（公钥烙在产物）才解压——前置＝签名绕过或端点失守 |
| serde_json@1.0.151 | RawValue 跳过校验、Value 解析栈溢出 | 1.0.157 | ← 本体+tauri 全家（IPC/配置解析面）；`cargo update` 补丁级 |
| tokio@1.53.1 | AsyncFd 违反 I/O 安全 | 1.53.3 | ← tauri/reqwest 运行时 |
| url@2.5.8 | 嵌套 blob: URL `Url::origin()` 栈溢出 | 2.5.9 | ← wry/tao/tauri |
| cookie@0.18.2 | CVE-2026-140014（fork 后私有 cookie nonce 重复） | 0.18.3 | ← tauri/wry webview 宿主 |
| glib@0.18.5 / memmap2@0.5.10 / rustix@1.1.4 | unsound 指针/xattr UB | 0.20（major）/0.9.11/1.1.6 | GTK 链传递；低（构建期/非攻击者直达面） |
| chrono / proc-macro-error / unic-* 五件 / zbus_names+zvariant 两件 | RUSTSEC unmaintained | — | 维护性通报非漏洞；tauri 上游树遗留，随 tauri 升级自然滚动 |

**修复建议（并入基线批次 C 或单开 C'）**：`cargo update -p rustls -p rustls-webpki -p webpki-root-certs -p serde_json -p tokio -p url -p cookie`（全部补丁/次版本内，无 API 面）吃掉主要 CVE；zip 走 tauri-plugin-updater 版本面（9.0 major 需插件升版）。验证面＝CI 出 Windows/mac 包＋真机更新链回归（L4 口径）。

### 2.3 分级汇总（依赖面）

- **P1** F2-1 relay 生产树（proxy-addr crit＋MCP SDK×4＋ws DoS，批次 A 一笔清大半）
- **P1** F2-2 cross-spawn crit 三域（随各域锁刷新顺带清零，7.1.1 在范围内）
- **P1** F2-3 desktop electron 44.2.0（44.12.2 major 内修复线）
- **P2** F2-4 Cargo 面 rustls/webpki/serde_json 等（**本轮新增**，`cargo update` 补丁级清主要项；zip 随 updater 插件）
- P3 F2-5 expo-app dev 面（wrangler/sharp/undici）与 electron-builder 无前向修复组（基线结论维持）

---

## 3. CI workflow 安全（.github/workflows/ 全量 3 件）

逐项核查：permissions 面／注入面（untrusted 输入进 `run:` 的 `${{ }}` 拼接）／secrets 暴露／`pull_request_target` 滥用／第三方 action pin。

**F3-1（P2，已修 PR #396）relay.yml 缺 `permissions:` 块**。relay.yml 是唯一在 `pull_request`（含 fork）上跑不可信代码的 workflow（矩阵键来自 PR 自带 ci.json、`npm ci` 跑 PR 锁文件 postinstall），无 permissions 块＝GITHUB_TOKEN 继承 repo 默认权限面；若 org 默认 permissive 则不可信上下文持写权限。修复：workflow 级 `permissions: contents: read`（两 job 全为读面，零行为变化）。android.yml/desktop.yml 已各自显式声明且仅 tag/dispatch（写者可控）触发，无同类暴露。

**F3-2（P3，建议）第三方 action 仅 tag/ref 钉，未锁 SHA**：`softprops/action-gh-release@v2`（android+desktop Release 挂件步）、`dtolnay/rust-toolchain@stable`（**移动 ref，连版本 tag 都不是**）、`Swatinem/rust-cache@v2`。desktop.yml 这两条线持有 `contents: write`＋TAURI 签名 Secrets env——上游 tag 被劫持＝在持密上下文执行任意代码。建议锁当前 commit SHA（`@stable` 钉 SHA 会冻结 Rust 版本，属行为变化，需单独决策：可接受定期手动抬 SHA 的维护成本，或改钉 major 版 tag＋branch protection）。`actions/*@v4` 为一方件，风险档低一档，可同批顺手锁。

**F3-3（P3，纵深建议）`${{ }}` 直拼 `run:` 三处**：① relay.yml matrix-guard 的 `${{ github.event.pull_request.base.ref }}`×2——值域＝本仓现存分支名（开分支需写权限），当前不可利用，建议改 env 间接（`env: {BASE: ${{ … }}}`）防未来分支名失控；② relay.yml `run: npm run ${{ matrix.script }}`——矩阵值来自 PR 可改的 ci.json，但 fork PR 只读 token 下属自伤面，建议 check-ci-layers.mjs 补键名字符集白名单（`^[a-z0-9:\-]+$`，现只校验字符串性）；③ desktop.yml `${{ inputs.nova }}`——boolean 类型输入值域受限，安全，env 化顺手。

**PASS 项**：
- `pull_request_target` 全仓零使用（无 base 分支工作流跑 fork 代码的经典滥用面）。
- secrets 暴露面干净：TAURI_SIGNING_PRIVATE_KEY(_PASSWORD) 仅经 `env:` 进 Build 步，脚本体零 echo/打印；android.yml 零 secrets（用默认 github.token 建 Release）。
- tag 触发面（android/desktop）的 `GITHUB_REF_NAME` 全部经 env 或 action input 使用；tag 推送需写权限，值受信。
- concurrency 块在位；timeout-minutes 全部显式（40-60min）。

---

## 4. miniproxy 暴露面（Jarvis 委托检查项；本机 127.0.0.1:4784）

对象：`CcWidget.exe`（`C:\Users\huang\cc-widget\`，.NET/Avalonia 桌面件，内嵌 `CcWidget.Services.MiniProxy`：AcceptLoop/HandleClient/ReadHeader/SendUpstream——本地 LLM API-key 注入代理，claude.exe 会话为客户端）。只读取证，未改任何配置、未碰 cc-widget 源码。

| 检查项 | 证据 | 结论 |
|---|---|---|
| **绑定面** | `netstat -ano`：`127.0.0.1:4784 LISTENING`（PID 25032），全部连接对为 loopback，无 0.0.0.0/[::] 监听；二进制 UTF-16 字符串堆：日志格式串 `listening on 127.0.0.1:{port}`/`FAILED to listen on {host}:{port}`——绑定主机硬编码 loopback；配置 `%LOCALAPPDATA%\cc-widget\app.json` 仅暴露 `ProxyPort: 4784`，**无 host 键可改**（三源一致） | **PASS：仅 loopback，不对外网/局域网暴露** |
| **鉴权** | 无凭证探测：裸 `GET /` → HTTP 200；无凭证绝对 URI 经代理转发 → HTTP 200（无 407/challenge）；二进制无 Proxy-Authorization/407 类处理路径 | **P3（F4-2）：无鉴权**——本机任意进程可白用它转发（消耗主人 LLM 额度/以主人身份出网）。单用户桌面威胁模型下为低危；建议 Jarvis 评估加可选 loopback 共享 token。**修复归 Jarvis/主人** |
| 密钥落盘 | `providers.json` 各 provider `ApiKeyEnc: "enc:v1:<DPAPI>"`（379 字符密文体；二进制含 `ProtectedData`/`Unprotect` 符号） | PASS：DPAPI 用户级加密 |
| 上游通道 | 六个 provider BaseUrl 全 `https://`（bigmodel.cn API 路径） | PASS：密钥出网走 TLS |
| 日志卫生 | `miniproxy.log` 3,709 行程序化扫描：Authorization/Bearer/api[-_]key/`enc:`/`sk-` 命中**全零**，记录形态＝`[时间] provider → model (耗时ms)` 元数据 | PASS：日志无密钥材料 |

**给 Jarvis 的移交结论**：cc-deck 侧无需动作；cc-widget 侧可选项＝loopback token（挡本机低权限进程盗用额度），与 Jarvis 已发现的 SSH 口令问题同仓处理。

---

## 5. 发现分级总表

| ID | 面 | 级别 | 摘要 | 状态 |
|---|---|---|---|---|
| — | ① | **P0 无** | 全历史零活密钥 | — |
| F2-1 | ② | P1 | relay agent-sdk 树 crit/high 11 组（proxy-addr CVE-2026-90711 等） | 批次 A 执行（基线已列） |
| F2-2 | ② | P1 | cross-spawn 7.0.6 crit（CVE-2026-137197/8/9）三域 | 随锁刷新清零 |
| F2-3 | ② | P1 | electron 44.2.0 high×3 | 44.12.2（批次 C） |
| F2-4 | ② | P2 | **Cargo 面 21 包**（rustls 4 CVE 在更新通道 TLS 栈上） | `cargo update` 补丁级＋zip 随插件（新立项 C'） |
| F3-1 | ③ | P2 | relay.yml 缺 permissions 块 | **已修 PR #396** |
| F3-2 | ③ | P3 | 第三方 action 未锁 SHA（@stable 为移动 ref） | 建议（含行为权衡） |
| F3-3 | ③ | P3 | `${{ }}` 直拼 run: 三处（值域受限，纵深项） | 建议 |
| F2-5 | ② | P3 | expo dev 面＋electron-builder 无前向修复组 | 登记接受（基线口径） |
| F1-1 | ① | P3 | 历史 build/ 大二进制（~55MB） | 登记可选清理 |
| F4-2 | ④ | P3 | miniproxy 无鉴权（loopback-only 缓解） | 归 Jarvis/主人 |

## 6. 工具与复现口径

- 密钥扫描：自写 `hist-scan.mjs`（`git cat-file --batch-all-objects` 单流＋rev-list 路径映射＋掩码输出构造）——命中明细 JSON 留存工位 chat-scratch out/ 目录（不入库）。
- npm：六域 `npm audit --package-lock-only --json`（registry.npmjs.org 直连）＋ OSV `v1/querybatch`/`v1/vulns` 交叉取 CVE 别名与修复线（curl 走代理——Node 原生 fetch 不认 proxy env，趟过）。
- Cargo：Cargo.lock 576 crates 全量 OSV 批查＋lockfile 逆推反向依赖定位落点（cargo tree 不可用时离线等价）。
- CI：三 workflow 逐条人工核查（permissions/注入/secrets/target/pin 五轴）。
- miniproxy：netstat/任务管理器/UTF-16 字符串堆/配置 JSON（密文体打印即掩码）/无凭证探测/日志程序化扫描。
- 时点：2026-12-09 晚；审计基线 `9b4e55a1`（=当日 dev tip）。

---
*审计人：secaudit worker（Jarvis 派活轮）。修复 PR #396；依赖升级批次归档 docs/dependency-audit-2026-12-09.md §7；miniproxy 结论移交 Jarvis。*
