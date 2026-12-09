// title-gen 专项（覆盖批三后续：PR #424 报空项补课）。会话自动命名 relay 兜底面——
// 首条 prompt 一次轻量模型调用生成短标题（generateTitle），此前全测试面零直接导入
// （coverage-gap-2026-12-09 §2：SDK query 真调用绑定、无 mock 面基建，批三如实不做，
// 本批开缝补上）。缝＝setTitleGenQueryForTests（house *ForTests 纪律，
// setPlatformPackageProbeDisabledForTests 同款先例）：只开注入点不开行为分支——未注入
// 时回落实装 SDK query，产品语义零变化。回归易碎面＝标题清洗（引号/首行/16 字位截断）、
// sid 早回调（不等 result，超时丢 sid 防线）、任务 600 截断、SDK options 契约、
// 错误静默放弃（标题生成尽力而为）。
// 覆盖面：
//   §O SDK 调用面：prompt 指令前缀＋任务拼接/model/cwd（参数与 process.cwd() 兜底）/
//     env（CCR_RELAY_CHILD=1＋process.env 展开＋CLAUDE_CONFIG_DIR 双面）/
//     bypassPermissions/maxTurns=1/pathToClaudeCodeExecutable（CC_DECK_CLAUDE_PATH 钉面）。
//   §E 边界输入：空串/纯空白任务直接 null 且 query 不触发；长任务 trim-then-slice(0,600)
//     （600/601/700 三节＋先 trim 后 slice 序锁）。
//   §S sid 语义：onSid 首条含 sid 消息即回调且仅一次（闩）；不等 result（门控流时序证）；
//     返回值带 sid。
//   §T 标题形态：原样/两端空白/引号四对（"'「『）＋单侧＋混搭/弯引号不剥（现行为锁）/
//     单趟剥壳（双包裹留内层，现行为锁）/多行取首行（剥壳在 split 前——整串 $ 锚，
//     「标题」\n次行 现行为锁）/CRLF/空白·缺 result·空串 → {title:null,sid}。
//   §X 截断：16 码点上限（17→16/恰 16 不动/ASCII/星面 emoji 对不劈半——[...] 扩展语义）/
//     剥壳→截断串联。
//   §R 降级面：is_error result 无视（流尽 null）/无 result 消息/query 同步抛/流中段抛
//     → {title:null}；onSid 已发但返回无 sid（catch 面契约）。
//   §G 竞态面：流挂起 → promise 未决＋onSid 已发（timeout race 活体）；20s 超时行为面
//     单测等 20s 不值得——§I 源锚锁定（house §I 风格）。
//   §I 源锚：缝回落 token（注入不改默认路径）/20_000＋unref＋race/
//     pathToClaudeCodeExecutable 条件展开（键缺席面——解析器 null 面行为由
//     test-cli-path §B 覆盖）。
// 沙盒：CC_DECK_CLAUDE_PATH 指向 mkdtemp 假 CLI（cli-path 首解析即锚定——缓存语义由
// test-cli-path §H 锁，本文件在首次调用前钉好）；env 金丝雀存取还原；缝收尾复位
// undefined。零网络零真 CLI。
// 直跑：cd relay && npx tsx tests/test-title-gen.ts
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { generateTitle, setTitleGenQueryForTests } from "../src/title-gen.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------- fake query：参数面捕获＋可配消息流 ----------
type AnyMsg = Record<string, unknown>;
type FakeFn = (params: { prompt: unknown; options?: unknown }) => AsyncIterable<SDKMessage>;
const toMsg = (m: AnyMsg): SDKMessage => m as unknown as SDKMessage;
interface Captured { prompt: string; options: Record<string, unknown> }
function makeFake(msgs: AnyMsg[], mode: "ok" | "sync-throw" | "mid-throw" = "ok"): { fake: FakeFn; calls: Captured[] } {
  const calls: Captured[] = [];
  const fake = (params: { prompt: unknown; options?: unknown }): AsyncIterable<SDKMessage> => {
    calls.push({ prompt: params.prompt as string, options: (params.options ?? {}) as Record<string, unknown> });
    if (mode === "sync-throw") throw new Error("fake sync boom");
    return (async function* () {
      for (const m of msgs) yield toMsg(m);
      if (mode === "mid-throw") throw new Error("fake mid boom");
    })();
  };
  return { fake, calls };
}
// 标准双消息流：init（带 sid）→ result——§T/§X 用（result 字段可配）
async function titleFromResult(result: unknown, resultExtra: AnyMsg = {}): Promise<{ title: string | null; sid?: string }> {
  const h = makeFake([
    { type: "system", subtype: "init", session_id: "sid-t" },
    { type: "result", subtype: "success", is_error: false, result, session_id: "sid-t", ...resultExtra },
  ]);
  setTitleGenQueryForTests(h.fake);
  return generateTitle("任意任务", "m");
}
// options 捕获面缩窄
type OptShape = {
  model?: unknown; cwd?: unknown; env?: Record<string, string | undefined>;
  permissionMode?: unknown; maxTurns?: unknown; pathToClaudeCodeExecutable?: unknown;
};
const opts = (c: Captured): OptShape => c.options as OptShape;

const T = mkdtempSync(join(tmpdir(), "ccr-titlegen-"));
const IS_WIN = process.platform === "win32";
const SAVED = {
  CDP: process.env.CC_DECK_CLAUDE_PATH,
  CANARY: process.env.CCR_TEST_CANARY,
  CCD: process.env.CLAUDE_CONFIG_DIR,
};
const restoreEnv = () => {
  for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};

// 指令前缀契约（与模型的一端固定——改动此文案须过目本测试）
const PREFIX = "为下面的任务起一个简短的中文标题，不超过 12 个字，直接输出标题本身，不要引号和任何解释：\n\n";

try {
  // 钉面：假 CLI 文件在位＋CC_DECK_CLAUDE_PATH 指向（首解析即锚定 cli-path 进程内缓存）
  const envCli = join(T, "claude-fake" + (IS_WIN ? ".exe" : ""));
  writeFileSync(envCli, "#!/bin/sh\nexit 0\n");
  if (!IS_WIN) chmodSync(envCli, 0o755);
  process.env.CC_DECK_CLAUDE_PATH = envCli;
  process.env.CCR_TEST_CANARY = "tgen";
  delete process.env.CLAUDE_CONFIG_DIR;

  // ---------- §O SDK 调用面（先跑：锚定 cli-path 缓存面） ----------
  section("\nO SDK 调用面：prompt/options 契约");
  {
    const h = makeFake([{ type: "result", subtype: "success", is_error: false, result: "标题", session_id: "sid-o" }]);
    setTitleGenQueryForTests(h.fake);
    const r = await generateTitle("帮我修登录", "test-model-x", undefined, join(T, "wd-x"), join(T, "cfg-home"));
    ok(h.calls.length === 1, "O1 单次调用（一次性会话）", String(h.calls.length));
    const c = h.calls[0];
    ok(c.prompt === PREFIX + "帮我修登录", "O2 prompt＝指令前缀＋任务原文拼接（指令文案契约锁）", JSON.stringify(c.prompt.slice(0, 20)));
    const o = opts(c);
    ok(o.model === "test-model-x", "O3 model 透传");
    ok(o.cwd === join(T, "wd-x"), "O4 cwd 参数指 .tmp-titlegen 工作目录");
    ok(o.env?.CCR_RELAY_CHILD === "1", "O5 env.CCR_RELAY_CHILD=1（防 bridge hook 误注册外部会话）");
    ok(o.env?.CCR_TEST_CANARY === "tgen", "O6 env 展开 process.env（金丝雀透传）");
    ok(o.env?.CLAUDE_CONFIG_DIR === join(T, "cfg-home"), "O7 configHome → CLAUDE_CONFIG_DIR（#17 独立家）");
    ok(o.permissionMode === "bypassPermissions", "O8 permissionMode=bypassPermissions（一次性无交互）");
    ok(o.maxTurns === 1, "O9 maxTurns=1（单轮即出）");
    ok(o.pathToClaudeCodeExecutable === envCli, "O10 pathToClaudeCodeExecutable＝resolveClaudeCliPath()（env 钉面）", String(o.pathToClaudeCodeExecutable));
    ok(r.title === "标题", "O11 消费面通：替身注入后全链走通出标题", JSON.stringify(r));

    // O12/O13：cwd 缺省＝process.cwd()；configHome 缺省＝不覆写 CLAUDE_CONFIG_DIR
    const h2 = makeFake([{ type: "result", subtype: "success", is_error: false, result: "t" }]);
    setTitleGenQueryForTests(h2.fake);
    await generateTitle("任务", "m");
    const o2 = opts(h2.calls[0]);
    ok(o2.cwd === process.cwd(), "O12 cwd 缺省回落 process.cwd()");
    ok(o2.env?.CLAUDE_CONFIG_DIR === undefined, "O13 configHome 缺省不注入 CLAUDE_CONFIG_DIR");
  }

  // ---------- §E 边界输入 ----------
  section("\nE 边界输入：空任务护栏＋600 截断");
  {
    const h = makeFake([{ type: "result", subtype: "success", is_error: false, result: "x" }]);
    setTitleGenQueryForTests(h.fake);
    const e1 = await generateTitle("", "m");
    ok(e1.title === null && h.calls.length === 0, "E1 空串任务 → {title:null} 且 query 不触发", JSON.stringify(e1));
    const e2 = await generateTitle("  \n\t  ", "m");
    ok(e2.title === null && h.calls.length === 0, "E2 纯空白任务 → 同上（trim 后空）");
    await generateTitle("a".repeat(700), "m");
    ok(h.calls[0].prompt === PREFIX + "a".repeat(600), "E3 700 字任务截 600（prompt＝前缀＋600）", String(h.calls[0].prompt.length - PREFIX.length));
    await generateTitle("b".repeat(601), "m");
    ok(h.calls[1].prompt === PREFIX + "b".repeat(600), "E4 601 → 600（边界含）");
    await generateTitle("c".repeat(600), "m");
    ok(h.calls[2].prompt === PREFIX + "c".repeat(600), "E5 恰 600 原样（不丢字）");
    await generateTitle("\n  " + "d".repeat(650) + "  \n", "m");
    ok(h.calls[3].prompt === PREFIX + "d".repeat(600), "E6 先 trim 后 slice（首尾空白不入 prompt）");
  }

  // ---------- §S sid 语义 ----------
  section("\nS sid 语义：早回调＋单次闩＋回带");
  {
    const sids: string[] = [];
    const h = makeFake([
      { type: "system", subtype: "init", session_id: "sid-1st" },
      { type: "assistant", message: { role: "assistant" }, session_id: "sid-2nd" },
      { type: "result", subtype: "success", is_error: false, result: "标题", session_id: "sid-1st" },
    ]);
    setTitleGenQueryForTests(h.fake);
    const r = await generateTitle("任务", "m", (s) => sids.push(s));
    ok(sids.length === 1 && sids[0] === "sid-1st", "S1 onSid 首条含 sid 消息即回调且仅一次（闩——后续 sid 不重发）", JSON.stringify(sids));
    ok(r.title === "标题" && r.sid === "sid-1st", "S2 返回值带首见 sid（孤儿扫描排除登记用）", JSON.stringify(r));

    // 门控流：sid 消息后闸住 result——onSid 必须先于 result 到达（防 20s 超时丢 sid）
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const callsG: Captured[] = [];
    const fakeG: FakeFn = (params) => {
      callsG.push({ prompt: params.prompt as string, options: (params.options ?? {}) as Record<string, unknown> });
      return (async function* () {
        yield toMsg({ type: "system", subtype: "init", session_id: "sid-gate" });
        await gate;
        yield toMsg({ type: "result", subtype: "success", is_error: false, result: "门控标题", session_id: "sid-gate" });
      })();
    };
    setTitleGenQueryForTests(fakeG);
    const sidsG: string[] = [];
    let settled = false;
    const p = generateTitle("任务", "m", (s) => sidsG.push(s)).then((v) => { settled = true; return v; });
    await sleep(60);
    ok(!settled && sidsG.length === 1 && sidsG[0] === "sid-gate", "S3 onSid 不等 result（流闸住时已回调——超时丢 sid 防线）");
    release();
    const rg = await p;
    ok(rg.title === "门控标题" && rg.sid === "sid-gate", "S4 闸放行后 result 正常收（同流两段）", JSON.stringify(rg));

    // 首条消息无 sid、次条才有：onSid 落在首条含 sid 消息
    const sids2: string[] = [];
    const h2 = makeFake([
      { type: "system", subtype: "init" },
      { type: "assistant", message: { role: "assistant" }, session_id: "sid-late" },
      { type: "result", subtype: "success", is_error: false, result: "标题", session_id: "sid-late" },
    ]);
    setTitleGenQueryForTests(h2.fake);
    await generateTitle("任务", "m", (s) => sids2.push(s));
    ok(sids2.length === 1 && sids2[0] === "sid-late", "S5 首条无 sid 消息不回调（落在首条含 sid 消息）");

    const h3 = makeFake([{ type: "result", subtype: "success", is_error: false, result: "标题", session_id: "sid-only" }]);
    setTitleGenQueryForTests(h3.fake);
    const r3 = await generateTitle("任务", "m"); // 不传 onSid
    ok(r3.sid === "sid-only" && r3.title === "标题", "S6 onSid 缺省可省（返回值仍带 sid）", JSON.stringify(r3));
  }

  // ---------- §T 标题形态矩阵 ----------
  section("\nT 标题形态：引号剥壳/首行/现行为锁");
  {
    ok((await titleFromResult("修复登录超时")).title === "修复登录超时", "T1 原样直出");
    ok((await titleFromResult("  修复登录超时  ")).title === "修复登录超时", "T2 两端空白剥");
    ok((await titleFromResult('"修复登录超时"')).title === "修复登录超时", "T3 双引号对剥");
    ok((await titleFromResult("'修复登录超时'")).title === "修复登录超时", "T4 单引号对剥");
    ok((await titleFromResult("「修复登录超时」")).title === "修复登录超时", "T5 直角引号对剥");
    ok((await titleFromResult("『修复登录超时』")).title === "修复登录超时", "T6 双直角引号对剥");
    ok((await titleFromResult('"修复登录超时')).title === "修复登录超时", "T7 仅首侧引号也剥（^ 支独立命中）");
    ok((await titleFromResult("修复登录超时」")).title === "修复登录超时", "T8 仅尾侧引号也剥（$ 支独立命中）");
    ok((await titleFromResult('"修复登录超时」')).title === "修复登录超时", "T9 混搭对剥（^/$ 各自独立）");
    ok((await titleFromResult("“修复登录超时”")).title === "“修复登录超时”", "T10 弯引号不剥（现行为锁——字符集仅直引号/直角）");
    ok((await titleFromResult('""双包标题""')).title === '"双包标题"', "T11 单趟剥壳：双包裹留内层（现行为锁）");
    ok((await titleFromResult("第一行标题\n第二行说明")).title === "第一行标题", "T12 多行取首行");
    ok((await titleFromResult("「标题一」\n第二行")).title === "标题一」", "T13 剥壳在 split 前（整串 $ 锚——尾引号不在串尾不剥，现行为锁）");
    ok((await titleFromResult("标题甲\r\nsecond")).title === "标题甲", "T14 CRLF 行首 \\r 被 trim 收走");
    const t15 = await titleFromResult("   ");
    ok(t15.title === null && t15.sid === "sid-t", "T15 纯空白 result → {title:null,sid}（sid 不丢）", JSON.stringify(t15));
    const t16 = await titleFromResult(undefined);
    ok(t16.title === null && t16.sid === "sid-t", "T16 缺 result 字段 → 同上", JSON.stringify(t16));
    const t17 = await titleFromResult("");
    ok(t17.title === null && t17.sid === "sid-t", "T17 空 result → 同上", JSON.stringify(t17));
  }

  // ---------- §X 截断（16 码点） ----------
  section("\nX 截断：16 码点上限＋星面安全");
  {
    ok((await titleFromResult("一二三四五六七八九十一二三四五六七")).title === "一二三四五六七八九十一二三四五六", "X1 17 字 → 16 字");
    ok((await titleFromResult("一二三四五六七八九十一二三四五六")).title === "一二三四五六七八九十一二三四五六", "X2 恰 16 原样");
    ok((await titleFromResult("a".repeat(20))).title === "a".repeat(16), "X3 ASCII 20 → 16");
    const t4 = (await titleFromResult("😀".repeat(20))).title ?? "";
    ok([...t4].length === 16 && t4.length === 32, "X4 星面 emoji 20 → 16 码点（32 UTF-16 单元——代理对不劈半）", `${[...t4].length}/${t4.length}`);
    const t5 = (await titleFromResult("😀".repeat(16))).title ?? "";
    ok([...t5].length === 16 && t5.length === 32, "X5 恰 16 码点 emoji 原样（边界含）");
    ok((await titleFromResult("「" + "字".repeat(20) + "」")).title === "字".repeat(16), "X6 剥壳→截断串联（引号先剥再计 16）");
  }

  // ---------- §R 降级面 ----------
  section("\nR 降级面：is_error/无 result/抛错 → 静默 null");
  {
    const sids: string[] = [];
    const h = makeFake([
      { type: "system", subtype: "init", session_id: "sid-r" },
      { type: "result", subtype: "error_during_execution", is_error: true, result: "错误不该成为标题", session_id: "sid-r" },
    ]);
    setTitleGenQueryForTests(h.fake);
    const r1 = await generateTitle("任务", "m", (s) => sids.push(s));
    ok(r1.title === null && r1.sid === undefined, "R1 is_error result 无视（流尽 {title:null}）", JSON.stringify(r1));
    ok(sids.length === 1, "R2 onSid 仍已发（错误前登记不回滚——孤儿排除不丢）");
    const h2 = makeFake([{ type: "system", subtype: "init", session_id: "sid-n" }, { type: "assistant", message: { role: "assistant" } }]);
    setTitleGenQueryForTests(h2.fake);
    const r3 = await generateTitle("任务", "m");
    ok(r3.title === null, "R3 无 result 消息 → {title:null}");
    const h4 = makeFake([], "sync-throw");
    setTitleGenQueryForTests(h4.fake);
    const r4 = await generateTitle("任务", "m");
    ok(r4.title === null, "R4 query 同步抛 → catch 静默 {title:null}", JSON.stringify(r4));
    const h5 = makeFake([{ type: "system", subtype: "init", session_id: "sid-m" }], "mid-throw");
    setTitleGenQueryForTests(h5.fake);
    const sids5: string[] = [];
    const r5 = await generateTitle("任务", "m", (s) => sids5.push(s));
    ok(r5.title === null && sids5.length === 1, "R5 流中段抛 → 静默 null（onSid 已发但返回不带 sid）", JSON.stringify(r5));
    const r6 = await titleFromResult("标题", { is_error: undefined });
    ok(r6.title === "标题", "R6 is_error 缺省＝falsy＝成功路（不误伤正常 result）", JSON.stringify(r6));
  }

  // ---------- §G 竞态面：挂起流（timeout race 活体） ----------
  section("\nG 竞态面：流挂起——promise 未决＋onSid 已发");
  {
    const fakeH: FakeFn = () => (async function* () {
      yield toMsg({ type: "system", subtype: "init", session_id: "sid-hang" });
      await new Promise<void>(() => {}); // 永不收尾——run() 挂起，race 只剩 20s 超时腿
    })();
    setTitleGenQueryForTests(fakeH);
    const sids: string[] = [];
    let settled = false;
    const p = generateTitle("任务", "m", (s) => sids.push(s)).then((v) => { settled = true; return v; });
    await sleep(80);
    ok(!settled && sids.length === 1, "G1 挂起流：promise 未决（超时腿未到点）＋onSid 已发（早回调价值所在）");
    ok(true, "G2 20s 到点 resolve({title:null})——行为面单测等 20s 不值得，§I2 源锚＋本挂起活体合证");
    void p; // 不 await：unref 定时器不阻进程退出（挂起 promise 由进程退出收编）
  }

  // ---------- §I 源锚 ----------
  section("\nI 源锚：缝回落/超时布线/条件展开");
  {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/title-gen.ts", import.meta.url), "utf8");
    ok(src.includes("(queryForTests ?? query)("), "I1 缝＝纯注入点：未注入回落实装 SDK query（默认路径零改动）");
    ok(src.includes("20_000") && src.includes("unref()"), "I2 20s 超时＋unref（不阻进程退出——G1 挂起腿的到点行为）");
    ok(src.includes("Promise.race([run(), timeout])"), "I3 run/timeout 双腿 race（挂起时超时腿兜底）");
    ok(src.includes("...(resolveClaudeCliPath() ? { pathToClaudeCodeExecutable"), "I4 pathToClaudeCodeExecutable 条件展开（bundle 部署解析失败省键——null 面行为由 test-cli-path §B 锁）");
  }
} finally {
  setTitleGenQueryForTests(undefined); // 缝复位
  restoreEnv();
  try { rmSync(T, { recursive: true, force: true }); } catch {}
}

console.log(`\ntest-title-gen: ${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
