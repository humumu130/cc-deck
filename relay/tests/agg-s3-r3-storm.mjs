// S3-R3 压测面 P95 提取/对照脚本（DEV-138）：解析两侧 bench log，出对照表。
//   node agg-s3-r3-storm.mjs <base-combined.log> <devtip-combined.log> <base-ledger.jsonl> <devtip-ledger.jsonl>
// 解析面：
//   [s3r3-storm] round=N/.. mode=.. wallMs=.. dt n=.. p50=.. p95=.. max=.. → per-round downtime
//   [loop-lag] .. p50=..ms p95=..ms p99=..ms max=..ms → B2③ 15s 拍全程序列（label window=60s 为探针硬编码文案）
//   == s3r3-storm 汇总 == 后的 inproc 行 → 终值对账
// 读数口径（重要）：
//   - 风暴轮间含 20-60s 抖动空档——拍 p95 被空档稀释（低 p95 高 max 形态）；主锚改看
//     「拍 max 分布」（每轮最差滞胀必然落进某拍 max）＋拍 p99/p95 双列；
//   - downtime per-round p95 为轮中位的主对照（8 手机/轮，SNAPSHOT/replay 交替）；
//   - 段（seg）级 load 分带：台账按 30s 一拍记 load1，轮行无时间戳——分带粒度=段。
import { readFileSync } from "node:fs";

const [baseLog, tipLog, baseLedgerPath, tipLedgerPath] = process.argv.slice(2);
if (!baseLog || !tipLog) {
  console.error("usage: node agg-s3-r3-storm.mjs <base.log> <devtip.log> [base.ledger.jsonl] [devtip.ledger.jsonl]");
  process.exit(1);
}

const parseLedger = (path) => {
  if (!path) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
};

const parse = (path) => {
  const rounds = [];
  const lagBeats = [];
  let summaryLines = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/\[s3r3-storm\] round=(\d+)\/\d+ mode=(\w+) wallMs=(\d+) dt n=(\d+) p50=(\d+) p95=(\d+) max=(\d+)/);
    if (m) {
      rounds.push({ round: +m[1], mode: m[2], wallMs: +m[3], n: +m[4], p50: +m[5], p95: +m[6], max: +m[7] });
      continue;
    }
    const l = line.match(/\[loop-lag\] window=\S+ count=(\d+) p50=([\d.]+)ms p95=([\d.]+)ms p99=([\d.]+)ms max=([\d.]+)ms/);
    if (l) { lagBeats.push({ count: +l[1], p50: +l[2], p95: +l[3], p99: +l[4], max: +l[5] }); continue; }
    if (line.includes("loop-lag(inproc)") || line.includes("downtime(all rounds)") || line.includes("downtime replay+snapshot")) summaryLines.push(line.trim());
  }
  return { rounds, lagBeats, summaryLines };
};

const q = (arr, pct) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((pct / 100) * s.length))];
};
const med = (arr) => q(arr, 50);
const fmt = (v) => (Number.isFinite(v) ? (v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${v}ms`) : "n/a");
const pct = (a, c) => (Number.isFinite(a) && a !== 0 ? `${(((c - a) / a) * 100).toFixed(1)}%` : "n/a");

const sides = {
  base: { ...parse(baseLog), ledger: parseLedger(baseLedgerPath) },
  devtip: { ...parse(tipLog), ledger: parseLedger(tipLedgerPath) },
};

console.log("# S3-R3 压测面对照（agg-s3-r3-storm 输出）\n");
for (const [name, d] of Object.entries(sides)) {
  const r95 = d.rounds.map((r) => r.p95);
  const r50 = d.rounds.map((r) => r.p50);
  const b95 = d.lagBeats.map((b) => b.p95);
  const b99 = d.lagBeats.map((b) => b.p99);
  const bmax = d.lagBeats.map((b) => b.max);
  const segs = [...new Set(d.ledger.map((r) => r.seg))].sort();
  console.log(`## ${name}（rounds=${d.rounds.length}，拍数=${d.lagBeats.length}，段=${segs.join(",") || "n/a"}）`);
  if (segs.length) {
    for (const s of segs) {
      const ls = d.ledger.filter((r) => r.seg === s && Number.isFinite(r.load1)).map((r) => r.load1);
      if (ls.length) console.log(`- seg${s} load1: med=${med(ls).toFixed(1)} min=${Math.min(...ls).toFixed(1)} max=${Math.max(...ls).toFixed(1)}（n=${ls.length}）`);
    }
  }
  console.log(`- downtime/轮 p95 序列：${r95.join(", ")}`);
  console.log(`- downtime/轮 p50 序列：${r50.join(", ")}`);
  console.log(`- downtime 轮中位：p50=${fmt(med(r50))} p95=${fmt(med(r95))} max=${fmt(Math.max(...(r95.length ? d.rounds.map((r) => r.max) : [NaN])))}`);
  if (b95.length) {
    console.log(`- 拍 p95：med=${fmt(med(b95))} p95=${fmt(q(b95, 95))} max=${fmt(Math.max(...b95))}`);
    console.log(`- 拍 p99：med=${fmt(med(b99))} p95=${fmt(q(b99, 95))} max=${fmt(Math.max(...b99))}`);
    console.log(`- 拍 max：med=${fmt(med(bmax))} max=${fmt(Math.max(...bmax))} ←主锚（空档稀释下的最差滞胀）`);
  }
  for (const s of d.summaryLines) console.log(`- ${s}`);
  console.log("");
}

const b = sides.base, t = sides.devtip;
const bR95 = med(b.rounds.map((r) => r.p95));
const tR95 = med(t.rounds.map((r) => r.p95));
const bR50 = med(b.rounds.map((r) => r.p50));
const tR50 = med(t.rounds.map((r) => r.p50));
const bLmaxMed = b.lagBeats.length ? med(b.lagBeats.map((x) => x.max)) : NaN;
const tLmaxMed = t.lagBeats.length ? med(t.lagBeats.map((x) => x.max)) : NaN;
const bLmaxMax = b.lagBeats.length ? Math.max(...b.lagBeats.map((x) => x.max)) : NaN;
const tLmaxMax = t.lagBeats.length ? Math.max(...t.lagBeats.map((x) => x.max)) : NaN;
const bL99 = b.lagBeats.length ? med(b.lagBeats.map((x) => x.p99)) : NaN;
const tL99 = t.lagBeats.length ? med(t.lagBeats.map((x) => x.p99)) : NaN;
const bL95 = b.lagBeats.length ? med(b.lagBeats.map((x) => x.p95)) : NaN;
const tL95 = t.lagBeats.length ? med(t.lagBeats.map((x) => x.p95)) : NaN;

console.log("## 对照表（验收锚：loop-lag P95 降幅 ≥30% 且 downtime p95 ≤ 基线×1.05）\n");
console.log("| 指标 | 基线(pre-B2+B2③) | dev tip(含B2) | 变化 |");
console.log("|---|---|---|---|");
console.log(`| downtime/轮 p95 中位 | ${fmt(bR95)} | ${fmt(tR95)} | ${pct(bR95, tR95)} |`);
console.log(`| downtime/轮 p50 中位 | ${fmt(bR50)} | ${fmt(tR50)} | ${pct(bR50, tR50)} |`);
console.log(`| 拍 p95 中位（稀释口径，参考） | ${fmt(bL95)} | ${fmt(tL95)} | ${pct(bL95, tL95)} |`);
console.log(`| 拍 p99 中位 | ${fmt(bL99)} | ${fmt(tL99)} | ${pct(bL99, tL99)} |`);
console.log(`| 拍 max 中位 ←loop-lag 主锚 | ${fmt(bLmaxMed)} | ${fmt(tLmaxMed)} | ${pct(bLmaxMed, tLmaxMed)} |`);
console.log(`| 拍 max 极值 | ${fmt(bLmaxMax)} | ${fmt(tLmaxMax)} | ${pct(bLmaxMax, tLmaxMax)} |`);
console.log("");
console.log(`注：拍=CloudClient B2③ 15s 一拍（CCR_LOOP_LAG_MS=15000，行内 window=60s 为探针硬编码文案）；轮间 20-60s 空档稀释 p95/p99——max 列为主锚（每轮最差滞胀必入某拍 max）。`);
