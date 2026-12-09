// 覆盖批二·commands 域独立单测（coverage 批，先例 PR #417 范式）：
// commands/* 八件 mixin 此前只有集成覆盖（真 SessionManager＋ws 链：w1b/m12/dispatch/
// bridge/cloud 等件），mixin 胶水层（ACK 形状/校验序/禁行面直通）与随迁纯助手
// （peerKind/sanitizeImages/sanitizeFiles/isManagedMode）零直接单测；
// COMMAND_CLOUD_INFO 全仓零覆盖（任何测试件未出现）。本件以最小 fake mgr 直挂
// createXxxCommands 工厂逐命令核验——单测口径＝隔离 SessionManager 只测命令层胶水。
// 边界：不改产品码；action=start/verify（拉 tmux pane）与 role_default 预置降级
//（engine-catalog 环境依赖）不在此面，由 test-engine-login/test-75w 等既有件承接。
// 沙盒：全 fake mgr＋mkdtemp，零口绑定零 spawn 零网络；直跑 npx tsx tests/test-commands-units.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createPairingCommands, peerKind } from "../src/commands/pairing-commands.js";
import { createSessionCommands } from "../src/commands/session-commands.js";
import { createMiscCommands, isManagedMode, PERM_MODE_ZH, sanitizeImages, sanitizeFiles } from "../src/commands/misc-commands.js";
import { createNotifyCommands } from "../src/commands/notify-commands.js";
import { createEngineCommands } from "../src/commands/engine-commands.js";
import { createCloudCommands } from "../src/commands/cloud-commands.js";
import { createBoardCommands } from "../src/commands/board-commands.js";
import { createXmsgCommands } from "../src/commands/xmsg-commands.js";
import { devId } from "../src/e2e.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const mkCmd = (type: string, payload: unknown, id = "cid-1"): { command_id: string; type: string; payload: unknown } => ({ command_id: id, type, payload });

const DATA = mkdtempSync(join(tmpdir(), "ccr-cmd-units-"));
const ORG = mkdtempSync(join(tmpdir(), "ccr-cmd-units-org-"));
process.env.CCR_ORG_DIR = ORG;              // findGroup 兜底隔离（不触生产 org 档）
process.env.CCR_PERMISSION_POLICY = "off";   // P81-9 生产现态：策略 off → COMMAND_CREATE 走旧直通
process.env.CCR_XMSG = "1";                  // xmsg 命令面开启（call-time 读 env）
const savedXmsg = process.env.CCR_XMSG;

// ---------- §A misc 纯助手（随迁单源，此前零直接单测） ----------
section("\nA misc-commands 纯助手：isManagedMode/PERM_MODE_ZH/sanitizeImages/sanitizeFiles");
{
  ok(isManagedMode("default") && isManagedMode("acceptEdits") && isManagedMode("plan") && isManagedMode("bypassPermissions"), "isManagedMode 四合法档全过");
  ok(!isManagedMode("skip") && !isManagedMode("") && !isManagedMode(undefined) && !isManagedMode(1), "isManagedMode 非法值全拒（skip 关键：CLI 回报镜像面）");
  ok(Object.keys(PERM_MODE_ZH).length === 4 && Object.values(PERM_MODE_ZH).every((v) => v && !/^[a-z_]+$/.test(v)), "PERM_MODE_ZH 恰四键且全中文文案");
  ok(sanitizeImages(undefined) === undefined && sanitizeImages("x") === undefined && sanitizeImages([]) === undefined, "sanitizeImages 非数组/空数组 → undefined");
  ok(JSON.stringify(sanitizeImages(["a", "", "b"])) === JSON.stringify(["a", "b"]), "sanitizeImages 空串剔除");
  ok((sanitizeImages(["1", "2", "3", "4", "5", "6"]) as string[]).length === 4, "sanitizeImages 最多 4 张（第 5 张起剔除）");
  ok(sanitizeImages(["x".repeat(8 * 1024 * 1024 + 1)]) === undefined, "sanitizeImages 单张超 8MB 剔除（超限项剔除非整单拒收）");
  ok((sanitizeImages([`i${"x".repeat(1024)}`, "y"]) as string[])[0].length === 1025, "sanitizeImages 8MB 内保留");
  ok(sanitizeFiles(undefined) === undefined && sanitizeFiles([]) === undefined, "sanitizeFiles 非数组/空数组 → undefined");
  ok(sanitizeFiles([null, 5, { name: "a" }, { b64: "" }]) === undefined, "sanitizeFiles 缺 b64/非对象项全剔 → undefined");
  const big = "z".repeat(28 * 1024 * 1024 + 1);
  ok((sanitizeFiles([{ name: "ok", b64: "abc" }, { name: "big", b64: big }]) as { name: string }[]).length === 1, "sanitizeFiles 超 28MB 单个剔除");
  const three = sanitizeFiles([{ name: 1, b64: "a" }, { name: "B", b64: "b" }, { name: "C", b64: "c" }, { name: "D", b64: "d" }]) as { name: string }[];
  ok(three.length === 2 && three[0].name === "" && three[1].name === "B", "sanitizeFiles 最多 2 个＋非串 name 归空串（现行为锁）");
}

// ---------- §B misc 命令胶水（fake mgr） ----------
section("\nB misc-commands 胶水：PERM/EXT 族/REFRESH_TODOS/TODO_HIDE/ALLOW_RULE_REMOVE");
{
  const logs: string[] = [];
  const emitted: string[] = [];
  let stopMode = false; let sdkErr: string | null = null;
  const live = {
    state: { external: false, session_id: "s1", permission_mode: undefined as string | undefined },
    agent: { setPermissionMode: async (m: string) => { if (stopMode) throw new Error(sdkErr ?? "boom"); live.state.permission_mode = m; } },
  };
  const managed = { state: { external: false, session_id: "s1", todos: [{ content: "t1" }] }, agent: { sendMessage: (m: string) => logs.push(m) } };
  let extInputR: { ok: boolean; error?: string } = { ok: true };
  const extCalls: unknown[][] = [];
  const misc = createMiscCommands({
    requireLive: () => live,
    require: () => managed,
    pushExternalLog: (_sid: string, _kind: string, text: string) => logs.push(text),
    emitUpdated: () => emitted.push("updated"),
    setRemoteMode: (sid: string, en: boolean) => logs.push(`remote:${sid}:${en}`),
    bridge: { extInput: (...a: unknown[]) => { extCalls.push(a); return extInputR; }, extStop: () => ({ ok: true }), refreshTodos: () => ({ ok: true, error: undefined }), hideTodo: () => ({ ok: false, error: "不在清单" }) },
    holdNudgeScan: (t: string) => logs.push(`nudge:${t}`),
    pollTaskStore: (f: boolean) => logs.push(`poll:${f}`),
    setTodos: (sid: string, t: unknown[]) => logs.push(`todos:${sid}:${t.length}`),
    allowRules: { remove: () => false },
  });
  const ack1 = misc.COMMAND_PERM(mkCmd("COMMAND_PERM", { session_id: "s1", mode: "acceptEdits" }), "u") as { ok: boolean };
  await wait(20);
  ok(ack1.ok === true && live.state.permission_mode === "acceptEdits", "COMMAND_PERM 合法档 → ok＋state.permission_mode 立档");
  ok(logs.some((l) => l.includes("自动接受编辑")), "COMMAND_PERM 成功记日志（PERM_MODE_ZH 文案）");
  const ack2 = misc.COMMAND_PERM(mkCmd("COMMAND_PERM", { session_id: "s1", mode: "skip" }), "u") as { ok: boolean; error?: string };
  ok(ack2.ok === false && !!ack2.error?.includes("未知权限模式"), "COMMAND_PERM 未知档拒（含 skip——不进 isManagedMode 即拒）");
  live.state.external = true;
  const ack3 = misc.COMMAND_PERM(mkCmd("COMMAND_PERM", { session_id: "s1", mode: "default" }), "u") as { ok: boolean; error?: string };
  ok(ack3.ok === false && ack3.error === "外部会话不支持权限模式切换", "COMMAND_PERM 外部会话拒");
  live.state.external = false;
  stopMode = true; sdkErr = "not launched with --dangerously-skip-permissions";
  misc.COMMAND_PERM(mkCmd("COMMAND_PERM", { session_id: "s1", mode: "bypassPermissions" }), "u");
  await wait(20);
  ok(logs.some((l) => l.includes("跳过档不可用")), "COMMAND_PERM SDK 硬约束报错翻译人话（#217）");
  sdkErr = "raw net error";
  misc.COMMAND_PERM(mkCmd("COMMAND_PERM", { session_id: "s1", mode: "default" }), "u");
  await wait(20);
  ok(logs.some((l) => l.includes("raw net error")), "COMMAND_PERM 其余错误原文透传");
  stopMode = false;

  const ack4 = misc.COMMAND_EXT_MODE(mkCmd("COMMAND_EXT_MODE", { session_id: "s1", enabled: true }), "u") as { ok: boolean; error?: string };
  ok(ack4.ok === false && ack4.error === "not an external session", "COMMAND_EXT_MODE 托管会话拒");
  managed.state.external = true;
  const ack5 = misc.COMMAND_EXT_MODE(mkCmd("COMMAND_EXT_MODE", { session_id: "s1", enabled: false }), "u") as { ok: boolean };
  ok(ack5.ok === true && logs.some((l) => l === "remote:s1:false"), "COMMAND_EXT_MODE 外部会话 → setRemoteMode 透传");
  const ack6 = misc.COMMAND_EXT_INPUT(mkCmd("COMMAND_EXT_INPUT", { session_id: "s1", text: "催一下", images: ["i1", "i2", "i3", "i4", "i5"], files: [{ name: "f", b64: "Zm9v" }] }), "u") as { ok: boolean };
  ok(ack6.ok === true, "COMMAND_EXT_INPUT 外部会话经 bridge 注入 ok");
  const last = extCalls[extCalls.length - 1] as unknown[];
  ok(Array.isArray(last[2]) && (last[2] as string[]).length === 4 && Array.isArray(last[3]) && (last[3] as unknown[]).length === 1, "COMMAND_EXT_INPUT images/files 经 sanitize 后下发（5→4 张）");
  ok(logs.some((l) => l === "nudge:催一下"), "COMMAND_EXT_INPUT 用户催收关键词检测挂接（W-ORG-DEFECTS 件3）");
  extInputR = { ok: false, error: "queue full" };
  const ack7 = misc.COMMAND_EXT_INPUT(mkCmd("COMMAND_EXT_INPUT", { session_id: "s1", text: "x" }), "u") as { ok: boolean; error?: string };
  ok(ack7.ok === false && ack7.error === "queue full", "COMMAND_EXT_INPUT bridge 失败透传");
  extInputR = { ok: true };
  managed.state.external = false;
  const ack8 = misc.COMMAND_EXT_INPUT(mkCmd("COMMAND_EXT_INPUT", { session_id: "s1", text: "x" }), "u") as { ok: boolean; error?: string };
  ok(ack8.ok === false && ack8.error === "托管会话请使用 COMMAND_MESSAGE", "COMMAND_EXT_INPUT 托管会话指路 COMMAND_MESSAGE");
  const ack9 = misc.COMMAND_EXT_STOP(mkCmd("COMMAND_EXT_STOP", { session_id: "s1" }), "u") as { ok: boolean; error?: string };
  ok(ack9.ok === false && ack9.error === "托管会话请使用 COMMAND_STOP", "COMMAND_EXT_STOP 托管会话指路 COMMAND_STOP");
  managed.state.external = true;
  const ack10 = misc.COMMAND_EXT_STOP(mkCmd("COMMAND_EXT_STOP", { session_id: "s1" }), "u") as { ok: boolean };
  ok(ack10.ok === true, "COMMAND_EXT_STOP 外部会话 bridge.extStop ok");
  const ack11 = misc.COMMAND_REFRESH_TODOS(mkCmd("COMMAND_REFRESH_TODOS", { session_id: "s1" }), "u") as { ok: boolean };
  ok(ack11.ok === true, "COMMAND_REFRESH_TODOS 外部 bridge.refreshTodos ok");
  managed.state.external = false;
  const ack12 = misc.COMMAND_REFRESH_TODOS(mkCmd("COMMAND_REFRESH_TODOS", { session_id: "s1" }), "u") as { ok: boolean };
  ok(ack12.ok === true && logs.some((l) => l === "poll:true") && logs.some((l) => l === "todos:s1:1"), "COMMAND_REFRESH_TODOS 托管 → pollTaskStore(force)+setTodos 重发（#206 任务目录权威源）");
  const ack13 = misc.COMMAND_TODO_HIDE(mkCmd("COMMAND_TODO_HIDE", { session_id: "s1", content: "   " }), "u") as { ok: boolean; error?: string };
  ok(ack13.ok === false && ack13.error === "content 不能为空", "COMMAND_TODO_HIDE 空 content 拒");
  managed.state.external = true;
  const ack14 = misc.COMMAND_TODO_HIDE(mkCmd("COMMAND_TODO_HIDE", { session_id: "s1", content: "旧任务" }), "u") as { ok: boolean; error?: string };
  ok(ack14.ok === false && ack14.error === "不在清单", "COMMAND_TODO_HIDE 外部走 bridge.hideTodo 结果透传");
  const ack15 = misc.COMMAND_ALLOW_RULE_REMOVE(mkCmd("COMMAND_ALLOW_RULE_REMOVE", { id: "nope" }), "u") as { ok: boolean; error?: string };
  ok(ack15.ok === false && ack15.error === "no such rule", "COMMAND_ALLOW_RULE_REMOVE 无此规则 ok:false（#212）");
}

// ---------- §C session-commands 胶水（CREATE/MODEL/DELETE/RENAME/ANSWER/STOP） ----------
section("\nC session-commands 胶水：CREATE 校验序/MODEL 矩阵/DELETE 幂等/RENAME 落盘/ANSWER/STOP");
{
  let createCalls: unknown[] = [];
  const sessMap = new Map<string, unknown>();
  const mkMgr = (extra: Record<string, unknown> = {}) => ({
    cfg: { dataDir: DATA, port: 8787 },
    sessions: sessMap,
    create: (...a: unknown[]) => { createCalls = a; return "sess-new-1"; },
    require: (sid: string) => { const s = sessMap.get(sid); if (!s) throw new Error(`会话不存在: ${sid}`); return s; },
    requireLive: (sid: string) => { const s = sessMap.get(sid); if (!s) throw new Error(`会话不存在: ${sid}`); return s; },
    bus: { emit: (...a: unknown[]) => busEmits.push(a) },
    titleOverrides: {} as Record<string, string>,
    deleteSession: () => true,
    ...extra,
  });
  const busEmits: unknown[][] = [];
  const mgr = mkMgr();
  const sc = createSessionCommands(mgr);

  const c1 = sc.COMMAND_CREATE(mkCmd("COMMAND_CREATE", { cwd: "/tmp/x", prompt: "hi", engine: "bogus" }), "u") as { ok: boolean; error?: string };
  ok(c1.ok === false && c1.error === "未知引擎: bogus", "COMMAND_CREATE 未知引擎拒（isSessionEngine 词表）");
  const c2 = sc.COMMAND_CREATE(mkCmd("COMMAND_CREATE", { cwd: "/tmp/x", prompt: "hi", selection_source: "magic" }), "u") as { ok: boolean; error?: string };
  ok(c2.ok === false && !!c2.error?.includes("无效 selection_source"), "COMMAND_CREATE 非法 selection_source 拒（词表回显）");
  const c3 = sc.COMMAND_CREATE(mkCmd("COMMAND_CREATE", { cwd: "/tmp/x", prompt: "hi" }), "u") as { ok: boolean; session_id?: string; permission?: unknown };
  ok(c3.ok === true && c3.session_id === "sess-new-1" && createCalls.length === 5 && createCalls[2] === undefined, "COMMAND_CREATE 缺省路 → mgr.create(cwd, prompt, pm=undefined, autoMkdir, {})＋ACK session_id（P81 off 三键形态）");
  ok(!("permission" in c3) && !("engine" in c3), "COMMAND_CREATE ACK 无 permission/engine 键（kill-switch off 形状）");
  const c4 = sc.COMMAND_CREATE(mkCmd("COMMAND_CREATE", { cwd: "/tmp/x", prompt: "hi", permissionMode: "bypassPermissions" }), "u") as { ok: boolean };
  ok(c4.ok === true && createCalls[2] === "bypassPermissions", "COMMAND_CREATE 勾选跳过 → pm=bypassPermissions 透传（其余值归 undefined）");
  const c5 = sc.COMMAND_CREATE(mkCmd("COMMAND_CREATE", { cwd: "/tmp/x", prompt: "hi", permissionMode: "default" }), "u") as { ok: boolean };
  ok(c5.ok === true && createCalls[2] === undefined, "COMMAND_CREATE 非 bypass 档 pm 归 undefined（旧直通口径）");

  const sentMsgs: string[] = [];
  const sModel = { state: { session_id: "sm", external: false, engine: undefined as string | undefined, model: undefined as string | undefined, updated_at: 0, status: "DONE", action_summary: "", stats: {} }, agent: { ended: false, sendMessage: (m: string) => sentMsgs.push(m) } };
  sessMap.set("sm", sModel);
  const mgr2 = mkMgr({ pushExternalLog: () => {}, emitUpdated: () => {} });
  const sc2 = createSessionCommands(mgr2);
  const m1 = sc2.COMMAND_MODEL(mkCmd("COMMAND_MODEL", { session_id: "sm", model: "bad name!" }), "u") as { ok: boolean; error?: string };
  ok(m1.ok === false && m1.error === "无效模型名", "COMMAND_MODEL 非法名拒（^\\w./- 1-80 词表）");
  const m2 = sc2.COMMAND_MODEL(mkCmd("COMMAND_MODEL", { session_id: "ghost", model: "x" }), "u") as { ok: boolean; error?: string };
  ok(m2.ok === false && m2.error === "会话不存在: ghost", "COMMAND_MODEL 缺席会话带 id 报错（T10 残余收口）");
  const m3 = sc2.COMMAND_MODEL(mkCmd("COMMAND_MODEL", { session_id: "sm", model: "claude-sonnet-4[1m]" }), "u") as { ok: boolean };
  ok(m3.ok === true && sentMsgs.at(-1) === "/model claude-sonnet-4" && sModel.state.model === "claude-sonnet-4", "COMMAND_MODEL [1m] 后缀剥除＋注入 /model＋state.model 立档");
  sModel.state.engine = "codex";
  const m4 = sc2.COMMAND_MODEL(mkCmd("COMMAND_MODEL", { session_id: "sm", model: "gpt-5" }), "u") as { ok: boolean; error?: string };
  ok(m4.ok === false && !!m4.error?.includes("不支持运行时切换模型"), "COMMAND_MODEL codex 会话拒收（模型接线在 config.toml）");
  sModel.state.engine = undefined;

  const sRun = { state: { session_id: "sr", external: false, status: "WORKING" } };
  sessMap.set("sr", sRun);
  const d1 = sc2.COMMAND_DELETE(mkCmd("COMMAND_DELETE", { session_id: "sr" }), "u") as { ok: boolean; error?: string };
  ok(d1.ok === false && d1.error === "会话运行中，不能删除", "COMMAND_DELETE WORKING 态拒删");
  sessMap.delete("sr");
  let delRet = false;
  const mgr3 = mkMgr({ deleteSession: () => delRet });
  const sc3 = createSessionCommands(mgr3);
  const d2 = sc3.COMMAND_DELETE(mkCmd("COMMAND_DELETE", { session_id: "gone" }), "u") as { ok: boolean; error?: string };
  ok(d2.ok === false && !!d2.error?.includes("团队 Leader 常驻卡不可删除"), "COMMAND_DELETE deleteSession=false → Leader 常驻文案（1029 件B 人话化）");
  delRet = true;
  const d3 = sc3.COMMAND_DELETE(mkCmd("COMMAND_DELETE", { session_id: "gone" }), "u") as { ok: boolean };
  ok(d3.ok === true, "COMMAND_DELETE 目标缺席（sessions 无此卡）→ 幂等成功（#265 死卡可清）");

  const sRen = { state: { session_id: "sn", title: "", title_locked: false, updated_at: 0, status: "DONE", action_summary: "", stats: {} } };
  sessMap.set("sn", sRen);
  const r1 = sc2.COMMAND_RENAME(mkCmd("COMMAND_RENAME", { session_id: "sn", title: "   " }), "u") as { ok: boolean; error?: string };
  ok(r1.ok === false && r1.error === "标题不能为空", "COMMAND_RENAME 空标题拒");
  sc2.COMMAND_RENAME(mkCmd("COMMAND_RENAME", { session_id: "sn", title: "x".repeat(60) }), "u");
  ok(sRen.state.title.length === 40 && sRen.state.title_locked === true, "COMMAND_RENAME 长标题截 40＋title_locked 立档");
  const savedOv = JSON.parse(readFileSync(join(DATA, "title-overrides.json"), "utf-8")) as Record<string, string>;
  ok(savedOv.sn === "x".repeat(40), "COMMAND_RENAME 落盘 title-overrides.json（跨重启回放）");
  ok(busEmits.some((a) => a[1] === "SESSION_UPDATED" && (a[2] as { title: string }).title === "x".repeat(40)), "COMMAND_RENAME 广播 SESSION_UPDATED 帧完整（#271）");

  const a1 = sc2.COMMAND_ANSWER(mkCmd("COMMAND_ANSWER", { session_id: "sm", request_id: "r1", answers: ["  ", ""] }), "u") as { ok: boolean; error?: string };
  ok(a1.ok === false && a1.error === "answers 不能为空", "COMMAND_ANSWER trim/filter 后空 → 拒");
  const sAns = { state: { session_id: "sa", external: false }, agent: { answer: () => false } };
  sessMap.set("sa", sAns);
  const a2 = sc2.COMMAND_ANSWER(mkCmd("COMMAND_ANSWER", { session_id: "sa", request_id: "r1", answers: ["a", "b", "c", "d", "e"] }), "u") as { ok: boolean; error?: string };
  ok(a2.ok === false && a2.error === "no such pending request", "COMMAND_ANSWER 无挂起请求 → no such pending request");
  let stopCalled = false;
  sessMap.set("ss", { state: { session_id: "ss", external: false }, agent: { stop: async () => { stopCalled = true; } } });
  const s1 = sc2.COMMAND_STOP(mkCmd("COMMAND_STOP", { session_id: "ss" }), "u") as { ok: boolean };
  await wait(10);
  ok(s1.ok === true && stopCalled, "COMMAND_STOP → requireLive＋agent.stop 收口");
}

// ---------- §D pairing 域：peerKind 矩阵＋PAIR_START/PAIR_CODE/PEERS/PEERS_IMPORT ----------
section("\nD pairing-commands：peerKind 派生矩阵＋四命令胶水");
{
  ok(peerKind("wb-0011", { app: "CC Deck App", platform: "web" }) === "phone", "peerKind app 自报 CC Deck App → phone（标签失真修正）");
  ok(peerKind("wb-0011", { platform: "Wear OS" }) === "watch" && peerKind("wb-0011", { platform: "watchOS" }) === "watch", "peerKind platform wear/watch → watch");
  ok(peerKind("wb-0011", { platform: "iOS" }) === "phone" && peerKind("wb-0011", { platform: "Android" }) === "phone", "peerKind android/ios → phone");
  ok(peerKind("ph-0011") === "phone" && peerKind("wt-0011") === "watch", "peerKind 前缀派生兜底 ph-/wt-");
  ok(peerKind("wb-0011") === "web" && peerKind("xx-0011") === "web", "peerKind 缺省 web");

  const events: [string, unknown][] = [];
  const added: unknown[][] = [];
  const peers = new Map<string, { pubkey: string; name: string; paired_at: number; last_seen?: number; meta?: { app?: string; platform?: string } }>();
  peers.set("wb-aabb00112233", { pubkey: "PK1", name: "", paired_at: 1, meta: { app: "CC Deck App", platform: "ios" } });
  peers.set("wb-ccdd00112233", { pubkey: "PK2", name: "平板", paired_at: 2, last_seen: 99 });
  const cloud = { relayDev: "rl-relay", keypair: { publicKey: "RPK" }, addPeer: (...a: unknown[]) => { added.push(a); }, peers, importPeers: (e: unknown[]) => e.length };
  const pk43 = randomBytes(32).toString("base64").slice(0, 43); // 43 字符无填充（base64 alphabet 命中词表）
  const mgr = { cloud, cfg: { cloudUrl: "wss://bridge.example/x", cloudToken: "bt-1" }, bus: { emitTransient: (t: string, p: unknown) => events.push([t, p]) }, pairIssuer: (o: unknown) => `code:${JSON.stringify(o)}` };
  const pc = createPairingCommands(mgr);
  const p1 = pc.COMMAND_PAIR_START(mkCmd("COMMAND_PAIR_START", { pubkey: "!!short" }), "u") as { ok: boolean; error?: string };
  ok(p1.ok === false && p1.error === "bad pubkey", "COMMAND_PAIR_START 非法公钥拒（43 字符词表）");
  const p2 = pc.COMMAND_PAIR_START(mkCmd("COMMAND_PAIR_START", { pubkey: pk43, name: "我的手机" }), "u") as { ok: boolean; cloud?: { url: string; token: string; relay_dev: string; relay_pubkey: string } };
  ok(p2.ok === true && p2.cloud?.url === "wss://bridge.example/x" && p2.cloud.token === "bt-1" && p2.cloud.relay_dev === "rl-relay" && p2.cloud.relay_pubkey === "RPK", "COMMAND_PAIR_START ok → cloud 四字段回执（url/token/relay_dev/relay_pubkey）");
  ok(added.length === 1 && added[0][0] === devId(pk43, "ph") && (added[0][1] as { name: string }).name === "我的手机", "COMMAND_PAIR_START addPeer(dev=pk 派生, name) 入册");
  ok(events.some(([t, p]) => t === "PAIRED_DEVICE" && (p as { dev: string; action: string }).dev === devId(pk43, "ph") && (p as { action: string }).action === "add"), "COMMAND_PAIR_START 广播 PAIRED_DEVICE add");
  const p0 = createPairingCommands({ cloud: null, cfg: {} }).COMMAND_PAIR_START(mkCmd("COMMAND_PAIR_START", { pubkey: pk43 }), "u") as { ok: boolean; error?: string };
  ok(p0.ok === false && !!p0.error?.includes("云桥未启用"), "COMMAND_PAIR_START 云桥缺席拒");

  let issued: unknown = "unset";
  const pc2 = createPairingCommands({ cloud, cfg: {}, bus: { emitTransient: (t: string, p: unknown) => events.push([t, p]) }, pairIssuer: (o: unknown) => { issued = o; return "PC-1"; } });
  const q1 = pc2.COMMAND_PAIR_CODE(mkCmd("COMMAND_PAIR_CODE", { ttl_ms: 60000 }), "u") as { ok: boolean; pair_code?: string };
  ok(q1.ok === true && q1.pair_code === "PC-1" && JSON.stringify(issued) === '{"ttlMs":60000}', "COMMAND_PAIR_CODE 合法 ttl → {ttlMs} 透传签发");
  pc2.COMMAND_PAIR_CODE(mkCmd("COMMAND_PAIR_CODE", { ttl_ms: -5 }), "u");
  ok(issued === undefined, "COMMAND_PAIR_CODE 非正 ttl → opts=undefined（F4 夹逼由 pairing.ts 承接）");
  pc2.COMMAND_PAIR_CODE(mkCmd("COMMAND_PAIR_CODE", { ttl_ms: "abc" }), "u");
  ok(issued === undefined, "COMMAND_PAIR_CODE 非数字 ttl → opts=undefined");

  const peersAck = pc2.COMMAND_PEERS(mkCmd("COMMAND_PEERS", {}), "u") as { ok: boolean; peers: { dev: string; name: string; kind: string; last_seen: number; meta?: unknown }[] };
  ok(peersAck.ok === true && peersAck.peers.length === 2, "COMMAND_PEERS 云桥在 → 清单两台");
  const e1 = peersAck.peers.find((x) => x.dev === "wb-aabb00112233");
  ok(e1?.kind === "phone" && e1.name === "wb-aabb001122".slice(0, 11) && e1.last_seen === 0 && !!e1.meta, "COMMAND_PEERS kind=meta 派生＋空名回落 dev 前 11＋last_seen ?? 0＋meta 随行");
  const e2 = peersAck.peers.find((x) => x.dev === "wb-ccdd00112233");
  ok(e2?.kind === "web" && e2.name === "平板" && e2.last_seen === 99 && !("meta" in (e2 as object)), "COMMAND_PEERS 无 meta 前缀兜底 wb→web＋实名＋last_seen 原值＋无 meta 键");
  const emptyAck = createPairingCommands({ cloud: null, cfg: {} }).COMMAND_PEERS(mkCmd("COMMAND_PEERS", {}), "u") as { ok: boolean; peers: unknown[] };
  ok(emptyAck.ok === true && emptyAck.peers.length === 0, "COMMAND_PEERS 云桥缺席 → 空清单非报错（#42 UI「暂无」）");

  const mkPeer = (i: number) => ({ dev: `wb-${(i).toString(16).padStart(8, "0")}`, pubkey: `P${i}${"k".repeat(41)}` });
  events.length = 0;
  peers.clear();
  peers.set(mkPeer(1).dev, { pubkey: "P", name: "在线台", paired_at: 9 });
  // 109 条入参：[0]非对象 [1]坏 dev [2]缺 pubkey [3]全法（mkPeer(1)）＋ extras 200~304；
  // slice(0,100) 先截窗（extras 仅 200~295 进窗）→ 词表校验 → 合法 1+96=97 条
  const imp = pc2.COMMAND_PEERS_IMPORT(mkCmd("COMMAND_PEERS_IMPORT", { peers: ["x", { dev: "bad-dev", pubkey: "k".repeat(44) }, { dev: mkPeer(0).dev }, { dev: mkPeer(1).dev, pubkey: mkPeer(1).pubkey, name: "  保  ", meta: { a: 1 }, paired_at: "x" }, ...Array.from({ length: 105 }, (_, i) => mkPeer(i + 200))] }), "u") as { ok: boolean; imported: number };
  ok(imp.ok === true && imp.imported === 97, "COMMAND_PEERS_IMPORT 先百条截窗再词表校验（109 入参 → 合法 97 条：坏 dev/缺 pubkey 剔除）");
  ok(events.length === 1 && (events[0][1] as { dev: string; action: string }).dev === mkPeer(1).dev && (events[0][1] as { action: string }).action === "add", "COMMAND_PEERS_IMPORT 只对内存在场条目广播 PAIRED_DEVICE（P3-③ 契约）");
  const imp2 = createPairingCommands({ cloud: { ...cloud, importPeers: () => -1, peers: new Map() }, cfg: {}, bus: { emitTransient: () => {} } }).COMMAND_PEERS_IMPORT(mkCmd("COMMAND_PEERS_IMPORT", { peers: [mkPeer(50)] }), "u") as { ok: boolean; imported: number };
  ok(imp2.ok === true && imp2.imported === -1, "COMMAND_PEERS_IMPORT 落盘失败哨兵 imported:-1 且 ok:true（#223 消费方看 imported）");
  const imp0 = createPairingCommands({ cloud: null, cfg: {} }).COMMAND_PEERS_IMPORT(mkCmd("COMMAND_PEERS_IMPORT", { peers: [] }), "u") as { ok: boolean; error?: string };
  ok(imp0.ok === false && imp0.error === "云桥未启用（PC 侧未设置 CCR_CLOUD_URL）", "COMMAND_PEERS_IMPORT 云桥缺席拒");
  const impBad = pc2.COMMAND_PEERS_IMPORT(mkCmd("COMMAND_PEERS_IMPORT", { peers: "x" }), "u") as { ok: boolean; error?: string };
  ok(impBad.ok === false && impBad.error === "peers 必须是数组", "COMMAND_PEERS_IMPORT 非数组拒");
}

// ---------- §E cloud 域：CLOUD_INFO（全仓零覆盖）＋IMPORT_PUSH/LOGIN_GRANT/WATCH_GRANT ----------
section("\nE cloud-commands：CLOUD_INFO 首测＋IMPORT_PUSH 校验链＋LOGIN_GRANT＋WATCH_GRANT");
{
  const c0 = createCloudCommands({ cloud: null }).COMMAND_CLOUD_INFO(mkCmd("COMMAND_CLOUD_INFO", {}), "u") as { ok: boolean; cloudInfo?: { cloud: boolean } };
  ok(c0.ok === true && c0.cloudInfo?.cloud === false, "COMMAND_CLOUD_INFO 无云桥 → ok＋cloudInfo.cloud=false（#25b 手机发码路由）");
  const cloud = { relayDev: "rl-rd-1", keypair: { publicKey: "RK-Cloud-1" } };
  const c1 = createCloudCommands({ cloud, cfg: { cloudUrls: ["https://ex.example/"], cloudToken: "bt-secret" } }).COMMAND_CLOUD_INFO(mkCmd("COMMAND_CLOUD_INFO", {}), "u") as { cloudInfo?: { cloud: boolean; bridge: string; bt: string; rd: string; rk: string } };
  ok(c1.cloudInfo?.cloud === true && c1.cloudInfo.bridge === "wss://ex.example" && c1.cloudInfo.bt === "bt-secret" && c1.cloudInfo.rd === "rl-rd-1" && c1.cloudInfo.rk === "RK-Cloud-1", "COMMAND_CLOUD_INFO 有云桥 → http→ws＋去尾斜杠＋bt/rd/rk 四件套");

  const pk = randomBytes(32).toString("base64"); // 44 字符含填充，命中 [A-Za-z0-9+/=]{40,200}
  const dev = devId(pk, "wb");
  const validEntry = { kind: "lan", wsUrl: "ws://192.168.1.5:8787/x", token: "tok-lan" };
  const pushes: unknown[][] = [];
  let pushRet = false;
  const cc = createCloudCommands({ cloud: {}, importPusher: (...a: unknown[]) => { pushes.push(a); return pushRet; } });
  const i0 = createCloudCommands({ cloud: {} }).COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", {}), "u") as { ok: boolean; error?: string };
  ok(i0.ok === false && !!i0.error?.includes("云桥未启用"), "COMMAND_IMPORT_PUSH 无 importPusher 拒");
  const i1 = cc.COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", { target_dev: "wb-zzz", target_pk: pk }), "u") as { ok: boolean; error?: string };
  ok(i1.ok === false && i1.error === "目标设备参数无效", "COMMAND_IMPORT_PUSH dev 与 pk 派生值不符拒（防冒名占位）");
  const i2 = cc.COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", { target_dev: dev, target_pk: "short" }), "u") as { ok: boolean; error?: string };
  ok(i2.ok === false && i2.error === "目标设备参数无效", "COMMAND_IMPORT_PUSH 短 pk 拒");
  const i3 = cc.COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", { target_dev: dev, target_pk: pk, entry: { kind: "?" } }), "u") as { ok: boolean; error?: string };
  ok(i3.ok === false && i3.error === "回传条目格式无效", "COMMAND_IMPORT_PUSH 坏条目拒（sanitizeImportPushEntry 真实现）");
  const i4 = cc.COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", { target_dev: dev, target_pk: pk, entry: validEntry }), "u") as { ok: boolean; error?: string };
  ok(i4.ok === false && !!i4.error?.includes("不在线"), "COMMAND_IMPORT_PUSH pusher=false → 离线指引（0.4.4 合并扫码）");
  pushRet = true;
  const i5 = cc.COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", { target_dev: dev, target_pk: pk, entry: validEntry, note: "N".repeat(120) }), "u") as { ok: boolean };
  ok(i5.ok === true && pushes.length === 2 && JSON.stringify(pushes[1][2]).includes('"t":"ccdeck-import-resp"') && (pushes[1][2] as { note?: string }).note?.length === 80, "COMMAND_IMPORT_PUSH ok＋note 截 80＋密封载荷 t 键");
  const i6 = cc.COMMAND_IMPORT_PUSH(mkCmd("COMMAND_IMPORT_PUSH", { target_dev: dev, target_pk: pk, entry: { ...validEntry, token: "" } }), "u") as { ok: boolean; error?: string };
  ok(i6.ok === false && i6.error === "回传条目格式无效", "COMMAND_IMPORT_PUSH lan 档空 token 拒（真 sanitize 路径）");

  let granted: unknown[] = [];
  const lg = createCloudCommands({ cloud: {}, loginGranter: (...a: unknown[]) => { granted = a; } });
  const l1 = lg.COMMAND_LOGIN_GRANT(mkCmd("COMMAND_LOGIN_GRANT", { session_dev: "wb-nope", session_pk: pk }), "u") as { ok: boolean; error?: string };
  ok(l1.ok === false && l1.error === "会话参数格式无效", "COMMAND_LOGIN_GRANT dev 派生不符拒（#325 防冒名）");
  const l2 = lg.COMMAND_LOGIN_GRANT(mkCmd("COMMAND_LOGIN_GRANT", { session_dev: dev, session_pk: pk, name: "N".repeat(40) }), "u") as { ok: boolean };
  ok(l2.ok === true && granted[0] === dev && granted[1] === pk && (granted[2] as string).length === 32, "COMMAND_LOGIN_GRANT ok＋name 截 32（缺省 web 由空串回退）");
  const w1 = createCloudCommands({}).COMMAND_WATCH_GRANT(mkCmd("COMMAND_WATCH_GRANT", {}), "u") as { ok: boolean; error?: string };
  ok(w1.ok === false && w1.error === "手表配对授权仅限局域网信道", "COMMAND_WATCH_GRANT 路由错显式报错（#316 非静默）");
}

// ---------- §F notify + engine 胶水 ----------
section("\nF notify/engine：NOTIFICATION_ACK 三态＋ENGINE_LOGIN 校验面");
{
  let ackCalls: unknown[][] = [];
  const nc = createNotifyCommands({ notificationAck: (...a: unknown[]) => { ackCalls.push(a); return a[1] === "bad" ? { ok: false, error: "未知 key" } : { ok: true }; } });
  const n1 = nc.COMMAND_NOTIFICATION_ACK(mkCmd("COMMAND_NOTIFICATION_ACK", {}), "u") as { ok: boolean; error?: string };
  ok(n1.ok === false && n1.error === "notification_key 必填", "COMMAND_NOTIFICATION_ACK 缺 key 拒");
  const n2 = nc.COMMAND_NOTIFICATION_ACK(mkCmd("COMMAND_NOTIFICATION_ACK", { notification_key: "k1", action: "handled" }), "u") as { ok: boolean; error?: unknown };
  ok(n2.ok === true && !("error" in n2), "COMMAND_NOTIFICATION_ACK ok → ACK 不带 error 键（B0 冻结形状）");
  const n3 = nc.COMMAND_NOTIFICATION_ACK(mkCmd("COMMAND_NOTIFICATION_ACK", { notification_key: "k1", action: "bad" }), "u") as { ok: boolean; error?: string };
  ok(n3.ok === false && n3.error === "未知 key", "COMMAND_NOTIFICATION_ACK 错误透传");
  nc.COMMAND_NOTIFICATION_ACK(mkCmd("COMMAND_NOTIFICATION_ACK", { notification_key: "k1", action: "snooze", snooze_ms: 5000 }), "u");
  ok(JSON.stringify(ackCalls.at(-1)?.slice(1)).includes("5000"), "COMMAND_NOTIFICATION_ACK snooze_ms 数字透传");
  nc.COMMAND_NOTIFICATION_ACK(mkCmd("COMMAND_NOTIFICATION_ACK", { notification_key: "k1", action: "snooze", snooze_ms: "x" }), "u");
  ok(!JSON.stringify(ackCalls.at(-1)?.slice(1)).includes('"x"'), "COMMAND_NOTIFICATION_ACK 非数字 snooze_ms 归 undefined（W-INBOX-V1）");

  const ec = createEngineCommands({ bus: { emitTransient: () => {} } });
  const e1 = ec.COMMAND_ENGINE_LOGIN(mkCmd("COMMAND_ENGINE_LOGIN", { engine: "bogus" }), "u") as { ok: boolean; error?: string };
  ok(e1.ok === false && e1.error === "未知引擎: bogus", "COMMAND_ENGINE_LOGIN 未知引擎拒");
  const e2 = ec.COMMAND_ENGINE_LOGIN(mkCmd("COMMAND_ENGINE_LOGIN", { engine: "claude" }), "u") as { ok: boolean; error?: string };
  ok(e2.ok === false && e2.error === "claude 免登录（relay 内嵌 SDK）", "COMMAND_ENGINE_LOGIN claude 免登录口径");
  const e3 = ec.COMMAND_ENGINE_LOGIN(mkCmd("COMMAND_ENGINE_LOGIN", { engine: "codex", action: "status" }), "u") as { ok: boolean; data?: unknown };
  ok(e3.ok === true && e3.data === null, "COMMAND_ENGINE_LOGIN status 无流在案 → data=null（瞬态断线兜底）");
  const e4 = ec.COMMAND_ENGINE_LOGIN(mkCmd("COMMAND_ENGINE_LOGIN", { engine: "codex", action: "cancel" }), "u") as { ok: boolean; data?: unknown };
  ok(e4.ok === true && e4.data === null, "COMMAND_ENGINE_LOGIN cancel 无流 → data=null 幂等");
}

// ---------- §G board 胶水：ORG_ACTION/ORG_CONFIRM/PROJECT_DETAIL/退役字/SETTINGS/RELAY_NAME/PEER_KICK ----------
section("\nG board-commands：orgCommand 咽喉收口＋forbidden 直通＋杂命令");
{
  const r = (o: unknown) => o;
  const bc = createBoardCommands({
    orgCommand: (_role: string, _by: string, action: string) => action === "forbid" ? { forbidden: { command_id: "cid-1", ok: false, error: "forbidden-x" } } : action === "boom" ? { ok: false, error: "boom" } : { ok: true, data: { marker: action } },
    orgAction: (action: string) => action === "project-detail" ? { ok: true, data: { group: { id: "g1" } } } : { ok: false, error: "nope" },
  });
  const o1 = bc.COMMAND_ORG_ACTION(mkCmd("COMMAND_ORG_ACTION", { action: "board" }), "u") as { ok: boolean; data?: { marker: string } };
  ok(o1.ok === true && o1.data?.marker === "board", "COMMAND_ORG_ACTION action 透传 orgCommand 咽喉＋data 回显（#018-R1b）");
  const o2 = bc.COMMAND_ORG_ACTION(mkCmd("COMMAND_ORG_ACTION", { action: "boom" }), "u") as { ok: boolean; error?: string };
  ok(o2.ok === false && o2.error === "boom", "COMMAND_ORG_ACTION 错误透传");
  const o3 = bc.COMMAND_ORG_ACTION(mkCmd("COMMAND_ORG_ACTION", { action: "forbid" }), "u") as { ok: boolean; error?: string };
  ok(o3.ok === false && o3.error === "forbidden-x" && !("data" in o3), "COMMAND_ORG_ACTION forbidden 载荷原样直通（权限矩阵形状）");
  const o4 = bc.COMMAND_ORG_CONFIRM(mkCmd("COMMAND_ORG_CONFIRM", { confirm_id: "c1", approve: true }), "u") as { ok: boolean; data?: unknown };
  ok(o4.ok === true && !("data" in o4), "COMMAND_ORG_CONFIRM ok → ACK 无 data（B0 冻结客户端形状）");
  const o5 = bc.COMMAND_PROJECT_DETAIL(mkCmd("COMMAND_PROJECT_DETAIL", { gid: "g1" }), "u") as { ok: boolean; data?: { group?: { id: string } } };
  ok(o5.ok === true && o5.data?.group?.id === "g1", "COMMAND_PROJECT_DETAIL orgAction(project-detail) 数据直通");
  const o6 = bc.COMMAND_LESSON_APPEND(mkCmd("COMMAND_LESSON_APPEND", { gid: "g", text: "x" }), "u") as { ok: boolean; error?: string };
  ok(o6.ok === false && !!o6.error?.includes("已退役"), "COMMAND_LESSON_APPEND 退役报错带指路（W-EXPP1）");
  const bc2 = createBoardCommands({
    applyEmployeeHome: (v: boolean) => ({ ok: true, data: { employee_home: v } }),
    applyThemePreference: (v: string) => ({ ok: true, data: { theme: v } }),
    setRelayName: (v: unknown) => ({ ok: true, data: { relay_name: String(v ?? "") } }),
  });
  const s1 = bc2.COMMAND_SETTINGS_UPDATE(mkCmd("COMMAND_SETTINGS_UPDATE", {}), "u") as { ok: boolean; error?: string };
  ok(s1.ok === false && s1.error === "employee_home 须为布尔值", "COMMAND_SETTINGS_UPDATE 空调扇出拒（W2-7）");
  const s2 = bc2.COMMAND_SETTINGS_UPDATE(mkCmd("COMMAND_SETTINGS_UPDATE", { employee_home: "yes" }), "u") as { ok: boolean; error?: string };
  ok(s2.ok === false, "COMMAND_SETTINGS_UPDATE 非布尔显式拒（P2 审查修正：不静默关开关）");
  const s3 = bc2.COMMAND_SETTINGS_UPDATE(mkCmd("COMMAND_SETTINGS_UPDATE", { employee_home: true }), "u") as { ok: boolean; data?: { employee_home: boolean } };
  ok(s3.ok === true && s3.data?.employee_home === true, "COMMAND_SETTINGS_UPDATE employee_home 布尔路");
  const s4 = bc2.COMMAND_SETTINGS_UPDATE(mkCmd("COMMAND_SETTINGS_UPDATE", { theme: "dark" }), "u") as { ok: boolean; data?: { theme: string } };
  ok(s4.ok === true && s4.data?.theme === "dark", "COMMAND_SETTINGS_UPDATE theme 独立更新（W2-7 两键带谁改谁）");
  const rn = bc2.COMMAND_RELAY_NAME_SET(mkCmd("COMMAND_RELAY_NAME_SET", { name: "deck-1" }), "u") as { ok: boolean; data?: { relay_name: string } };
  ok(rn.ok === true && rn.data?.relay_name === "deck-1", "COMMAND_RELAY_NAME_SET setRelayName 结果直通（#272 唯一写口）");
  const kicks: string[] = [];
  const events: [string, unknown][] = [];
  const bc3 = createBoardCommands({
    cloud: { peers: new Map([["ph-0011aabb", { name: "主力机" }]]) },
    peerKicker: (d: string) => kicks.push(d),
    bus: { emitTransient: (t: string, p: unknown) => events.push([t, p]) },
  });
  const k1 = bc3.COMMAND_PEER_KICK(mkCmd("COMMAND_PEER_KICK", { dev: "XX-bad" }), "u") as { ok: boolean; error?: string };
  ok(k1.ok === false && k1.error === "无效的设备号", "COMMAND_PEER_KICK 坏设备号拒");
  const k2 = bc3.COMMAND_PEER_KICK(mkCmd("COMMAND_PEER_KICK", { dev: "ph-0011aabb" }), "u") as { ok: boolean };
  ok(k2.ok === true && kicks[0] === "ph-0011aabb" && events.some(([t, p]) => t === "PAIRED_DEVICE" && (p as { name: string; action: string }).name === "主力机" && (p as { action: string }).action === "kick"), "COMMAND_PEER_KICK 先广播后踢＋在册实名回显");
  const k3 = createBoardCommands({ cloud: null }).COMMAND_PEER_KICK(mkCmd("COMMAND_PEER_KICK", { dev: "ph-0011" }), "u") as { ok: boolean; error?: string };
  ok(k3.ok === false && !!k3.error?.includes("云桥未启用"), "COMMAND_PEER_KICK 云桥缺席拒");
}

// ---------- §H xmsg 命令面（op=send 校验链＋status/peers/未知 op；重链在 test-xmsg-e2e） ----------
section("\nH xmsg-commands：COMMAND_XMSG op 面（send 校验链/status/peers）");
{
  const XDATA = mkdtempSync(join(tmpdir(), "ccr-cmd-xmsg-"));
  const audits: string[] = [];
  const mgr = { cfg: { dataDir: XDATA }, xmsgAudit: (a: string, d: string) => audits.push(`${a}:${d}`) };
  const ctl = createXmsgCommands(mgr);
  const x1 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "send", dev: "rl-0011", text: "hi" }), "u") as { ok: boolean; error?: string };
  ok(x1.ok === false && !!x1.error?.includes("云桥未启用"), "COMMAND_XMSG send 无传输面 → 云桥未启用（密钥在传输面，控制器不持）");
  const sent: unknown[][] = [];
  ctl.attachTransport({ myDev: () => "rl-me", myTenant: () => null, send: (...a: unknown[]) => { sent.push(a); return true; }, ack: () => true, discover: async () => null });
  const x2 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "send", dev: "ph-0011", text: "hi" }), "u") as { ok: boolean; error?: string };
  ok(x2.ok === false && !!x2.error?.includes("目标设备号不合法"), "COMMAND_XMSG send 非 rl- 前缀拒");
  const x3 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "send", dev: "rl-0011", text: "   " }), "u") as { ok: boolean; error?: string };
  ok(x3.ok === false && x3.error === "text 必填", "COMMAND_XMSG send 空正文拒");
  const x4 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "send", dev: "rl-0011", text: "x".repeat(32 * 1024 + 1) }), "u") as { ok: boolean; error?: string };
  ok(x4.ok === false && !!x4.error?.includes("正文超限"), "COMMAND_XMSG send 超 32KB 拒（D2 拍板）");
  const x5 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "send", dev: "rl-0011", text: "跨机一条" }), "u") as { ok: boolean; data?: { msg_id: string; state: string } };
  ok(x5.ok === true && !!x5.data && x5.data.msg_id.startsWith("xm-") && x5.data.state === "queued", "COMMAND_XMSG send ok → outbox 入队 msg_id=xm-* state=queued");
  const x6 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "status", msg_id: x5.data?.msg_id }), "u") as { ok: boolean; data?: { msg_id: string; state: string } };
  ok(x6.ok === true && x6.data?.msg_id === x5.data?.msg_id && typeof x6.data?.state === "string", "COMMAND_XMSG status 回 outbox 投影（state/tries/dev）");
  const x7 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "status", msg_id: "xm-nonexist" }), "u") as { ok: boolean; error?: string };
  ok(x7.ok === false && !!x7.error?.includes("无此消息"), "COMMAND_XMSG status 未知 msg_id 拒");
  const x8 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "bogus" }), "u") as { ok: boolean; error?: string };
  ok(x8.ok === false && !!x8.error?.includes("未知 op"), "COMMAND_XMSG 未知 op 拒");
  process.env.CCR_XMSG = "0";
  const x9 = ctl.COMMAND_XMSG(mkCmd("COMMAND_XMSG", { op: "send", dev: "rl-0011", text: "hi" }), "u") as { ok: boolean; error?: string };
  ok(x9.ok === false && !!x9.error?.includes("xmsg 未启用"), "COMMAND_XMSG 总闸关（CCR_XMSG≠1）拒");
  process.env.CCR_XMSG = savedXmsg;
  rmSync(XDATA, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"}: ${pass} passed, ${fail} failed`);
rmSync(DATA, { recursive: true, force: true });
rmSync(ORG, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
