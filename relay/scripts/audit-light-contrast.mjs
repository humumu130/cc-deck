// W2-2（DEV-89）亮档 token 对比度审计引擎——tokens.css 亮档全 token × 实际底面的
// WCAG 对比度机算 + 分档达标判定。
//
// 用法：
//   node relay/scripts/audit-light-contrast.mjs            # 全表（markdown），末尾汇总不达标项
//   node relay/scripts/audit-light-contrast.mjs --check    # 守卫模式：任一不达标/覆盖缺失 exit 1（test:lightcal 消费）
//
// 配对表（PAIRS）= token × 底面 的实际使用对，底面取值全部来自 tokens.css 亮档
// 实值（含 rgba 半透明底在宿主面上的合成实色）；每对带 where 证据（base.css 用点）。
// 分档口径（任务书 + tokens.css 既有注释法）：
//   body 正文文字（读内容的，含实底钮墨字）≥4.5
//   aux  辅助文字/状态词/图标/状态可感非文本 UI ≥3（WCAG 1.4.3 大字与 1.4.11 非文本线）
//   line 装饰性描边/分隔线/框线——WCAG 1.4.11 对「装饰性」明文豁免：记录实测值与
//        豁免理由，不计达标（承载状态识别的线——如 selected-line——不入本档，按 aux 审）
// 半透明底合成：rgba(a) over base —— WCAG 无 alpha 概念，须先合成不透明实色再算。
// 审计表留锚：docs/design/light-contrast-audit.md（本脚本输出为底稿，含改前/改后两列）。

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const tokensCss = readFileSync(join(root, "web-console", "css", "tokens.css"), "utf-8");

// ---- tokens.css 解析：:root（暗）+ html[data-theme="light"]（亮）两块 → 变量表 ----
function parseBlock(css, startMarker) {
  const i = css.indexOf(startMarker);
  if (i < 0) throw new Error(`block not found: ${startMarker}`);
  const open = css.indexOf("{", i);
  let depth = 0, end = -1;
  for (let k = open; k < css.length; k++) {
    if (css[k] === "{") depth++;
    else if (css[k] === "}") { depth--; if (depth === 0) { end = k; break; } }
  }
  const body = css.slice(open + 1, end);
  const map = new Map();
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) map.set(m[1], m[2].trim());
  return map;
}
const dark = parseBlock(tokensCss, ":root");
const light = parseBlock(tokensCss, 'html[data-theme="light"]');

// 解析颜色：#hex / #hexA / rgba(r,g,b,a) / var(--x)（亮档缺失回落 :root——CSS 继承语义）
function parseColor(expr, scope) {
  const e = expr.trim();
  if (e.startsWith("var(")) {
    const name = e.slice(4, e.indexOf(")")).trim();
    const raw = scope.get(name) ?? dark.get(name);
    if (!raw) return null;
    return parseColor(raw, scope);
  }
  let m = e.match(/^#([0-9a-f]{6})$/i) || e.match(/^#([0-9a-f]{8})$/i);
  if (m) {
    const h = m[1];
    return {
      r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  m = e.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.%]+))?\s*\)$/);
  if (m) {
    let a = 1;
    if (m[4] != null) a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { r: +m[1], g: +m[2], b: +m[3], a };
  }
  return null;
}
// alpha 合成：fg(a) over bg → 不透明实色
function composite(fg, bg) {
  if (fg.a >= 1) return fg;
  const a = fg.a;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}
function lum(c) {
  const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}
export function contrast(fgExpr, bgExpr) {
  // 入参兼容三种记法：裸 token 名（--x）/ var(--x) / 直值（#hex、rgba）——统一归一到表达式
  const norm = (e) => (e.startsWith("--") ? `var(${e})` : e);
  const fg = parseColor(norm(fgExpr), light), bg = parseColor(norm(bgExpr), light);
  if (!fg || !bg) return null;
  const f = composite(fg, bg), b = bg; // bg 自身视为不透明宿主面（半透明底已在调用侧合成）
  const l1 = Math.max(lum(f), lum(b)), l2 = Math.min(lum(f), lum(b));
  return (l1 + 0.05) / (l2 + 0.05);
}

// ---- 配对表：fg token × 底面（token / rgba over token）× 分档 × 用点证据 ----
// 底面记法："#FFFFFF" 直值 | "--surface2" 亮档 token | "rgba(...)|--surface1" = 半透明 over 宿主
const PAIRS = [
  // ── 正文族（≥4.5）——读内容的文字 ──
  { fg: "--text-strong", bg: "--surface2", tier: "body", where: "卡片/弹层/设置卡正文（.queue-card strong/.create-pop h3）" },
  { fg: "--text-strong", bg: "--surface1", tier: "body", where: "列表面板宿主（.source-option strong）" },
  { fg: "--text-strong", bg: "--bg1", tier: "body", where: "消息面板/工作区（.workspace-pane 标题族）" },
  { fg: "--text-strong", bg: "--bubble-me-bg", tier: "body", where: "己方气泡正文（.bubble.me）" },
  { fg: "--text-strong", bg: "--hover", tier: "body", where: "hover 行内主文字（.source-reconnect:hover）" },
  { fg: "--text", bg: "--surface2", tier: "body", where: "白卡正文（.session-list-tools input/.demo-empty-state button）" },
  { fg: "--text", bg: "--surface1", tier: "body", where: "列表/表单底正文（.source-trigger/.create-field）" },
  { fg: "--text", bg: "--bg1", tier: "body", where: "消息面板正文（body 底 radial glow over bg0 同档）" },
  { fg: "--text", bg: "--bg0", tier: "body", where: "全局底正文（body）" },
  { fg: "--text", bg: "--composer-bg", tier: "body", where: "输入框文字（.composer-input 宿主 #E6E6E6）" },
  { fg: "--text", bg: "--tag-bg|--surface1", tier: "body", where: "胶囊正文（.head-capsule 模型胶囊）" },
  { fg: "--text", bg: "--tag-bg|--bg1", tier: "body", where: "消息域胶囊 hover 墨（.proc-head:hover/.turn-head:hover——W2-2 由 dim 上调）" },
  { fg: "--text", bg: "--toast-bg-bottom", tier: "body", where: "toast 正文（渐变底取深端）" },
  { fg: "--dim", bg: "--surface2", tier: "body", where: "白卡次级文字（.update-dialog .upd-notes/.kv-copy-btn）——dim 按既有注释法走正文线 4.5" },
  { fg: "--dim", bg: "--surface1", tier: "body", where: "列表次级（.pair-link-row input/.create-browse）" },
  { fg: "--dim", bg: "--bg1", tier: "body", where: "面板次级（.sub-toggle/.notify-x）" },
  { fg: "--dim", bg: "--artifact-muted-bg", tier: "body", where: "输出物批次态文字（.artifact-batch-state）" },
  { fg: "--dim", bg: "--artifact-group-bg", tier: "body", where: "输出物组次级文字（.art-group 头/计数）" },
  { fg: "--text", bg: "--lane-bg", tier: "body", where: "看板列宿主正文（.lane 非团队板宿主——移动/旧板）" },
  { fg: "--text", bg: "--source-switcher-bg", tier: "body", where: "源切换器宿主（.source-switcher 包 .source-trigger）" },
  { fg: "--working", bg: "--wait-bg|--bg1", tier: "body", where: "等待卡标题黄（.wait-card strong——浅底文字安全档）" },
  { fg: "--working", bg: "--allowed-bg|--bg1", tier: "body", where: "已允许卡标题黄（.wait-card.allowed strong）" },
  { fg: "--tag-ink", bg: "--tag-bg|--surface1", tier: "body", where: "tag 胶囊文字（.pc2-badge/.rail-btn .badge[data-team-badge]）" },
  { fg: "--tag-ink", bg: "--tag-bg|--surface2", tier: "body", where: "白卡上 tag 胶囊（检查器/弹层 chip）" },
  { fg: "--identity-ink", bg: "--identity-bg", tier: "body", where: "引擎徽章文字（.engine-badge/.source-badge）" },
  { fg: "--source-company-ink", bg: "--source-company-bg|--surface1", tier: "body", where: "公司源徽章（.source-badge.source-company）" },
  { fg: "--source-home-ink", bg: "--source-home-bg|--surface1", tier: "body", where: "个人源徽章（.source-badge.source-home）" },
  { fg: "--avatar-worker-text", bg: "--avatar-worker-bg", tier: "body", where: "worker 头像字（.avatar.worker）" },
  { fg: "--avatar-architect-text", bg: "--avatar-architect-bg", tier: "body", where: "architect 头像字（.avatar.architect）" },
  { fg: "--avatar-qa-text", bg: "--avatar-qa-bg", tier: "body", where: "qa 头像字（.avatar.qa/.ava-qatag）" },
  { fg: "--on-brand", bg: "--brand-strong", tier: "body", where: "实心主钮文字（.primary-btn 渐变深端/.wait-actions button.allow 基态）" },
  { fg: "--on-brand", bg: "#B75534", tier: "body", where: "主钮渐变浅端（亮档覆写值=color-mix(brand-hover 65%, brand-strong)，静态 #B75534——W2-2 标定）" },
  { fg: "--action-ink", bg: "--action-bg|--surface2", tier: "body", where: "橙胶囊反差字（.tag.action/.pc2-badge.is-action 底取白卡合成）" },
  { fg: "--done-ink", bg: "#12744F", tier: "body", where: "绿实底钮白墨（亮档覆写=color-mix(done 82%, black) 静态 #12744F，配 --done-ink 亮档白——W2-2 标定）" },
  { fg: "--badge-ink", bg: "--error", tier: "body", where: "通知铃徽章字（.rail-btn .badge/.notify-count）" },
  { fg: "--pm-ink", bg: "--brand-soft", tier: "body", where: "PM 气泡墨（.pm-label 橙软底）" },

  // ── 辅助族（≥3）——次级说明/状态词/图标/状态可感非文本 UI ──
  { fg: "--card-sub", bg: "--bg1", tier: "aux", where: "卡片摘要（微信摘要灰档，既有注释法定 4.0 档）" },
  { fg: "--card-sub", bg: "--surface2", tier: "aux", where: "白卡摘要（成员摘要行）" },
  { fg: "--faint", bg: "--surface2", tier: "aux", where: "白卡弱文字（.composer-sendbtn:disabled/.slash-foot）" },
  { fg: "--faint", bg: "--surface1", tier: "aux", where: "列表弱文字（.team-empty-row）" },
  { fg: "--faint", bg: "--bg1", tier: "aux", where: "面板弱文字（#d-team .member-mdl）" },
  { fg: "--faint", bg: "--tag-bg|--surface1", tier: "aux", where: "胶囊弱字（.conv-mini）" },
  { fg: "--working", bg: "--surface2", tier: "aux", where: "浅底黄文字安全档（.tag.st-working 亮档 scoped 覆写后实值——两档制军规）" },
  { fg: "--working", bg: "--surface1", tier: "aux", where: "浅底黄文字安全档（列表宿主/pc2-count）" },
  { fg: "--working", bg: "--bg1", tier: "aux", where: "diff 头黄字（.diff .h 消息面板宿主）" },
  { fg: "#b45309", bg: "rgba(180,83,9,.14)|--surface2", tier: "aux", where: "is-run 运行徽章亮档覆写实值（DEV-40 T4 审查B 定值——机算复核）" },
  { fg: "--st-blocked", bg: "--surface2", tier: "aux", where: "待处理胶囊词（.tag.st-waiting/.cc-badge.is-warn）——W2-2 补亮档 #C05B33" },
  { fg: "--st-blocked", bg: "--surface1", tier: "aux", where: "待处理胶囊词（列表宿主）" },
  { fg: "--st-blocked", bg: "--workspace-top", tier: "aux", where: "用量 warn 档字（.head-quota-meter.warn）" },
  { fg: "--st-blocked", bg: "--bg1", tier: "aux", where: "live-hot 橙字（#d-project .live .live-hot）" },
  { fg: "--st-error", bg: "--surface2", tier: "aux", where: "错误胶囊词（.tag.st-error）" },
  { fg: "--st-error", bg: "--surface1", tier: "aux", where: "错误胶囊词（列表宿主）" },
  { fg: "--st-idle", bg: "--surface2", tier: "aux", where: "完成胶囊词（.tag.st-done=绿随主题）" },
  { fg: "--st-closed", bg: "--surface2", tier: "aux", where: "关闭/退役灰（.act-st）" },
  { fg: "--done", bg: "--surface2", tier: "aux", where: "在线/通过绿字（.source-conn.conn-on/.cap-check）" },
  { fg: "--done", bg: "--surface1", tier: "aux", where: "在线绿字（列表宿主）" },
  { fg: "--done", bg: "--done-bg|--surface2", tier: "aux", where: "绿胶囊词（.tag.done/.conv-mini.on）" },
  { fg: "--error", bg: "--surface2", tier: "aux", where: "错误红字（.create-err-note/.fzone .wtab .x:hover）" },
  { fg: "--error", bg: "--danger-bg|--surface2", tier: "aux", where: "红胶囊词（.tag.danger）" },
  { fg: "--error", bg: "--connection-error-bg|--surface2", tier: "aux", where: "断连 chip（.connection-chip.status-disconnected）" },
  { fg: "--error", bg: "--notice-icon-bg|--surface2", tier: "aux", where: "警示图标（.notice .notice-icon）" },
  { fg: "--info", bg: "--surface2", tier: "aux", where: "信息蓝字（.demo-empty-state button/.artifact-source-link）" },
  { fg: "--info", bg: "--info-bg|--surface2", tier: "aux", where: "蓝胶囊词（.tag.info/.cc-badge.is-accent）" },
  { fg: "--info", bg: "--readonly-bg|--surface2", tier: "aux", where: "只读横幅（.readonly-banner）" },
  { fg: "--info", bg: "--surface1", tier: "aux", where: "设置行图标（.v8-swico）" },
  { fg: "--brand", bg: "--chrome", tier: "aux", where: "侧栏选中钮图标（.rail-btn.active 选中唯信号通道——非文本 3:1 线；W2-2 标定 #9A6F52）" },
  { fg: "--brand", bg: "--surface-popover", tier: "aux", where: "白浮层勾选/加号（.opt-check/.source-add）" },
  { fg: "--brand-hover", bg: "--surface2", tier: "aux", where: "白卡品牌字（#d-team .team-ava）" },
  { fg: "--brand-strong", bg: "--brand-soft", tier: "aux", where: "橙胶囊词（.tag.action/.pc2-badge.is-action）" },
  { fg: "--brand-strong", bg: "--surface2", tier: "aux", where: "关于页链接/版本字（.about-link）" },
  { fg: "--ctx-safe", bg: "--surface2", tier: "aux", where: "水位安全档字（.context-meter-grade）" },
  { fg: "--ctx-attention", bg: "--surface2", tier: "aux", where: "水位注意档字（.context-meter.attention）" },
  { fg: "--ctx-critical", bg: "--surface2", tier: "aux", where: "水位紧张档字（.context-meter.critical）" },
  { fg: "--p-backlog", bg: "--surface2", tier: "aux", where: "看板未开始态字/点（lane 计数/卡面态）" },
  { fg: "--p-planned", bg: "--surface2", tier: "aux", where: "看板规划中态字/点（与 backlog 同值——同族不新色）" },
  { fg: "--dim", bg: "--rail", tier: "aux", where: "侧栏未选中钮图标（.rail-btn 基态——选中态见 --brand 对）" },
  { fg: "--dim", bg: "--lane-bg", tier: "aux", where: "看板列头计数/弱字（.lane-head 副词）" },
  { fg: "--working", bg: "--connection-warn-bg|--surface1", tier: "aux", where: "重连中 chip 黄字（.connection-chip.status-reconnecting）" },
  { fg: "--ctx-safe-fill", bg: "--ctx-track", tier: "aux", where: "水位条安全填充（状态可感非文本）" },
  { fg: "--ctx-attention-fill", bg: "--ctx-track", tier: "aux", where: "水位条注意填充" },
  { fg: "--ctx-critical-fill", bg: "--ctx-track", tier: "aux", where: "水位条紧张填充" },
  { fg: "--p-claimed", bg: "--surface2", tier: "aux", where: "看板进行中态字/点" },
  { fg: "--p-submitted", bg: "--surface2", tier: "aux", where: "看板待审查态字/点" },
  { fg: "--p-ready", bg: "--surface2", tier: "aux", where: "看板待收单态字/点" },
  { fg: "--p-done", bg: "--surface2", tier: "aux", where: "看板完成态字/点" },
  { fg: "--source", bg: "--surface1", tier: "aux", where: "源图标灰蓝（.source-conn 族图标）" },
  { fg: "--source-company", bg: "--source-company-bg|--surface1", tier: "aux", where: "公司源组标（.source-group-bar .company）" },
  { fg: "--source-home", bg: "--source-home-bg|--surface1", tier: "aux", where: "个人源组标（.source-group-bar .home）" },
  { fg: "--engine-claude", bg: "--identity-bg", tier: "aux", where: "引擎标识色（徽章/图标——identity 宿主）" },
  { fg: "--engine-glm", bg: "--identity-bg", tier: "aux", where: "同上（W2-2 标定 #3D77E8）" },
  { fg: "--engine-codex", bg: "--identity-bg", tier: "aux", where: "同上" },
  { fg: "--engine-trae", bg: "--identity-bg", tier: "aux", where: "同上" },
  { fg: "--engine-qwen", bg: "--identity-bg", tier: "aux", where: "同上" },
  { fg: "--engine-codebuddy", bg: "--identity-bg", tier: "aux", where: "同上" },
  { fg: "--engine-zcode", bg: "--identity-bg", tier: "aux", where: "同上" },
  { fg: "--art-doc", bg: "--surface2", tier: "aux", where: "输出物图标（.art-ico.k-doc——非文本 UI）" },
  { fg: "--art-sheet", bg: "--surface2", tier: "aux", where: "输出物图标（.art-ico.k-sheet）" },
  { fg: "--art-code", bg: "--surface2", tier: "aux", where: "输出物图标（.art-ico.k-code）" },
  { fg: "--art-image", bg: "--surface2", tier: "aux", where: "输出物图标（.art-ico.k-image）" },
  { fg: "--art-pkg", bg: "--surface2", tier: "aux", where: "输出物图标（.art-ico.k-pkg）" },
  { fg: "--art-accept", bg: "--surface2", tier: "aux", where: "输出物图标（.art-ico.k-accept）" },
  { fg: "--error", bg: "--artifact-failed-bg", tier: "aux", where: "输出物失败态字（.artifact-batch-state.partial）" },
  { fg: "--done", bg: "--artifact-complete-bg", tier: "aux", where: "输出物完成态字（.artifact-batch-state.complete）" },
  { fg: "--progress-fill", bg: "--surface1", tier: "aux", where: "进度条填充（状态可感非文本 3:1——W2-2 标定 #808080）" },
  { fg: "--selected-line", bg: "rgba(0,0,0,.08)|--surface1", tier: "aux", where: "active 选项选中环（.source-option.active inset ring——选中态识别通道；W2-2 标定 #0B8B4F）" },
  { fg: "--me-line", bg: "--me-bg", tier: "aux", where: "己方气泡描边（对气泡底——W2-2 标定 #BC5735）" },
  { fg: "--me-line", bg: "--bg1", tier: "aux", where: "己方气泡描边（对消息面板底——描边视觉主对照面）" },

  // ── 线档（记录＋豁免理由，不计达标）——WCAG 1.4.11 装饰性豁免 ──
  { fg: "--border-strong", bg: "--surface2", tier: "line", where: "输入框强描边（装饰：控件另有占位文案+布局识别；压 3:1 将破坏微信式浅色弱分隔语言）" },
  { fg: "--frame-line", bg: "--bg0", tier: "line", where: "手机框 mockup 框线（纯装饰演示件）" },
  { fg: "--toast-line", bg: "--toast-bg-top", tier: "line", where: "toast 描边（装饰：卡片由投影+底色成形）" },
  { fg: "--st-working", bg: "--surface2", tier: "line", where: "工作灯灯相值（1019 用户拍板 #FFB020 白底 1.83——灯位非文本，glow 光环 rgba(255,176,32,.3) 提供边界补偿；浅底文字位已法定走 --working 覆写，见 aux 档）" },
  { fg: "--ctx-track", bg: "--surface2", tier: "line", where: "水位计轨道（装饰：读数由 fill+数字承载）" },
  { fg: "--tag-border", bg: "--tag-bg|--surface1", tier: "line", where: "胶囊描边（装饰：内容由墨字承载）" },
  { fg: "--card-border", bg: "--surface2", tier: "line", where: "卡描边（装饰：卡由底色差+投影成形）" },
  { fg: "--window-dot", bg: "--chrome", tier: "line", where: "窗控三点 mockup（纯装饰）" },
  { fg: "--focus-ring", bg: "--surface1", tier: "line", where: "焦点软环（装饰透明环：焦点态另由 brand-hover 描边变化承载——.create-field:focus 双通道）" },
];

export const THRESHOLD = { body: 4.5, aux: 3.0, line: null };

// ---- 全 token 覆盖闸：亮档每个颜色 token 必须出现在配对表（任一侧）或豁免清单 ──
// 豁免分桶（名字规则）：影/光晕/纱罩/滚动条=非对比面；行 hover 水洗/高光内描=装饰透明层。
const EXEMPT_NAME_RE = /(-shadow$|^shadow|glow|veil|backdrop|scroll|^--radius|highlight|q-row|selected-bg|selected-shadow|frame-highlight|mobile-active-bg|source-bg$)/;
const EXEMPT_LIST = [
  "--line", "--line-soft", // 分隔线族（装饰，1.4.11 豁免；线档代表对已在表）
  "--identity-line", "--source-line", "--danger-line", "--allowed-line", "--wait-line", "--readonly-line", // 状态胶囊描边族（装饰：墨字承载状态）
  "--artifact-group-line", "--artifact-failed-line", // 输出物组描边（装饰）
  "--mobile-head-bg", "--mobile-nav-bg", // 手机头部/导航底（bg 档底面色，宿主对由 tag/ink 族覆盖）
  "--phone-frame", "--footer", "--inspector-top", "--queue-deep", // 面板梯度底色（bg 档；相邻面由内容对覆盖）
  "--surface-veil", "--artifact-sheet-backdrop", // 纱罩/背板（EXEMPT_NAME_RE 已含，双保险列示）
];

export function coverageGaps() {
  const used = new Set();
  for (const p of PAIRS) {
    for (const side of [p.fg, ...p.bg.split("|")]) {
      const s = side.trim();
      if (s.startsWith("--")) used.add(s);
    }
  }
  const gaps = [];
  for (const [name, value] of light) {
    if (used.has(name)) continue;
    if (EXEMPT_NAME_RE.test(name) || EXEMPT_LIST.includes(name)) continue;
    if (!/^(#|rgba?|var\()/.test(value)) continue; // 非颜色（字体族等）
    gaps.push(`${name}: ${value}`);
  }
  return gaps;
}

export function runAudit() {
  const rows = [];
  for (const p of PAIRS) {
    const [bgRaw, overRaw] = p.bg.split("|");
    let bgExpr = bgRaw.trim();
    if (overRaw) {
      const v = (e) => (e.startsWith("--") ? `var(${e})` : e);
      const fgC = parseColor(v(bgRaw.trim()), light), overC = parseColor(v(overRaw.trim()), light);
      if (!fgC || !overC) throw new Error(`bg 解析失败: ${p.bg}`);
      const c = composite(fgC, overC);
      bgExpr = `#${[c.r, c.g, c.b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
    }
    const ratio = contrast(p.fg, bgExpr.startsWith("--") ? `var(${bgExpr})` : bgExpr);
    const th = THRESHOLD[p.tier];
    rows.push({
      fg: p.fg, bg: p.bg, tier: p.tier, where: p.where,
      ratio: ratio == null ? null : Math.round(ratio * 100) / 100,
      pass: th == null ? true : ratio != null && ratio >= th,
    });
  }
  return rows;
}

// ---- CLI ----
if (process.argv[1] && process.argv[1].endsWith("audit-light-contrast.mjs")) {
  const rows = runAudit();
  const fails = rows.filter((r) => !r.pass);
  const gaps = coverageGaps();
  console.log("| token | 底面 | 档 | 实测 | 达标线 | 态 | 用点 |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const tierZh = r.tier === "body" ? "正文" : r.tier === "aux" ? "辅助" : "线·豁免";
    console.log(`| \`${r.fg}\` | \`${r.bg.replace(/\|/g, " over ")}\` | ${tierZh} | ${r.ratio ?? "解析失败"} | ${THRESHOLD[r.tier] ?? "—"} | ${r.pass ? "✅" : "❌"} | ${r.where} |`);
  }
  console.log(`\n共 ${rows.length} 对：${rows.length - fails.length} 达标 / ${fails.length} 不达标（线档 ${rows.filter((r) => r.tier === "line").length} 对记录豁免）`);
  if (fails.length) {
    console.log("不达标清单：");
    for (const f of fails) console.log(`  ❌ ${f.fg} on ${f.bg} = ${f.ratio}（需 ≥${THRESHOLD[f.tier]}）—— ${f.where}`);
  }
  if (gaps.length) {
    console.log(`\n⚠ 全 token 覆盖缺口 ${gaps.length} 个（未入配对表且未豁免）：`);
    for (const g of gaps) console.log(`  - ${g}`);
  }
  if (process.argv.includes("--check")) process.exit(fails.length || gaps.length ? 1 : 0);
}
