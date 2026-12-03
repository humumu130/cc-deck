// stuckWatch 长窗跳窗分支可分辨覆盖——#230（stuckfail-coverage）回执遗留转单。
// 被测分支：bridge.ts sweepStuckInputs 的
//   `const threshold = w0.tries > 0 ? this.stuckAfterMs : firstMs;`
//   （firstMs = Math.min(10_000, stuckAfterMs)，无独立旋钮、恒随 stuckAfterMs 收敛）
//
// 为什么独立成文件（不动 test-bridge.ts 顶层 env）：主套件头 CCR_STUCK_AFTER_MS=2000
// 压缩使 firstMs=min(10s,2s)=2s 与 stuckAfterMs=2s 同值——tries>0 跳窗分支不可分辨
//（主套件大量段落以 2s 窗为时钟断言界，:1981 注释在案，顶层 env 不可动）。本场景用
// 组合旋钮自然分离两窗（纯测试侧，bridge.ts 只读引用）：
//   CCR_STUCK_AFTER_MS=11000 → stuckAfterMs=11_000；firstMs=min(10_000,11_000)=10_000
// 夹具条目 ts 年龄回拨到 (10s,11s) 带内（套件先例 `ts: Date.now()-9000` 同款手法）时：
//   tries=0 → firstMs=10s 快窗 → 命中补发
//   tries>0 → 跳 stuckAfterMs=11s 长窗 → 不命中（年龄跨过 11s 后才命中）
// 同夹具仅翻 tries 即翻转结果 = 分支可分辨实证（生产 90s 长窗形态的定向覆盖面）。
//
// 形态选型（任务步骤 1 的 a/b 二选一，实证取 a）：进程内直驱——env 只需在 Bridge
// 构造前就位（bridge.ts:507 stuckAfterMs 为构造时读取，非模块加载时），无模块级时序
// 竞争，不需要 spawn 子进程形态（b）。零口零真实 listen：不 startServer / 不
// runBootScan / 不 handleEvent（三者都会挂 3s 主循 ensureQueuePoll 引入自然 sweep
// 相位），看门狗只由本文件 cast 直调 sweepStuckInputs() 驱动（test-bridge 45 段既有
// cast 手法）；会话用 mgr.ensureExternal/setExternalCliPid 直建；守门 CCR_TYPE_GUARD=
// off 关异步快照（被测分支在守门 fork 上游，关守门纯为消相位）。端口登记：无口
//（docs/test-port-allocation.md 表尾注记）。
//
// 直跑：cd relay && npm run test:stuckwindow（或 npx tsx tests/test-bridge-stuckwindow.ts）
// 已知伴生面：SessionManager 构造触发 read-mode 影子导入（后台异步 ~750ms，日志
// [read-mode] 行）——落在 CCR_ORG_DIR 隔离空源上，不触内存夹具，多轮实测零扰。
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { loadConfig } from "../src/config.js";
import { Bridge } from "../src/bridge.js";
import { normKey } from "../src/summarizer.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
}
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// 轮询等假注入器落盘（spawn 高负载可达秒级——test-bridge 文件头注前科，固定窗假阴）
const waitLog = async (pred: () => boolean, ms = 8000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end && !pred()) await wait(100);
};

// ---- 环境隔离（先于 loadConfig/构造；stuckAfterMs 构造时读取）----
// 组合旋钮：11s 使 firstMs(10s) 与 stuckAfterMs(11s) 分离 1s——本场景的存在理由
process.env.CCR_STUCK_AFTER_MS = "11000";
process.env.CCR_STUCK_RETRY_MS = "1500";
// 守门关闭：被测 threshold 分支在 guardConfig() fork 上游；关守门消异步快照相位
process.env.CCR_TYPE_GUARD = "off";
// 假注入器（test-bridge 同款）：enter 落盘 [pid, ""]，文本注入 [pid, text]
process.env.CCR_INJECT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
const INJECT_LOG = fileURLToPath(new URL("../data/test-stuckwindow/inject.log", import.meta.url));
rmSync(fileURLToPath(new URL("../data/test-stuckwindow/", import.meta.url)), { recursive: true, force: true });
mkdirSync(fileURLToPath(new URL("../data/test-stuckwindow/", import.meta.url)), { recursive: true });
process.env.CCR_INJECT_LOG = INJECT_LOG;
// 数据面隔离（test-bridge 同款清单）：dataDir/org/claude-config/projects-root/引擎根
process.env.CCR_DATA_DIR = fileURLToPath(new URL("../data/test-stuckwindow/datadir/", import.meta.url));
process.env.CCR_ORG_DIR = fileURLToPath(new URL("../data/test-stuckwindow/orgdir/", import.meta.url));
process.env.CCR_PROJECTS_ROOT = fileURLToPath(new URL("../data/test-stuckwindow/projects/", import.meta.url));
const CCFG = fileURLToPath(new URL("../data/test-stuckwindow/claude-cfg/", import.meta.url));
mkdirSync(CCFG, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CCFG;
const ENGINE_ROOT = fileURLToPath(new URL("../data/test-stuckwindow/engine-sessions/", import.meta.url));
mkdirSync(ENGINE_ROOT, { recursive: true });
for (const k of ["CCR_CODEX_SESSIONS_ROOT", "CCR_TRAE_SESSIONS_ROOT", "CCR_QWEN_SESSIONS_ROOT", "CCR_CODEBUDDY_SESSIONS_ROOT", "CCR_ZCODE_SESSIONS_ROOT"]) process.env[k] = ENGINE_ROOT;
process.env.CCR_NO_LEADER = "1"; // 防御性：本场景不走 index.ts 启动序
process.env.CCR_NO_TERM_LINE = "1"; // 防御性：后台采集面关门
process.env.CCR_TOKEN = "stuckwindow-token-123";
process.env.CCR_BRIDGE_TOKEN = "stuckwindow-bridge-456";

const fakeLog = (): string[][] => {
  let raw: string;
  try {
    raw = readFileSync(INJECT_LOG, "utf-8");
  } catch {
    return [];
  }
  const out: string[][] = [];
  for (const l of raw.split(/\r?\n/)) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
};
const enters = (pid: string) => fakeLog().filter((a) => a[0] === pid && a[1] === "").length;

// ---- 进程内最小装配（零口：不 startServer，无任何 listen）----
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const bridge = new Bridge(bus, mgr, { gateTools: new Set(), hasClients: () => false, dataDir: cfg.dataDir });
const b = bridge as unknown as {
  sweepStuckInputs(): void;
  stuckAfterMs: number;
  stuckRetryMs: number;
  stuckWatch: Map<string, { lastTry: number; tries: number; skips: number; given_up: boolean; msgKey: string }>;
};

// 夹具常数：年龄带卡 (firstMs, stuckAfterMs)=(10s,11s) 中段，两侧各 ≥400ms 余量抗钟抖
const AGE_MID = 10_500; // tries=0 命中 / tries>0 跳窗的分辩带
const AGE_OVER = 11_600; // 跨过长窗后的命中带
const AGE_UNDER = 9_500; // firstMs 下界对照（证快窗非零阈值）
const EV_CWD = "/home/user/proj-stuckwindow"; // 假路径（#275S 沙盒护栏免疫，local3red 先例）

// 0. 旋钮形态断言：两窗分离前提（不成立则后续行为断言全部失去分辨力）
assert(b.stuckAfterMs === 11_000, `旋钮就位 stuckAfterMs=11000（got ${b.stuckAfterMs}）`);
const firstMs = Math.min(10_000, b.stuckAfterMs);
assert(firstMs === 10_000, `firstMs=min(10s,11s)=10s（got ${firstMs}）`);
console.log(`  info 两窗分离：firstMs=${firstMs} stuckAfterMs=${b.stuckAfterMs} 差窗=${b.stuckAfterMs - firstMs}ms`);

const mkSession = (sid: string, pid: number, prompt: string): void => {
  mgr.ensureExternal(sid, EV_CWD, prompt, sid.replace("ext-", ""));
  mgr.setExternalCliPid(sid, pid);
  mgr.setExternalStatus(sid, "WORKING", "跑");
};

// A. tries=0 @10.5s → firstMs 快窗命中：补发一発
const SID_A = "ext-stuckwin-a";
const PID_A = "999101";
const MSG_A = "stuckwindow 滞留夹具甲";
mkSession(SID_A, Number(PID_A), "长窗跳窗夹具A");
mgr.setExternalPending(SID_A, [{ text: MSG_A, ts: Date.now() - AGE_MID }]);
b.sweepStuckInputs();
await waitLog(() => enters(PID_A) >= 1);
assert(enters(PID_A) === 1, "A tries=0 @10.5s → firstMs(10s) 快窗命中补发");
const wA = b.stuckWatch.get(SID_A);
assert(!!wA && wA.tries === 1 && wA.lastTry > 0, "A 账本 tries 0→1（真补发计数）");
// 清场：后续 sweep 不再访 A（防跨段误发噪声）
mgr.setExternalPending(SID_A, []);
b.stuckWatch.delete(SID_A);

// B. tries=1 @10.5s（同款夹具仅翻 tries）→ 长窗(11s)未达：跳窗不补发
const SID_B = "ext-stuckwin-b";
const PID_B = "999102";
const MSG_B = "stuckwindow 滞留夹具乙";
const MSG_B2 = "stuckwindow 年轻尾条乙"; // 尾条钉 headKey FIFO 头选取（:4449）：头选取回归成取尾（年轻条）
mkSession(SID_B, Number(PID_B), "长窗跳窗夹具B"); // 时 w0 落到尾 key 的 fresh 账本（tries=0→firstMs）→ B 误红，本场景即捕获
// lastTry=0 放开限速（stuckRetryMs）——若 B 被拦，拦截者只能是 threshold 分支（特异性）
b.stuckWatch.set(SID_B, { lastTry: 0, tries: 1, skips: 0, given_up: false, msgKey: normKey(MSG_B) });
mgr.setExternalPending(SID_B, [{ text: MSG_B, ts: Date.now() - AGE_MID }, { text: MSG_B2, ts: Date.now() - 1_000 }]);
b.sweepStuckInputs();
await wait(2000); // 误发时假注入器 spawn+落盘在此窗内必达（高负载 spawn 可达秒级——test-bridge 文件头注前科）
assert(enters(PID_B) === 0, "B tries=1 @10.5s → stuckAfterMs(11s) 长窗未达，跳窗零补发");
const wB = b.stuckWatch.get(SID_B);
assert(!!wB && wB.tries === 1 && wB.lastTry === 0 && wB.given_up === false && wB.msgKey === normKey(MSG_B), "B 账本原样保留（#211 非全额重置面；lastTry=0 证非限速拦截；msgKey 恒头键）");

// C. 同会话同账本，仅年龄跨过 11s → 长窗命中补发（B↔C 翻转自证：唯一变量=ts 年龄）
mgr.setExternalPending(SID_B, [{ text: MSG_B, ts: Date.now() - AGE_OVER }, { text: MSG_B2, ts: Date.now() - 1_000 }]);
b.sweepStuckInputs();
await waitLog(() => enters(PID_B) >= 1);
assert(enters(PID_B) === 1, "C 同账本(tries=1) @11.6s → 长窗命中补发（B↔C 唯一差异=年龄跨 11s）");
const wB2 = b.stuckWatch.get(SID_B);
assert(!!wB2 && wB2.tries === 2 && wB2.lastTry > 0, "C 账本 tries 1→2");
mgr.setExternalPending(SID_B, []);

// D. firstMs 下界对照：tries=0 @9.5s → 快窗非零阈值，同样不补发
const SID_C = "ext-stuckwin-c";
const PID_C = "999103";
const MSG_C = "stuckwindow 滞留夹具丙";
mkSession(SID_C, Number(PID_C), "长窗跳窗夹具C");
mgr.setExternalPending(SID_C, [{ text: MSG_C, ts: Date.now() - AGE_UNDER }]); // 无手植账本（tries=0）
b.sweepStuckInputs();
await wait(2000);
assert(enters(PID_C) === 0, "D tries=0 @9.5s → firstMs 下界对照：快窗前不补发（A↔D 夹住 10s 快窗沿）");
const wC = b.stuckWatch.get(SID_C);
assert(!!wC && wC.tries === 0 && wC.lastTry === 0, "D 账本零推进（年轻条目=悬而未决，非滞留结论）");

bridge.close();
console.log("\nstuckwindow 场景全绿：tries>0 长窗跳窗分支可分辨覆盖（A↔B 同夹具翻 tries 翻转；B↔C 长窗沿；A↔D 快窗沿）");
