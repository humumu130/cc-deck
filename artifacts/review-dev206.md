# DEV-206（hygiene3）审查回执——双路审查

- 审查对象：分支 `agent/night-fixer-1/dev-206` 基线 `400e1f0e`（主提交 c7304678 + 批内加固）
- 审查配置：常规修复批 2 路（正确性路 + 反方视角路），子代理独立读 diff/推演/实跑
- 结论：**无 P0/P1。正确性路无 P2（2×P3）；反方路 3×P2 + 4×P3（全为家族性/结构性欠账，本批范围外登记）**
- 批内已修：注释失准改口（正确性路 P3-1 前半）＋测试段临时家/环境键异常路径加固（正确性路 P3-2）

## 正确性路（结论：修法正确）

四条件语义与既有 `assertTestNotTouchingProd` 逐条同构（含求值顺序与路径归一化）；三形态零扰动推演过（CCR_ORG_DIR 显式→镜像、非 test runner→早退、CI 空壳家→静默）；fail-fast 链核过（闸在内层 try 外，orgAction 顶层 catch 原文透传，readFileSync/mkdirSync/writeFileSync 全在闸后）；红绿复跑实证 68/4→72/0 与 commit 声明吻合。

| 级别 | 发现 | 处置 |
|---|---|---|
| P3-1 | session-manager.ts 写口注释「ensureUserClaudeBroadcast 同口径」失准——实际隔离判定更窄（只认 CCR_ORG_DIR）；非 test 的 CCR_DATA_DIR-only 隔离 relay 执行 on 仍写真用户家（#292 病族既有缺口，非本批引入） | 批内改准注释并就地备案；缺口随 #292/hygiene4 处置 |
| P3-2 | 测试段内异常时 HOME/CCR_TEST_PROD_DATA_OK 与临时家泄漏（理论性：整段同步、assert 不抛） | 批内加固：两键补进 ENV_KEYS 尾部 finally 还原、临时家 push 进 dirs 兜底清理 |

## 反方路（攻击未遂于闸本体；欠账登记）

闸本体攻击全部未遂：抛闸态零写动作（p 仅字符串拼接，闸先于一切 IO）；HOME 操纵无 TOCTOU（闸与写口同 tick 同表达式求值）；symlink/realpath 不构成分叉（纯字符串比较）；豁免键全仓窄窗使用；check 模式早退不经闸；邻居目录（~/.claude2）无误判；本机（真生产 ~/.cc-deck 在场的最严苛形态）复跑 72/0。

| 级别 | 发现 | 处置 |
|---|---|---|
| P2-1 | spawn 真 relay 子进程族全程闸外（子进程 argv[1]=src/index.ts 恒非 test-*）——test-conn-stability 等套件的 CCR_DATA_DIR-only 子进程即病灶原形；今日无活泄漏（其他写口各有防线），但该族未来任何 agent-teams 调用闸零反应。「最后一个已知缺口」的「已知」限定在进程内直跑形态 | 登记新发现：spawn 族可在 test-lib 立夹具级约束（spawn 真 relay 必钉 CCR_ORG_DIR 或 HOME），候选 hygiene4+ |
| P2-2 | 件4b 的 HOME 覆写技法在 Windows 不成立（os.homedir() 读 USERPROFILE）→ Windows 开发机 test:x0 假红（零腐蚀）；家族技法先例 test-org.ts DEV-197 段同病；CI 全 ubuntu 零暴露 | 登记新发现：测试技法治理批统一处置（Windows homedir() 语义），本批不扩战线 |
| P2-3 | ~/.claude 用户家边界缺「解析单点闸」教义：ensureTodoToolsEnv（无闸，靠套件自觉钉 CLAUDE_CONFIG_DIR）、ensureUserClaudeBroadcast（env 形态跳过、无四条件闸）仍在闸外；agent-teams 写口硬编码 homedir() 与 CLAUDE_CONFIG_DIR 用户机器分叉（功能缺陷） | 登记新发现：候选后续卫生批（claudeConfigDir() 解析单点闸收敛）；CLAUDE_CONFIG_DIR 分叉为功能缺陷另立 |
| P3-1 | ② 沿用 productionDataPresent（~/.cc-deck 标记）的漏拦窗口：真 Claude Code 用户 × 无 cc-deck 生产数据的机器（外部贡献者）闸静默 | 备案不改码：家族 P1-1 已拍板的防误杀取舍（反向改法触发 CI 二跑误杀） |
| P3-2 | sandbox 分支无落点校验：CCR_ORG_DIR 指进 ~/.claude 内 → 落真家垃圾文件（文件名不同、Claude Code 不读） | 备案 |
| P3-4 | CCR_TEST_PROD_DATA_OK 是进程级总闸，test-org.ts 两行窄窗模式脆弱（插入早退即泄漏） | 备案提醒 |
