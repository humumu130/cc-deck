// W2-2（DEV-89）衍生色 lint——「衍生色必须 color-mix 自语义 token」机器化（B1② 双写军规延伸）。
//
// 规则：web-console/css/base.css（使用层；tokens.css=定义层字面量合法，不在扫描面）中，
// 颜色属性里出现「语义族同相硬编码色」（hue 与任一语义 token 同相且自身带饱和度）时，
// 必须以 B1② 军规形态出现——静态兜底行在前 + @supports (color: color-mix…) 块内
// color-mix(自语义 token) 在后。裸硬编码（无 @supports 孪生行）= 违例。
// 中性灰/黑白（饱和度 < 8%）不属语义族衍生，放行。
//
// 用法：
//   node relay/scripts/lint-derived-colors.mjs            # 列出全部命中（基线内标注 BASELINE）
//   node relay/scripts/lint-derived-colors.mjs --check    # 守卫：基线外新违例 exit 1（test:colorlint 消费）
//   node relay/scripts/lint-derived-colors.mjs --baseline # 打印当前基线数组（首次定线/审阅用）
//
// 基线（BASELINE）：W2-2 立线时点的存量清单（签名=上下文::属性::字面量，行号无关）。
// 基线内=存量豁免（随批消化）；基线外新增=红。基线只减不增（test 断言基线条目仍真实在档）。

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BASE_CSS = join(root, "web-console", "css", "base.css");
const TOKENS_CSS = join(root, "web-console", "css", "tokens.css");

// ---- 颜色工具 ----
function parseColorLiteral(s) {
  let m = s.match(/^#([0-9a-f]{6})$/i) || s.match(/^#([0-9a-f]{8})$/i);
  if (m) {
    const h = m[1];
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
  }
  m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (m) return { r: +m[1], g: +m[2], b: +m[3] };
  return null;
}
function toHsl(c) {
  const r = c.r / 255, g = c.g / 255, b = c.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return { h: h * 360, s, l };
}
function hueDist(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// ---- 语义族 hue 集：tokens.css 两主题的语义/状态/标识 token（bg/surface/line 等结构面与
// 看板灰档 p-backlog/p-planned 不入族——暗底藏蓝与灰蓝的 hue 会把中性 slate 灰全吸进来） ----
const FAMILY_TOKEN_RE = /^(--brand|--brand-hover|--brand-strong|--done|--working|--error|--info|--st-|--p-claimed|--p-submitted|--p-ready|--p-done|--engine-|--art-|--ctx-|--source-company$|--source-company-|--source-home$|--source-home-)/;
export function semanticHues(tokensCss) {
  const hues = [];
  for (const m of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6}|rgba?\([^)]+\))/g)) {
    if (!FAMILY_TOKEN_RE.test(m[1])) continue;
    const c = parseColorLiteral(m[2]);
    if (!c) continue;
    const { h, s } = toHsl(c);
    if (s >= 0.15) hues.push({ token: m[1], h });
  }
  return hues;
}

// ---- 选择器豁免：平台系统色/第三方色板（非本仓语义族衍生） ----
const SELECTOR_EXEMPT_RE = [
  /\.window-dots|\.windowbar-winbtns/, // macOS 红黄绿窗控 / Windows 关闭钮红——平台系统色，精确复刻优先
  /^\.md-code\b|\.md-code\s/,          // 语法高亮第三方色板（GitHub 风格定版）
];

// ---- CSS 走查：块索引式（@supports 上下文感知；单行/多行规则通吃） ----
const COLOR_PROPS = /^(color|background|background-color|border|border-color|border-top|border-right|border-bottom|border-left|border-top-color|border-right-color|border-bottom-color|border-left-color|outline|outline-color|fill|stroke|box-shadow|text-shadow|caret-color|accent-color|column-rule)$/;

// 括号配对预扫：返回块列表 {start,end,prelude,isSupports,isKeyframes,depth}
// prelude 取上一块边界后的片段（增量跟踪，O(n)——勿用 slice(0,i) 回扫）
function indexBlocks(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)); // 注释挖空（保留偏移）
  const stack = [];
  const blocks = [];
  let boundary = 0; // 上一个 { 或 } 之后的位置
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "{") {
      const prelude = stripped.slice(boundary, i);
      stack.push({
        start: i,
        prelude: prelude.replace(/\s+/g, " ").trim(),
        isSupports: /@supports[^{]*color-mix/.test(prelude),
        isKeyframes: /@keyframes/.test(prelude),
      });
      boundary = i + 1;
    } else if (ch === "}") {
      const b = stack.pop();
      if (b) blocks.push({ ...b, end: i, depth: stack.length });
      boundary = i + 1;
    }
  }
  return blocks;
}

export function lintCss(css, hues) {
  const blocks = indexBlocks(css);
  const decls = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length));
  for (const d of stripped.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/g)) {
    const at = d.index;
    // 包含链：全部外围块；host=最内层；inMixSupports=链上任一 @supports(color-mix) 块
    const chain = blocks.filter((b) => b.start < at && at < b.end);
    const host = chain.reduce((acc, b) => (!acc || b.depth > acc.depth ? b : acc), null);
    decls.push({
      prop: d[1], value: d[2].trim(), at, host,
      inMixSupports: chain.some((b) => b.isSupports),
      inKeyframes: chain.some((b) => b.isKeyframes),
    });
  }
  // 1) @supports color-mix 孪生键：(选择器, 属性) 在 supports 块内且值含 color-mix
  const twins = new Set();
  for (const dl of decls) {
    if (dl.inMixSupports && dl.host && dl.value.includes("color-mix(")) twins.add(`${dl.host.prelude}::${dl.prop}`);
  }
  // 2) 块外（非 supports 宿主）颜色属性字面量 → 语义族同相判定
  const lineOf = (at) => css.slice(0, at).split("\n").length;
  const findings = [];
  for (const dl of decls) {
    if (!dl.host || dl.inMixSupports || dl.inKeyframes) continue;
    if (dl.host.prelude.startsWith("@")) continue;
    if (SELECTOR_EXEMPT_RE.some((re) => re.test(dl.host.prelude))) continue;
    if (!COLOR_PROPS.test(dl.prop)) continue;
    // 剥掉 var(...) 段（含 var 兜底绑定——合法）与 color-mix(...) 段后再提取字面量
    const bare = dl.value.replace(/var\([^()]*\)|color-mix\([^()]*\)/g, " ");
    for (const lit of bare.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\(\s*[\d.]+[^)]*\)/g)) {
      const c = parseColorLiteral(lit[0]);
      if (!c) continue;
      const { h, s } = toHsl(c);
      const chroma = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
      if (s < 0.08 || chroma < 30) continue; // 中性灰/黑白/近灰放行（chroma 地板防 HSL 饱和度虚高）
      const near = hues.find((fam) => hueDist(h, fam.h) <= 12);
      if (!near) continue;
      findings.push({
        line: lineOf(dl.at), selector: dl.host.prelude, prop: dl.prop, literal: lit[0],
        family: near.token,
        hasTwin: twins.has(`${dl.host.prelude}::${dl.prop}`),
        sig: `${dl.host.prelude}::${dl.prop}::${lit[0].replace(/\s+/g, "")}`,
      });
    }
  }
  return findings;
}

// ---- 基线：W2-2 立线存量（签名制，行号无关；只减不增，test 断言在档） ----
// 存量构成：cc-badge 五态徽章族（DEV-40「rgba 静态族」定版）、diff 三色 tint、member-card
// m-state 三态、停止钮红系、候选扩展琥珀、watchdog 红、cwd 蓝灰族、通知红点。随批消化，
// 消化一条删一条（staleBaseline 提示下线时机）。
export const BASELINE = [
  ".composer-stopbtn::border::rgba(236,116,114,.4)",
  ".composer-stopbtn::background::rgba(236,116,114,.1)",
  ".composer-stopbtn:hover::background::rgba(236,116,114,.18)",
  ".composer-stopbtn:hover::border-color::rgba(236,116,114,.55)",
  ".message-body code, .th-body code::background::rgba(148,163,190,.14)",
  ".md-table th::background::rgba(148,163,190,.12)",
  ".tline:hover::background::rgba(148,163,190,.07)",
  ".tdetail::background::rgba(148,163,190,.07)",
  ".diff .a::background::rgba(75,203,145,.07)",
  ".diff .d::background::rgba(236,116,114,.06)",
  ".diff .h::background::rgba(233,184,76,.06)",
  "#d-team .workspace-pane .member-card .m-state.online::border::rgba(53,220,151,.4)",
  "#d-team .workspace-pane .member-card .m-state.online::background::rgba(53,220,151,.08)",
  "#d-team .workspace-pane .member-card .m-state.hold::border::rgba(255,197,61,.42)",
  "#d-team .workspace-pane .member-card .m-state.hold::background::rgba(255,197,61,.08)",
  "#d-team .workspace-pane .member-card .m-state.fail::border::rgba(229,72,77,.42)",
  "#d-team .workspace-pane .member-card .m-state.fail::background::rgba(229,72,77,.07)",
  "html:not([data-theme=\"light\"]) #d-team .watchdog-signal.bad::color::#D96A6E",
  "#d-session .srow-r3 .cwd-cap::border::rgba(90,107,125,.24)",
  "#d-session .srow-r3 .cwd-cap::background::rgba(90,107,125,.10)",
  "#d-session .srow-r3 .cwd-cap::color::#4E5D6C",
  "#d-session .srow-r3 .cwd-cap .cwd-ico::fill::#5A6B7D",
  "#d-session .team-chip .tc-run::color::#5A6B7D",
  ".team-cand-ext .cand-ext-badge::border::rgba(245,158,11,.38)",
  ".team-cand-ext .cand-ext-badge::background::rgba(245,158,11,.12)",
  ".team-cand-ext .cand-ext-badge::color::#D97706",
  ".ngrp .ndot.r.np-pulse::after::background::rgba(248,113,113,.5)",
  ".cc-badge.is-live::color::#fbbf24",
  ".cc-badge.is-run::background::rgba(255,210,77,.16)",
  ".cc-badge.is-run::border-color::rgba(255,210,77,.42)",
  ".cc-badge.is-warn::background::rgba(229,137,91,.13)",
  ".cc-badge.is-warn::border-color::rgba(229,137,91,.34)",
  ".cc-badge.is-alert::background::rgba(224,138,133,.14)",
  ".cc-badge.is-alert::border-color::rgba(224,138,133,.34)",
  ".cc-badge.is-alert::color::#E08A85",
  "html[data-theme=\"light\"] .cc-badge.is-live::background::rgba(180,83,9,.12)",
  "html[data-theme=\"light\"] .cc-badge.is-live::border-color::rgba(180,83,9,.28)",
  "html[data-theme=\"light\"] .cc-badge.is-live::color::#b45309",
  "html[data-theme=\"light\"] .cc-badge.is-run::background::rgba(180,83,9,.14)",
  "html[data-theme=\"light\"] .cc-badge.is-run::border-color::rgba(180,83,9,.38)",
  "html[data-theme=\"light\"] .cc-badge.is-run::color::#b45309",
  "html[data-theme=\"light\"] .cc-badge.is-warn::background::rgba(194,65,12,.10)",
  "html[data-theme=\"light\"] .cc-badge.is-warn::border-color::rgba(194,65,12,.28)",
  "html[data-theme=\"light\"] .cc-badge.is-warn::color::#c2410c",
  "html[data-theme=\"light\"] .cc-badge.is-alert::border-color::rgba(192,57,43,.28)",
  "html[data-theme=\"light\"] .cc-badge.is-alert::color::#C0392B",
];

export function runLint() {
  const css = readFileSync(BASE_CSS, "utf-8");
  const hues = semanticHues(readFileSync(TOKENS_CSS, "utf-8"));
  const findings = lintCss(css, hues);
  // hasTwin 的字面量是合法静态兜底，不计违例；无 twin 且不在基线=新违例
  const violations = findings.filter((f) => !f.hasTwin && !BASELINE.includes(f.sig));
  const staleBaseline = BASELINE.filter((sig) => !findings.some((f) => f.sig === sig));
  return { findings, violations, staleBaseline };
}

// ---- CLI ----
if (process.argv[1] && process.argv[1].endsWith("lint-derived-colors.mjs")) {
  const { findings, violations, staleBaseline } = runLint();
  console.log(`语义族同相字面量命中 ${findings.length} 处（twin 合法兜底 ${findings.filter((f) => f.hasTwin).length} / 基线内存量 ${findings.filter((f) => !f.hasTwin && BASELINE.includes(f.sig)).length}）`);
  for (const f of findings) {
    const tag = f.hasTwin ? "twin-legal" : BASELINE.includes(f.sig) ? "BASELINE" : "VIOLATION";
    console.log(`  [${tag}] base.css:${f.line} ${f.selector} { ${f.prop}: ${f.literal} }  (~${f.family})`);
  }
  if (violations.length) {
    console.log(`\n❌ 基线外新违例 ${violations.length} 处——衍生色必须 color-mix 自语义 token（静态兜底 + @supports 孪生，B1② 军规）：`);
    for (const v of violations) console.log(`  base.css:${v.line} ${v.selector} { ${v.prop}: ${v.literal} }`);
  }
  if (staleBaseline.length) console.log(`⚠ 基线失联条目（已修掉可下线）：${staleBaseline.join(" / ")}`);
  if (process.argv.includes("--baseline")) {
    console.log("\n当前全部无 twin 命中的基线数组：");
    console.log(JSON.stringify(findings.filter((f) => !f.hasTwin).map((f) => f.sig), null, 2));
  }
  if (process.argv.includes("--check")) process.exit(violations.length ? 1 : 0);
}
