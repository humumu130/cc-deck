// S3-R3 压测面 P95 提取/对照脚本（DEV-138）：解析两侧 bench log，出对照表。
//   node agg-s3-r3-storm.mjs <base.log> <devtip.log> [ledger.jsonl]
// 解析面：
//   [s3r3-storm] round=N/... dt n=.. p50=.. p95=.. max=..   → per-round downtime
//   [loop-lag] window=.. count=.. p50=..ms p95=..ms ...      → B2③ 15s 拍全程序列
//   == s3r3-storm 汇总 == 后的 inproc 汇总行 → 终值对账
// 输出：markdown 对照表（p50/p95/max＋比值）＋loop-lag 拍序列 p50/p95（两源互证）。
import { readFileSync } from "node:fs";

const [baseLog, tipLog, ledgerPath] = process.argv.slice(2);
if (!baseLog || !tipLog) {
  console.error("usage: node agg-s3-r3-storm.mjs <base.log> <devtip.log> [ledger.jsonl]");
  process.exit(1);
}

const parse = (path) => {
  const rounds = [];
  const lagBeats = [];
  let summary = null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/\[s3r3-storm\] round=(\d+)\/\d+ mode=(\w+) wallMs=(\d+) dt n=(\d+) p50=(\d+) p95=(\d+) max=(\d+)/);
    if (m) {
      rounds.push({ round: +m[1], mode: m[2], wallMs: +m[3], n: +m[4], p50: +m[5], p95: +m[6], max: +m[7] });
      continue;
    }
    const l = line.match(/\[loop-lag\] window=\S+ count=(\d+) p50=([\d.]+)ms p95=([\d.]+)ms p99=([\d.]+)ms max=([\d.]+)ms/);
    if (l) { lagBeats.push({ count: +l[1], p50: +l[2], p95: +l[3], p99: +l[4], max: +l[5] }); continue; }
    if (line.includes("loop-lag(inproc)")) summary = { inprocLag: line.trim() };
    if (line.includes("downtime(all rounds)")) summary = { ...summary, inprocDown: line.trim() };
  }
  return { rounds, lagBeats, summary };
};

const q = (arr, pct) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((pct / 100) * s.length))];
};
const med = (arr) => q(arr, 50);

const sides = { base: parse(baseLog), devtip: parse(tipLog) };
let ledger = [];
if (ledgerPath) {
  ledger = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
}

console.log("# S3-R3 压测面对照（agg-s3-r3-storm 输出）\n");
for (const [name, d] of Object.entries(sides)) {
  const r95 = d.rounds.map((r) => r.p95);
  const r50 = d.rounds.map((r) => r.p50);
  const rmax = d.rounds.map((r) => r.max);
  const b95 = d.lagBeats.map((b) => b.p95);
  console.log(`## ${name}（rounds=${d.rounds.length}，loop-lag 拍数=${d.lagBeats.length}）`);
  console.log(`- downtime per-round p95 序列：${r95.join(", ")}`);
  console.log(`- downtime per-round p50 序列：${r50.join(", ")}`);
  console.log(`- downtime per-round max 序列：${rmax.join(", ")}`);
  console.log(`- downtime 轮中位：p50=${med(r50)}ms p95=${med(r95)}ms max=${Math.max(...(rmax.length ? rmax : [0]))}ms`);
  if (b95.length) console.log(`- loop-lag(B2③拍) p95 序列：p50=${med(b95)}ms p95=${q(b95, 95)}ms max=${Math.max(...b95)}ms`);
  if (d.summary) for (const v of Object.values(d.summary)) console.log(`- ${v}`);
  console.log("");
}

const b = sides.base, t = sides.devtip;
const bR95 = med(b.rounds.map((r) => r.p95));
const tR95 = med(t.rounds.map((r) => r.p95));
const bR50 = med(b.rounds.map((r) => r.p50));
const tR50 = med(t.rounds.map((r) => r.p50));
const bL95 = b.lagBeats.length ? med(b.lagBeats.map((x) => x.p95)) : NaN;
const tL95 = t.lagBeats.length ? med(t.lagBeats.map((x) => x.p95)) : NaN;
const bLmax = b.lagBeats.length ? Math.max(...b.lagBeats.map((x) => x.max)) : NaN;
const tLmax = t.lagBeats.length ? Math.max(...t.lagBeats.map((x) => x.max)) : NaN;
const pct = (a, c) => (Number.isFinite(a) && a !== 0 ? `${(((c - a) / a) * 100).toFixed(1)}%` : "n/a");

console.log("## 对照表（验收锚：loop-lag P95 降幅 ≥30% 且 downtime p95 ≤ 基线×1.05）\n");
console.log("| 指标 | 基线(pre-B2+B2③) | dev tip(含B2) | 比值/变化 |");
console.log("|---|---|---|---|");
console.log(`| downtime per-round p95 中位 | ${bR95}ms | ${tR95}ms | ${pct(bR95, tR95)} |`);
console.log(`| downtime per-round p50 中位 | ${bR50}ms | ${tR50}ms | ${pct(bR50, tR50)} |`);
console.log(`| loop-lag 拍 p95 中位 | ${bL95}ms | ${tL95}ms | ${pct(bL95, tL95)} ←主锚 |`);
console.log(`| loop-lag 拍 max | ${bLmax}ms | ${tLmax}ms | ${pct(bLmax, tLmax)} |`);

if (ledger.length) {
  console.log("\n## 台账带标记复核（load>10 轮应标 contaminated）\n");
  const bad = ledger.filter((r) => r.load1 && r.load1 > 10);
  console.log(`- 台账行 ${ledger.length}，load>10 轮 ${bad.length}${bad.length ? "：" + bad.map((r) => r.round).join(",") : ""}`);
  for (const side of ["base", "devtip"]) {
    const rows = ledger.filter((r) => r.side === side && !(r.load1 > 10));
    if (rows.length >= 2) {
      const r95 = med(rows.map((r) => r.p95));
      console.log(`- ${side} 剔除 load>10 后 p95 中位：${r95}ms（n=${rows.length}）`);
    }
  }
}
