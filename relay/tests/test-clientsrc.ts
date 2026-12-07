// DEV-254 收纳来源开关一期（session-src-relay）契约锁——五段（1207 23:07 用户需求
// 变更随改：collectClientSessions 缺省翻 false＝第三方开箱即不收纳＋hook 零接触）：
// S1 分类判定表驱动（hook env 签名 clientHintFromEnv / relay 侧 classifyClientHint
//     归一 / cwd 启发 classifyClientByCwd / 采集闸 shouldCollectExternalSession 真值表）
// S2 hook 桥接口闸正反（缺省=关第三方：整会话不建卡不记事件——PreToolUse 审批也
//     不进；显式开=照收带 client_source；CLI 桶 collectCliSessions 缺省 true 同款正反）
// S3 扫描口闸正反（引擎档案 adoptEngineProfiles + 孤儿收养 adoptOrphans：
//     multica cwd 关=拒建卡 / 开=收编带 client_source；已建卡不受闸）
// S4 翻转恢复＋下发链（缺省隐藏集=存量第三方全集/显式开恢复空/现算派生不持久化/
//     R2 sessions 全量不滤/collectSwitches+employeeHomeState 双键）
// S5 回放存活（SESSION_CREATED 帧带 client_source → bootReplayFile 重启还原）
// S6 hook 真进程 e2e（bridge-hook.mjs 子进程 → 桩 http server：ORCA/MULTICA env
//     签名=零接触——零 POST＋零写盘 exit 0；皆无=照常 POST 且不带 client_hint 键
//     ——test-hookfail 同款隔离范式）
// S7 真服务器集成（startServer + WS 客户端 + /bridge/hook + /api/plugin-config：
//     SNAPSHOT 缺省 collect.clients=false、开/关双向翻转广播 SETTINGS_UPDATED、
//     隐藏集重连下发、R2 sessions 全量不滤——test-bridge 同款隔离钉档）
// 隔离：CCR_ORG_DIR/CCR_CONFIG_FILE/CCR_STORAGE_READ_MODE/CCR_PROJECTS_ROOT/
// CCR_SESSIONS_ROOT/CCR_CODEX_SESSIONS_ROOT/HOME 七钉 + 分节 mkdtemp，绝不触生产
// ~/.cc-deck（test-adoptgate 同款范式）。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../src/session-manager.js";
import { EventBus } from "../src/event-bus.js";
import { Bridge } from "../src/bridge.js";
import { bootReplayFile } from "../src/history.js";
import { pluginConfigPath } from "../src/plugin-config.js";
import { classifyClientHint, classifyClientByCwd, isThirdPartyClientSource, shouldCollectExternalSession } from "../src/client-source.js";
import { clientHintFromEnv } from "../hooks/bridge-hook.mjs";
import type { BridgeEvent, Envelope } from "../src/types.js";
import type { RelayConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { startServer } from "../src/ws-server.js";
import { WebSocket } from "ws";

let pass = 0;
let fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ok ${name}`); }
  else { fail++; console.error(`  FAIL ${name}`); }
}
function section(name: string) { console.log(name); }
const mkDir = (tag: string) => mkdtempSync(join(tmpdir(), `ccr-clisrc-${tag}-`));
const DAY = 86_400_000;

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["CCR_ORG_DIR", "CCR_CONFIG_FILE", "CCR_STORAGE_READ_MODE", "CCR_PROJECTS_ROOT", "CCR_SESSIONS_ROOT", "CCR_CODEX_SESSIONS_ROOT", "HOME", "CCR_NO_TITLE_GEN"] as const;
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
const dirs: string[] = [];

// 孤儿/引擎扫描隔离根（空目录=扫无可扫，不外溢）
const EMPTY = mkDir("empty");
dirs.push(EMPTY);
process.env.CCR_PROJECTS_ROOT = EMPTY;
process.env.CCR_SESSIONS_ROOT = EMPTY;
process.env.CCR_NO_TITLE_GEN = "1";

// 测试 HOME：钉固定假路径（不落 mkdtemp——宿主 tmpdir 可能本身就在 multica 任务
// 工作区/系统临时目录下，夹具 cwd 会被 isSandboxCwd TMPDIR 前缀判沙盒、被
// classifyClientByCwd 判 multica，测试就随宿主环境漂了）。HOME 只是字符串锚：
// 本套件流程对家目录只有读（refreshName 读 ~/.claude/sessions，缺失即 miss），
// 无写入面
const THOME = "/fx/cc-deck-clisrc-home";
process.env.HOME = THOME;
const MULTICA_CWD = join(THOME, "multica_workspaces", "dev-abc", "worktree");
const PLAIN_CWD = "/fx/plain-proj"; // 非沙盒、非 multica（test-alive 同款假路径形态）

function setCfg(cfg: Record<string, unknown>): void {
  writeFileSync(pluginConfigPath(), JSON.stringify(cfg) + "\n");
}

function mkManager(tag: string) {
  const BASE = mkDir(tag);
  const DATA = join(BASE, "data");
  const ORG = join(BASE, "org");
  const CFG = join(BASE, "cfg");
  mkdirSync(DATA); mkdirSync(ORG); mkdirSync(CFG);
  dirs.push(BASE);
  process.env.CCR_ORG_DIR = ORG;
  process.env.CCR_CONFIG_FILE = join(CFG, "config.json");
  process.env.CCR_STORAGE_READ_MODE = "json";
  setCfg({});
  const cfg: RelayConfig = {
    port: 8797, token: "t", tokenGenerated: false, defaultCwd: "",
    model: "test-model", bridgeToken: "bt", dataDir: DATA,
    cloudUrls: [], cloudUrl: "", cloudToken: "", accountToken: "", employeeConfigDir: null,
  };
  const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
  const mgr = new SessionManager(bus, cfg);
  return { DATA, cfg, bus, mgr };
}

const ev = (over: Partial<BridgeEvent>): BridgeEvent => ({
  event: "UserPromptSubmit", session_id: "aaaa1111-1111-1111-1111-000000000001", cwd: PLAIN_CWD,
  permission_mode: "default", prompt: "hi", ...over,
});

// ---------- S1 分类判定表驱动 ----------
section("S1 分类判定（表驱动）");
{
  // hook 侧 env 签名（bridge-hook.mjs clientHintFromEnv）
  ok(clientHintFromEnv({ ORCA_PANE_KEY: "p1" }) === "orca", "env ORCA_* → orca");
  ok(clientHintFromEnv({ ORCA_AGENT_LAUNCH_MODE: "1", PATH: "/x" }) === "orca", "env ORCA_（launch 族）→ orca");
  ok(clientHintFromEnv({ MULTICA_TASK_ID: "t1", PATH: "/x" }) === "multica", "env MULTICA_* → multica");
  ok(clientHintFromEnv({ MULTICA_AGENT_NAME: "w1" }) === "multica", "env MULTICA_（agent 族）→ multica");
  ok(clientHintFromEnv({ PATH: "/x", HOME: "/h" }) === undefined, "env 皆无 → undefined（缺省不传=CLI 桶）");
  ok(clientHintFromEnv({ ORCA_TAB_ID: "1", MULTICA_TASK_ID: "t" }) === "orca", "双签并存的确定性（ORCA 先扫描，序稳定）");

  // relay 侧 hint 归一（classifyClientHint）
  ok(classifyClientHint("orca") === "orca" && classifyClientHint("multica") === "multica", "显式签名直通");
  ok(classifyClientHint(undefined) === "cli" && classifyClientHint(null) === "cli" && classifyClientHint("") === "cli", "缺省/空 → cli（R1 未知归 CLI）");
  ok(classifyClientHint("garbage") === "cli" && classifyClientHint("ORCA") === "cli", "垃圾值/大小写失配 → cli（只认显式小写签名值）");

  // cwd 启发（classifyClientByCwd）——R1：只认 multica 确定性前缀
  ok(classifyClientByCwd(MULTICA_CWD, THOME) === "multica", "~/multica_workspaces/ 前缀 → multica");
  ok(classifyClientByCwd(join(THOME, "multica_workspaces"), THOME) === "multica", "~/multica_workspaces（裸根）→ multica");
  ok(classifyClientByCwd(join(THOME, "multica_workspaces_desktop-x", "p"), THOME) === "multica", "~/multica_workspaces_<host>/ suffixed 族 → multica（F1 修）");
  ok(classifyClientByCwd(join(THOME, "multica_workspaces_host-x"), THOME) === "multica", "~/multica_workspaces_<host>（suffixed 裸根）→ multica（F1 修）");
  ok(classifyClientByCwd(join(THOME, "multica_workspacesx", "p"), THOME) === "cli", "stem 词边界（后继 ∉ {\"\", \"/\", \"_\"} → 拒，multica_workspacesx）");
  ok(classifyClientByCwd("/private/tmp/multica-task-abc123", THOME) === "multica", "/private/tmp/multica-task-* → multica");
  ok(classifyClientByCwd("/tmp/multica-task-x", THOME) === "multica", "/tmp（无 private 段）multica-task-* → multica");
  ok(classifyClientByCwd("/tmp/multica-other", THOME) === "cli", "tmp 下非 multica-task- 段 → cli");
  ok(classifyClientByCwd(PLAIN_CWD, THOME) === "cli", "普通项目 cwd → cli");
  ok(classifyClientByCwd("/Users/orca-user/任意项目", THOME) === "cli", "orca cwd 无确定性特征 → cli（R1 宁可漏不做启发）");
  ok(classifyClientByCwd(undefined, THOME) === "cli" && classifyClientByCwd("", THOME) === "cli", "空 cwd → cli");
  ok(classifyClientByCwd("C:\\Users\\x\\multica_workspaces\\p", "C:\\Users\\x") === "multica", "Windows 反斜杠归一命中");

  // 第三方判据（隐藏集派生用）
  ok(isThirdPartyClientSource("orca") && isThirdPartyClientSource("multica"), "orca/multica = 第三方");
  ok(!isThirdPartyClientSource("cli") && !isThirdPartyClientSource(undefined) && !isThirdPartyClientSource("garbage"), "cli/缺省/垃圾 = 非第三方（老卡缺字段不误隐藏）");

  // 采集闸真值表（shouldCollectExternalSession）——纯函数只看传入态；缺省值锚在
  // S2/S4/S7 的 setCfg({}) 腿上直锁（缺省已翻：clients 关/cli 开）
  const SW = { collectClientSessions: true, collectCliSessions: true };
  const NOCLI = { collectClientSessions: true, collectCliSessions: false };
  const NOCLIENTS = { collectClientSessions: false, collectCliSessions: true };
  ok(shouldCollectExternalSession("orca", SW) && shouldCollectExternalSession("multica", SW) && shouldCollectExternalSession("cli", SW), "双开=全收（显式开态）");
  ok(!shouldCollectExternalSession("orca", NOCLIENTS) && !shouldCollectExternalSession("multica", NOCLIENTS), "关第三方=拒 orca/multica（=新缺省态）");
  ok(shouldCollectExternalSession("cli", NOCLIENTS), "关第三方=CLI 照收");
  ok(!shouldCollectExternalSession("cli", NOCLI), "关 CLI=拒 CLI");
  ok(shouldCollectExternalSession("multica", NOCLI), "关 CLI=第三方照收（两键正交）");
}

// ---------- S2 hook 桥接口闸正反 ----------
section("S2 hook 口闸（handleEvent 真链）");
{
  const mk = mkManager("s2");
  const bridge = new Bridge(mk.bus, mk.mgr, { gateTools: new Set(), hasClients: () => false, dataDir: mk.DATA });

  // 缺省（1207 用户令）：collectClientSessions=false——multica/orca 事件整会话不建卡不记事件
  setCfg({});
  {
    const seqBefore = mk.bus.lastSeq();
    const d = await bridge.handleEvent(ev({ session_id: "aaaa2222-2222-2222-2222-000000000002", client_hint: "multica" }));
    ok(d.decision === "pass", "缺省：multica 事件 pass（不进审批/注入面）");
    ok(mk.mgr.getExternal("ext-aaaa2222-2222-2222-2222-000000000002") === undefined, "缺省：不建卡（第三方开箱即不收纳）");
    ok(mk.bus.lastSeq() === seqBefore, "缺省：零事件入流（events.ndjson 不烧行）");
  }
  ok((await bridge.handleEvent(ev({ session_id: "aaaa3333-3333-3333-3333-000000000003", client_hint: "orca" }))).decision === "pass"
    && mk.mgr.getExternal("ext-aaaa3333-3333-3333-3333-000000000003") === undefined, "缺省：orca 同拒");
  {
    // PreToolUse 审批也不进（设计 §5.1：orca/multica 自有审批面）
    const seqBefore = mk.bus.lastSeq();
    const d = await bridge.handleEvent(ev({ event: "PreToolUse", session_id: "aaaa4444-4444-4444-4444-000000000004", client_hint: "multica", tool_name: "Bash", tool_input: {} }));
    ok(d.decision === "pass" && mk.mgr.getExternal("ext-aaaa4444-4444-4444-4444-000000000004") === undefined && mk.bus.lastSeq() === seqBefore,
      "缺省：PreToolUse 审批请求也不进（不建卡不记事件）");
  }
  // R1：未知（无 client_hint）缺省下照收（collectCliSessions 缺省 true——宁漏关不误伤）
  ok((await bridge.handleEvent(ev({ session_id: "aaaa5555-5555-5555-5555-000000000005" }))).decision === "pass"
    && mk.mgr.getExternal("ext-aaaa5555-5555-5555-5555-000000000005") !== undefined, "缺省：无签名未知事件照收建卡（R1＋CLI 缺省开）");

  // 显式开第三方：建卡带 client_source
  setCfg({ collectClientSessions: true });
  ok((await bridge.handleEvent(ev({ session_id: "bbbb1111-1111-1111-1111-000000000001", client_hint: "multica" }))).decision === "pass"
    && mk.mgr.getExternal("ext-bbbb1111-1111-1111-1111-000000000001")?.client_source === "multica", "开第三方：multica 建卡带 client_source=multica");
  ok((await bridge.handleEvent(ev({ session_id: "bbbb2222-2222-2222-2222-000000000002", client_hint: "orca" }))).decision === "pass"
    && mk.mgr.getExternal("ext-bbbb2222-2222-2222-2222-000000000002")?.client_source === "orca", "开第三方：orca 建卡带 client_source=orca");
  ok(mk.mgr.getExternal("ext-aaaa5555-5555-5555-5555-000000000005")?.client_source === "cli", "无签名卡 client_source=cli（显式落卡）");

  // 关 CLI：CLI 桶（无签名/未知）拒（第三方保持开——两键正交）
  setCfg({ collectClientSessions: true, collectCliSessions: false });
  {
    const seqBefore = mk.bus.lastSeq();
    ok((await bridge.handleEvent(ev({ session_id: "cccc1111-1111-1111-1111-000000000001" }))).decision === "pass"
      && mk.mgr.getExternal("ext-cccc1111-1111-1111-1111-000000000001") === undefined && mk.bus.lastSeq() === seqBefore,
      "关 CLI：无签名事件拒（不建卡不记事件）");
  }
  // 关 CLI 下第三方照收（两键正交）
  ok((await bridge.handleEvent(ev({ session_id: "dddd1111-1111-1111-1111-000000000001", client_hint: "multica" }))).decision === "pass"
    && mk.mgr.getExternal("ext-dddd1111-1111-1111-1111-000000000001") !== undefined, "关 CLI：multica 照收（正交）");
  bridge.close();
}

// ---------- S3 扫描口闸正反（引擎档案 + 孤儿收养） ----------
section("S3 扫描口闸（引擎档案 + 孤儿）");
{
  // 引擎档案：伪造 codex rollout（test-adoptgate 同款夹具形态）
  const CODEX = mkDir("codex-root");
  dirs.push(CODEX);
  process.env.CCR_CODEX_SESSIONS_ROOT = CODEX;
  const metaLine = (iso: string, id: string, cwd: string) =>
    JSON.stringify({ timestamp: iso, type: "session_meta", payload: { id, cwd } }) + "\n";
  const mkRollout = (name: string, id: string, cwd: string) => {
    writeFileSync(join(CODEX, name), metaLine(new Date(Date.now() - 3600_000).toISOString(), id, cwd));
  };
  mkRollout("rollout-mc.jsonl", "mc111111111", MULTICA_CWD);
  mkRollout("rollout-cli.jsonl", "cli2222222", PLAIN_CWD);

  {
    // 关第三方：multica cwd 拒建卡；CLI cwd 照收
    const mk = mkManager("s3a");
    setCfg({ collectClientSessions: false });
    const bridge = new Bridge(mk.bus, mk.mgr, { gateTools: new Set(), hasClients: () => false, dataDir: mk.DATA });
    bridge.runBootScan();
    ok(mk.mgr.getExternal("ext-codex-mc111111111") === undefined, "引擎口关第三方：multica cwd 拒建卡");
    ok(mk.mgr.getExternal("ext-codex-cli2222222") !== undefined, "引擎口关第三方：CLI cwd 照收");
    ok(mk.mgr.getExternal("ext-codex-cli2222222")?.client_source === "cli", "引擎口 CLI 卡带 client_source=cli");
    // 翻开后重扫：multica 转录还在新鲜窗内 → 收编（建卡时定 source；缺省已关，显式开）
    setCfg({ collectClientSessions: true });
    bridge.scanExternalEngines();
    ok(mk.mgr.getExternal("ext-codex-mc111111111")?.client_source === "multica", "引擎口翻开重扫：multica 收编带 client_source=multica");
    bridge.close();
  }
  {
    // 开第三方基线：双样本照收（防上面误绿——闸只在关态拦；缺省已关，显式开）
    const mk = mkManager("s3b");
    setCfg({ collectClientSessions: true });
    const bridge = new Bridge(mk.bus, mk.mgr, { gateTools: new Set(), hasClients: () => false, dataDir: mk.DATA });
    bridge.runBootScan();
    ok(mk.mgr.getExternal("ext-codex-mc111111111")?.client_source === "multica"
      && mk.mgr.getExternal("ext-codex-cli2222222")?.client_source === "cli", "引擎口双开：multica/cli 双收编带各自 source");
    // 已建卡不受闸：翻关后重扫不删卡不重建（隐藏集归下发面管）
    setCfg({ collectClientSessions: false });
    bridge.scanExternalEngines();
    ok(mk.mgr.getExternal("ext-codex-mc111111111") !== undefined, "引擎口已建卡不受闸（建卡前判语义）");
    bridge.close();
  }

  // 孤儿收养：fakeBridge 承原型链（test-alive 同款范式）
  const ORPHAN_ROOT = mkDir("orphan-projects");
  dirs.push(ORPHAN_ROOT);
  process.env.CCR_PROJECTS_ROOT = ORPHAN_ROOT;
  const PROJ = join(ORPHAN_ROOT, "proj-o");
  mkdirSync(PROJ, { recursive: true });
  const orphanLine = (cwd: string) =>
    JSON.stringify({ type: "user", cwd, message: { role: "user", content: "hi" } }) + "\n" +
    JSON.stringify({ type: "assistant", cwd, message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] } }) + "\n";
  const mkOrphan = (sid: string, cwd: string) => {
    const p = join(PROJ, `${sid}.jsonl`);
    writeFileSync(p, orphanLine(cwd));
    utimesSync(p, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000));
    return p;
  };
  mkOrphan("eeee1111-1111-1111-1111-000000000001", MULTICA_CWD);
  mkOrphan("eeee2222-2222-2222-2222-000000000002", PLAIN_CWD);
  {
    const mk = mkManager("s3c");
    setCfg({ collectClientSessions: false });
    const fakeBridge: unknown = Object.create(Bridge.prototype);
    Object.assign(fakeBridge as object, {
      mgr: mk.mgr,
      transcriptPaths: new Map<string, string>(),
      orphanProbe: new Map<string, { size: number; ts: number; adopt: boolean }>(),
      orphanSkipBannerShown: true,
      ensureQueuePoll: () => {},
    });
    (fakeBridge as { adoptOrphans(): void }).adoptOrphans();
    ok(mk.mgr.getExternal("ext-eeee1111-1111-1111-1111-000000000001") === undefined, "孤儿口关第三方：multica cwd 拒收养");
    ok(mk.mgr.getExternal("ext-eeee2222-2222-2222-2222-000000000002") !== undefined, "孤儿口关第三方：CLI cwd 照收养");
    ok(mk.mgr.getExternal("ext-eeee2222-2222-2222-2222-000000000002")?.client_source === "cli", "孤儿口 CLI 卡带 client_source=cli");
    setCfg({ collectClientSessions: true });
    (fakeBridge as { adoptOrphans(): void }).adoptOrphans();
    ok(mk.mgr.getExternal("ext-eeee1111-1111-1111-1111-000000000001")?.client_source === "multica", "孤儿口翻开重扫：multica 收养带 client_source=multica");
  }
  // 还原隔离根，防后续段误扫（S7 真服务器 boot 扫描会读同一批 CCR_*_SESSIONS_ROOT）
  process.env.CCR_PROJECTS_ROOT = EMPTY;
  process.env.CCR_CODEX_SESSIONS_ROOT = mkDir("codex-empty");
  dirs.push(process.env.CCR_CODEX_SESSIONS_ROOT);
}

// ---------- S4 翻转恢复＋下发链 ----------
section("S4 翻转恢复＋下发链（隐藏集/开关态/R2）");
{
  const mk = mkManager("s4");
  mk.mgr.ensureExternal("ext-mc-1", PLAIN_CWD, "mc 卡", "mc-1", 0, { client_source: "multica" });
  mk.mgr.ensureExternal("ext-or-1", PLAIN_CWD, "orca 卡", "or-1", 0, { client_source: "orca" });
  mk.mgr.ensureExternal("ext-cli-1", PLAIN_CWD, "cli 卡", "cli-1", 0, { client_source: "cli" });
  mk.mgr.ensureExternal("ext-old-1", PLAIN_CWD, "老卡", "old-1", 0); // 旧 relay 建的卡（无 client_source）

  // 缺省（1207 用户令）：clients 关——隐藏集=存量第三方全集（现算派生），cli/老卡不进
  const hidden = mk.mgr.clientHiddenSessionIds();
  ok(hidden.includes("ext-mc-1") && hidden.includes("ext-or-1") && hidden.length === 2, "缺省：隐藏集=orca+multica 全集（cli/老卡不进）");
  ok(mk.mgr.collectSwitches().clients === false && mk.mgr.collectSwitches().cli === true, "缺省 collectSwitches：clients 关/cli 开");
  const st = mk.mgr.employeeHomeState();
  ok(st.collect_clients === false && st.collect_cli === true, "缺省 settingsState 双键（SETTINGS_UPDATED/SNAPSHOT.settings 单口）");
  const snapIds = mk.mgr.snapshot().map((s) => s.session_id);
  ok(snapIds.includes("ext-mc-1") && snapIds.includes("ext-or-1"), "R2：snapshot() 照常全量不滤（内部消费面零扰动）");

  // 显式开：自动恢复（开关态即唯一事实源，不持久化）
  setCfg({ collectClientSessions: true });
  ok(mk.mgr.clientHiddenSessionIds().length === 0, "显式开：隐藏集自动恢复空（无残留状态）");
  ok(mk.mgr.collectSwitches().clients === true && mk.mgr.employeeHomeState().collect_clients === true, "显式开：collectSwitches/settingsState 跟随翻转");

  // 关 CLI（第三方保持开）：CLI 开关只挡新增采集，不隐藏存量——任务契约口径
  setCfg({ collectClientSessions: true, collectCliSessions: false });
  ok(mk.mgr.clientHiddenSessionIds().length === 0, "关 CLI：隐藏集不扩（CLI 存量不隐藏，只挡新增）");
}

// ---------- S5 回放存活 ----------
section("S5 回放存活（bootReplayFile）");
{
  const mk = mkManager("s5");
  setCfg({ collectClientSessions: true }); // 建 multica 卡需显式开（缺省已关第三方）
  const bridge = new Bridge(mk.bus, mk.mgr, { gateTools: new Set(), hasClients: () => false, dataDir: mk.DATA });
  await bridge.handleEvent(ev({ session_id: "ffff1111-1111-1111-1111-000000000001", client_hint: "multica" }));
  await bridge.handleEvent(ev({ session_id: "ffff2222-2222-2222-2222-000000000002" }));
  bridge.close();
  const boot = await bootReplayFile(join(mk.DATA, "events.ndjson"));
  ok(boot.sessions.get("ext-ffff1111-1111-1111-1111-000000000001")?.state.client_source === "multica", "重启回放：multica 卡 client_source 保持");
  ok(boot.sessions.get("ext-ffff2222-2222-2222-2222-000000000002")?.state.client_source === "cli", "重启回放：CLI 卡 client_source 保持");
  ok(boot.sessions.get("ext-ffff1111-1111-1111-1111-000000000001")?.state.external === true, "回放 external 标记同帧存活（既有语义不回归）");
}

// ---------- S6 hook 真进程 e2e ----------
section("S6 hook 真进程（bridge-hook.mjs 第三方零接触＋无签名照常 POST）");
{
  const HOME6 = mkdtempSync(join(tmpdir(), "ccr-clisrc-e2e-home-"));
  dirs.push(HOME6);
  const DATA6 = join(HOME6, ".cc-deck", "data");
  mkdirSync(DATA6, { recursive: true });
  const bodies: Record<string, unknown>[] = [];
  const srv = createServer((req, res) => {
    let b = "";
    req.setEncoding("utf-8");
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try { bodies.push(JSON.parse(b)); } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port6 = (srv.address() as { port: number }).port;
  writeFileSync(join(DATA6, "bridge.json"), JSON.stringify({ port: port6, token: "e2e-clisrc" }));
  const HOOK6 = join(dirname(fileURLToPath(import.meta.url)), "..", "hooks", "bridge-hook.mjs");
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, HOME: HOME6 };
  delete baseEnv.CCR_RELAY_CHILD; // 生产早退口不得命中
  for (const k of Object.keys(baseEnv)) if (k.startsWith("ORCA_") || k.startsWith("MULTICA_")) delete baseEnv[k];
  // 异步 spawn（桩 server 在本进程——spawnSync 会饿死事件循环，test-hookfail 排查实锤）
  const runHook = (event: Record<string, unknown>, extra: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const p = spawn(process.execPath, [HOOK6], { env: { ...baseEnv, ...extra } });
      p.stdin.write(JSON.stringify(event));
      p.stdin.end();
      p.on("close", (code) => resolve(code ?? -1));
    });
  const mkEvent = (sid: string) => ({ hook_event_name: "PostToolUse", session_id: sid, tool_name: "Bash", tool_use_id: `tu-${sid}`, cwd: "/fx/plain-proj" });
  // 第三方 env 签名（1207 用户令）：hook 零接触——exit 0、零 POST、零写盘
  const n0 = bodies.length;
  ok(await runHook(mkEvent("e2e-orca-1"), { ORCA_PANE_KEY: "p1" }) === 0, "hook 子进程静默退出 0（orca env）");
  ok(await runHook(mkEvent("e2e-mc-1"), { MULTICA_TASK_ID: "t1" }) === 0, "hook 子进程静默退出 0（multica env）");
  await new Promise<void>((r) => setTimeout(r, 300));
  ok(bodies.length === n0, `第三方签名零 POST（实收 ${bodies.length - n0}）`);
  ok(!existsSync(join(DATA6, "hook-debug.log")) && !existsSync(join(DATA6, "hook-post-fail.json")) && !existsSync(join(DATA6, "hook-dedup")),
    "第三方签名零写盘（diag/健康账/去重标记全不碰）");
  // env 签名缺失：维持现行为——照常 POST 且不带 client_hint 键
  ok(await runHook(mkEvent("e2e-cli-1"), {}) === 0, "hook 子进程静默退出 0（无签名）");
  await new Promise<void>((r) => setTimeout(r, 300));
  const got = bodies.slice(n0);
  ok(got.length >= 1, `无签名照常 POST（实 ${got.length}）`);
  ok(got[0] && !("client_hint" in got[0]), "无签名 body 不带 client_hint 键（缺省不传）");
  await new Promise<void>((r) => srv.close(() => r()));
}

// ---------- S7 真服务器集成 ----------
section("S7 真服务器（SNAPSHOT 双键＋翻转广播＋R2）");
{
  // 隔离钉档（test-bridge 同款）：独立端口/数据域/组织域/CLAUDE_CONFIG_DIR，绝不触生产
  const BASE = mkdtempSync(join(tmpdir(), "ccr-clisrc-srv-"));
  dirs.push(BASE);
  const DATA = join(BASE, "data");
  const ORG = join(BASE, "org");
  const CCFG7 = join(BASE, "claude-cfg");
  const ART = join(BASE, "artifacts");
  mkdirSync(DATA); mkdirSync(ORG); mkdirSync(CCFG7); mkdirSync(ART);
  const savedPort = process.env.CCR_PORT, savedToken = process.env.CCR_TOKEN, savedBt = process.env.CCR_BRIDGE_TOKEN;
  const savedData = process.env.CCR_DATA_DIR, savedOrg = process.env.CCR_ORG_DIR, savedCc = process.env.CCR_CLAUDE_CONFIG_DIR;
  const savedArt = process.env.CCR_ARTIFACTS_DIR, savedLeader = process.env.CCR_NO_LEADER;
  process.env.CCR_PORT = process.env.CCR_TEST_PORT || "8819";
  process.env.CCR_TOKEN = "clisrc-tok";
  process.env.CCR_BRIDGE_TOKEN = "clisrc-bt";
  process.env.CCR_DATA_DIR = DATA;
  process.env.CCR_ORG_DIR = ORG;
  process.env.CCR_CLAUDE_CONFIG_DIR = CCFG7;
  process.env.CCR_ARTIFACTS_DIR = ART;
  process.env.CCR_NO_LEADER = "1";
  setCfg({});
  try {
    const cfg7 = loadConfig();
    const bus7 = new EventBus({ persistPath: join(DATA, "events.ndjson") });
    const mgr7 = new SessionManager(bus7, cfg7);
    const server7 = startServer(bus7, mgr7, cfg7, {});
    await new Promise<void>((r) => setTimeout(r, 300));
    const http7 = `http://127.0.0.1:${cfg7.port}`;
    const frames: Envelope[] = [];
    const openWs = () => new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cfg7.port}/ws?token=${cfg7.token}`);
      ws.on("message", (d) => { try { frames.push(JSON.parse(String(d)) as Envelope); } catch {} });
      ws.once("open", () => resolve(ws));
      return ws;
    });
    const snapOf = () => frames.find((e) => e.type === "SNAPSHOT") as (Envelope & { payload: { collect?: { clients: boolean; cli: boolean }; client_hidden_session_ids?: string[]; sessions?: { session_id: string }[] } }) | undefined;
    let ws = await openWs();
    await new Promise<void>((r) => setTimeout(r, 400));
    // 缺省（1207 用户令）：clients 关/cli 开（真服务器直连口锁缺省态）
    ok(snapOf()?.payload.collect?.clients === false && snapOf()?.payload.collect?.cli === true, "SNAPSHOT 缺省 collect 态：clients 关/cli 开（ws-server 直连口）");
    ok(Array.isArray(snapOf()?.payload.client_hidden_session_ids) && snapOf()!.payload.client_hidden_session_ids!.length === 0, "SNAPSHOT 缺省隐藏集空数组（无第三方存量卡——能力位）");
    // 真链路建卡：HTTP /bridge/hook + client_hint=multica——缺省关态下闸拒（开箱即不收纳）
    const hook7 = (body: Record<string, unknown>) =>
      fetch(`${http7}/bridge/hook`, { method: "POST", headers: { "content-type": "application/json", "x-bridge-token": cfg7.bridgeToken }, body: JSON.stringify(body) })
        .then((r) => r.json().catch(() => ({})));
    const dr0 = await hook7({ event: "UserPromptSubmit", session_id: "e2e7-mc-1", cwd: "/fx/plain-proj", prompt: "hi", client_hint: "multica" });
    await new Promise<void>((r) => setTimeout(r, 200));
    ok(dr0.decision === "pass" && mgr7.getExternal("ext-e2e7-mc-1") === undefined, "缺省：multica hook 事件被闸拒（不建卡）");
    // 翻开：POST /api/plugin-config → SETTINGS_UPDATED 瞬态帧（广播 collect_clients=true）
    const pr = await (await fetch(`${http7}/api/plugin-config?token=${cfg7.token}&collectClientSessions=1`, { method: "POST" })).json() as { ok: boolean; config: { collectClientSessions: boolean; collectCliSessions: boolean } };
    ok(pr.ok === true && pr.config.collectClientSessions === true && pr.config.collectCliSessions === true, "plugin-config POST 开第三方（回显生效值）");
    await new Promise<void>((r) => setTimeout(r, 300));
    const settings7 = frames.find((e) => e.type === "SETTINGS_UPDATED") as (Envelope & { payload: { collect_clients?: boolean; collect_cli?: boolean } }) | undefined;
    ok(settings7?.payload.collect_clients === true && settings7?.payload.collect_cli === true, "翻开广播 SETTINGS_UPDATED 双键（settingsState 单口）");
    frames.length = 0;
    // 翻开后真链路建卡成功
    const dr1 = await hook7({ event: "UserPromptSubmit", session_id: "e2e7-mc-1", cwd: "/fx/plain-proj", prompt: "hi2", client_hint: "multica" });
    await new Promise<void>((r) => setTimeout(r, 200));
    ok(dr1.decision === "pass" && mgr7.getExternal("ext-e2e7-mc-1")?.client_source === "multica", "开第三方：真 HTTP hook 建卡 client_source=multica");
    // 翻关：SETTINGS_UPDATED 广播 + 新连接 SNAPSHOT 隐藏集
    const pr2 = await (await fetch(`${http7}/api/plugin-config?token=${cfg7.token}&collectClientSessions=0`, { method: "POST" })).json() as { ok: boolean; config: { collectClientSessions: boolean } };
    ok(pr2.ok === true && pr2.config.collectClientSessions === false, "plugin-config POST 关第三方（回显生效值）");
    await new Promise<void>((r) => setTimeout(r, 300));
    const settings8 = frames.find((e) => e.type === "SETTINGS_UPDATED") as (Envelope & { payload: { collect_clients?: boolean; collect_cli?: boolean } }) | undefined;
    ok(settings8?.payload.collect_clients === false && settings8?.payload.collect_cli === true, "翻关广播 SETTINGS_UPDATED 双键（双向翻转各广播一次）");
    frames.length = 0;
    ws.terminate();
    ws = await openWs();
    await new Promise<void>((r) => setTimeout(r, 400));
    const hidden7 = snapOf()?.payload.client_hidden_session_ids ?? [];
    ok(hidden7.includes("ext-e2e7-mc-1"), `重连 SNAPSHOT 隐藏集含 multica 卡（实 ${JSON.stringify(hidden7)}）`);
    ok((snapOf()?.payload.sessions ?? []).some((x) => x.session_id === "ext-e2e7-mc-1"), "R2：SNAPSHOT.sessions 照常全量不滤（隐藏卡仍在列表）");
    // 翻回：隐藏集恢复空
    await fetch(`${http7}/api/plugin-config?token=${cfg7.token}&collectClientSessions=1`, { method: "POST" });
    frames.length = 0;
    ws.terminate();
    ws = await openWs();
    await new Promise<void>((r) => setTimeout(r, 400));
    ok((snapOf()?.payload.client_hidden_session_ids ?? []).length === 0, "翻回开后重连 SNAPSHOT 隐藏集恢复空");
    ws.terminate();
    await server7.close();
  } finally {
    const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore("CCR_PORT", savedPort); restore("CCR_TOKEN", savedToken); restore("CCR_BRIDGE_TOKEN", savedBt);
    restore("CCR_DATA_DIR", savedData); restore("CCR_ORG_DIR", savedOrg); restore("CCR_CLAUDE_CONFIG_DIR", savedCc);
    restore("CCR_ARTIFACTS_DIR", savedArt); restore("CCR_NO_LEADER", savedLeader);
  }
}

// ---------- 收尾 ----------
for (const k of ENV_KEYS) {
  if (savedEnv[k] === undefined) delete process.env[k];
  else process.env[k] = savedEnv[k];
}
for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
console.log(`\n${pass} ok / ${fail} FAIL`);
if (fail > 0) { console.error(`FAIL：共 ${fail} 条未过`); process.exit(1); }
console.log("全部通过：DEV-254 收纳来源开关一期 relay 核心（分类＋双键＋三闸＋隐藏集＋回放）");
process.exit(0);
