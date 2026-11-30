# 亮档 token 对比度审计表（W2-2 · DEV-89，2026-11-30）

> 审计范围：`web-console/css/tokens.css` 亮档（`html[data-theme="light"]`）全颜色 token ×
> 实际底面（卡片/侧栏/composer/看板/胶囊/输出物等 `base.css` 实际使用组合）。
> 分档目标（任务书 W2-2）：**正文 ≥4.5:1、辅助 ≥3:1**；线档（装饰性描边/分隔）按
> WCAG 1.4.11 装饰豁免记录实测值与理由，不计达标。
> 机算引擎：`relay/scripts/audit-light-contrast.mjs`（半透明底先合成不透明实色再算 WCAG）。
> 回归闸：`test:lightcal`（116 对全达标 + 全 token 覆盖闸 + 标定值防回退锚），CI matrix 在册。
> 附表 A 为脚本当前态全量输出（116 对），改前实测值只在本台账（§一）留痕。

## §一 标定台账（改前实测 → 改后实测）

浅色弱家族一次收口（P1-4 / P3-1 浅色半项 / s0-general 三处同根）。每项：token、底面、
改前实测、改后实测、修法（值与手段）。

| # | token | 底面 | 改前 | 改后 | 修法 |
|---|---|---|---|---|---|
| 1 | `--st-blocked`（亮档缺失，回落 :root #E5895B） | surface2 | 2.61 ❌ | **4.39 ✅** | tokens.css 亮档补覆写 `#C05B33`（与 `--p-submitted`/expo waiting 同值，橙深档同族不新色，hue 相位不变）；surface1 3.75 / workspace-top 4.20 |
| 2 | `--st-working` 作**文字**（.tag.st-working 族） | surface2 | 1.83 ❌ | **5.52 ✅** | 两档制落地：base.css 亮档 scoped 重定义 `--st-working: var(--working)`（6 文字位选择器——chip/member-state/prio-p1/sub-toggle/act-glyph/is-live），灯位点不在此列恒 `#FFB020`（1019 用户拍板） |
| 3 | `--working` 文字安全档 | 白底 / wait-card tint | 4.39 / 3.73 ❌ | **5.52 / 4.69 ✅** | `#A56D00`→`#8F5F00` 压深一档（黄相物理天花板：不压深则正文线不可达）；tint 族字面量 wait-bg/wait-line/connection-warn-bg 随动同步 |
| 4 | `--brand`（.rail-btn.active 选中唯信号通道） | chrome #DEDEDE | 1.57 ❌ | **3.27 ✅** | `#D9A88F`→`#9A6F52`（保灰橙低饱和族压深度；白浮层 4.40；选中态从「比未选中 dim 4.08 更弱」翻正） |
| 5 | `--engine-glm` | identity-bg | 2.55 ❌ | **3.87 ✅** | `#5B9BFF`→`#3D77E8`（七引擎亮档唯一破线者，hue 217° 不变） |
| 6 | `--progress-fill` | surface1 | 1.81 ❌ | **3.37 ✅** | `#B2B2B2`→`#808080`（复用 card-sub 同值零新色） |
| 7 | `--selected-line`（active 选中环） | 选中底合成 / surface1 | 2.96 / 2.04 ❌ | **3.12 / 3.72 ✅** | `#07C160`→`#0B8B4F`（微信绿保相加深；原注「同 selected-bg 绿」已失真——#201 三轮 selected-bg 已改灰） |
| 8 | `--me-line`（己方气泡描边） | me-bg / bg1 | 2.12 ❌ | **3.73 / 4.42 ✅** | `#E08A63`→`#BC5735`（brand-hover 族深一档，橙相描边语义不变） |
| 9 | `--done-ink` on 绿实底钮 | #168D60 | 2.98 ❌（深墨字物理不可达——黑字上限 4.92） | **5.77 ✅** | base.css 亮档覆写钮底 `color-mix(in srgb, var(--done) 82%, black)`（静态 #12744F + @supports 孪生，B1② 军规）+ 亮档 `--done-ink` 转白；暗档不动（8.1 余量足） |
| 10 | `--on-brand` on 主钮渐变浅端 | brand-hover #C96442 | 3.90 ❌ | **4.81 ✅** | base.css 亮档覆写渐变浅端 `color-mix(in srgb, var(--brand-hover) 65%, var(--brand-strong))`（静态 #B75534 + @supports 孪生）；深端 #96391A 7.25 本达标 |
| 11 | `--ctx-track`（fill vs 轨道=水位读数主通道） | 三档 fill | 2.75–2.99 ❌ | **3.19–4.4 ✅** | `#C6D3DF`→`#D8E2EB` 提亮拉差（对白卡 1.31 保持轨道弱存在感，与暗档同语言） |
| 12 | `--ctx-attention-fill` | （字面量漂移面） | #A56D00 字面量 | **var(--working) ✅** | 字面量→token 引用归一（UIB2「同一黄不许二值」彻底落地——working 再调时填充恒随动） |
| 13 | `.proc-head:hover`/`.turn-head:hover` 墨 | tag-bg 合成底 | dim 4.10 ❌ | **text 8.6 ✅** | hover 墨 `--dim`→`--text`（dim 4.10 破 4.5 且 hover 比基态 faint 仅深半档=悬停感弱，双修） |
| 14 | `.v8-setcard > h5` 区块标题 | 设置卡 | 观感件（§7.1 s0-general） | caption 化 ✅ | E 档 12px/600→C 档 11px/650/字距 .5px——与行标签（A-item 13px）拉开 2px 台阶+字距，层级靠「台阶+字距」不靠加深（dim 白底 5.49 已达标，色不变）；截图对照见回执附件 |

改前基线数字出处：本批改前实测（audit 引擎对 cc0644b6 的 tokens.css 跑数），台账收口时点
2026-11-30；改后全部由附表 A 当前态承载（`test:lightcal` 持续守卫，回退即红）。

## §二 分档口径与豁免档理由

- **正文（≥4.5）**：读内容的文字 + 实底钮墨字/徽章字（on-color text 按钮正文计）。
  dim 按其 tokens.css 既有注释法一并走正文线（次级说明但成段可读）。
- **辅助（≥3）**：次级弱文字（faint/card-sub）、状态词胶囊、图标、状态可感非文本 UI
  （进度条填充/水位 fill/选中环/选中图标——WCAG 1.4.11）。
- **线·豁免（记录不计达标）**：装饰性描边/分隔/轨道/软环——WCAG 1.4.11 对「纯装饰」
  明文豁免；承载状态识别的线不入本档（selected-line 按 aux 审并已修）。理由逐对写在
  附表 A 用点列（窗控 mockup 点、输入框强描边、toast 描边、水位轨道、焦点软环等 9 对）。
  压 3:1 会破坏微信式浅色弱分隔语言（用户多轮拍板的观感基调），如实记录不静默放行。
- **灯黄特例**：`--st-working` #FFB020 灯相值（1019 用户拍板）白底 1.83——灯位非文本 +
  glow 光环补偿，入线档记录；浅底文字位已按两档制法定走 `--working`（辅助档达标 5.52）。

## §三 方法与机器锚

- 引擎：`relay/scripts/audit-light-contrast.mjs`——解析 tokens.css 两主题块（var 链解析、
  亮缺回落 :root），半透明底按 `rgba over 宿主面` 合成不透明实色后计 WCAG 对比度；
  `--check` 守卫模式供测试消费；配对表每对带 base.css 用点证据。
- 覆盖闸：亮档每个颜色 token 必须出现在配对表任一侧或具名豁免清单（`coverageGaps()`），
  新 token 不入表即红——防审计范围静默缩水。
- 回归闸：`test:lightcal`（本表全达标 + 覆盖 + 标定值防回退锚 + base.css 覆写族在位）。
- 衍生色 lint：`test:colorlint` + `relay/scripts/lint-derived-colors.mjs`（46 条存量基线，
  基线外新增语义族同相硬编码即红；负例红面自测在测试内）。
- 跨端锚：`test:coloranchor`（expo theme.ts ↔ web tokens 五态同相 hue ≤10°，暗亮两档）。

## 附表 A：当前态全量配对表（脚本生成，116 对 / 0 破线）

| token | 底面 | 档 | 实测 | 达标线 | 态 | 用点 |
|---|---|---|---|---|---|---|
| `--text-strong` | `--surface2` | 正文 | 17.58 | 4.5 | ✅ | 卡片/弹层/设置卡正文（.queue-card strong/.create-pop h3） |
| `--text-strong` | `--surface1` | 正文 | 15.02 | 4.5 | ✅ | 列表面板宿主（.source-option strong） |
| `--text-strong` | `--bg1` | 正文 | 16.84 | 4.5 | ✅ | 消息面板/工作区（.workspace-pane 标题族） |
| `--text-strong` | `--bubble-me-bg` | 正文 | 14.2 | 4.5 | ✅ | 己方气泡正文（.bubble.me） |
| `--text-strong` | `--hover` | 正文 | 13.83 | 4.5 | ✅ | hover 行内主文字（.source-reconnect:hover） |
| `--text` | `--surface2` | 正文 | 12.63 | 4.5 | ✅ | 白卡正文（.session-list-tools input/.demo-empty-state button） |
| `--text` | `--surface1` | 正文 | 10.79 | 4.5 | ✅ | 列表/表单底正文（.source-trigger/.create-field） |
| `--text` | `--bg1` | 正文 | 12.1 | 4.5 | ✅ | 消息面板正文（body 底 radial glow over bg0 同档） |
| `--text` | `--bg0` | 正文 | 10.79 | 4.5 | ✅ | 全局底正文（body） |
| `--text` | `--composer-bg` | 正文 | 10.12 | 4.5 | ✅ | 输入框文字（.composer-input 宿主 #E6E6E6） |
| `--text` | `--tag-bg over --surface1` | 正文 | 9.44 | 4.5 | ✅ | 胶囊正文（.head-capsule 模型胶囊） |
| `--text` | `--tag-bg over --bg1` | 正文 | 10.46 | 4.5 | ✅ | 消息域胶囊 hover 墨（.proc-head:hover/.turn-head:hover——W2-2 由 dim 上调） |
| `--text` | `--toast-bg-bottom` | 正文 | 11.53 | 4.5 | ✅ | toast 正文（渐变底取深端） |
| `--dim` | `--surface2` | 正文 | 5.49 | 4.5 | ✅ | 白卡次级文字（.update-dialog .upd-notes/.kv-copy-btn）——dim 按既有注释法走正文线 4.5 |
| `--dim` | `--surface1` | 正文 | 4.69 | 4.5 | ✅ | 列表次级（.pair-link-row input/.create-browse） |
| `--dim` | `--bg1` | 正文 | 5.26 | 4.5 | ✅ | 面板次级（.sub-toggle/.notify-x） |
| `--dim` | `--artifact-muted-bg` | 正文 | 4.91 | 4.5 | ✅ | 输出物批次态文字（.artifact-batch-state） |
| `--dim` | `--artifact-group-bg` | 正文 | 5.24 | 4.5 | ✅ | 输出物组次级文字（.art-group 头/计数） |
| `--text` | `--lane-bg` | 正文 | 11.29 | 4.5 | ✅ | 看板列宿主正文（.lane 非团队板宿主——移动/旧板） |
| `--text` | `--source-switcher-bg` | 正文 | 10.12 | 4.5 | ✅ | 源切换器宿主（.source-switcher 包 .source-trigger） |
| `--working` | `--wait-bg over --bg1` | 正文 | 4.64 | 4.5 | ✅ | 等待卡标题黄（.wait-card strong——浅底文字安全档） |
| `--working` | `--allowed-bg over --bg1` | 正文 | 4.73 | 4.5 | ✅ | 已允许卡标题黄（.wait-card.allowed strong） |
| `--tag-ink` | `--tag-bg over --surface1` | 正文 | 7.64 | 4.5 | ✅ | tag 胶囊文字（.pc2-badge/.rail-btn .badge[data-team-badge]） |
| `--tag-ink` | `--tag-bg over --surface2` | 正文 | 8.77 | 4.5 | ✅ | 白卡上 tag 胶囊（检查器/弹层 chip） |
| `--identity-ink` | `--identity-bg` | 正文 | 7.01 | 4.5 | ✅ | 引擎徽章文字（.engine-badge/.source-badge） |
| `--source-company-ink` | `--source-company-bg over --surface1` | 正文 | 5.5 | 4.5 | ✅ | 公司源徽章（.source-badge.source-company） |
| `--source-home-ink` | `--source-home-bg over --surface1` | 正文 | 5.21 | 4.5 | ✅ | 个人源徽章（.source-badge.source-home） |
| `--avatar-worker-text` | `--avatar-worker-bg` | 正文 | 5.62 | 4.5 | ✅ | worker 头像字（.avatar.worker） |
| `--avatar-architect-text` | `--avatar-architect-bg` | 正文 | 5.7 | 4.5 | ✅ | architect 头像字（.avatar.architect） |
| `--avatar-qa-text` | `--avatar-qa-bg` | 正文 | 4.88 | 4.5 | ✅ | qa 头像字（.avatar.qa/.ava-qatag） |
| `--on-brand` | `--brand-strong` | 正文 | 7.25 | 4.5 | ✅ | 实心主钮文字（.primary-btn 渐变深端/.wait-actions button.allow 基态） |
| `--on-brand` | `#B75534` | 正文 | 4.81 | 4.5 | ✅ | 主钮渐变浅端（亮档覆写值=color-mix(brand-hover 65%, brand-strong)，静态 #B75534——W2-2 标定） |
| `--action-ink` | `--action-bg over --surface2` | 正文 | 12.07 | 4.5 | ✅ | 橙胶囊反差字（.tag.action/.pc2-badge.is-action 底取白卡合成） |
| `--done-ink` | `#12744F` | 正文 | 5.77 | 4.5 | ✅ | 绿实底钮白墨（亮档覆写=color-mix(done 82%, black) 静态 #12744F，配 --done-ink 亮档白——W2-2 标定） |
| `--badge-ink` | `--error` | 正文 | 4.56 | 4.5 | ✅ | 通知铃徽章字（.rail-btn .badge/.notify-count） |
| `--pm-ink` | `--brand-soft` | 正文 | 12.47 | 4.5 | ✅ | PM 气泡墨（.pm-label 橙软底） |
| `--card-sub` | `--bg1` | 辅助 | 3.78 | 3 | ✅ | 卡片摘要（微信摘要灰档，既有注释法定 4.0 档） |
| `--card-sub` | `--surface2` | 辅助 | 3.95 | 3 | ✅ | 白卡摘要（成员摘要行） |
| `--faint` | `--surface2` | 辅助 | 4.54 | 3 | ✅ | 白卡弱文字（.composer-sendbtn:disabled/.slash-foot） |
| `--faint` | `--surface1` | 辅助 | 3.88 | 3 | ✅ | 列表弱文字（.team-empty-row） |
| `--faint` | `--bg1` | 辅助 | 4.35 | 3 | ✅ | 面板弱文字（#d-team .member-mdl） |
| `--faint` | `--tag-bg over --surface1` | 辅助 | 3.4 | 3 | ✅ | 胶囊弱字（.conv-mini） |
| `--working` | `--surface2` | 辅助 | 5.52 | 3 | ✅ | 浅底黄文字安全档（.tag.st-working 亮档 scoped 覆写后实值——两档制军规） |
| `--working` | `--surface1` | 辅助 | 4.71 | 3 | ✅ | 浅底黄文字安全档（列表宿主/pc2-count） |
| `--working` | `--bg1` | 辅助 | 5.29 | 3 | ✅ | diff 头黄字（.diff .h 消息面板宿主） |
| `#b45309` | `rgba(180,83,9,.14) over --surface2` | 辅助 | 4.15 | 3 | ✅ | is-run 运行徽章亮档覆写实值（DEV-40 T4 审查B 定值——机算复核） |
| `--st-blocked` | `--surface2` | 辅助 | 4.39 | 3 | ✅ | 待处理胶囊词（.tag.st-waiting/.cc-badge.is-warn）——W2-2 补亮档 #C05B33 |
| `--st-blocked` | `--surface1` | 辅助 | 3.75 | 3 | ✅ | 待处理胶囊词（列表宿主） |
| `--st-blocked` | `--workspace-top` | 辅助 | 4.2 | 3 | ✅ | 用量 warn 档字（.head-quota-meter.warn） |
| `--st-blocked` | `--bg1` | 辅助 | 4.2 | 3 | ✅ | live-hot 橙字（#d-project .live .live-hot） |
| `--st-error` | `--surface2` | 辅助 | 4.56 | 3 | ✅ | 错误胶囊词（.tag.st-error） |
| `--st-error` | `--surface1` | 辅助 | 3.89 | 3 | ✅ | 错误胶囊词（列表宿主） |
| `--st-idle` | `--surface2` | 辅助 | 4.19 | 3 | ✅ | 完成胶囊词（.tag.st-done=绿随主题） |
| `--st-closed` | `--surface2` | 辅助 | 4.54 | 3 | ✅ | 关闭/退役灰（.act-st） |
| `--done` | `--surface2` | 辅助 | 4.19 | 3 | ✅ | 在线/通过绿字（.source-conn.conn-on/.cap-check） |
| `--done` | `--surface1` | 辅助 | 3.58 | 3 | ✅ | 在线绿字（列表宿主） |
| `--done` | `--done-bg over --surface2` | 辅助 | 3.64 | 3 | ✅ | 绿胶囊词（.tag.done/.conv-mini.on） |
| `--error` | `--surface2` | 辅助 | 4.56 | 3 | ✅ | 错误红字（.create-err-note/.fzone .wtab .x:hover） |
| `--error` | `--danger-bg over --surface2` | 辅助 | 4 | 3 | ✅ | 红胶囊词（.tag.danger） |
| `--error` | `--connection-error-bg over --surface2` | 辅助 | 4 | 3 | ✅ | 断连 chip（.connection-chip.status-disconnected） |
| `--error` | `--notice-icon-bg over --surface2` | 辅助 | 4 | 3 | ✅ | 警示图标（.notice .notice-icon） |
| `--info` | `--surface2` | 辅助 | 4.61 | 3 | ✅ | 信息蓝字（.demo-empty-state button/.artifact-source-link） |
| `--info` | `--info-bg over --surface2` | 辅助 | 4.01 | 3 | ✅ | 蓝胶囊词（.tag.info/.cc-badge.is-accent） |
| `--info` | `--readonly-bg over --surface2` | 辅助 | 4.17 | 3 | ✅ | 只读横幅（.readonly-banner） |
| `--info` | `--surface1` | 辅助 | 3.94 | 3 | ✅ | 设置行图标（.v8-swico） |
| `--brand` | `--chrome` | 辅助 | 3.27 | 3 | ✅ | 侧栏选中钮图标（.rail-btn.active 选中唯信号通道——非文本 3:1 线；W2-2 标定 #9A6F52） |
| `--brand` | `--surface-popover` | 辅助 | 4.4 | 3 | ✅ | 白浮层勾选/加号（.opt-check/.source-add） |
| `--brand-hover` | `--surface2` | 辅助 | 3.9 | 3 | ✅ | 白卡品牌字（#d-team .team-ava） |
| `--brand-strong` | `--brand-soft` | 辅助 | 6.07 | 3 | ✅ | 橙胶囊词（.tag.action/.pc2-badge.is-action） |
| `--brand-strong` | `--surface2` | 辅助 | 7.25 | 3 | ✅ | 关于页链接/版本字（.about-link） |
| `--ctx-safe` | `--surface2` | 辅助 | 4.19 | 3 | ✅ | 水位安全档字（.context-meter-grade） |
| `--ctx-attention` | `--surface2` | 辅助 | 5.52 | 3 | ✅ | 水位注意档字（.context-meter.attention） |
| `--ctx-critical` | `--surface2` | 辅助 | 4.56 | 3 | ✅ | 水位紧张档字（.context-meter.critical） |
| `--p-backlog` | `--surface2` | 辅助 | 3.68 | 3 | ✅ | 看板未开始态字/点（lane 计数/卡面态） |
| `--p-planned` | `--surface2` | 辅助 | 3.68 | 3 | ✅ | 看板规划中态字/点（与 backlog 同值——同族不新色） |
| `--dim` | `--rail` | 辅助 | 4.08 | 3 | ✅ | 侧栏未选中钮图标（.rail-btn 基态——选中态见 --brand 对） |
| `--dim` | `--lane-bg` | 辅助 | 4.91 | 3 | ✅ | 看板列头计数/弱字（.lane-head 副词） |
| `--working` | `--connection-warn-bg over --surface1` | 辅助 | 4.09 | 3 | ✅ | 重连中 chip 黄字（.connection-chip.status-reconnecting） |
| `--ctx-safe-fill` | `--ctx-track` | 辅助 | 3.19 | 3 | ✅ | 水位条安全填充（状态可感非文本） |
| `--ctx-attention-fill` | `--ctx-track` | 辅助 | 4.2 | 3 | ✅ | 水位条注意填充 |
| `--ctx-critical-fill` | `--ctx-track` | 辅助 | 3.47 | 3 | ✅ | 水位条紧张填充 |
| `--p-claimed` | `--surface2` | 辅助 | 5.52 | 3 | ✅ | 看板进行中态字/点 |
| `--p-submitted` | `--surface2` | 辅助 | 4.39 | 3 | ✅ | 看板待审查态字/点 |
| `--p-ready` | `--surface2` | 辅助 | 3.6 | 3 | ✅ | 看板待收单态字/点 |
| `--p-done` | `--surface2` | 辅助 | 4.19 | 3 | ✅ | 看板完成态字/点 |
| `--source` | `--surface1` | 辅助 | 3.43 | 3 | ✅ | 源图标灰蓝（.source-conn 族图标） |
| `--source-company` | `--source-company-bg over --surface1` | 辅助 | 4.18 | 3 | ✅ | 公司源组标（.source-group-bar .company） |
| `--source-home` | `--source-home-bg over --surface1` | 辅助 | 3.91 | 3 | ✅ | 个人源组标（.source-group-bar .home） |
| `--engine-claude` | `--identity-bg` | 辅助 | 4.51 | 3 | ✅ | 引擎标识色（徽章/图标——identity 宿主） |
| `--engine-glm` | `--identity-bg` | 辅助 | 3.87 | 3 | ✅ | 同上（W2-2 标定 #3D77E8） |
| `--engine-codex` | `--identity-bg` | 辅助 | 4.37 | 3 | ✅ | 同上 |
| `--engine-trae` | `--identity-bg` | 辅助 | 3.83 | 3 | ✅ | 同上 |
| `--engine-qwen` | `--identity-bg` | 辅助 | 5.13 | 3 | ✅ | 同上 |
| `--engine-codebuddy` | `--identity-bg` | 辅助 | 4.31 | 3 | ✅ | 同上 |
| `--engine-zcode` | `--identity-bg` | 辅助 | 4.58 | 3 | ✅ | 同上 |
| `--art-doc` | `--surface2` | 辅助 | 5.07 | 3 | ✅ | 输出物图标（.art-ico.k-doc——非文本 UI） |
| `--art-sheet` | `--surface2` | 辅助 | 4.39 | 3 | ✅ | 输出物图标（.art-ico.k-sheet） |
| `--art-code` | `--surface2` | 辅助 | 4.61 | 3 | ✅ | 输出物图标（.art-ico.k-code） |
| `--art-image` | `--surface2` | 辅助 | 4.19 | 3 | ✅ | 输出物图标（.art-ico.k-image） |
| `--art-pkg` | `--surface2` | 辅助 | 5.06 | 3 | ✅ | 输出物图标（.art-ico.k-pkg） |
| `--art-accept` | `--surface2` | 辅助 | 3.92 | 3 | ✅ | 输出物图标（.art-ico.k-accept） |
| `--error` | `--artifact-failed-bg` | 辅助 | 3.96 | 3 | ✅ | 输出物失败态字（.artifact-batch-state.partial） |
| `--done` | `--artifact-complete-bg` | 辅助 | 3.74 | 3 | ✅ | 输出物完成态字（.artifact-batch-state.complete） |
| `--progress-fill` | `--surface1` | 辅助 | 3.37 | 3 | ✅ | 进度条填充（状态可感非文本 3:1——W2-2 标定 #808080） |
| `--selected-line` | `rgba(0,0,0,.08) over --surface1` | 辅助 | 3.12 | 3 | ✅ | active 选项选中环（.source-option.active inset ring——选中态识别通道；W2-2 标定 #0B8B4F） |
| `--me-line` | `--me-bg` | 辅助 | 3.73 | 3 | ✅ | 己方气泡描边（对气泡底——W2-2 标定 #BC5735） |
| `--me-line` | `--bg1` | 辅助 | 4.42 | 3 | ✅ | 己方气泡描边（对消息面板底——描边视觉主对照面） |
| `--border-strong` | `--surface2` | 线·豁免 | 1.47 | — | ✅ | 输入框强描边（装饰：控件另有占位文案+布局识别；压 3:1 将破坏微信式浅色弱分隔语言） |
| `--frame-line` | `--bg0` | 线·豁免 | 1.46 | — | ✅ | 手机框 mockup 框线（纯装饰演示件） |
| `--toast-line` | `--toast-bg-top` | 线·豁免 | 1.52 | — | ✅ | toast 描边（装饰：卡片由投影+底色成形） |
| `--st-working` | `--surface2` | 线·豁免 | 1.83 | — | ✅ | 工作灯灯相值（1019 用户拍板 #FFB020 白底 1.83——灯位非文本，glow 光环 rgba(255,176,32,.3) 提供边界补偿；浅底文字位已法定走 --working 覆写，见 aux 档） |
| `--ctx-track` | `--surface2` | 线·豁免 | 1.31 | — | ✅ | 水位计轨道（装饰：读数由 fill+数字承载） |
| `--tag-border` | `--tag-bg over --surface1` | 线·豁免 | 1.29 | — | ✅ | 胶囊描边（装饰：内容由墨字承载） |
| `--card-border` | `--surface2` | 线·豁免 | 1.32 | — | ✅ | 卡描边（装饰：卡由底色差+投影成形） |
| `--window-dot` | `--chrome` | 线·豁免 | 1.56 | — | ✅ | 窗控三点 mockup（纯装饰） |
| `--focus-ring` | `--surface1` | 线·豁免 | 1.16 | — | ✅ | 焦点软环（装饰透明环：焦点态另由 brand-hover 描边变化承载——.create-field:focus 双通道） |

## 附 B：亮档真链路截图对照（12 面）

采集口径：playwright + Chrome headless 亮档真壳，生产 relay 只读连态注入（SNAPSHOT 喂帧总线，
零命令上行）；before = base `cc0644b6`、after = 本批 `1e5e6c78`，同 harness 同视口（1440×900，
截图已缩至 1100 宽）。落盘本目录 `light-contrast-audit-shots/`（PR #191 files 页可直接对照）：

| 面 | 改前 | 改后 | 看点 |
|---|---|---|---|
| 侧栏 rail（选中态） | before-04-rail.png | after-04-rail.png | 「会话」选中钮 1.57→3.27：改前近不可见 → 改后清晰 |
| 设置→通用 s0-general | before-08-s0-general.png | after-08-s0-general.png | 区块标题 caption 化，层级台阶分明 |
| 会话卡 | before-02-session-card.png | after-02-session-card.png | 标题/摘要/状态行无回归 |
| 看板 | before-05-board.png | after-05-board.png | 五态列头/p-* 色轴无回归 |
| composer | before-03-composer.png | after-03-composer.png | 输入框底/文字无回归（未改动面） |
| 全屏会话 | before-01-session-full.png | after-01-session-full.png | 整体观感无回归 |
