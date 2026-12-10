// #399/#237 输出物原生下载（saveToDownloads）断言锁。
// 跑法：npx tsx scripts/test-artdl.ts（artpool 零依赖纯 TS，直跑——与
// test-e-artifacts-entry.ts 同范式：测的就是跑的）。
//
// 来源：0.6.3 同号重发线 816b1b76（#237）未回流 dev（issue #399 选项 A 补移植，
// 2026-12-10 语义重放）。原生层（MediaStore.Downloads IS_PENDING 流程）在 Kotlin
// 侧无 node 测试面；此处锁 JS 侧可纯化的四件事，红绿证锚在导出面——移植前
// `import { artMimeOf, dlToggle, dlGroupToggle, dlSummary, dlNameSafe }` 即失败：
//   D1 下载 mime 映射（artMimeOf：五级 ArtViewData → 分享/下载同尺单口径）
//   D2 多选勾选纯函数（dlToggle/dlGroupToggle：单件翻转、整组同进退、半选补齐）
//   D3 批次汇总文案（dlSummary：全成/部分成两态）
//   D4 落点名净化（dlNameSafe：非法字符替换、尾截、空回落）
// 断言器内置（不依赖 node:assert——脚本与主代码同一 tsconfig 严检）。
import { artMimeOf, dlGroupToggle, dlNameSafe, dlSummary, dlToggle } from "../src/artpool";
import type { ArtViewData } from "../src/artpool";

let pass = 0;
const fail: string[] = [];
function ok(label: string, fn: () => void) {
  try {
    fn();
    pass++;
    console.log(`  ok ${label}`);
  } catch (e) {
    fail.push(label);
    console.log(`FAIL ${label}: ${e instanceof Error ? e.message : e}`);
  }
}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

// ---------- fixtures ----------

const v: Record<Exclude<ArtViewData["kind"], never>, ArtViewData> = {
  img: { kind: "img", name: "a.png", uri: "file:///x/a.png", size: 1 },
  html: { kind: "html", name: "a.html", text: "<p/>", size: 1 },
  md: { kind: "md", name: "a.md", text: "# t", size: 1 },
  txt: { kind: "txt", name: "a.txt", text: "t", size: 1 },
  sys: { kind: "sys", name: "a.pdf", uri: "file:///x/a.pdf", mime: "application/pdf", size: 1 },
};

// ---------- D1 mime 映射（下载与分享单口径） ----------

console.log("D1 artMimeOf 下载 mime 映射");
ok("D1.1 sys 透传原 mime", () => check(artMimeOf(v.sys) === "application/pdf", "sys 应透传 mime"));
ok("D1.2 img → image/*", () => check(artMimeOf(v.img) === "image/*", "img 应映射 image/*"));
ok("D1.3 html → text/html", () => check(artMimeOf(v.html) === "text/html", "html 应映射 text/html"));
ok("D1.4 md → text/markdown", () => check(artMimeOf(v.md) === "text/markdown", "md 应映射 text/markdown"));
ok("D1.5 txt → text/plain", () => check(artMimeOf(v.txt) === "text/plain", "txt 应映射 text/plain"));

// ---------- D2 多选勾选（null=非多选模式直通） ----------

console.log("D2 dlToggle/dlGroupToggle 多选勾选");
ok("D2.1 非多选（null）→ 不变", () => check(dlToggle(null, "a") === null, "null 应直通"));
ok("D2.2 勾选未选 → 加", () => check(dlToggle(new Set(["a"]), "b")?.has("b") === true, "应加入 b"));
ok("D2.3 再点已选 → 删", () => check(dlToggle(new Set(["a", "b"]), "b")?.has("b") === false, "应移除 b"));
ok("D2.4 不改原 Set（纯函数）", () => {
  const orig = new Set(["a"]);
  dlToggle(orig, "b");
  check(orig.size === 1 && orig.has("a"), "原 Set 不应被改写");
});
ok("D2.5 整组勾（空选 → 全加）", () => {
  const r = dlGroupToggle(new Set(), ["a", "b"]);
  check(r?.has("a") === true && r?.has("b") === true, "部分/零选点组=补齐全组");
});
ok("D2.6 整组取消（全选 → 全删）", () => {
  const r = dlGroupToggle(new Set(["a", "b"]), ["a", "b"]);
  check(r?.size === 0, "全选态点组=取消整组");
});
ok("D2.7 半选补齐（– 态点组=补全）", () => {
  const r = dlGroupToggle(new Set(["a", "x"]), ["a", "b"]);
  check(r?.has("a") === true && r?.has("b") === true && r?.has("x") === true, "半选应补齐且不动组外");
});
ok("D2.8 非多选（null）组 → 不变", () => check(dlGroupToggle(null, ["a"]) === null, "null 应直通"));

// ---------- D3 批次汇总文案 ----------

console.log("D3 dlSummary 批次汇总");
ok("D3.1 全成", () => check(dlSummary(3, 3) === "✓ 已下载 3 个文件到 下载/CC Deck/", "全成文案"));
ok("D3.2 部分成", () => check(dlSummary(2, 5) === "下载完成 2/5，失败项可点开单独重试", "部分成文案"));
ok("D3.3 零成仍报数不炸", () => check(dlSummary(0, 2) === "下载完成 0/2，失败项可点开单独重试", "零成文案"));
ok("D3.4 空批次=全成形", () => check(dlSummary(0, 0) === "✓ 已下载 0 个文件到 下载/CC Deck/", "0/0 按全成（调用方空批不触发）"));

// ---------- D4 落点名净化（与原生侧 sanitize 同尺） ----------

console.log("D4 dlNameSafe 落点名净化");
ok("D4.1 非法字符替换 _", () => check(dlNameSafe('a<b>:"c|d?e*f/g\\h') === "a_b___c_d_e_f_g_h", "Windows 非法字符全换 _"));
ok("D4.2 尾截 80（防 MediaStore 长名）", () => {
  const r = dlNameSafe("x".repeat(120));
  check(r.length === 80, `应截到 80，实得 ${r.length}`);
});
ok("D4.3 空串 → 回落 artifact", () => check(dlNameSafe("") === "artifact", "空名应回落"));
ok("D4.3b 全非法字符 → 替换为 _（非空，0.6.3 原语义）", () => check(dlNameSafe("???") === "___", "全非法字符应替换为下划线"));
ok("D4.4 普通名原样", () => check(dlNameSafe("夜间报告.html") === "夜间报告.html", "合法名不动"));

// ---------- 汇总 ----------

console.log(`\n${pass} passed, ${fail.length} failed`);
if (fail.length) {
  console.log("FAILED:", fail.join(", "));
  process.exit(1);
}
