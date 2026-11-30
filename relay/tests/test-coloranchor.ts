// W2-2（DEV-89）expo 状态色值锚——theme.ts 与 web tokens.css 同相断言（ui-ledger §9 新发现残差）。
// 背景：expo theme.ts waiting token 历史三迁（红→黄→橙）静默改色多处——「跨端 token 同名异色
// 陷阱」无机器锚。本测试把五态状态色的「色相同相」（词表纪律①：hue 恒等、饱和度/深度可自调）
// 机器化：web tokens.css 与 expo theme.ts 逐态断言 hue 差 ≤10°，暗亮两档分别配对。
// 覆盖：
//   §H 同相断言：working↔--st-working / waiting↔--st-blocked / error↔--st-error(→--error) /
//      done↔--done，暗亮两档 hue 差 ≤10°（值可异——expo 手机壳面自调深度是合法态，色相漂移=红）。
//   §X expo 内部纪律：waiting==blocked（DEV-40 分相定版——waiting 曾与 working 同值同相）。
//   §W web 侧同族对齐：亮档 --st-blocked 与 --p-submitted 同值（橙深档同族不新色）。
// 直跑：cd relay && npx tsx tests/test-coloranchor.ts
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}

// ---- 颜色工具（hue 制） ----
function hueOf(hex: string): number | null {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max === min) return null; // 灰无相
  const d = max - min;
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return h * 360;
}
function hueDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// ---- web tokens.css 解析（暗 :root + 亮块，var() 链解析） ----
const tokensCss = readFileSync(join(root, "web-console", "css", "tokens.css"), "utf-8");
function tokenBlock(marker: string): Map<string, string> {
  const i = tokensCss.indexOf(marker);
  const open = tokensCss.indexOf("{", i);
  let depth = 0, end = -1;
  for (let k = open; k < tokensCss.length; k++) {
    if (tokensCss[k] === "{") depth++;
    else if (tokensCss[k] === "}") { depth--; if (depth === 0) { end = k; break; } }
  }
  const map = new Map<string, string>();
  for (const m of tokensCss.slice(open + 1, end).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) map.set(m[1], m[2].trim());
  return map;
}
const webDark = tokenBlock(":root");
const webLight = tokenBlock('html[data-theme="light"]');
function webVal(scope: Map<string, string>, name: string): string {
  let v = scope.get(name) ?? webDark.get(name) ?? "";
  while (v.startsWith("var(")) v = scope.get(v.slice(4, v.indexOf(")")).trim()) ?? webDark.get(v.slice(4, v.indexOf(")")).trim()) ?? "";
  return v;
}

// ---- expo theme.ts 解析（剥注释后逐键取 hex） ----
const themeTs = readFileSync(join(root, "expo-app", "src", "theme.ts"), "utf-8")
  .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
function expoBlock(name: string): Map<string, string> {
  const i = themeTs.indexOf(`export const ${name}: ThemeColors = {`);
  const open = themeTs.indexOf("{", i);
  let depth = 0, end = -1;
  for (let k = open; k < themeTs.length; k++) {
    if (themeTs[k] === "{") depth++;
    else if (themeTs[k] === "}") { depth--; if (depth === 0) { end = k; break; } }
  }
  const map = new Map<string, string>();
  for (const m of themeTs.slice(open + 1, end).matchAll(/([a-zA-Z]+)\s*:\s*"?(#[0-9a-fA-F]{6})"?/g)) map.set(m[1], m[2]);
  return map;
}
const expoDark = expoBlock("DARK");
const expoLight = expoBlock("LIGHT");

// ---- §H 同相断言 ----
console.log("§H web ↔ expo 五态同相（hue 差 ≤10°，暗亮两档）：");
const FAMILIES: [string, string, string][] = [
  // [态名, expo 键, web token]
  ["working", "working", "--st-working"],
  ["waiting", "waiting", "--st-blocked"],
  ["blocked", "blocked", "--st-blocked"],
  ["error", "error", "--st-error"],
  ["done", "done", "--done"],
];
for (const [theme, expoMap, webScope] of [["暗", expoDark, webDark], ["亮", expoLight, webLight]] as [string, Map<string, string>, Map<string, string>][]) {
  for (const [fam, expoKey, webTok] of FAMILIES) {
    const ev = expoMap.get(expoKey), wv = webVal(webScope, webTok);
    const eh = hueOf(ev ?? ""), wh = hueOf(wv);
    if (eh == null || wh == null) { ok(false, `H ${theme}·${fam}：取值失败（expo ${ev} / web ${wv}）`); continue; }
    const dist = Math.round(hueDist(eh, wh) * 10) / 10;
    ok(dist <= 10, `H ${theme}·${fam} 同相（expo ${ev} hue ${eh.toFixed(0)}° ↔ web ${wv} hue ${wh.toFixed(0)}°，Δ${dist}° ≤10）`);
  }
}

// ---- §X expo 内部分相纪律 ----
console.log("§X expo 内部纪律：");
ok(expoDark.get("waiting") != null && expoLight.get("waiting") != null && expoDark.get("waiting") === expoDark.get("blocked") && expoLight.get("waiting") === expoLight.get("blocked"),
  `X1 waiting==blocked 分相定版（DEV-40——暗 ${expoDark.get("waiting")}/${expoDark.get("blocked")} 亮 ${expoLight.get("waiting")}/${expoLight.get("blocked")}；取值失败或同值复活=红）`);

// ---- §W web 侧同族对齐 ----
console.log("§W web 侧同族对齐：");
ok(webVal(webLight, "--st-blocked") === webVal(webLight, "--p-submitted"),
  `W1 亮档 --st-blocked 与 --p-submitted 同值（橙深档同族不新色——实 ${webVal(webLight, "--st-blocked")} / ${webVal(webLight, "--p-submitted")}）`);

console.log(`\n§H-§W：${pass} ok / ${fail} FAIL`);
if (fail > 0) { console.error(`FAIL：共 ${fail} 条未过`); process.exit(1); }
console.log("\n全部通过：expo 状态色值锚（theme.ts ↔ web tokens 同相断言）");
process.exit(0);
