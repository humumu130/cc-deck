# DEV-209 反方路审查回执——攻翻 hygiene3（PR #294）

- 攻击对象：`agent/night-fixer-1/dev-206` @ `5ce492f9`，基线 `400e1f0e`（单提交 PR）
- 审查配置：反方视角单路（架构审视席 night-arch），逐路实证＋变异红锚实跑
- **结论：攻翻未遂——闸立得住。零 P0/P1；新发现 1×P3（锚盲区，附实证）；建议 PR #294 可合**
- 实验场：`git clone` 本仓至 `/tmp` 临时目录跑完即删（主仓工作树全程零改动；真 `~/.claude/settings.json`/`CLAUDE.md` mtime 停在 11-21/11-11，零接触）

## 一、四条件逐路攻击（全部未遂）

| 条件 | 攻击路 | 实证结果 |
|---|---|---|
| ④ 豁免键 | 伪造/继承/进程内残留 | `=== "1"` 严格相等（`test-data-guard.ts:107`）；全仓 src 零处 SET 该键（仅三处测试：`test-org.ts:29` 两行窄窗＝已备案 P3-4、`test-data-guard.ts:77`、x0 件4b 段内自管）。shell 导出继承＝家族既定声明门（P1-1 设计取舍），非本闸新增面 |
| ① test-\* runner | 判定面收窄/包装器改 argv | CI 与本地同形：`relay.yml:107` `npm run ${{ matrix.script }}` → `tsx tests/test-*.ts` 直跑，argv[1] 恒为测试文件；调用链无任何改写 argv[1] 的包装层。变异 M2 模拟判定失效 → ① 族锚全红（见下表） |
| ② productionDataPresent | 标记清单漏真生产形态 | 本机真生产家实核：`data/cc-deck.sqlite3`＋org 面 `dispatch-log.ndjson`/`boards`/`confirms.json`/`duty.json` 等多标记在场（marker 清单与实形吻合）。漏拦窗口＝「真 Claude Code 用户 × 无 cc-deck 生产数据机器」——已备案 P3-1（P1-1 拍板取舍），非新增 |
| ③ ~/.claude 边界 | symlink/realpath/前缀逃逸 | 写口与闸同 tick 同表达式：`p` 求值一次（`session-manager.ts:9299`）→ 闸（:9307）→ 写（:9310-9312），无二次解析点，TOCTOU 不存在；纯字符串比对两侧同源，symlink/大小写/NFD 分叉在进程内无构造面。邻居目录 `~/.claude2` 前缀不误判（`root + "/"` 拼接护栏） |

## 二、闸外旁路（无新增通道）

- **agent-teams 其他调用形态**：`str("mode")==="on"` 严格小写（:9279），其余一律落 `check`（纯读，:9281-9291）；本 case 无 off/env 分支。无绕行面。
- **HTTP 面**：`agent-teams` 在 `ORG_HTTP_ACTIONS` 白名单内（`ws-server.ts:1549`）——进程内测试打 HTTP 仍同进程同 argv → 闸照抛（单漏斗 orgAction）；**spawn 真 relay 子进程**（argv[1]=`src/index.ts` 恒非 test-\*）＝已备案 P2-1 病族。今日无活泄漏实证：全仓调用 `orgAction("agent-teams")` 的测试仅 x0 件4b 一处。
- **同文件其他写口**：session-manager.ts 全部 `homedir()` 落点核过——:297（`~` 展开函数非写口）、:363（文案串）、:716/:1587（transcript/tasks 均纯读）、:1869（turn-spool 落生产家＝prod 闸族辖域）、:9299（本闸）。用户家剩余写口 `ensureUserClaudeBroadcast`（`org.ts:1694`，写 `~/.claude/CLAUDE.md`，无四条件闸）＝已备案 P2-3（claudeConfigDir 解析单点候选），维持原判不重复立项。

## 三、变异红锚（实跑 8 轮，scratch clone）

| 变异 | 方向 | 结果 |
|---|---|---|
| 基线 | — | 72/0 绿（与 #294 回执吻合） |
| M1 删写口挂闸行 | 漏拦 | **红 68/4**（①/①-b/①-c/①-c-b 全翻，诊断具名「ok:true 静默写真用户家——修前红」） |
| M2 弱化①（runner 判定恒假） | 漏拦 | **红 68/4**（同上） |
| M3 弱化②（生产数据在场恒假） | 漏拦 | **红 68/4**（同上） |
| M4 弱化③（边界判定恒假） | 漏拦 | **红 68/4**（同上） |
| M5 弱化④（恒豁免） | 漏拦 | **红 68/4**（同上） |
| M6 删②检查（过度拦） | 误杀 | **红 70/2**（②/②-b 翻红，实得闸错原文回显） |
| M7 ④严格度漂移（`=== "1"` → `!== undefined`） | 漏拦 | **绿 72/0——锚盲区实证**（见 P3-新①） |
| 还原终态 | — | 72/0 绿 |

漏拦方向五路全锚死、误杀方向②路有锚、套件失败 exit=1（`test-x0-onboarding.ts:430`）CI 可拦。闸不是摆设。

## 四、消费链（静态核过，全链不失真）

闸错原文 → orgAction 顶层 catch（`session-manager.ts:10490-10492`，`e.message` 原样透传；闸在 settings.json 内层 try 之外，不落「写入失败」语义桶——PR 注释与实码一致）→ ws-server `/api/org`（`ws-server.ts:1583-1585`，`r.ok ? 200 : 422`＋JSON 原文）→ org CLI（`org.ts` 尾段：stdout 恒原样透传响应体、stderr 追加服务端 error 原文、ok:false → exit 2 / 非 JSON → exit 3）。orgAction 段由件4b 实跑锚定（断言 error 含 `[test-data-guard]`＋`agentTeamsSettings`）；HTTP/CLI 两腿为全动作共用的 DEV-178 通用管道，本次静态核对，未单测实跑。

## 五、新发现

| 级别 | 发现 | 处置建议 |
|---|---|---|
| **P3-新①** | **豁免键严格度是锚盲区**：M7 实证 `=== "1"` 放宽为 truthy/`!== undefined` 后 72/0 全绿——未来「顺手清理」把 `"0"` 当豁免即静默拆闸，两态锚无反应。且 `assertTestNotTouchingUserClaude` 在 `tests/test-data-guard.ts` **零单元覆盖**（:12 只 import prod 侧四函数；prod 变体的 ④ 单测 :77-80 也只锚 `"1"` 豁免、未锚 `"0"` 不豁免），四条件块在两函数间是复制粘贴，单侧漂移无网 | 候选 hygiene4：test-data-guard.ts 补 UserClaude 单元镜像（含 `CCR_TEST_PROD_DATA_OK="0"` 不豁免负例）；根治形态＝四条件提为共享谓词＋边界参数（`shouldGate(): boolean` × `inside(dir)` 注入），消双份拷贝分叉面。估 30-60min |
| 备忘 | ① 判定的残余盲区仅「部分套件迁 runner、x0 仍直跑」的分叉形态（x0 自身迁移会被 M2 同路锚红拦下）；打包通道 `desktop-tauri/.../relay.mjs:2304` 尚无新闸＝发版捆绑滞后，零安全增量（打包 relay 的 argv[1] 恒非 test-\*，闸本就不设防该形态） | 不立项，随发版自然收敛 |

已备案项复核（不重复立项）：P1-1 代理漏拦窗（P3-1）、Windows USERPROFILE 技法（P2-2）、spawn 族（P2-1，候选夹具级约束）、claudeConfigDir 单点（P2-3）、sandbox 落点无校验（P3-2）、test-org 两行豁免窗（P3-4）——逐项与 #294 回执描述吻合，维持原判。
