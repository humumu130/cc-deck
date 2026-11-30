// W2-2（DEV-89）亮档对比度标定锚——「浅色弱家族」一次收口的机器防线。
// 覆盖：
//   §A 审计引擎全量达标：audit-light-contrast.mjs 116 对配对表（正文 ≥4.5/辅助 ≥3/线档豁免记录）
//      任一破线即红——token 再调值时这里是回归闸（改值须连同配对面一起审）。
//   §B 全 token 覆盖：亮档每个颜色 token 必须入表（任一侧）或入豁免清单——新增 token
//      不入表=红（防「审计范围静默缩水」）。
//   §C 标定值防回退锚：本批修的 10 个 token 亮档值逐一在档（改回旧值/删亮档覆写即红）。
//   §D base.css 亮档覆写族在位：st-working 文字相 scoped 重定义 6 选择器 + 主钮/allow 钮
//      B1② 双写孪生（@supports color-mix 行）。
// 直跑：cd relay && npx tsx tests/test-lightcal.ts
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runAudit, coverageGaps, THRESHOLD } from "../scripts/audit-light-contrast.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}

const rows = runAudit();

console.log("§A 审计引擎全量达标（正文 ≥4.5 / 辅助 ≥3 / 线档豁免记录）：");
ok(rows.length >= 110, `A0 配对表规模在册（${rows.length} 对 ≥110——缩水即红）`);
const fails = rows.filter((r) => !r.pass);
ok(fails.length === 0, `A1 全对达标（破线 ${fails.length} 处${fails.length ? "：" + fails.slice(0, 3).map((f) => `${f.fg}@${f.bg}=${f.ratio}`).join(" / ") : ""}）`);
const lineTier = rows.filter((r) => r.tier === "line");
ok(lineTier.length >= 8 && lineTier.every((r) => r.where.length > 8), `A2 线档豁免逐对带理由（${lineTier.length} 对——WCAG 1.4.11 装饰豁免留痕）`);
ok(Object.is(THRESHOLD.body, 4.5) && Object.is(THRESHOLD.aux, 3.0) && THRESHOLD.line == null, "A3 分档阈值在档（body 4.5 / aux 3.0 / line 豁免）");

console.log("§B 全 token 覆盖闸：");
const gaps = coverageGaps();
ok(gaps.length === 0, `B1 亮档颜色 token 全入表或豁免（缺口 ${gaps.length} 个${gaps.length ? "：" + gaps.slice(0, 3).join(" / ") : ""}）`);

console.log("§C 标定值防回退锚（tokens.css 亮档块）：");
const tokensCss = readFileSync(join(root, "web-console", "css", "tokens.css"), "utf-8");
const lightBlock = tokensCss.slice(tokensCss.indexOf('html[data-theme="light"]'));
const anchors: [string, string, string][] = [
  ["--st-blocked", "#C05B33", "待处理橙亮档覆写（本批新增——缺失即回落暗档 #E5895B 2.61）"],
  ["--working", "#8F5F00", "文字安全档压深（4.5 线）"],
  ["--brand", "#9A6F52", "侧栏选中 3:1 标定"],
  ["--me-line", "#BC5735", "气泡描边 3:1 标定"],
  ["--selected-line", "#0B8B4F", "选中环 3:1 标定"],
  ["--engine-glm", "#3D77E8", "glm 引擎标识 3:1 标定"],
  ["--progress-fill", "#808080", "进度条填充 3:1 标定"],
  ["--done-ink", "#FFFFFF", "绿实底钮白墨（配 82% done 深底）"],
  ["--ctx-track", "#D8E2EB", "水位轨道拉差（fill ≥3）"],
  ["--ctx-attention-fill", "var(--working)", "填充随文字 token 归一（同一黄不许二值）"],
];
for (const [tok, val, why] of anchors) {
  ok(new RegExp(tok.replace(/[-]/g, "\\-") + "\\s*:\\s*" + val.replace(/[#]/g, "\\#").replace(/\(/g, "\\(").replace(/\)/g, "\\)")).test(lightBlock), `C ${tok}: ${val}（${why}）`);
}

console.log("§D base.css 亮档覆写族在位：");
const baseCss = readFileSync(join(root, "web-console", "css", "base.css"), "utf-8");
ok(baseCss.includes('html[data-theme="light"] .tag.st-working,') && baseCss.includes('html[data-theme="light"] .cc-badge.is-live { --st-working: var(--working); }'), "D1 st-working 文字相 scoped 重定义在位（两档制：浅底文字走 --working）");
for (const sel of ["html[data-theme=\"light\"] .task-title .tchip.prio-p1", "html[data-theme=\"light\"] .sub-toggle.sub-running", "html[data-theme=\"light\"] #d-team .member-state.state-working"]) {
  ok(baseCss.includes(sel), `D1b 覆写选择器在位：${sel}`);
}
ok(/html\[data-theme="light"\] \.primary-btn \{ background: linear-gradient\(180deg, #B75534, var\(--brand-strong\)\); \}/.test(baseCss) && /@supports \(color: color-mix\(in srgb, red, blue\)\) \{ html\[data-theme="light"\] \.primary-btn \{ background: linear-gradient\(180deg, color-mix\(in srgb, var\(--brand-hover\) 65%, var\(--brand-strong\)\), var\(--brand-strong\)\); \} \}/.test(baseCss), "D2 主钮亮档浅端 B1② 双写孪生在位（#B75534 静态 + color-mix 65/35）");
ok(/html\[data-theme="light"\] \.wait-card\.allowed \.wait-actions button\.allow \{ background: #12744F; \}/.test(baseCss) && /@supports \(color: color-mix\(in srgb, red, blue\)\) \{ html\[data-theme="light"\] \.wait-card\.allowed \.wait-actions button\.allow \{ background: color-mix\(in srgb, var\(--done\) 82%, black\); \} \}/.test(baseCss), "D3 allow 钮亮档深绿底 B1② 双写孪生在位（#12744F 静态 + done 82% mix）");
ok(/\.proc-head:hover \{ color: var\(--text\);/.test(baseCss) && /\.turn-head:hover \{ color: var\(--text\);/.test(baseCss), "D4 proc/turn head hover 墨 text 在位（dim 4.10 破线修复）");
ok(/\.v8-setcard > h5 \{[^}]*font-size: var\(--fs-C\);[^}]*letter-spacing: \.5px;/.test(baseCss), "D5 s0-general 区块标题 caption 化在位（C 档+字距——§7.1 观感收口）");

console.log(`\n§A-§D：${pass} ok / ${fail} FAIL`);
if (fail > 0) { console.error(`FAIL：共 ${fail} 条未过`); process.exit(1); }
console.log("\n全部通过：W2-2 亮档对比度标定锚（浅色弱家族收口）");
process.exit(0);
