// chaos-gcap.ts —— 注入类⑧：组帽（group cap）排队面（2026-12-10，Orca chaos 线三轮；
// 2026-12-10 四轮随 CHAOS-G3 修批增 LD.G3 段：回执复活×收口边排水竞速红绿证）。
//
// 二轮 dqfull 烧的是**全局并发帽**分支（CCR_WORKER_CONCURRENCY_CAP，无 gid 散单），
// 二轮基线遗留明示「编制帽排队分支（enqueueCapDispatch）组帽面留三轮对象化（需建组
// +headcount_cap 编排）」。本轮补该面＋二轮新知「Leader 驻留席恒占 1 帽」的边界。
//
// 与单测 test-headcount.ts（agentFactory 进程内缝，H1-H11）的分层：单测无真子进程/
// 真派单链/真 patrol 周期——本场景 harness 级（真 relay 子进程＋真 fake-cli 父子链＋
// WS 生产握手），覆盖单测缝外四件：真链组帽受理/释放、patrol 刀2 TTL 撤单×cap-queue
// 驱逐、组帽路径 ENOSPC 写穿、Leader 驻留席算术与释放/换代竞争。
//
// 触发链（session-manager.ts 组帽路径）：cap-set 组级 headcount_cap=2 ＋两个 stall
// 形态真 worker（fake-cli 只回 assistant 不回 result → 恒 WORKING=真活在忙）→ 第三笔
// gid 派单过全局帽（缺省 6 未触）撞**组帽**（genericWorkerCount≥headcountCapOf）→
// trim 无过期席 → pickIdleRosterWorker 全忙 → groupHasLiveWorker=true →
// enqueueCapDispatch「排队不拒收」分支（台账 cap-queue queued 行＋W-DISPATCHFIX 真态
// 分叉文案「编制已满（真活 2/2）」＋saveDispatchQueue 写穿）。
//
// 场景→注入→观察→恢复验证→红绿证：
//   GC1 组帽触顶：第三笔 ACK queued:true seats-busy＋台账 cap-queue 行＋健康盘即落盘。
//   GC2 FIFO 深度：第二排队单照常受理，文件序 q1→q2。
//   GC3 调帽释放：cap-set 2→3 即排水（台账同 id 收敛 queued→running＋承接者入编 3/3）。
//   GC4 除名释放：member-retire 腾位排水（新 worker 入编回 3/3，退休者出册，队列空）。
//   GC5 排队超时：patrol 刀2 TTL（CCR_UNCLAIMED_TTL_H 加速口径 ~29s，缺省 6h 只压阈值
//     不改编排）→ 台账 failed「未认领超时撤单」＋evictQueuedDispatch 驱逐＋boardtruth
//     审计帧落 DATA 面。
//   GC5b 失败回执×patrol 活跃窗（CHAOS-G2 红绿证，2026-12-10 修批随场景）：member-retire
//     在途单 failed 收口→[派单失败回执] 注入 Leader 落 user_message——修前被 dutyUserActiveSkip
//     当「真实用户话语」逐拍静音 runFull（失败风暴=巡检全暗）；修后判据分流（严格面
//     lastRealUserUtteranceAt），回执落后观察窗零「活跃窗跳过」行。
//   GC6 帽面×ORG 盘满：ORG 落限额 tmpfs 榨至 ENOSPC → 撞组帽仍 ACK queued（内存权威）
//     ＋写穿退避梯 warn＋盘上恒旧态＋1s 首拍内释放补写（衔接二轮 dqfull 同梯，聚焦
//     帽层面）＋台账/队列韧性不对称红证（补写只救队列文件，台账行无人补——CHAOS-Q2）。
//   LD Leader 驻留席边界（低全局帽 relay2=3，无组纯全局帽面；CCR_PM_DUTY=0＋
//     CCR_PM_KEEPALIVE=0 隔离回占链）：
//     boot 后仅 Leader 一席在忙（空 prompt parked 形态=WORKING+agent 计帽）；散单派到
//     queued 的 spawned=cap−1（有效 worker 帽算术红证）；kill Leader cli（keepalive 关
//     ＝无自动拉回——四轮诊断实证 kill 后仅 SESSION_ERROR、无复活回合；三轮叙述的
//     「复活回合」是 keepalive=ON 生产形态）→ SESSION_ERROR＝kill 边 failed 回合收口
//     （席位释放 settle 边）；
//     [G3 修后] settle 边无条件排水：释放席即归 FIFO 排队者（LD.8 qL 接续＋LD.9 新到者
//     排队——三轮「排队单不醒/释放席被新单直吃〔非 FIFO〕」两红证面随修法根除，三轮
//     形态见基线档存档）；LD.G3 回执复活竞速面：kill w1→failed 回执注入复活 Leader
//     （closeOpenDispatches 内同步，先占帽口）→ 收口尾 drain 恒错过——复活回合收口
//     ＝settle 边（修=onTurnEnd 尾无条件排水＋drainEpoch 世代去重）——绿证=无组动作/
//     无 sweep（relay2 CCR_NO_DISPATCH_SWEEP=1）12s 窗 nl queued→running；修前红=同窗
//     nl 永悬（由排水钩断言救场存档）；消息唤醒 Leader 换代（新 pid，形态翻回 stall）
//     回占帽（resume 不受帽闸，running 4>cap）→ 新单再排队（驻留席恒占回归）。
//
// 红线落地：同 chaos-diskfull/dqfull——只写 CHAOS_FULL_DIR（容器 --tmpfs size= 限额挂载），
// 绝不写真写满宿主盘；未提供限额目录＝整套红跳过（诚实红）；kill 对象一律来自本套件
// 自起子进程（events.ndjson cli_pid 帧解析）。
//
// 直跑：容器内（run-container.sh）；裸 Linux 需 CHAOS_FULL_DIR 指向限额挂载。

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { ConsoleClient, Recorder, freshBase, pickPort, pidAlive, readEvents, startRelay, wait, waitFor, waitRelayReady, type RelayEnvSpec } from "./chaos-harness.js";

const TOKEN = "chaos-gcap-token-000000000008";
const TOKEN2 = "chaos-gcap-token-00000000009";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

// ---------- 小件（dqfull 同源范式） ----------

interface LedgerRow { id?: string; status?: string; receipt?: string; session_id?: string; ts?: number; project_anchor?: string }

/** 台账某 id 的末行（append-only 末行赢——drain 消费/收口判定同口径）。 */
function ledgerLast(dir: string, id: string | undefined): LedgerRow | null {
  if (!id) return null;
  let out: LedgerRow | null = null;
  try {
    for (const line of readFileSync(join(dir, "dispatch-log.ndjson"), "utf-8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try { const r = JSON.parse(t) as LedgerRow; if (r.id === id) out = r; } catch { /* 坏行跳过 */ }
    }
  } catch { return null; }
  return out;
}

/** 台账按锚找最新在跑/在派承接 sid（LD.G3 kill 目标解析：散单 worker 席位）。 */
function runningSidByAnchor(dir: string, anchor: string): string {
  let out = "";
  try {
    for (const line of readFileSync(join(dir, "dispatch-log.ndjson"), "utf-8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const r = JSON.parse(t) as LedgerRow;
        if (r.project_anchor === anchor && (r.status === "running" || r.status === "dispatched") && r.session_id) out = String(r.session_id);
      } catch { /* 坏行跳过 */ }
    }
  } catch { return ""; }
  return out;
}

/** 队列文件读侧（坏/缺=空——loadDispatchQueue 同口径）。 */
function queueIds(dir: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "dispatch-queue.json"), "utf-8")) as { items?: { dispatch_id?: string }[] };
    return Array.isArray(raw.items) ? raw.items.map((x) => String(x.dispatch_id ?? "")) : [];
  } catch { return []; }
}

/** 填充目录至 ENOSPC（逐级缩块榨干——同 chaos-diskfull/dqfull 口径）。 */
function fillToEnospc(dir: string): { bytes: number; enospc: boolean } {
  const filler = join(dir, "chaos-filler.bin");
  let bytes = 0;
  let hitEnospc = false;
  for (const size of [64 * 1024, 4 * 1024, 256, 16, 1]) {
    const chunk = Buffer.alloc(size, 0x63);
    try {
      for (;;) { appendFileSync(filler, chunk); bytes += size; }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOSPC") hitEnospc = true;
      else throw e;
    }
  }
  return { bytes, enospc: hitEnospc };
}
function canaryWrite(dir: string): boolean {
  const p = join(dir, `chaos-canary-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
  try { appendFileSync(p, "x"); rmSync(p, { force: true }); return true; } catch { return false; }
}

/** fake-cli 会话级控制标记（per-turn 读）。 */
const marker = (dir: string, mode: "stall" | "normal") => {
  writeFileSync(join(dir, ".chaos-fake.json"), JSON.stringify({ mode, turnDelayMs: 200 }));
};

/** 首组 roster（泛 worker sid 列表——projects.json 直读）。 */
function rosterOf(orgDir: string): string[] {
  try {
    const f = JSON.parse(readFileSync(join(orgDir, "projects.json"), "utf-8")) as { groups?: { headcount?: { session_id?: string }[] }[] };
    return (f.groups?.[0]?.headcount ?? []).map((h) => String(h.session_id ?? ""));
  } catch { return []; }
}
function gidOf(orgDir: string): string {
  try {
    const f = JSON.parse(readFileSync(join(orgDir, "projects.json"), "utf-8")) as { groups?: { id?: string }[] };
    return String(f.groups?.[0]?.id ?? "");
  } catch { return ""; }
}
function leaderSidOf(orgDir: string): string {
  try { return String((JSON.parse(readFileSync(join(orgDir, "org.json"), "utf-8")) as { leader_session_id?: string }).leader_session_id ?? ""); } catch { return ""; }
}
function chainAuditHas(dataDir: string, needle: string): boolean {
  try { return readFileSync(join(dataDir, "chain-audit.jsonl"), "utf-8").includes(needle); } catch { return false; }
}

/** events.ndjson 抓该会话最新 cli_pid（init 边产品面回写——kill 目标解析，kill9 同源）。 */
function latestPidFrame(dataDir: string, sid: string): number {
  let pid = 0;
  for (const e of readEvents(dataDir)) {
    if (e.session_id === sid && typeof e.payload?.cli_pid === "number") pid = e.payload.cli_pid;
  }
  return pid;
}

/** 诊断摘录：relay 日志中派单/排水相关尾行（红证定位用——取尾段防截前段）。 */
function diagDispatchLogs(logs: string[], n = 12): string {
  const hits = logs.filter((l) => /\[dispatch|drain|dispatch-queue|worker-cap|排队|revive|resume/.test(l));
  return hits.slice(-n).join(" ｜ ").slice(-400);
}
/** 红退出取证：relay 全量日志落 /reports（宿主挂载）供复盘。 */
function dumpRelayLogs(name: string, logs: string[], reportDir: string): void {
  try {
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(join(reportDir, `${name}-debug.log`), logs.join("\n") + "\n");
    console.log(`[chaos-gcap] 红退出日志取证：${join(reportDir, `${name}-debug.log`)}`);
  } catch { /* 尽力而为 */ }
}

/** /api/state 轻端点（帽/在忙/队列深的只读观测面）。 */
function apiState(port: number, token: string): Promise<{ workers_running?: number; workers_real_active?: number; cap?: number; queued?: number } | null> {
  return new Promise((res) => {
    const req = http.get({ host: "127.0.0.1", port, path: `/api/state?token=${encodeURIComponent(token)}`, timeout: 2000 }, (r) => {
      let b = "";
      r.on("data", (c: Buffer) => (b += c));
      r.on("end", () => { try { res(JSON.parse(b)); } catch { res(null); } });
    });
    req.on("timeout", () => { req.destroy(); res(null); });
    req.on("error", () => res(null));
  });
}
async function waitForState(port: number, token: string, pred: (s: { workers_running?: number; workers_real_active?: number; queued?: number }) => boolean, ms: number): Promise<{ workers_running?: number; workers_real_active?: number; cap?: number; queued?: number } | null> {
  const end = Date.now() + ms;
  let last: { workers_running?: number; workers_real_active?: number; cap?: number; queued?: number } | null = null;
  while (Date.now() < end) {
    last = await apiState(port, token);
    if (last && pred(last)) return last;
    await wait(200);
  }
  return last && pred(last) ? last : null;
}

interface DispatchAck { dispatch_id?: string; session_id?: string; queued?: boolean; queue_reason?: string; active_workers?: number }

/** COMMAND_ORG_ACTION 单漏斗（与 PM/手机同入口）；COMMAND_ACK 的 data 字段在帧顶层。 */
async function orgAction(con: ConsoleClient, payload: Record<string, unknown>): Promise<{ ok: boolean; error?: string; data?: unknown } | null> {
  const ack = await con.command("COMMAND_ORG_ACTION", payload, 20_000);
  if (!ack) return null;
  const env = ack as unknown as { payload?: { ok?: boolean; error?: string }; data?: unknown };
  const p = env.payload ?? {};
  if (p.ok === false) return { ok: false, error: String(p.error ?? "") };
  return { ok: true, data: env.data ?? p };
}
async function dispatchGid(con: ConsoleClient, gid: string, title: string): Promise<DispatchAck | null> {
  const r = await orgAction(con, { action: "dispatch", gid, prompt: `${title}：chaos-gcap 组帽排队编排任务书`, title });
  if (!r) return null;
  if (!r.ok) return { queued: false, queue_reason: `ack-error:${String(r.error ?? "").slice(0, 80)}` };
  return (r.data as DispatchAck) ?? {};
}
async function dispatchSolo(con: ConsoleClient, anchorDir: string, title: string): Promise<DispatchAck | null> {
  const r = await orgAction(con, { action: "dispatch", anchor_dir: anchorDir, prompt: `${title}：chaos-gcap 全局帽编排任务书`, title });
  if (!r) return null;
  if (!r.ok) return { queued: false, queue_reason: `ack-error:${String(r.error ?? "").slice(0, 80)}` };
  return (r.data as DispatchAck) ?? {};
}

/** 散单派到触顶（LD 段全局帽算术）：逐笔派 stall worker（每笔后等 running 上涨防同拍
 *  双过帽），直到一笔 queued——帽口占位算术（Leader 驻留席等非场景会话）由返回的
 *  spawned 数反证（spawned=cap−Leader 占席数）。 */
async function dispatchUntilQueued(con: ConsoleClient, port: number, token: string, base: string, anchorStart: number, tag: string, maxTries: number):
  Promise<{ q: DispatchAck | null; spawned: number; nextAnchor: number }> {
  let anchor = anchorStart;
  for (let i = 0; i < maxTries; i++) {
    const st0 = await apiState(port, token);
    const r = await dispatchSolo(con, join(base, "anchor", `a${anchor}`), `${tag}-${i + 1} 全局帽编排占席`);
    anchor++;
    if (r?.queued === true) return { q: r, spawned: i, nextAnchor: anchor };
    const running0 = st0?.workers_running ?? 0;
    await waitForState(port, token, (st) => (st.workers_running ?? 0) > running0, 10_000);
  }
  return { q: null, spawned: maxTries, nextAnchor: anchor };
}

async function main(): Promise<number> {
  const FULL_DIR = process.env.CHAOS_FULL_DIR;
  rec.section_("GC 前置");
  if (!FULL_DIR || !existsSync(FULL_DIR)) {
    rec.skip("GC.0 限额目录能力面", "需 CHAOS_FULL_DIR 指向 size 限额挂载（容器 --tmpfs）——红线：绝不写满宿主盘，整套红跳过");
    return rec.finish("chaos-gcap", REPORT_DIR);
  }

  // ================= GC 段：组帽（group cap）排队面 =================
  const base = freshBase("gcap");
  const orgFull = mkdtempSync(join(FULL_DIR, "chaos-org-")); // ORG 落限额盘（GC6 受注入面）
  marker(orgFull, "stall"); // Leader cwd=orgDir：驻留席（WORKING+agent）钉住——确定性占 1 全局帽
  mkdirSync(join(base, "anchor", "g1"), { recursive: true });
  marker(join(base, "anchor", "g1"), "stall"); // 组锚：worker 全 stall 占席（不收口=真活在忙）
  // trust_light 种子：轻立项建团免确认直通 active（生产由首次确认单累积——测试种子同效）
  writeFileSync(join(orgFull, "projects.json"), JSON.stringify({ groups: [], trust_light: true }));
  const port = pickPort();
  const spec: RelayEnvSpec = {
    port, token: TOKEN,
    dataDir: join(base, "data"), // DATA 留正常盘
    orgDir: orgFull,
    artifactsDir: join(base, "artifacts"),
    anchorDir: join(base, "anchor"),
  };
  const relayEnv = {
    CHAOS_LOG: join(base, "fake-cli.log"),
    CCR_PATROL_FULL_MS: "2500", // GC5：TTL 撤刀所在 runFull 拍加速（缺省 30min）
    CCR_UNCLAIMED_TTL_H: "0.005", // GC5：~18s 超时窗（缺省 6h——只压阈值不改编排）
    CCR_DUTY_USER_ACTIVE_MIN: "1", // W-DUTYBACKOFF 刀1 活跃窗压到下限 1min（真用户话语
    // 仍静音 runFull——GC5b.2 的对照语义面）。[CHAOS-G2 修后口径] 上岗引导与派单回执
    // 均不再静音 patrol（严格面 lastRealUserUtteranceAt 排除机制注入族）：刀2 自 boot
    // 即可达（~TTL 到点撤单）。修前形态（引导/回执各静音 1min、GC5 计时含窗）见
    // docs/night-audit/chaos-baseline-2026-12-09.md G2 行存档。
    CCR_PM_DUTY: "0", // 值守喂活链关（场景隔离：feedPM 对 Leader 的续拉回占是驻留席
    // 机制面的另一特性，混入会污染帽算术红证——LD 段用显式 COMMAND_MESSAGE 验证换代）
    CCR_PM_KEEPALIVE: "0", // #287 PM 常驻保活关（同上隔离：Leader 流死后 3s 自动拉回
    // =驻留席「恒占」的机制面，释放窗只有 PM_KEEPALIVE_DELAY_MS——机制finding记基线，
    // 场景内关掉换确定性：释放/换代用显式注入驱动）
  };

  // ---------------- GC1 组帽触顶排队 ----------------
  rec.section_("GC1 组帽触顶（受理面）");
  const relay = await startRelay(spec, { extraEnv: relayEnv, label: "gcap-relay1" });
  const ready = await waitRelayReady(spec);
  rec.assert(ready, "GC1.1 relay 就绪", `pid=${relay.pid}`);
  if (!ready) { relay.kill9(); return rec.finish("chaos-gcap", REPORT_DIR); }
  const con = await ConsoleClient.connect(port, TOKEN, { name: "gcap-console" });

  const cr = await orgAction(con, { action: "create", name: "gcap 组帽chaos组", anchor_dir: join(base, "anchor", "g1"), tier: "轻立项" });
  const gid = gidOf(orgFull);
  rec.assert(cr?.ok === true && !!gid, "GC1.2 建组红证（trust_light 直通 active——真实 WS create 链）", `gid=${gid}`);
  const capr = await orgAction(con, { action: "cap-set", gid, cap: 2 });
  const capd = (capr?.ok ? capr.data : {}) as { cap?: number; workers?: number; queued?: number };
  rec.assert(capr?.ok === true && capd.cap === 2 && capd.workers === 0, "GC1.3 组帽设 2（cap-set 组级 headcount_cap 覆盖）", JSON.stringify(capd).slice(0, 80));

  const w1 = await dispatchGid(con, gid, "gcap-w1 占席");
  const w2 = await dispatchGid(con, gid, "gcap-w2 占席");
  const st2 = await waitForState(port, TOKEN, (s) => (s.workers_real_active ?? 0) >= 2, 20_000);
  rec.assert(Boolean(w1 && !w1.queued && !!w1.session_id && w2 && !w2.queued && !!w2.session_id && !!st2),
    "GC1.4 两 worker 直派真活在忙（stall 占席——帽前直通）", `real=${st2?.workers_real_active} running=${st2?.workers_running}`);
  const q1 = await dispatchGid(con, gid, "gcap-q1 撞组帽排队单");
  rec.assert(q1?.queued === true && q1?.queue_reason === "seats-busy" && q1?.active_workers === 2,
    "GC1.5 第三笔撞组帽：ACK queued:true seats-busy active_workers=2（编制触顶受理面——不拒单不扩编）", JSON.stringify(q1 ?? {}).slice(0, 120));
  const q1row = ledgerLast(orgFull, q1?.dispatch_id);
  const q1receipt = String(q1row?.receipt ?? "");
  rec.assert(q1row?.status === "queued" && q1receipt.includes("编制已满") && q1receipt.includes("真活 2/2") && q1receipt.includes("排队等待空闲名额"),
    "GC1.6 台账 queued 行红证（cap-queue＋W-DISPATCHFIX 真态分叉文案——注入确实触发组帽排队路径）", q1receipt.slice(0, 90) || `末行=${q1row?.status ?? "无"}`);
  const ids1 = queueIds(orgFull);
  rec.assert(ids1.includes(String(q1?.dispatch_id)), "GC1.7 健康盘排队即落盘（dispatch-queue.json 含 q1）", `ids=[${ids1.join(",").slice(0, 40)}]`);

  // ---------------- GC2 FIFO 深度 ----------------
  rec.section_("GC2 FIFO 深度（帽满第二单）");
  const q2 = await dispatchGid(con, gid, "gcap-q2 排队第二单");
  const stq2 = await waitForState(port, TOKEN, (s) => (s.queued ?? 0) >= 2, 8000);
  const ids2 = queueIds(orgFull);
  const i1 = ids2.indexOf(String(q1?.dispatch_id));
  const i2 = ids2.indexOf(String(q2?.dispatch_id));
  rec.assert(q2?.queued === true && !!stq2, "GC2.1 帽满第二单照常受理（队列深度 2）", `queued=${stq2?.queued}`);
  rec.assert(i1 >= 0 && i2 > i1, "GC2.2 FIFO 落盘序（q1 先于 q2）", `ids=[${ids2.join(",").slice(0, 60)}]`);

  // ---------------- GC3 调帽释放（cap-set 2→3 → 排队单接续） ----------------
  rec.section_("GC3 调帽释放（cap-set 2→3）");
  const capr3 = await orgAction(con, { action: "cap-set", gid, cap: 3 });
  const capd3 = (capr3?.ok ? capr3.data : {}) as { cap?: number; workers?: number };
  const q1run = await waitFor(() => ledgerLast(orgFull, q1?.dispatch_id)?.status === "running", 8000);
  const roster3 = rosterOf(orgFull);
  const q1sid = String(ledgerLast(orgFull, q1?.dispatch_id)?.session_id ?? "");
  rec.assert(capr3?.ok === true && capd3.cap === 3, "GC3.1 cap-set 3 受理（ACK 帽面回读）", JSON.stringify(capd3).slice(0, 80));
  rec.assert(q1run, "GC3.2 排队单 q1 接续（台账同 id 收敛 queued→running——上调即排水，新单竞争吃到新名额）", `末行=${ledgerLast(orgFull, q1?.dispatch_id)?.status ?? "无"}`);
  rec.assert(!!q1sid && roster3.includes(q1sid) && roster3.length === 3, "GC3.3 承接 worker 入编（roster 3/3——名额内新建非扩编）", `roster=${roster3.length} sid=${q1sid.slice(0, 8)}`);
  const ids3 = queueIds(orgFull);
  rec.assert(!ids3.includes(String(q1?.dispatch_id)) && ids3.includes(String(q2?.dispatch_id)), "GC3.4 队列只余 q2（消费即出队）", `ids=[${ids3.join(",").slice(0, 40)}]`);

  // ---------------- GC4 除名释放（member-retire → 排水） ----------------
  rec.section_("GC4 除名释放（member-retire）");
  const retiree = roster3[roster3.length - 1];
  const rr = await orgAction(con, { action: "member-retire", gid, sid: retiree });
  const q2run = await waitFor(() => ledgerLast(orgFull, q2?.dispatch_id)?.status === "running", 8000);
  const roster4 = rosterOf(orgFull);
  const q2sid = String(ledgerLast(orgFull, q2?.dispatch_id)?.session_id ?? "");
  rec.assert(rr?.ok === true, "GC4.1 member-retire 受理（编制位腾出）", JSON.stringify(rr?.ok ? rr.data : rr?.error ?? "").slice(0, 80));
  rec.assert(q2run && roster4.length === 3 && roster4.includes(q2sid) && !roster4.includes(retiree),
    "GC4.2 q2 接续（除名边排水：新 worker 入编回 3/3，退休者出册）", `roster=${roster4.length} q2sid=${q2sid.slice(0, 8)}`);
  rec.assert(queueIds(orgFull).length === 0, "GC4.3 队列排空", `ids=[${queueIds(orgFull).join(",").slice(0, 40)}]`);

  // ---------------- GC5 排队超时（patrol 刀2 TTL 撤单） ----------------
  rec.section_("GC5 排队超时（patrol 刀2 TTL 撤单）");
  const q3 = await dispatchGid(con, gid, "gcap-q3 超时撤单对象");
  rec.assert(q3?.queued === true, "GC5.1 回到 3/3 再排队（TTL 对象入队）", JSON.stringify(q3 ?? {}).slice(0, 80));
  const t0 = Date.now();
  const evicted = await waitFor(() => {
    const r = ledgerLast(orgFull, q3?.dispatch_id);
    return r?.status === "failed" && String(r.receipt ?? "").includes("未认领超时撤单");
  }, 85_000);
  const r3 = ledgerLast(orgFull, q3?.dispatch_id);
  const patrolDiag = relay.logs.filter((l) => /patrol/.test(l)).slice(-3).join(" ｜ ").slice(0, 180);
  // 诊断：duty 活跃窗判据源——Leader 侧 user_message 帧直方图（谁在刷新「真实用户消息」）
  const leaderSid1 = leaderSidOf(orgFull);
  const umFrames = readEvents(spec.dataDir).filter((e) => e.session_id === leaderSid1 && e.payload?.kind === "user_message");
  const lastUmText = umFrames.length ? String(umFrames[umFrames.length - 1].payload?.text ?? "").slice(0, 60) : "无";
  const lastUmAge = umFrames.length ? `${Math.round((Date.now() - Number(umFrames[umFrames.length - 1].ts ?? 0)) / 1000)}s 前` : "-";
  rec.assert(evicted, "GC5.2 TTL 撤单红证（加速口径 ~18s＋duty 窗 1min：台账 failed「未认领超时撤单」——帽满排队单的限时出口）",
    `等待 ${((Date.now() - t0) / 1000).toFixed(0)}s 末行=${r3?.status ?? "无"} leader_um×${umFrames.length} 末帧=${lastUmAge}「${lastUmText}」patrol=${patrolDiag}`);
  rec.assert(!queueIds(orgFull).includes(String(q3?.dispatch_id ?? "#")), "GC5.3 队列驱逐红证（evictQueuedDispatch——cap-queue 重放队列同步清，台账/队列无矛盾链）", `ids=[${queueIds(orgFull).join(",").slice(0, 40)}]`);
  rec.assert(chainAuditHas(spec.dataDir, "boardtruth-queue-evict") && chainAuditHas(spec.dataDir, "boardtruth-unclaimed-ttl"),
    "GC5.4 审计帧落 DATA 面（boardtruth-queue-evict＋unclaimed-ttl——W-BOARDTRUTH-R1 治理链在案）");
  const pongSince = con.envelopes.length;
  con.send("PING", {});
  const pong = await con.waitEnv((e) => e.type === "PONG" && con.envelopes.indexOf(e) >= pongSince, 3000);
  rec.assert(relay.alive() && !!pong, "GC5.5 撤单拍服务连续性（relay 不崩＋PONG 到）");

  // ---------------- GC5b 失败回执×patrol 活跃窗（CHAOS-G2 红绿证） ----------------
  // 修前缺陷（三轮 finding G2）：[派单失败回执] 注入 Leader 落 kind=user_message，runFull
  // 的 dutyUserActiveSkip 把它当「真实用户话语」→ 每条失败回执静音整轮全量巡检
  // CCR_DUTY_USER_ACTIVE_MIN（缺省 10min）——失败风暴=巡检全暗（刀2 TTL 撤单等治理链
  // 全延迟）。修向=判据分流：patrol 面走严格变体（机制注入族全排除），feedPM 面维持
  // 含回执（值守让位反双轰炸，test-pm-duty-product P2② 在锁）。红绿证在本段：
  // 红=修前回执落后 4s 观察窗内每拍（2.5s）必落「PM-用户对话活跃窗内…跳过」日志；
  // 绿=分流后零跳过行（runFull 照跑）。
  rec.section_("GC5b 失败回执×patrol 活跃窗（CHAOS-G2）");
  const roster5 = rosterOf(orgFull);
  const retiree2 = roster5[0]; // GC4 后 roster=[w1,w2,q2worker]——w1 在途单（actor=leader）failed 收口的确定性触发口
  const rr5 = await orgAction(con, { action: "member-retire", gid, sid: retiree2 });
  const t5 = Date.now();
  const receiptUm = await waitFor(() => readEvents(spec.dataDir).some((e) =>
    e.session_id === leaderSid1 && e.payload?.kind === "user_message" &&
    String(e.payload?.text ?? "").startsWith("[派单失败回执]") && Number(e.ts ?? 0) > t5 - 2000), 15_000);
  rec.assert(rr5?.ok === true && !!receiptUm, "GC5b.1 失败回执注入面红证（member-retire→在途单 failed 收口→Leader 落 [派单失败回执] user_message——G2 缺陷的注入源在案，非空转断言）",
    `retire=${rr5?.ok ? "ok" : String(rr5?.error ?? "?").slice(0, 40)} um=${receiptUm ? "在" : "15s 缺"}`);
  const logCut5 = relay.logs.length;
  await wait(4200); // ≥1 个 runFull 拍（2500ms）——观察窗内回执 um 恒新鲜（窗 1min ≫ 窗口）
  const newSkips = relay.logs.slice(logCut5).filter((l) => l.includes("PM-用户对话活跃窗内")).length;
  rec.assert(newSkips === 0, "GC5b.2 patrol 不被失败回执静音绿证（CHAOS-G2 分流：回执 um 落后 4.2s 观察窗零「活跃窗跳过」行——修前每拍必跳〔红证形态 newSkips≥1〕，修后 runFull 照跑、刀2 治理链不受回执延迟）",
    `新增跳过行=${newSkips}（修前形态：≥1）`);
  // GC6 前提复位：retire 腾出编制位——cap-set 回 2 保持帽满（GC6.2 需 seats-busy 排队路径）
  const capr2b = await orgAction(con, { action: "cap-set", gid, cap: 2 });
  rec.assert(capr2b?.ok === true, "GC5b.3 GC6 前提复位（cap-set 2——retire 腾位后回帽满，GC6.2 排队路径在）",
    JSON.stringify((capr2b?.ok ? capr2b.data : capr2b?.error ?? {}) as Record<string, unknown>).slice(0, 60));

  // ---------------- GC6 帽面×ORG 盘满（组帽排队写穿） ----------------
  rec.section_("GC6 帽面×ORG 盘满（组帽排队写穿）");
  const fill = fillToEnospc(FULL_DIR);
  rec.assert(fill.enospc && !canaryWrite(FULL_DIR), "GC6.1 注入生效红证：ORG 所在限额盘 ENOSPC（canary 拒写）", `filler=${(fill.bytes / 1024).toFixed(0)}KB`);
  const q4 = await dispatchGid(con, gid, "gcap-q4 满盘窗排队单");
  rec.assert(q4?.queued === true && q4?.queue_reason === "seats-busy", "GC6.2 满盘期撞组帽仍受理（ACK queued:true——内存权威，组帽面不拒单）", JSON.stringify(q4 ?? {}).slice(0, 100));
  const preRowStatus = ledgerLast(orgFull, q4?.dispatch_id)?.status ?? "(无行)";
  const warn4 = await relay.waitForLog(/dispatch-queue\] 写穿失败（第 1 次/, 5000);
  rec.assert(!!warn4, "GC6.3 组帽排队写穿退避梯起步（第 1 次 warn＋1s 后重试——二轮 dqfull 同梯，帽层面在案）");
  rec.assert(!queueIds(orgFull).includes(String(q4?.dispatch_id ?? "#")), "GC6.4 盘上队列恒旧态（满窗入队单不落——内存/盘面分叉红证）", `ids=[${queueIds(orgFull).join(",").slice(0, 40)}]`);
  rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true }); // 首退避拍（1s）内释放
  const healed = await waitFor(() => queueIds(orgFull).includes(String(q4?.dispatch_id)), 6000);
  const postRowStatus = ledgerLast(orgFull, q4?.dispatch_id)?.status ?? "(无行)";
  rec.assert(healed && !relay.logs.some((l) => /写穿失败 x3/.test(l)),
    "GC6.5 梯内恢复补写绿证（重试 timer 携 items 补写，无 x3——W-RESTARTDESIGN ⑥ 组帽面）", `ids=[${queueIds(orgFull).join(",").slice(0, 60)}]`);
  rec.assert(postRowStatus === preRowStatus,
    "GC6.6 台账韧性不对称红证（补写只救队列文件，台账 queued 行无人补——CHAOS-Q2 组帽面证：队列文件有退避梯、台账 ndjson 追加无重试）",
    `台账末行=${postRowStatus}（队列文件已补该单）`);

  relay.kill9();
  if (rec.failCount === 0) { try { rmSync(base, { recursive: true, force: true }); } catch {} }
  else console.log(`[chaos-gcap] 红退出保留现场：base=${base}（orgFull 在限额盘，GC6 filler 已在补写段释放）`);

  // ================= LD 段：Leader 驻留席边界（低全局帽 relay2） =================
  rec.section_("LD Leader 驻留席边界（全局帽 3）");
  const base2 = freshBase("gcapld");
  const org2 = join(base2, "org");
  marker(org2, "stall"); // Leader cwd=orgDir：空 prompt parked 形态钉住（驻留席=WORKING+agent）
  // trust_light 种子（GC1 同款）：LD.10 需要一个真实组的 cap-set 排水钩（drainDispatchQueue
  // 双桶回退会捞无 gid 桶的排队单——组动作是最小可控触发口）
  writeFileSync(join(org2, "projects.json"), JSON.stringify({ groups: [], trust_light: true }));
  for (let i = 1; i <= 9; i++) { const d = join(base2, "anchor", `a${i}`); mkdirSync(d, { recursive: true }); marker(d, "stall"); }
  const port2 = pickPort();
  const spec2: RelayEnvSpec = {
    port: port2, token: TOKEN2,
    dataDir: join(base2, "data"), orgDir: org2, artifactsDir: join(base2, "artifacts"), anchorDir: join(base2, "anchor"),
  };
  const relay2 = await startRelay(spec2, { extraEnv: {
    CHAOS_LOG: join(base2, "fake-cli.log"),
    CCR_WORKER_CONCURRENCY_CAP: "3",
    CCR_PM_DUTY: "0", // 同 GC 段：值守喂活链关（帽算术隔离）
    CCR_PM_KEEPALIVE: "0", // 同 GC 段：PM 常驻保活关（释放窗确定性）
    // [CHAOS-G3 四轮] sweep 全停——LD.G3 红绿证的口径钉死：修后「回合收口边无条件排水」
    // 不得依赖 5min sweep 兜底（修前红形态=sweep 关时排队单无事件出口，三轮 G3 记档原话）。
    CCR_NO_DISPATCH_SWEEP: "1",
  }, label: "gcap-relay2" });
  const ready2 = await waitRelayReady(spec2, 25_000);
  rec.assert(ready2, "LD.1 relay2 就绪（低全局帽 3，无组——纯全局帽面）", `pid=${relay2.pid}`);
  if (!ready2) { relay2.kill9(); return rec.finish("chaos-gcap", REPORT_DIR); }
  const con2 = await ConsoleClient.connect(port2, TOKEN2, { name: "gcap-console2" });

  const leaderSid = await waitFor(() => !!leaderSidOf(org2), 10_000) ? leaderSidOf(org2) : "";
  rec.assert(!!leaderSid, "LD.2 Leader 首建在案（org.json 锚）", `sid=${leaderSid.slice(0, 10)}`);
  const lone = await waitForState(port2, TOKEN2, (s) => (s.workers_running ?? 0) === 1 && (s.workers_real_active ?? 0) === 1, 15_000);
  rec.assert(!!lone, "LD.3 Leader 驻留席恒占 1 帽红证（空 prompt parked 形态=WORKING+agent 在即计帽——二轮新知的边界起点）",
    lone ? `running=${lone.workers_running} real=${lone.workers_real_active}` : "15s 未达");

  const g2 = await dispatchUntilQueued(con2, port2, TOKEN2, base2, 1, "ld-w", 6);
  const qL = g2.q;
  rec.assert(g2.spawned === 2 && qL?.queued === true && qL?.queue_reason === "seats-busy",
    "LD.4 有效帽算术红证（spawned=cap−1=2：Leader 恒占 1 席，散单 worker 只分得 2——第三笔全局帽排队）",
    `spawned=${g2.spawned} q=${JSON.stringify(qL ?? {}).slice(0, 80)}`);

  const leaderPid = await waitFor(() => latestPidFrame(spec2.dataDir, leaderSid) > 0, 10_000) ? latestPidFrame(spec2.dataDir, leaderSid) : 0;
  rec.assert(leaderPid > 0 && pidAlive(leaderPid), "LD.5 Leader agent 真子进程在活（驻留席的进程面）", `cli_pid=${leaderPid}`);
  if (leaderPid <= 0) { relay2.kill9(); return rec.finish("chaos-gcap", REPORT_DIR); }
  // ---- 形态编排：kill 前把 Leader 的 fake 形态翻 normal。keepalive 关（CCR_PM_KEEPALIVE
  // =0）＝kill 后无自动拉回（四轮诊断实证：kill 后仅 SESSION_ERROR、无新 cli_pid）——本
  // 翻转的实际服务面是 LD.G3.1 的注入复活回合（[派单失败回执] resumeAgent 拉起的回合跑在
  // org2 → normal → 回合收口落 SESSION_DONE＝G3 settle 边；不翻=stall 回合挂起、settle
  // 边永不到来）。三轮叙述的「kill 后重放链复活」是 keepalive=ON 生产形态（驻留席三重
  // 回占机制之一，基线存档）。
  marker(org2, "normal");
  const tKill = Date.now();
  process.kill(leaderPid, "SIGKILL");
  await wait(300);
  rec.assert(!pidAlive(leaderPid), "LD.6 注入生效红证：Leader cli 死透（kill 对象=本套件自起子进程）", `pid=${leaderPid}`);
  const lerr = await con2.waitSessionEvent(leaderSid, ["SESSION_ERROR"], 12_000);
  // 释放 settle 锚＝kill 边 failed 回合收口（SESSION_ERROR 即 onTurnEnd(false) 的终态帧）。
  // [四轮口径修正] 本场景 CCR_PM_KEEPALIVE=0——Leader 流死后无自动拉回（三轮叙述的
  // 「复活回合」是 keepalive=ON 的生产形态；诊断实证：kill 后 Leader 事件仅 SESSION_ERROR
  // ×1、无新 cli_pid）→ settle 即 kill 边回合收口。G3 修后此收口边即排水边（LD.8 接续
  // 发生在本边）——「running 稳定 2」不再作谓词（settle 后 qL 接续回 3）。
  rec.assert(!!lerr, "LD.7 席位释放红证（kill 边 failed 回合收口 SESSION_ERROR——驻留席让出；keepalive 关=无复活回合，settle 即本边。G3 修后本收口边即排水边，见 LD.8）",
    lerr ? "settle=kill 边收口" : "12s 无 SESSION_ERROR");

  // [CHAOS-G3 修·kill 边绿证] 释放 settle 边无条件排水：修前「释放后排队单不醒」（Leader
  // 无在途单→closeOpenDispatches 空队早退→零排水事件——三轮 LD.8 红证存档，sweep 关时
  // 无事件出口）；修后回合收口边无条件排水：kill 边 failed 收口即接续排队单（「kill 边
  // 排水单发早火、当口帽未真释放即错过」面同治——收口微任务在终态翻面后跑，帽已真让）。
  // 无组动作、无 sweep（CCR_NO_DISPATCH_SWEEP=1）。
  const qLrescued = await waitFor(() => ledgerLast(org2, qL?.dispatch_id)?.status === "running", 12_000);
  rec.assert(qLrescued, "LD.8 释放席流向排队单绿证（CHAOS-G3 修：kill 边 failed 回合收口即排水——qL queued→running〔12s 窗，无钩子/无 sweep〕；修前红形态=排队单不醒〔三轮基线 LD.8 存档〕，释放席只会被新到者直吃）",
    `末行=${ledgerLast(org2, qL?.dispatch_id)?.status ?? "无"}`);

  // FIFO 公平（G3 修后语义反转）：释放席已在 settle 边归 FIFO 排队者——新到者不再能直吃
  //（三轮形态「释放席被新单直吃〔非 FIFO 排队者〕」随修法根除）；帽又满 → 新单排队。
  const nl = await dispatchSolo(con2, join(base2, "anchor", `a${g2.nextAnchor}`), "ld-new FIFO 竞争新单");
  rec.assert(nl?.queued === true && nl?.queue_reason === "seats-busy",
    "LD.9 新到者排队绿证（释放席已归 FIFO 排队者——新单 queued:seats-busy；三轮「释放席被新单直吃」形态根除：settle 边排水先于新到者拿到席位）",
    JSON.stringify(nl ?? {}).slice(0, 90));

  // ---------------- LD.G3 回执复活×收口边排水竞速（CHAOS-G3 红绿证，四轮） ----------------
  // 竞速面（三轮 G3 记档）：kill w1（在途单 actor=leader，stall 席）→ failed 收口边
  // [派单失败回执] 注入 Leader——注入在 closeOpenDispatches 内同步 resumeAgent 复活
  //（WORKING 先占帽口），收口尾 drain 微任务恒错过（帽又满）；复活回合自身收口时 Leader
  // 无在途单 → closeOpenDispatches 空队早退 → 零排水事件——净释放边无出口（sweep 关时
  // 永久，生产等 5min 周期兜底）。四轮修法=「回合收口边无条件排水」（onTurnEnd 尾微任务
  // ＋drainEpoch 世代去重——closeOpenDispatches 本拍已排水的边不重复试）：复活回合收口
  // 成为排水边 → 排队单确定性接续。绿证不借 sweep（CCR_NO_DISPATCH_SWEEP=1）。
  const w1sid = runningSidByAnchor(org2, join(base2, "anchor", "a1"));
  const w1pid = w1sid ? latestPidFrame(spec2.dataDir, w1sid) : 0;
  rec.assert(!!w1sid && w1pid > 0 && pidAlive(w1pid), "LD.G3.0 kill 目标在案（a1 席 stall worker 真子进程——本套件自起，events cli_pid 锚）", `sid=${w1sid.slice(0, 8)} pid=${w1pid}`);
  if (w1pid > 0) process.kill(w1pid, "SIGKILL");
  const tG3 = Date.now();
  let g3UmTs = 0;
  const g3Um = await waitFor(() => readEvents(spec2.dataDir).some((e) => {
    if (e.session_id !== leaderSid || e.type !== "SESSION_LOG") return false;
    const p = e.payload as { kind?: string; text?: string } | undefined;
    if (p?.kind !== "user_message" || !String(p.text ?? "").startsWith("[派单失败回执]")) return false;
    if (Number(e.ts ?? 0) > tG3 - 2000) { g3UmTs = Number(e.ts ?? 0); return true; }
    return false;
  }), 15_000);
  rec.assert(g3Um, "LD.G3.1 注入面红证（kill w1→在途单 failed 收口→[派单失败回执] 注入 Leader 落 user_message——G3 竞速驱动在案，非空转断言）",
    g3Um ? `um_ts=${g3UmTs}` : "15s 缺");
  const g3Settle = g3Um ? await waitFor(() => readEvents(spec2.dataDir).some((e) =>
    e.session_id === leaderSid && e.type === "SESSION_DONE" && Number(e.ts ?? 0) > g3UmTs), 15_000) : false;
  rec.assert(g3Settle, "LD.G3.2 竞速错过面锚定（回执复活回合收口：Leader 落 SESSION_DONE——修前此边 closeOpenDispatches 空队早退零排水，即 G3 记档「单发排水恒错过」的 settle 边）",
    g3Settle ? `settle_ts>um_ts=${g3UmTs}` : "15s 无 SESSION_DONE");
  const g3Rescued = await waitFor(() => ledgerLast(org2, nl?.dispatch_id)?.status === "running", 12_000);
  rec.assert(g3Rescued, "LD.G3.3 收口边无条件排水绿证（CHAOS-G3 修：回执复活回合收口即接续排队单 nl——无组动作/无 sweep，12s 窗 queued→running；修前红形态=本断言红〔收口边单发排水被复活者先占错过＋sweep 关无人补拍〕，由下段排水钩救场——三轮基线存档）",
    `末行=${ledgerLast(org2, nl?.dispatch_id)?.status ?? "无"}`);

  // 排水钩兜底：三轮基线形态（修前）排队单由本钩救场（cap-set→drainDispatchQueue 双桶
  // 回退捞无 gid 桶单）；G3 修后 nl 已在回执复活回合收口边接续（LD.G3.3）——本段退为
  // 兜底绿面（create/cap-set 编排面仍真验，队列已空排水 no-op）。
  await wait(1500); // 复活回合收口余量（G3 修后接续已发生在收口边）
  const cr2 = await orgAction(con2, { action: "create", name: "gcap-ld 排水钩组", anchor_dir: join(base2, "anchor", "a9"), tier: "轻立项" });
  const gid2 = gidOf(org2);
  const hookr = await orgAction(con2, { action: "cap-set", gid: gid2, cap: 1 });
  const nlrun = await waitFor(() => ledgerLast(org2, nl?.dispatch_id)?.status === "running", 15_000);
  rec.assert(cr2?.ok === true && hookr?.ok === true && nlrun, "LD.10 排水钩兜底绿证（组动作 drain 通道在案——修前红形态由此救场〔三轮基线〕；修后 LD.G3.3 已在收口边接续，本断言退为 create/cap-set 编排面回归）",
    `建组=${cr2?.ok} cap-set=${hookr?.ok} 末行=${ledgerLast(org2, nl?.dispatch_id)?.status ?? "无"} diag=${diagDispatchLogs(relay2.logs)}`);
  rec.assert(!queueIds(org2).includes(String(qL?.dispatch_id ?? "#")) && !queueIds(org2).includes(String(nl?.dispatch_id ?? "#")),
    "LD.11 qL/nl 出队（消费即除名——两代排队单都吃到席位）", `ids=[${queueIds(org2).join(",").slice(0, 40)}]`);

  // 换代回占：Leader 形态翻回 stall＋消息唤醒 → 新 cli 换代、回合挂起回占（resume 不
  // 受帽闸）→ 帽又满（workers 4 > cap 3）
  marker(org2, "stall");
  const mAck = await con2.command("COMMAND_MESSAGE", { session_id: leaderSid, text: "LD 换代回占验证：Leader 常驻（chaos-gcap）" }, 15_000);
  const newLeaderPid = await waitFor(() => { const p = latestPidFrame(spec2.dataDir, leaderSid); return p > 0 && p !== leaderPid; }, 15_000)
    ? latestPidFrame(spec2.dataDir, leaderSid) : 0;
  const st4 = await waitForState(port2, TOKEN2, (s) => (s.workers_running ?? 0) >= 4, 15_000);
  rec.assert(mAck?.payload?.ok !== false && !!newLeaderPid, "LD.12 Leader 换代（消息唤醒→新 cli pid，两代不重叠）", `old=${leaderPid} new=${newLeaderPid}`);
  rec.assert(!!st4, "LD.13 换代回占红证（Leader resume 不受帽闸——workers_running 4>cap 3，驻留席回归）", `running=${st4?.workers_running}`);
  const qAgain = await dispatchSolo(con2, join(base2, "anchor", `a${g2.nextAnchor + 1}`), "ld-after 换代后再派");
  rec.assert(qAgain?.queued === true, "LD.14 帽又满红证（换代回占后新单再排队——席位释放是暂态，驻留席恒占回归）", JSON.stringify(qAgain ?? {}).slice(0, 90));

  relay2.kill9();
  // 红退出保留现场（orgFull/base2 供复盘——容器一次性，不留垃圾到宿主盘外）；
  // 绿则清场。
  if (rec.failCount === 0) {
    try { rmSync(base2, { recursive: true, force: true }); } catch {}
    try { rmSync(orgFull, { recursive: true, force: true }); } catch {}
    try { rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true }); } catch {}
  } else {
    console.log(`[chaos-gcap] 红退出保留现场：base2=${base2} orgFull=${orgFull}`);
    dumpRelayLogs("gcap-relay2", relay2.logs, REPORT_DIR);
  }
  return rec.finish("chaos-gcap", REPORT_DIR);
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-gcap 崩溃：", e); process.exit(2); });
