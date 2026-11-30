// W2-2（DEV-89）衍生色 lint 锚——「衍生色必须 color-mix 自语义 token」机器化（B1② 延伸）。
// 覆盖：
//   §L 存量基线恒等：base.css 语义族同相硬编码字面量 46 处全部在 BASELINE 内（基线外新增=红，
//      即 lint 的守卫语义）；基线条目失联（存量被修掉）提示下线，不算红。
//   §N 负例自测（红面验证）：夹具 CSS 四例——
//      N1 done 族硬编码 tint 无孪生 → 必须命中（hasTwin=false——lint 对违例形态红面）
//      N2 静态兜底 + @supports color-mix 孪生 → 合法（hasTwin=true）
//      N3 中性灰硬编码 → 不命中（灰不属语义族）
//      N4 var() 引用值 → 不命中（token 引用本就是合规形态）
//   §S 语义族谱健全：tokens.css 两主题语义 token hue 集 ≥30 族（族谱塌了 lint 就瞎了）。
// 直跑：cd relay && npx tsx tests/test-derived-colors.ts
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runLint, lintCss, semanticHues, BASELINE } from "../scripts/lint-derived-colors.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}

console.log("§L 存量基线恒等（基线外新增违例=红）：");
const { findings, violations, staleBaseline } = runLint();
ok(violations.length === 0, `L1 base.css 无基线外新违例（${violations.length} 处${violations.length ? "：" + violations.slice(0, 3).map((v) => `base.css:${v.line} ${v.selector} ${v.literal}`).join(" / ") : ""}）`);
ok(findings.filter((f) => !f.hasTwin).length === BASELINE.length - staleBaseline.length, `L2 命中数与基线对账（无 twin ${findings.filter((f) => !f.hasTwin).length} = 基线 ${BASELINE.length} - 失联 ${staleBaseline.length}）`);
ok(BASELINE.length >= 46, `L3 基线规模在册（${BASELINE.length} ≥46——cc-badge/diff/m-state 族存量）`);
if (staleBaseline.length) console.log(`  （基线失联可下线：${staleBaseline.join(" / ")}）`);

console.log("§N 负例自测（红面验证）：");
const hues = semanticHues(readFileSync(join(root, "web-console", "css", "tokens.css"), "utf-8"));
const fixture = `
.demo-bad { background: rgba(21,141,96,.2); }
.demo-good-fallback { background: #12744F; }
@supports (color: color-mix(in srgb, red, blue)) { .demo-good-fallback { background: color-mix(in srgb, var(--done) 82%, black); } }
.demo-neutral { background: #9CA3AF; }
.demo-varform { background: var(--done-bg); }
`;
const fx = lintCss(fixture, hues);
const bad = fx.find((f) => f.selector === ".demo-bad");
ok(!!bad && !bad.hasTwin && bad.family === "--done", `N1 done 族硬编码无孪生 → 命中且判违例（${bad ? `${bad.literal} ~${bad.family}` : "未命中＝lint 瞎了"}）`);
const good = fx.find((f) => f.selector === ".demo-good-fallback");
ok(!!good && good.hasTwin, `N2 静态兜底+@supports 孪生 → 合法（${good ? "twin 在" : "未命中"}）`);
ok(!fx.some((f) => f.selector === ".demo-neutral"), "N3 中性灰硬编码 → 不命中（灰不属语义族）");
ok(!fx.some((f) => f.selector === ".demo-varform"), "N4 var() 引用值 → 不命中（合规形态）");

console.log("§S 语义族谱健全：");
ok(hues.length >= 30, `S1 两主题语义族 hue 集 ≥30（实 ${hues.length}——族谱塌了 lint 就瞎）`);
const famNames = new Set(hues.map((h) => h.token));
for (const must of ["--done", "--error", "--working", "--brand-strong", "--st-blocked"]) {
  ok(famNames.has(must), `S2 核心族在谱：${must}`);
}

console.log(`\n§L-§S：${pass} ok / ${fail} FAIL`);
if (fail > 0) { console.error(`FAIL：共 ${fail} 条未过`); process.exit(1); }
console.log("\n全部通过：W2-2 衍生色 lint（color-mix 自语义 token 机器化）");
process.exit(0);
