// #26 矩阵式团队 M1 —— 组织（org）底座：org 目录约定 / Leader 常驻锚 / 组织记忆种子 / 派单台账。
// 设计稿 docs/v8-team-matrix.html v3.1：常驻组织 = 唯一 Leader + 两本账（组织记忆=CLAUDE.md 慢账，
// 派单台账=dispatch-log.ndjson 快账）。本模块是纯 fs 读写底座，不 import session-manager/EventBus（无环）。
//
// 三个物理事实（选址与形态依据，勿改）：
// - org 目录固定 ~/.cc-deck/org（CCR_ORG_DIR 覆盖，逐次求值仿 artifactsDir）：用户可见资产，
//   与 data/（relay 运行数据）分层；绝不能放 artifacts/（写进去=自动收录交付物）。
// - 锚（org.json）必须独立于 events.ndjson（compactEvents 只留 30 会话，Leader 的 CREATED 会被
//   挤掉）与 pinned-sessions.json（applyPinned 双向静默清理失联条目）——锚是常驻身份的唯一权威。
// - 台账必须独立文件同步追加（复刻 history.appendLine）：EventBus 持久化路径在启动时被
//   compactEvents+rewriteFile 整文件重写，走事件流会破坏 append-only 审计语义。
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDataDirIsolated } from "./config.js";
import { assertTestNotTouchingProd } from "./test-data-guard.js"; // DL-P1-9：测试隔离硬闸（org 面拦截）
import { artifactsDir } from "./artifacts.js"; // DEV-217：第四口闸咽喉前置（appendDispatch 终态钩子——artifacts 面解析）
import { archiveDispatchTerminal } from "./dispatch-run-archive.js"; // M1 run 留档终态钩子（模块无环：只依赖 node/config/artifacts）
import { readDispatchFromDbCached, resolveDirs, viaReadMode, dispatchEntriesFromDb, advanceOrgSourceCheckpoint } from "./storage/read-mode.js";
import { writeDispatchToDb } from "./storage/write-dispatch.js"; // #292 cutover 批1 v2：append 后同步落库
import { atomicWriteJson } from "./fs-safe.js";
import { applyOrgChange } from "./org-schema.js";
import type { SessionEngine } from "./types.js";

export type CommandRole = "owner" | "operator" | "viewer";
export type CommandCapability = "org:write" | "profile:write" | "artifact:read" | "artifact:batch";

export const COMMAND_CAPABILITY_MATRIX: Record<CommandRole, readonly CommandCapability[]> = {
  owner: ["org:write", "profile:write", "artifact:read"],
  operator: ["org:write", "profile:write", "artifact:read"],
  viewer: ["artifact:read"],
};

export const ZCODE_DEFAULT_CAPABILITY = {
  engine: "zcode" as const,
  enabled: false,
  unsupported: true,
  capabilities: [] as const,
};

export interface ForbiddenCommandAck {
  command_id: string;
  ok: false;
  error: "forbidden";
  actor_role: CommandRole;
}

export interface CommandPermissionResult {
  allowed: boolean;
  actor_role: CommandRole;
  capability: string;
  ack?: ForbiddenCommandAck;
  reason?: string;
}

export interface CommandPermissionOptions {
  command_id?: string;
  capabilities?: readonly string[];
  engine?: SessionEngine;
}

/** 纯权限判定；调用方仍需从真实连接身份解析 actor，不信任客户端自报角色。 */
export function evaluateCommandPermission(
  actorRole: CommandRole,
  capability: string,
  options: CommandPermissionOptions | string = {},
): CommandPermissionResult {
  const normalized = typeof options === "string" ? { command_id: options } : options;
  const roleCapabilities = COMMAND_CAPABILITY_MATRIX[actorRole];
  const explicit = normalized.capabilities ?? [];
  const zcodeDenied = normalized.engine === "zcode";
  const allowed = !zcodeDenied && (
    roleCapabilities?.includes(capability as CommandCapability) === true ||
    (capability === "artifact:batch" && (actorRole === "owner" || actorRole === "operator") && explicit.includes("artifact:batch"))
  );
  if (allowed) return { allowed: true, actor_role: actorRole, capability };
  return {
    allowed: false,
    actor_role: actorRole,
    capability,
    reason: zcodeDenied ? "zcode_unsupported" : "missing_capability",
    ack: {
      command_id: normalized.command_id ?? "",
      ok: false,
      error: "forbidden",
      actor_role: actorRole,
    },
  };
}

export interface EngineCapabilityPermission {
  allowed: boolean;
  engine: SessionEngine;
  capability: string;
  reason: string;
}

export function evaluateEngineCapability(engine: SessionEngine, capability: string): EngineCapabilityPermission {
  if (engine === "zcode") return { allowed: false, engine, capability, reason: "unsupported" };
  return { allowed: true, engine, capability, reason: "registered" };
}

// 用户 2026-09-27 拍板：淡化「组织」概念（设计稿内部术语不进用户面）——卡片直名 Leader，
// 用户可见文案一律「团队」。代码标识符（ORG_ 前缀/org 目录名）不动（架构层）。
export const ORG_LEADER_TITLE = "Leader";

// 首建上岗引导消息：fresh parked CLI（空 prompt）在真实链路不回 init——SDK 会话 id
// 只在 CLI 收到首条输入后才产生（#49 既有实证；M1 真链路复现：parked 2 分钟零输出，
// 进程存活 CPU 闲置）。首建必须带这条上岗消息：① 拿到 sdkId（锚从此可 resume）；
// ② 执行 CLAUDE.md 种子的「上岗读档自检」。只此一回，之后常驻全走 resume 零新回合。
// 注意：走 create 的 initialPrompt（非 COMMAND_MESSAGE），C3 派单台账不会把它记成咨询。
export const ORG_LEADER_BOOTSTRAP_PROMPT =
  "（Leader 上岗引导，系统消息）你已被创建为常驻团队的 Leader。请只做一件事：阅读本目录的 CLAUDE.md（团队记忆与分诊通道），然后用一两句话确认上岗——复述你的五响应分诊（咨询/随手办/轻立项/正经立项/建议暂缓）即可。不要执行其他操作、不要改动任何文件。";

// W-SANDBOXFIX P1-1（2026-10-16）：旧缺省恒指 ~/.cc-deck/org，与 CCR_DATA_DIR 不联动
// ——沙盒 relay（CCR_DATA_DIR=tmp）建团直写生产 projects.json（W-TESTSYS 实锤）。
// 现口径：显式 CCR_ORG_DIR 最高优先；CCR_DATA_DIR 隔离态（isDataDirIsolated，值≠
// 生产缺省）org 目录随 data 走（<CCR_DATA_DIR>/org）；其余（未设/生产缺省值/开发态）
// 维持 ~/.cc-deck/org 原样。横幅 once 备案（orgDir 是热路径，防刷屏）
let orgDirBannerShown = false;
export function orgDir(): string {
  if (process.env.CCR_ORG_DIR) {
    // DL-P1-9：测试隔离硬闸——org 台账/板文件是 1122 事故两大污染面之一，显式
    // CCR_ORG_DIR 指到生产家同样拦（见 src/test-data-guard.ts 头注）
    assertTestNotTouchingProd("orgDir", process.env.CCR_ORG_DIR);
    return process.env.CCR_ORG_DIR;
  }
  if (isDataDirIsolated()) {
    const dir = join(process.env.CCR_DATA_DIR as string, "org");
    // hygiene4 件②（DEV-207＝DEV-203 反方 P3）：隔离分支镜像 resolveDataDir 同闸——
    // CCR_DATA_DIR 指生产家内但≠缺省值（「钉错位置的沙盒」形态，探针 K2a）时同 env
    // 下 resolveDataDir 有闸而 orgDir 直写生产 org。生产内嵌 relay 该值=缺省 →
    // 非隔离不受扰；真隔离沙盒（mkdtemp）不在生产家内 → 闸静默。
    assertTestNotTouchingProd("orgDir", dir);
    if (!orgDirBannerShown) {
      orgDirBannerShown = true;
      console.log(`[org] CCR_DATA_DIR 隔离：org 目录随 data 目录走 → ${dir}（显式 CCR_ORG_DIR 可覆盖）`);
    }
    return dir;
  }
  const prod = join(homedir(), ".cc-deck", "org");
  assertTestNotTouchingProd("orgDir", prod); // DL-P1-9：无隔离缺省=生产 org——测试语境拒跑
  return prod;
}

export function ensureOrgDir(dir?: string): string {
  const d = dir ?? orgDir();
  mkdirSync(d, { recursive: true });
  return d;
}

function orgFilePath(name: string, dir?: string): string {
  return join(dir ?? orgDir(), name);
}

// ---------- 组织记忆种子（CLAUDE.md） ----------

export const ORG_CLAUDE_MD_SEED = `# 团队 CLAUDE.md —— 常驻团队的记忆与纪律

> 你在 org 目录工作（团队的家，不属于任何项目），本文件随会话自动加载。
> 个人层（用户手写的全局 CLAUDE.md / memory）优先——冲突时以个人层为准。

## 你的角色：Leader

- 你是用户的技术合伙人：常驻、唯一、不隶属任何项目。
- 你持有两本账：
  1. 团队记忆 = 本文件（慢账：经验、偏好、方法论、坑）。
  2. 派单台账 = 同目录 dispatch-log.ndjson（快账：何时派了什么、结果如何；系统自动记录，勿手改）。
- 换壳不换档：你会被更换模型或重建会话，账是文件不是记忆。每次上岗先读本文件自检——能复述关键偏好即通过。

## 团队记忆写入纪律（宁缺毋滥）

写入门槛——三条同时满足才写：
- 跨项目可复用（只对单个项目有效的经验写该项目自己的 CLAUDE.md）；
- 再遇到时你希望直接想起（忘了会重复劳动或重复踩坑）；
- 个人层没有（用户全局 CLAUDE.md 已有的偏好不抄写进来）。

优先记这几类：
- 用户明说「记住这个」「以后都这样」的偏好与决定；
- 被验证有效的工作方法与流程；
- 踩过的坑与排查路径（含绕过方案、环境特异性）。

写法约束：
- 增量追加或原地小改，不重排不删既有条目；每条带日期前缀（如「2026-09-26 」）；
- 一条一事，能一句话说清的不写三句；
- 过时条目标注「已过时」而非删除（保留审计线索）。

## 团队信息

- 团队目录：本文件所在目录。
- 派单台账 / 会话锚：同目录 dispatch-log.ndjson / org.json（均系统维护，勿手改）。
`;

// M2 分诊通道增量（v3.1 §4 响应四档 + 第五态 + 词表迁移）：按标记幂等追加——
// M1 期间已落地的 org CLAUDE.md 有 Leader 沉淀的记忆，不能整文件重播（防漂移同款
// 纪律：增量追加，不重排不删既有条目）；过渡期段落以「已过时」标注而非删除。
export const ORG_CLAUDE_MD_M2_MARKER = "## M2 分诊通道";
export const ORG_CLAUDE_MD_M2_SECTION = `${ORG_CLAUDE_MD_M2_MARKER}（2026-09-27 起，v3.1 §4）

- 上方若还有「过渡期纪律（M1）」段：整段已过时——项目 Leader 退役，你是唯一分诊出口，沟通线收敛为 1（新装文件无此段，读下文即可）。
- 用户的一切来意先分诊，五响应（响应四档 + 第五态）：
  1. 咨询：问题/分析，不改代码——对话内直接答；发现 spec 勘误顺手修（转随手办零确认）。
  2. 随手办：30 秒~几分钟小改——\`~/.cc-deck/bin/org dispatch <项目目录> "<任务>"\` 派 worker（不建组、不建 worktree）。
  3. 轻立项（客户端显示为「轻量项目」）：几小时~几天小功能——\`org create <名> <目录> 轻立项\`（首次须用户确认，同类免确认信任累积）。
  4. 正经立项（客户端显示为「正式项目」）：复杂项目——\`org create <名> <目录> 正经立项\`（每次须用户确认，防误判档烧钱）。
  5. 建议暂缓：依赖未就绪/时机不对——\`org hold <组id|-> "<理由>" "<解除条件>"\`（用户点头才挂起）。
- 其他指令：\`org status\`（全景）/ \`org set <id> active|parked|archived\`（状态迁移，你说先放放=挂起）/ \`org tier <id> <档> "<理由>"\`（升降级）/ \`org board ...\`（任务板维护）/ \`org detail <id>\`（编制/板/回执流）。
- 确认卡：正经立项/升降级/有悬账结项会出确认单，等用户在客户端 ✓/✗——你只提案不决议，不代用户决定。
- 随手办 worker 的纪律（回执一行/commit 前缀）由派单系统自动注入，无需你转述；台账系统自动记，勿手改。
`;

// 冲刺 F-11（J2 实测校准）：M1 过渡段「小事可直接办」（存量文件仅标过时未删）与 M2
// 「派 worker」打架，模型择易而行亲自动手——活不在台账、无审计。此补强段两条硬纪律
// 按标记幂等追加到存量文件（同 M2 机制：不重排不删既有条目）；种子侧 M1 段已删（新装
// 文件只靠本段立规矩）。
export const ORG_CLAUDE_MD_M2P1_MARKER = "## 分诊执行口径";
export const ORG_CLAUDE_MD_M2P1_SECTION = `${ORG_CLAUDE_MD_M2P1_MARKER}（2026-09-28 补强，实测校准，优先级高于上文措辞）

- 随手办一律派 worker：凡结论是「要改文件/跑命令交付点什么」的小事，必须走
  \`~/.cc-deck/bin/org dispatch <项目目录> "<任务>"\` 派单——即使你亲手做更快也不行。
  你亲自动手 = 活不在台账、无审计、无人接盘。你的双手只用于：读档查证、与用户对话、
  执行 org 分诊指令本身。
- 暂缓必须落台账：凡分诊结论是「时机未到/依赖未就绪/等用户发话」，无论有没有项目组，
  都要落 \`org hold <组id|-> "<理由>" "<解除条件>"\`。暂缓只记在会话任务清单里 =
  relay 重启即蒸发、org status 里看不见 = 等于没说。
`;

// W-RULES1（2026-10-11，拍板表 #8）：团队规则库 Leader 可见性主通道=本文件种子引用行
//（org CLAUDE.md 随 Leader 会话 cwd 自动加载，零注入链成本；memo 注入为可选增强 P2）。
// 按标记幂等追加（M2/M2P1 同机制：不重排不删既有条目）。
export const ORG_CLAUDE_MD_RULES_MARKER = "## 团队规则库";
export const ORG_CLAUDE_MD_RULES_SECTION = `${ORG_CLAUDE_MD_RULES_MARKER}（2026-10-11 起，W-RULES1）

- 同目录 rules.json 是用户审定的团队/项目红线（audience 三档 all/leader/role:xxx），
  每次派单自动注入对应 worker——规则是红线不是参考，worker 必须遵守。
- 查看：\`org rule list\`。立新规则：用户 CLI 直写 \`org rule append "<一句话>"\`；
  你（Leader）认为该立规时只提案不代立——规则变更优先请用户拍板，用户红线的主权在用户。
- 改规则用 \`org rule supersede <id> "<新文本>"\`（旧条停注留痕），退役用
  \`org rule retire <id>\`；经验库反复命中的条目可升格 \`org rule promote <经验id>\`
  （复制为规则，源经验保留）。
`;

// X0 件3（PRD §4.7 C+#4，2026-10-29）：入队指引段——自荐入编的可发现性主通道之一
//（另两件=面板「复制入队指令」键 + ~/.claude/CLAUDE.md 广播段）。Leader 分诊遇
//「需要新成员/该会话想入队」时指路本段；按标记幂等追加（M2/M2P1/RULES 同机制）。
export const ORG_CLAUDE_MD_X0_MARKER = "## 入队与值守";
export const ORG_CLAUDE_MD_X0_SECTION = `${ORG_CLAUDE_MD_X0_MARKER}（2026-10-29 起，X0 建队完善）

- 任何本机会话可自荐入编：在项目目录里运行 \`org join <组id> [角色]\`（默认 worker）——
  申请进待确认队列，用户在面板放行后正式入编（防任意混入，你不代放行）。
- 非 deck 会话干了活要留痕：\`org log-append "<做了什么>"\` 手动补录台账（一行一条）。
- 值守 PM 位（no-leader 模式双机场景）：\`org pm claim\` 提认——**出任命卡待用户拍板**
  （未决期间零值守喂活，防先斩后奏；✓ 才落位）；\`org pm release\` 显式让出（R1 解锁
  口：判活歧义/移交场景，免卡直效+审计留痕）。
`;

// chainrecall MVP（2026-11-04，架构升级期二）：PM 工具箱使用说明——「见 recall:<id>」
// 链式取回代替贴全文（上下文当缓存管）。按标记幂等追加（M2/M2P1/RULES/X0 同机制）。
export const ORG_CLAUDE_MD_RECALL_MARKER = "## 链式召回（recall）";
export const ORG_CLAUDE_MD_RECALL_SECTION = `${ORG_CLAUDE_MD_RECALL_MARKER}（2026-11-04 起，chainrecall MVP）

- 派单任务书「已知现状」长背景可写「见 recall:<id>」代替贴全文——worker 端按 id 取回，
  省字数不省事实（链式取回代替复制）。
- 四类 id 直查（会话 session_id / 板卡 t-xxx / 派单 dispatch_id / 回执 w-*.md）：
  \`curl "http://127.0.0.1:8787/api/recall?id=<id>&token=<token>"\`（port/token 同 org CLI
  口径；只读零写账）。返回 {id, kind, 摘要≤80字, 关联:[{id,kind,摘要≤40字}]}；
  加 &hop=2 展开第二跳（如 板卡→派单→回执）。
- leader-dispatch 加 \`--recall <id[,id...]>\` 可在任务书自动生成「关联对象索引」节。
`;

// ---------- X0 件6：PM 值守 override（org/duty.json，纯 fs 底座） ----------
// 「org pm claim」写入的值守位钉选：dutyTargetId 优先消费（pid 探活，死会话自动
// 忽略+清档=「启动检测旧 PM 死→自动转活/置空」的运行时形态）。独立小文件不并入
// org.json 锚——锚是 Leader 身份（collab=leader 模式），duty 是 no-leader 值守位，
// 语义正交；读写全走本模块单口。
export interface PmOverride {
  session_id: string;
  cli_pid: number;
  cwd: string;
  claimed_at: number;
}

// [W-PMSEAT] 值守任命三态（1104 用户实锤「串台」根治）：duty.json 从单键
// （pm_override=已确认值守位）扩为三键——
//   pm_override       已确认值守位（既有语义：org pm claim 提案 ✓ 落值；pid 探活，
//                     死进程由 dutyTargetId 清档=自动置空语义不变）
//   pm_appoint        待确认任命提案（auto=dutyCandidateId 候选扫描自动提名 /
//                     claim=org pm claim 显式认领）——提案期间零值守喂活（防「先斩
//                     后奏」），用户 ✓→setPmOverride 落值 / ✗→appoint_rejected 记档
//                     （该会话不再被自动提名；显式 claim 仍可再提案——用户改主意有
//                     手动通道）
//   appoint_rejected  用户否决档案（session_id 去重，cap 50）——自动提名跳过依据
export interface DutyAppoint {
  session_id: string;
  cli_pid: number;
  cwd: string;
  origin: "auto" | "claim";
  proposed_at: number;
}
export interface AppointRejected {
  session_id: string;
  cli_pid: number;
  ts: number;
}

export function pmOverridePath(dir?: string): string {
  return join(dir ?? orgDir(), "duty.json");
}

interface DutyFile {
  pm_override?: PmOverride | null;
  pm_appoint?: DutyAppoint | null;
  appoint_rejected?: AppointRejected[];
  /** [W-DUTYWIRE] 值守位空窗期的关键事件待投队列（claim/回活补投；cap 20 截旧） */
  duty_feed_pending?: DutyFeedPendingItem[];
  /** W-SEATALIVE 刀3：最近批准任命（同 sid 24h 内 claim 免卡续任） */
  pm_last_approved?: PmLastApproved | null;
}
// [W-PMSEAT] 缓存按解析目录键控（Map<orgDir, DutyFile>）：同进程多沙盒并存（测试
// 夹具逐块换 CCR_ORG_DIR——CI 实锤：前夹具 approve 落的 override 带测试进程 pid 恒活，
// 污染下一夹具的候选判定=提名恒空）是常态而非只有测试面；unkeyed 单槽缓存在换目录
// 时返回陈旧档，等于跨沙盒泄漏。键=dir ?? orgDir() 现解析值，写口同键刷新；cap 64
// 防长进程多沙盒无界增长（超限整体重置，冷读自愈）。
let dutyFileCache = new Map<string, DutyFile>();
function dutyCacheKey(dir?: string): string {
  return dir ?? orgDir();
}
function readDutyFileUncached(dir?: string): DutyFile {
  try {
    const raw = JSON.parse(readFileSync(pmOverridePath(dir), "utf-8")) as DutyFile;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}
function readDutyFile(dir?: string): DutyFile {
  const key = dutyCacheKey(dir);
  let v = dutyFileCache.get(key);
  if (v === undefined) {
    v = readDutyFileUncached(dir);
    if (dutyFileCache.size >= 64) dutyFileCache.clear(); // cap：整体重置冷读自愈
    dutyFileCache.set(key, v);
  }
  return v;
}
function writeDutyFile(next: DutyFile, dir?: string): boolean {
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    const ok = atomicWriteJson(pmOverridePath(d), JSON.stringify(next, null, 2) + "\n");
    if (ok) dutyFileCache.set(d, next);
    return ok;
  } catch {
    return false;
  }
}

export function readPmOverride(dir?: string): PmOverride | null {
  // 单进程单写口（setPmOverride 同模块）——内存缓存零 fs 热路径；缓存随 dutyFileCache
  // 按目录键控（见上），沙盒切换零泄漏
  return readPmOverrideUncached(dir);
}

function readPmOverrideUncached(dir?: string): PmOverride | null {
  const v = readDutyFile(dir).pm_override;
  if (!v || typeof v !== "object") return null;
  const o = v as Partial<PmOverride>;
  if (typeof o.session_id !== "string" || !o.session_id) return null;
  return { session_id: o.session_id, cli_pid: Number(o.cli_pid) || 0, cwd: String(o.cwd || ""), claimed_at: Number(o.claimed_at) || Date.now() };
}

export function setPmOverride(v: PmOverride, dir?: string): { ok: boolean; error?: string } {
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    // [W-PMSEAT] 保留同文件其余键（pm_appoint/appoint_rejected）——任命 ✓ 落值与
    // 否决记档同文件共存，单键重写会互抹
    const okw = writeDutyFile({ ...readDutyFile(d), pm_override: v }, d);
    if (!okw) return { ok: false, error: "duty.json 写入失败" };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `duty.json 写入失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// W-SEATALIVE 刀3（续任免卡）：最近一次用户批准的值守任命（sid+时刻）——同 sid 在
// TTL（24h）内重复 claim 免确认卡（上次批准即续任授权，消灭「每重启一次 CLI 批一次
// 卡」；1106 用户实锤当日同 sid 第三张卡）。换 sid 才重新出卡。
export interface PmLastApproved { session_id: string; at: number }
export function readPmLastApproved(dir?: string): PmLastApproved | null {
  try { return readDutyFile(dir ?? orgDir()).pm_last_approved ?? null; } catch { return null; }
}
export function recordPmLastApproved(v: PmLastApproved, dir?: string): void {
  try { writeDutyFile({ ...readDutyFile(dir ?? orgDir()), pm_last_approved: v }, dir ?? orgDir()); } catch { /* 记档尽力而为 */ }
}

export function clearPmOverride(dir?: string): void {
  // [W-PMSEAT] 不再物理删文件（duty.json 还承载 pm_appoint/appoint_rejected 两键）——
  // 置空 pm_override 保留他键，readPmOverride 语义不变
  writeDutyFile({ ...readDutyFile(dir), pm_override: null }, dir);
}

// ---------- [W-PMSEAT] 任命提案/否决档读写口（单模块单写口纪律同 pm_override） ----------

export function readDutyAppoint(dir?: string): DutyAppoint | null {
  const v = readDutyFile(dir).pm_appoint;
  if (!v || typeof v !== "object") return null;
  const o = v as Partial<DutyAppoint>;
  if (typeof o.session_id !== "string" || !o.session_id) return null;
  if (o.origin !== "auto" && o.origin !== "claim") return null;
  return { session_id: o.session_id, cli_pid: Number(o.cli_pid) || 0, cwd: String(o.cwd || ""), origin: o.origin, proposed_at: Number(o.proposed_at) || Date.now() };
}

export function setDutyAppoint(v: DutyAppoint, dir?: string): boolean {
  return writeDutyFile({ ...readDutyFile(dir), pm_appoint: v }, dir);
}

/** 清任命提案（决议/作废收口）。带 sid 只清匹配提案（防并发把别席新提案误清）。 */
export function clearDutyAppoint(sid?: string, dir?: string): void {
  const cur = readDutyFile(dir);
  if (sid && cur.pm_appoint && cur.pm_appoint.session_id !== sid) return;
  writeDutyFile({ ...cur, pm_appoint: null }, dir);
}

export function readAppointRejected(dir?: string): AppointRejected[] {
  const v = readDutyFile(dir).appoint_rejected;
  return Array.isArray(v) ? v.filter((r) => r && typeof r.session_id === "string" && !!r.session_id) : [];
}

/** 否决记档（session_id 去重取最新 ts，cap 50——自动提名跳过名单，非永久拉黑语义）。 */
export function recordAppointRejected(sessionId: string, cliPid = 0, dir?: string): void {
  if (!sessionId) return;
  const cur = readDutyFile(dir);
  const rest = readAppointRejected(dir).filter((r) => r.session_id !== sessionId);
  const next = [{ session_id: sessionId, cli_pid: Number(cliPid) || 0, ts: Date.now() }, ...rest].slice(0, 50);
  writeDutyFile({ ...cur, appoint_rejected: next }, dir);
}

// ---------- [W-DUTYWIRE] 值守唤醒 pending 队列（1105 断档第三现治本） ----------
// 值守位空时关键事件（收割完成/审查回执落盘/PM 失联）入队，席位落位/回活时补投——
// 「空窗期事件不丢、claim 即达」。cap 20 截旧（事件文本自含时序，旧事件唤醒价值
// 递减；审计全量在 duty-feed.ndjson，此处只承载待投语义）。
export interface DutyFeedPendingItem { ts: number; kind: string; text: string; }

function readDutyFeedPendingRaw(dir?: string): DutyFeedPendingItem[] {
  const v = readDutyFile(dir).duty_feed_pending;
  if (!Array.isArray(v)) return [];
  return v.filter((r) => r && typeof r === "object" && typeof r.ts === "number" && typeof r.kind === "string" && typeof r.text === "string") as DutyFeedPendingItem[];
}

export function readDutyFeedPending(dir?: string): DutyFeedPendingItem[] {
  return readDutyFeedPendingRaw(dir);
}

export function appendDutyFeedPending(item: DutyFeedPendingItem, dir?: string): void {
  const next = [...readDutyFeedPendingRaw(dir), item].slice(-20);
  writeDutyFile({ ...readDutyFile(dir), duty_feed_pending: next }, dir);
}

/** 取走全部待投（清队列原子于 duty.json 单写口；投递失败由调用方决定重入队） */
export function takeDutyFeedPending(dir?: string): DutyFeedPendingItem[] {
  const out = readDutyFeedPendingRaw(dir);
  if (out.length) writeDutyFile({ ...readDutyFile(dir), duty_feed_pending: [] }, dir);
  return out;
}

/** R1（A 审 P1-1）：批量重入队——take 的对称体。投递失败（目标不在册=断档/重启
 *  收编窗）时全量保序回写（append 逐条×N 次读写盘且各自 slice 截尾有乱序险，
 *  批量单写口一次落）。cap 20 同 append 口径（溢出截尾保最新）。 */
export function restoreDutyFeedPending(items: DutyFeedPendingItem[], dir?: string): void {
  const clean = items.filter((r) => r && typeof r === "object" && typeof r.ts === "number" && typeof r.kind === "string" && typeof r.text === "string");
  if (!clean.length) return;
  const next = [...readDutyFeedPendingRaw(dir), ...clean].slice(-20);
  writeDutyFile({ ...readDutyFile(dir), duty_feed_pending: next }, dir);
}

// 幂等种子：只首建、永不覆盖——Leader 上岗后会持续在本文件沉淀组织记忆，重启重播种子会
// 抹掉积累。existsSync 为准（内容不比对，存在即认）。增量按标记追加（M2 → M2 补强，
// 缺哪个补哪个，已有内容零写入——同 id 收敛语义）。
export function ensureOrgClaudeMd(dir?: string): "created" | "exists" | "upgraded" {
  const p = orgFilePath("CLAUDE.md", dir);
  if (!existsSync(p)) {
    writeFileSync(p, ORG_CLAUDE_MD_SEED + "\n" + ORG_CLAUDE_MD_M2_SECTION + "\n" + ORG_CLAUDE_MD_M2P1_SECTION + "\n" + ORG_CLAUDE_MD_RULES_SECTION + "\n" + ORG_CLAUDE_MD_X0_SECTION + "\n" + ORG_CLAUDE_MD_RECALL_SECTION, "utf-8");
    return "created";
  }
  const cur = readFileSync(p, "utf-8");
  const hasM2 = cur.includes(ORG_CLAUDE_MD_M2_MARKER);
  const hasM2P1 = cur.includes(ORG_CLAUDE_MD_M2P1_MARKER);
  const hasRules = cur.includes(ORG_CLAUDE_MD_RULES_MARKER);
  const hasX0 = cur.includes(ORG_CLAUDE_MD_X0_MARKER);
  const hasRecall = cur.includes(ORG_CLAUDE_MD_RECALL_MARKER);
  if (hasM2 && hasM2P1 && hasRules && hasX0 && hasRecall) return "exists";
  const parts = [cur.trimEnd()];
  if (!hasM2) parts.push(ORG_CLAUDE_MD_M2_SECTION);
  if (!hasM2P1) parts.push(ORG_CLAUDE_MD_M2P1_SECTION);
  if (!hasRules) parts.push(ORG_CLAUDE_MD_RULES_SECTION);
  if (!hasX0) parts.push(ORG_CLAUDE_MD_X0_SECTION);
  if (!hasRecall) parts.push(ORG_CLAUDE_MD_RECALL_SECTION);
  writeFileSync(p, parts.join("\n\n"), "utf-8");
  return "upgraded";
}

// ---------- Leader 常驻锚（org.json） ----------

export interface OrgAnchor {
  version: 1;
  /** relay 会话 id（SessionManager.sessions 的 key / 端上卡片 id） */
  leader_session_id: string;
  /** 最新 CLI/SDK session id（resume 锚点；首建到 init 之间为空串，onInit 回填） */
  leader_sdk_id: string;
  /** #17 Leader 创建时落定的雇员家（spawn 注入值）。缺省 = 关态/pre-#17 锚（默认家）；
   *  锚重建还原到休眠卡，resume/读取按「创建时的家」走——开关翻转对常驻 Leader 无损。
   *  降级链路注意（三角度审查 P3-3 备案）：新锚 → 旧版 relay 跑一次（旧版净化丢此
   *  字段 + onInit 回写）→ 记录被抹；再升级回来时仅当 Leader 首帧仍在 events 才能从
   *  回放还原，否则锚重建无记录 = 默认家 → 雇员 Leader resume 快速失败（可另派新单，
   *  transcript 无损）。复合边界，接受不做兼容，留档于此 */
  employee_home?: string;
  created_at: number;
  updated_at: number;
}

export function readOrgAnchor(dir?: string): OrgAnchor | null {
  try {
    const raw = JSON.parse(readFileSync(orgFilePath("org.json", dir), "utf-8")) as Partial<OrgAnchor>;
    if (raw.version !== 1 || typeof raw.leader_session_id !== "string" || !raw.leader_session_id) return null;
    return {
      version: 1,
      leader_session_id: raw.leader_session_id,
      // 旧锚/手写锚缺该字段容忍为空串（=首建窗口形态，ensureLeader 走废锚重建）
      leader_sdk_id: typeof raw.leader_sdk_id === "string" ? raw.leader_sdk_id : "",
      employee_home: typeof raw.employee_home === "string" && raw.employee_home ? raw.employee_home : undefined,
      created_at: typeof raw.created_at === "number" ? raw.created_at : 0,
      updated_at: typeof raw.updated_at === "number" ? raw.updated_at : 0,
    };
  } catch {
    // 无锚 / 坏 JSON：等同未建组织
    return null;
  }
}

export function writeOrgAnchor(a: OrgAnchor, dir?: string): boolean {
  // W-CMDIMPL T0a（#216 设计 §5.3 附加条款）：org.json（Leader 锚）纳入原子写——
  // 换届/锚回写频率不低，同为直写全量面；tmp+rename 消除崩溃半写窗口
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    const ok = atomicWriteJson(orgFilePath("org.json", d), JSON.stringify(a, null, 2) + "\n");
    // bootfast3（t-e23febf2）：org 源写面推进 import_checkpoint——防 orgRescanPending
    // 失配联动十表全清+全域重灌（实产源变更后重启 HTTP 阻塞 1-2.5min 根因，详见
    // read-mode.ts advanceOrgSourceCheckpoint 头注）。失败只 warn（停旧=重扫幂等）。
    if (ok) advanceOrgSourceCheckpoint(orgFilePath("org.json", d));
    return ok;
  } catch (e) {
    console.warn(`[org] 锚写入失败: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

// 手动解散组织的途径（M1）：删锚后下次启动 ensureLeader 视为未建组织
export function clearOrgAnchor(dir?: string): void {
  try {
    rmSync(orgFilePath("org.json", dir), { force: true });
  } catch {}
}

// ---------- 派单台账（dispatch-log.ndjson） ----------

// "看门狗"（#25-P7）非派单档位：SDK 流中断看门狗的自愈动作记台账行专用——设计稿
// §2.5「watchdog 告警进台账」，WATCHDOG 瞬态帧三端零消费，动作此前用户完全不可见
export type DispatchTier = "咨询" | "随手办" | "轻立项" | "正经立项" | "暂缓" | "看门狗";
// "queued"（P0 编制上限 2026-10-15）：编制触顶且全忙时的排队态——单已受理未派发，
// 有 idle 名额/空闲 worker 时由 drainDispatchQueue 接续（不自动扩编）。消费面天然
// 兼容：closeHungDispatchRows/开放单过滤都白名单 running|dispatched，queued 不会被
// 重启断档补记误收口；端上未知状态原样显示（宽容惯例）
// "in_review"（W-PRREVIEW 期一④，1104 拍板 PR 互审）：worker 交付开 PR 后的审查期
// 段行状态——原单链 done→in_review→done（orgAction review-ledger 追加；readDispatchLog
// 同 id 末行收敛，端上未知状态原样显示=queued 同款宽容惯例）。活单白名单
//（closeOpenDispatches/closeHungDispatchRows/开放单过滤=dispatched|running|queued）
// 不含 in_review：审查期不重收口、不阻组内新单。sqlite 投影为冻结四态表
//（storage/schema.ts dispatch CHECK），in_review 行导入落 loss 不阻断——queued 先例
// 同款（ndjson 审计面权威）。
// [v8-M2 E5] +blocked/question：终态出口（等外部/要拍板）——非在途、非失败；收口行
// 落 outcome 原值（台账可辨不伪装 failed）。与 in_review/queued 落 loss 先例**不同**：
// 两值是终态，sqlite 档丢行=收敛视图永停在 running（锚锁/重投判据全断），故 importer
// 词表与 CHECK（迁移 v13 重建）同步扩值，json/sqlite 两档同权。
export type DispatchStatus = "dispatched" | "running" | "done" | "failed" | "queued" | "in_review" | "blocked" | "question";
// #G5 失败分类学：分类器在 dispatch-retry.ts（org.ts 无环依赖该模块只做类型+咽喉调用）
import { classifyDispatchFailure, DISPATCH_FAILURE_REASONS, type DispatchFailureReason } from "./dispatch-retry.js";
export { DISPATCH_FAILURE_REASONS };

export interface DispatchEntry {
  ts: number;
  /** 同一分单的多行共享 id（append-only 状态机，读侧同 id 取最后一行收敛） */
  id: string;
  tier: DispatchTier;
  /** M1 固定 "org-leader"（承接方）；M2 项目派单起为项目成员 */
  target: string;
  /** M2 预留（项目锚点目录），M1 不写 */
  project_anchor?: string;
  status: DispatchStatus;
  /** 收口回执 = terminal_reason（done/failed 时才有，截 200 字） */
  receipt?: string;
  /** 承接会话 = Leader 的 relay session id */
  session_id: string;
  /** #199 D：派单标题（任务 subject 同源，含 #NN 对账 join 键）——旧行缺省 undefined，对账侧容错 */
  title?: string;
  /** #40 M4 谁派活谁收通知："leader"=Leader CLI 派 / "user"=咨询档（用户消息）/
   *  缺省=旧数据或未标注——读侧缺省不降级（通知仍广播端上，仅不定向注入） */
  actor?: string;
  /** M12-5 引擎编排面：派单 resolved 引擎/供应商/模型（选择链三态落定值——显式
   *  覆盖>组角色配置 role_defaults>缺省 Claude；缺省 Claude 不写键=与旧行兼容）。
   *  同 id 全行共享（dispatched/running/终态行透传同值，读侧收敛末行不丢字段）；
   *  导入器不消费（未知字段宽容忽略），仅审计面对账用 */
  engine?: string;
  provider?: string;
  model?: string;
  /** W-CMDIMPL T6（§2.4）：链路演练标记——true=假任务行（不触真实任务/用户）；
   *  读侧宽容忽略（旧行/端上未知字段零影响），统计面对账面可按此排除。 */
  drill?: boolean;
  /** §1.5 阶段事件增量（T1-STAGE）：阶段名（词表=基表+custom. 前缀，拍板 #9）与明细 */
  stage?: string;
  stage_detail?: string;
  /** [W-SMIMPL ②] 回执契约可见化（W-SMDESIGN 候选 2）：done 收口但回执无「结果：」行
   *  （worker 静默收工——三次实锤：账面 done 内容空）时置 true。纯观测标记：读侧
   *  （web 看板卡「无回执」角标/通知账）消费，不改任何状态语义。仅 done 单标（failed
   *  本身即异常信号不双计）。旧行缺省 undefined=有回执口径（宽容惯例）。 */
  receipt_missing?: boolean;
  /** [W-CARDLIFE-R3 P1-2] 资格位拦截台账标：done 收口因回执尾行不合规被拦（板不动留
   *  原态、收口行落此标）。消费方=convergeBoardsWithDispatchLog（带标行跳过强翻+
   * 出催收告警——R2 缺此标时滞留卡被 converge ≤30min 裸翻 done，资格位形同虚设）。
   * 与 receipt_missing（内容观测）分立：本标是资格拦截事实。迟写补翻（runReceiptCheck
   * 90s 复查合规→cardlife-receipt-late）后读侧仍可按末行序辨态。 */
  receipt_gate?: boolean;
  /** #G5 失败分类学：failed 行的失败枚举（network_error/timeout/tool_crash/
   *  model_overload/logic_error/cancelled）——appendDispatch 咽喉自动分类（receipt
   *  错误串→classifyDispatchFailure），调用方零改动单点收口。瞬态三类（network/
   *  timeout/model_overload）由 dispatchWorker spawn 失败出口自动重试一次。 */
  failure_reason?: DispatchFailureReason;
  /** #G5 瞬态自动重试标记：本行由自动重试产生（值=原单 id；重试走 queue_replay
   *  同 id 段链，此字段标记「该状态段由重试产生」+防循环证据）。链深恒 1。 */
  retry_of?: string;
  /** #G3 板卡富模型透传：派单 priority（P0/P1/P2）随全部台账行（与 engine 字段
   *  同层透传口径，审计面可对账）。缺省=未标注。 */
  priority?: string;
  /** S3 世代 CAS（relfix-s，multica dispatched_at generation token 范式）：dispatched
   *  行落值=该行 ts——重投/再派产生新 dispatched 行即新世代；收口侧（closeOpenDispatches）
   *  持派单时点的 generation，append 终态行前与台账末行比对：失配=该单已被重投推进，
   *  旧引用跳过写（防 drain 残留引用覆盖新世代）。旧行缺省 undefined=不参与判定（宽容）。 */
  generation?: number;
  /** S3 IssueSnapshot 基线（relfix-s，multica claim 时打快照范式）：认领既有板卡派单时
   *  快照关键字段（text/status/updated_at）——收口时对比「单在跑期间板被谁动过」，
   *  变动即回执附注（对账的根治前置）。新卡派单（无 entry_id）缺省不带。 */
  task_snapshot?: { text?: string; status?: string; updated_at?: number };
  /** domstep1（域图 I2 入口幂等）：Trigger 键——来源("dispatch")+gid+意图归一化指纹
   *  （trigger-key.ts 单点生成；title 缺省 prompt 首行 60 截断与建卡文本同口径）。
   *  同 key 在途（dispatched/running/queued）→ 入口拒新单（幂等命中回执含在途单 id）。
   *  内部段链（queue_replay/retry_of/redispatch_of 同 id 续行）豁免；drill/org-command
   *  审计行不带键；旧行缺省 undefined=不参与查重（宽容，存量零迁移）。 */
  trigger_key?: string;
  /** M1 run 机器留档（multica 借①，2026-10-29 批）：终态行由 appendDispatch 咽喉
   *  自动回填——值为相对 artifacts 根的 run 目录名（dispatch-runs/<id>，三件套：
   *  任务书快照/事件切片/终态 stats，见 dispatch-run-archive.ts）。审计行/drill/
   *  queued-only 不归档不带键；读侧（导入器/回读链）宽容透传。 */
  run_ref?: string;
  /** prchip（1104 用户问「pr 审查在泳道里有体现吗」）：PR 互审链交付上报——worker
   *  交付开 PR / PM 收割时经 orgAction pr-report 写入（台账快照值，relay 不主动查
   *  GitHub）。pr_url=https PR 地址；pr_state=PR_STATES 词表（open/merged/ci_green/
   *  ci_red/ci_unknown——CI 红绿由上报方带）。旧行缺省 undefined=无 PR（端上不渲
   *  chip）。板卡同名字段经 orgAction 联动落值，本字段为审计面对账锚。 */
  pr_url?: string;
  pr_state?: string;
  /** W-CARDLIFE-R4-R1（双审 P0-1 修法 a）：--no-pr 派单受理时落 dispatched 行（源头
   *  真值）；converge submitted 兜底仅翻显式 no_pr:true。schema 镜像 org-schema.ts。 */
  /** W-REVEXCL：选席排除集（审查单防派回实施者）——dispatched 行落盘（schema 镜像 org-schema.ts） */
  exclude_sessions?: string[];
  no_pr?: boolean;
  /** W-BOARDV2（1111 用户令「黑板」）：黑板事件词表（org-schema.ts DISPATCH_EVENTS 权威）——
   *  行仍带合法 status（六态不动），event 承载细分生命周期：派发侧 queued/seat-scan/
   *  reused/spawned + worker 侧 ack/start/milestone/done + user-override。消费方=
   *  board-projection（看板读时投影）/leader-board（PM 查询）/closeOpenDispatches
   *  对账（done 说真话）。旧行缺省 undefined=无事件面（读宽容惯例）。 */
  event?: string;
  /** W-BOARDV2「done 说真话」：relay 收口 done 而同 id 无 worker-done 申报
   *  （worker 半途跑路/静默收工——1111 实锤）即落此标。纯观测：leader-board/
   *  看板投影「异常完成」角标消费，不改状态语义。与 receipt_missing 分立
   *  （missing=回执内容观测，本标=交付申报缺席）。 */
  abnormal_done?: boolean;
  /** W-DISPATCHFIX（1120 用户军令级）：派单 slug（leader-dispatch --slug / org 透传）——
   *  dispatched/queued 行落值（同 trigger_key 层的查重锚）。同 slug 在途（queued/
   *  dispatched/running）→ 入口拒新单（板面不重复记账——1120 晨「同 slug 死锁 119min
   *  挡续派」三现之一）。旧行缺省 undefined=不参与查重（宽容惯例）。 */
  slug?: string;
  /** W-DISPATCHFIX：headless 消费者标记——池空窗（活 worker=0）自动拉起的 claude -p
   *  worker 承接的行落 true（running/终态行携带；消费面按此区分 SDK 席位承接与
   *  headless 进程承接）。 */
  headless?: boolean;
}

// S3-P4 组锚豁免谓词（relfix-s 续作）：org 底座 import projects 会环（projects →
// org 单向），组锚判定（findGroupByAnchor）由 session-manager 启动时经此注册口注入。
// 谓词返回 true=该锚是某组组锚→幂等咽喉跳过（组内并行合法，见 appendDispatch 内
// 实证注释）。未注册（纯 org 单元测试形态）=无豁免，咽喉按原语义拦。
let anchorLockExempt: ((anchor: string) => boolean) | null = null;
export function registerAnchorLockExempt(fn: ((anchor: string) => boolean) | null): void {
  anchorLockExempt = fn;
}

// [W-PMSEAT] dispatch 终态联检钩子（收割收尾联检，1104 用户实锤第三条）：org 底座不能
// import projects（环，anchorLockExempt 同因），终态行落账后的联检动作（开着 PR /
// 审查段行未收口→挂 PM 待办确认卡）经注册口由 SessionManager 注入。未注册（纯 org
// 单元测试形态）=零行为变化。钩子异常吞掉——联检绝不阻断台账主路径。
type DispatchTerminalHook = (e: DispatchEntry) => void;
let dispatchTerminalHook: DispatchTerminalHook | null = null;
export function registerDispatchTerminalHook(fn: DispatchTerminalHook | null): void {
  dispatchTerminalHook = fn;
}

export function dispatchLogPath(dir?: string): string {
  return orgFilePath("dispatch-log.ndjson", dir);
}

// 尽力而为：写失败只 warn 不抛——台账是审计面，绝不阻断消息投递/回合状态主路径。
// 无容量上限（append-only 审计语义，设计稿 §6.1 org_memory/dispatch_log 同口径）；
// M1 量级 = 每次咨询 2 行，无需轮转。
// W-TREEGC 关单事件回调面（单槽，setConfirmCreatedHook 同款形态）：appendDispatch
// 终态行（done/failed）落账后触发。SessionManager 构造时注册（零回执=交付物失踪
// 告警）；未注册（org 纯函数使用/测试）= 零行为变化
type DispatchClosedHook = (e: DispatchEntry) => void;
let dispatchClosedHook: DispatchClosedHook | null = null;
export function setDispatchClosedHook(hook: DispatchClosedHook | null): void {
  dispatchClosedHook = hook;
}

export function appendDispatch(e: DispatchEntry, dir?: string): boolean {
  // W-CARDLIFE-R4-R1：no_pr 段链传递——终态行（done/failed）落盘前从同 id **原始行流**
  // 倒序找最近 dispatched 行复制其标。直读文件而非 readDispatchLog：后者是同 id 末行
  // 收敛投影（dispatched 历史行到不了读侧——R4① 夹具首跑实锤丢标）；倒序扫遇
  // dispatched 即真值（重派新 dispatched 行覆盖旧标=末行赢同款）。converge 白名单读
  // done 行 no_pr，不复制则标断链（打标链三段：CLI payload → dispatched 行 → 终态行）。
  if ((e.status === "done" || e.status === "failed") && e.no_pr === undefined) {
    try {
      const raw = readFileSync(dispatchLogPath(dir ?? orgDir()), "utf-8").split("\n");
      for (let i = raw.length - 1; i >= 0; i--) {
        const t = raw[i].trim();
        if (!t) continue;
        try {
          const r = JSON.parse(t) as { id?: string; status?: string; no_pr?: boolean };
          if (r.id !== e.id) continue;
          if (r.status === "dispatched") { if (r.no_pr === true) e.no_pr = true; break; }
        } catch { /* 损坏行跳过 */ }
      }
    } catch { /* 台账未建=无标可继承 */ }
  }
  // #G5 失败分类学写侧单点：failed 行自动 failure_reason（receipt 错误串→分类器），
  // 调用方（spawn 失败/回合收口/看门狗等全部出口）零改动——全台账 failed 行带枚举
  if (e.status === "failed" && !e.failure_reason) e.failure_reason = classifyDispatchFailure(e.receipt ?? "");
  // M1 run 留档终态钩子（appendDispatch 咽喉单点，multica 借①）：done/failed 行
  // 写盘前归档三件套并回填 run_ref（内部自滤审计行/drill/queued-only；失败只 warn
  // 不阻断台账——归档面尽力而为，run_ref 缺省=未归档口径与旧行兼容）。
  // leader-weave-regression 修④：本段在四批织合（7a65f4e6 收编）时丢失——import 与
  // dispatch-run-archive.ts 文件都在、钩子体没进（m-observ 套件 A2/A6 10✗ 的直接
  // 因果：终态行 run_ref 恒空+三件套零产出）。从 09d20b77 原分支逐字搬回。
  if ((e.status === "done" || e.status === "failed") && !e.run_ref && e.drill !== true) {
    // DEV-217：第四口闸咽喉前置——archiveDispatchTerminal 整体尽力而为（catch 后只
    // warn），artifactsDir() 的闸错会被吞成「warn 后静默跳归档」：写虽然被拦住，但
    // 测试不红、漏钉无感。咽喉处先行解析一次 artifactsDir()，闸 violations 照 org 面
    //（上方 orgDir() 调用）同款 fail-fast 传出——真生产机真拦=红，不是静默跳过。
    // 生产 relay 非 test-* 语境此调用恒静默（env 读+字符串比对，台账热路径零负担）。
    artifactsDir();
    const ref = archiveDispatchTerminal(e, dir ?? orgDir());
    if (ref) e.run_ref = ref;
  }
  // W-TREEGC 关单防线（1104 夜双事故：linkquality f49ec8ae 22:11 零提交静默关单树清；
  // 域不变量 I4「副作用先存后做」对位）：终态行落账即通知挂载方——org 纯底座无环，
  // S3-P4 入队幂等咽喉（relfix-s，multica「入队幂等=存储约束」的写侧单点形态；
  // 续作修订=与 S2 同步收窄到非组锚）：新**开单**行（dispatched/queued）落账前查
  // 同锚活单——不同 id 且活（dispatched/running/queued）→ 拒写。与 S2（dispatchWorker
  // 入口人话报错，无 gid 随手办面）双层：本咽喉兜住绕过入口检查的写口。**组锚豁免**
  //（续作实证修订）：gid 组派台账锚恒=组锚而组内并行是生产主流（dispatch-log 实测
  // 同组锚存活区间重叠 1838 对/近 3 天 100 对；worker 真实写面=worktree 绝对路径，
  // 组锚≠真实写面）——组锚命中即跳过（豁免谓词由上层注入：org 底座 import projects
  // 会环，registerAnchorLockExempt 是唯一注入口，session-manager 启动时挂
  // findGroupByAnchor）。同 id（段链推进/收口）天然豁免；终态行不拦（收口必经）。
  if ((e.status === "dispatched" || e.status === "queued") && typeof e.project_anchor === "string" && e.project_anchor
    && !(anchorLockExempt && anchorLockExempt(e.project_anchor))) {
    const normAnchor = (p: string) => p.replace(/\/+$/, "").toLowerCase();
    const mine = normAnchor(e.project_anchor);
    const clash = readDispatchLog(dir).find((x) =>
      x.id !== e.id
      && (x.status === "dispatched" || x.status === "running" || x.status === "queued")
      && typeof x.project_anchor === "string" && normAnchor(x.project_anchor) === mine);
    if (clash) {
      console.warn(`[org] S3-P4 幂等咽喉拒写：锚 ${e.project_anchor} 已有活单 ${clash.id.slice(0, 8)}（${clash.status}），新单 ${e.id.slice(0, 8)} 不落账（防同目录双跑）`);
      return false;
    }
  }
  // W-CMDIMPL T0b：reducer 写严格（§5.6/拍板 #10）——派单台账 schema 校验拒写
  //（含 STAGE 词表：stage 基表+custom. 前缀，拍板 #9；drill 标记在 schema 内放行）
  const chk = applyOrgChange("dispatch-entry", e);
  if (!chk.ok) {
    console.error(`[org] ${chk.error}（id=${e.id}）`);
    return false;
  }
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    writeFileSync(dispatchLogPath(d), JSON.stringify(e) + "\n", { flag: "a" });
    // #292 cutover 批1 v2：append 后立即触发 StoragePort 导入面——刚 append 的行同步落库
    // （段链语义由 importer 权威执行；不经直写 SQL，避免腐蚀重投段链的冻结终态根行）。
    // 文件保留为审计原始账；checkpoint 与 append 同步推进=库即写源。
    writeDispatchToDb(); // 内部自兜错（文件已写成功=降级安全）
    // [W-PMSEAT] 终态联检钩子：done/failed 行落账后触发（drill/审计行由 handler 自滤）
    if ((e.status === "done" || e.status === "failed") && dispatchTerminalHook) {
      try { dispatchTerminalHook(e); } catch { /* 联检尽力而为，绝不阻断台账 */ }
    }
    // treegc R1-P1-3（A 审）：hook 触发点在落账成功后（I4 副作用先存后做一致化——
    // 拒写/fs 失败时账上无行而告警已出=幽灵告警，原实现与 :528 注释相反）。回调不
    // import（setConfirmCreatedHook 同款单槽形态；告警判定在 session-manager 挂载侧）。
    if (e.status === "done" || e.status === "failed") {
      try { dispatchClosedHook?.(e); } catch { /* 告警面异常不反噬台账写 */ }
    }
    return true;
  } catch (e2) {
    console.warn(`[org] 台账写入失败: ${e2 instanceof Error ? e2.message : String(e2)}`);
    return false;
  }
}

// 回读：逐行 parse 坏行跳过（仿 loadEvents——追加写被中断的半行不炸读侧）；
// 同 id 去重留最后（append-only 状态机的收敛视图）；返回最后 max 条分单。
// M11-G1 读入口接线（三档；dispatch 域 sqlite 投影=D2 段链收敛行，target 经 member 归因
// 映射值域变化——已知有损映射面备案 read-mode.ts 头注；session-manager 三处消费全经此原点）。
export function readDispatchLog(dir?: string, max = 500): DispatchEntry[] {
  // sqlitefix（P0·1104 用户实锤/test.97 撤回根修）：sqlite 档换 readDispatchFromDbCached
  //（域签缓存——dispatch-log+org 三源 stat 未变回缓存行，全表 SELECT 只在真变更后跑；
  // 出口 slice 语义与原「返回最后 max 条」同源）。json 档文件直读原样（本就轻）。
  return viaReadMode("dispatch", {
    json: () => readDispatchLogFile(dir, max),
    sqlite: (port) => {
      const d = resolveDirs({ orgDir: dir });
      const rows = readDispatchFromDbCached(port, d);
      return rows.length > max ? rows.slice(-max) : rows;
    },
    dirs: { orgDir: dir },
  });
}

/** M5 双活数据层防（multica claim NOT EXISTS 范式，卷一 §Top5-1）：台账**文件直读**
 * 变体（同 id 末行收敛，与 readDispatchLog json 分支同口径）。守卫在 org 写事务
 *（BEGIN IMMEDIATE）内执行时必须走本口——事务内读写一律文件直读（org-write-tx
 * 头注铁律：文件=真相源，库=读穿投影，投影读在事务内既违铁律又可能嵌套导入事务）。 */
export function readDispatchLogFile(dir?: string, max = 500): DispatchEntry[] {
  const p = dispatchLogPath(dir);
  if (!existsSync(p)) return [];
  const byId = new Map<string, DispatchEntry>();
  for (const line of readFileSync(p, "utf-8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as DispatchEntry;
      if (typeof e.id === "string" && e.id && typeof e.status === "string") byId.set(e.id, e);
    } catch {
      // 损坏行跳过
    }
  }
  const all = [...byId.values()];
  return all.length <= max ? all : all.slice(all.length - max);
}

/** W-DISPATCHFIX（1120 治本单·验收④）：同 slug 在途查重——收敛视图里 slug 匹配且
 *  status ∈ {queued, dispatched, running} 的单即「该 slug 已有活单」。返回在途单 id
 * （幂等命中回执对账键），无则 null。口径对齐 findInFlightByTriggerKey（trigger-key.ts）：
 *  查重域=活单白名单三态；slug 是 leader-dispatch 层的任务身份键（worktree/分支/回执
 *  三同源），同 slug 双活=同树双派撞车面（1101 定性 P0 的派单侧防线——锁层只防同刻
 *  并发，本闸防的是「上一单还没死透又派同 slug」的时间窗面）。 */
export function findInFlightBySlug(slug: string, dir?: string): string | null {
  if (!slug) return null;
  for (const e of readDispatchLog(dir)) {
    if (e.slug === slug && (e.status === "queued" || e.status === "dispatched" || e.status === "running")) return e.id;
  }
  return null;
}

// W-BOARDV2（1111 用户令「黑板」）：**原始行读口**——同 id 全部行按文件序返回（不收敛）。
// readDispatchLog/readDispatchLogFile 都是「同 id 末行赢」收敛视图，黑板事件链
//（dispatch-seat-scan→dispatched→worker-ack→worker-milestone→worker-done→done）被
// 收敛掉只剩末行——看板投影（board-projection.ts 每卡生命周期时间线）与 PM 查询
//（leader-board 全程回放）需要全部行。性能兜底（1111 架构定调：表尾窗口）：默认只
// 读文件尾 window 行（缺省 2000）——生产账数万行，全量读每帧投影不可接受；事件链
// 天然按 id 段内聚在尾部（活跃单的事件必在其 dispatched 行之后的窗口内），陈年
// 已终态单的窗口外历史不影响在途投影。返回顺序=文件序（时间升序，同 ts 写序即真相）。
// 尾窗原始行 stat 缓存（W-BOARDV2 性能兜底）：看板投影/emitBoard 每帧都可能调
// readDispatchLogRaw——文件未变（size+mtime 指纹）直接回上次解析结果，parse O(窗口)
// 只在真追加后跑一次。缓存按 window 分槽（投影 2000/对账 20000 两档并存防单槽
// 抖动互逐——两种调用窗交替时单槽会每读必重 parse），最多 4 槽防膨胀。
interface RawLogCache {
  sig: string;
  rows: DispatchEntry[];
}
const rawLogCacheByWindow = new Map<number, RawLogCache>();

export function readDispatchLogRaw(dir?: string, window = 2000): DispatchEntry[] {
  const p = dispatchLogPath(dir);
  let sig = "absent";
  try {
    const st = statSync(p);
    // 指纹含 dir（审查 A-P2 ⑥）：缓存键只有 window，dir 不入指纹则同进程两个 org
    // 目录 size+mtime 相撞即串账（测试态多夹具现实风险）
    sig = `${dir ?? ""}|${st.size}:${st.mtimeMs}`;
  } catch {
    return [];
  }
  const hit = rawLogCacheByWindow.get(window);
  if (hit && hit.sig === sig) return hit.rows;
  const lines = readFileSync(p, "utf-8").split("\n");
  const slice = window > 0 && lines.length > window ? lines.slice(-window) : lines;
  const rows: DispatchEntry[] = [];
  for (const line of slice) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as DispatchEntry;
      if (typeof e.id === "string" && e.id && typeof e.status === "string") rows.push(e);
    } catch {
      // 损坏行跳过（读宽容惯例，readDispatchLogFile 同款）
    }
  }
  rawLogCacheByWindow.set(window, { sig, rows });
  if (rawLogCacheByWindow.size > 4) {
    const firstKey = rawLogCacheByWindow.keys().next().value;
    if (firstKey !== undefined) rawLogCacheByWindow.delete(firstKey);
  }
  return rows;
}

// W-BOARDV2「done 说真话」对账原语：closeOpenDispatches 收口 done 前查同 id 是否有
// worker-done 申报（缺席=worker 半途跑路/静默收工→收口行落 abnormal_done:true）。
// 对账窗=20000（对齐 convergeBoardsWithDispatchLog 读窗）：大并发突发下 worker-done
// 与收口之间可能隔数千行他单事件，2000 窗会误标 abnormal（假阳性）——对账面宁可
// 多读不多错。倒扫早退：命中即真；扫穿窗口未命中=缺席。
export function hasDispatchEvent(id: string, event: string, dir?: string): boolean {
  const rows = readDispatchLogRaw(dir, 20_000);
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === id && rows[i].event === event) return true;
  }
  return false;
}

// ---------- #26 M2 分诊 CLI（~/.cc-deck/bin/org，Leader 的指令通道） ----------
// 为什么由 relay 物化而非插件分发：Leader 是 SDK 托管会话，不跑 CLI 插件 hook
//（guard-context 的 deliver 落位机制够不着它）；生产 relay 以独立 bundle 运行、
// 不保证旁边有插件检出——模板内嵌 relay 是唯一「跑到哪带到哪」的形态。单一规范源
// 在此（不再另存插件 bin 副本，防双源漂移）。

/** plan-gate（DEV-176，池件①）：queue plan --batch 长度帽（单源常量）——CLI 物化面
 * （本模板 python 组装）与服务面（session-manager plan sub）同口径消费。修前 plan 面
 * batch 无长度闸：≥151 字批名构造的 chainKey（plan-cron:<batch>:<cron>）过 160 存侧
 * 切片后前缀不可辨＝跨 cron 静默并链（#280 互审 P2-1 探针实锤）。帽取 64：前缀
 * plan-cron: + 64 + : = 75 字，常规 cron 远离 160 帽，切片域内前缀完整可辨。 */
export const PLAN_BATCH_MAX = 64;

/** DEV-197 件②（DEV-193 回执 P3）：plan 批名 ':' 禁用判定（单源函数）——计划链键
 * plan-cron:<batch>:<cron> 以 ':' 为分隔符且未转义，含 ':' 批名使 sib 前缀比对跨批
 * 误报（DEV-183 池件③ B 路 C3 探针实锤：批 a:b 建链后 plan 批 a 被假指控「同批异写
 * cron 链并行」）。消费面：session-manager plan sub（--batch）与 wakeup-api HTTP arm
 * （rule_action.batch）——两 TS 面共引本函数防三面漂移；CLI 物化面是独立 bash 模板
 * （ORG_CLI_TEMPLATE 内嵌 python 同判定，模板本性不可 import——模板内注释锚互指）。
 * 返回 null=合法；非 null=拒绝理由（不含面前缀，调用方拼 --batch / rule_action.batch
 * 头——plan 面文案字节不变，S2PC-CS1 既有锚零漂移）。 */
export function planBatchColonDeny(batch: string): string | null {
  const i = batch.indexOf(":");
  if (i < 0) return null;
  return `含 ':'（位置 ${i + 1} 字起）: 批名禁用冒号——计划链键 plan-cron:<batch>:<cron> 以 ':' 为分隔符，含冒号批名使同批前缀比对跨批误报（假「同批异写」指控）；分隔符改用 '-' 或 '.' 等`;
}
const ORG_CLI_TEMPLATE = `#!/bin/bash
# 矩阵式团队分诊 CLI（#26 M2，设计稿 docs/v8-team-matrix.html v3.1 §4）：
# Leader 会话内的分诊指令通道——POST /api/org（token 鉴权循 deliver 先例）。
# Leader 只提案不决议——确认卡 ✓/✗ 由用户在客户端点。
# 用法：
#   org status                                     团队全景：项目组索引/待决确认单/进行中派单
#   org auth-bypass <on|off>                       授权/撤销「跳过权限确认」（生产环境显式跳过放行条件，W-PERMERR）
#   org create <name> <anchor> <轻立项|正经立项>    立项（档位显示名：轻立项=轻量项目、正经立项=正式项目；正经/首次轻 → 用户确认卡；幂等种子防漂移 CLAUDE.md）
#   org set <id> <active|parked|archived> [note]   状态迁移（结项有悬账/未完 → 出确认卡附核对清单）
#   org tier <id> <轻立项|正经立项> <reason>        升降级（必须带一句理由；确认卡；参数为存储档位词）
#   org hold <id|-> <reason> [condition]           建议暂缓（id=- 无组暂缓仅台账；点头即挂起）
#   org dispatch <anchor> <task> [gid] [title] [skills] [role] 派单 worker（无 gid=随手办；有 gid=项目组任务+板联动；skills=逗号分隔技能标签，优先派带标签熟手；role=岗位名缺省 worker——watchdog=派给巡查员建岗/复用，岗位模板自然注入）
#   org dispatch --remote <dev> <anchor> <task> …  跨机派单（X1：密封 xmsg 送对端值班位，对端权威消化；CLI 阻塞回显注入/被拒状态，≤25s）
#   org board upsert <gid> <text> [todo|doing|done]
#   org board move <gid> <entry_id> <todo|doing|done>
#   org board del <gid> <entry_id>
#   org detail <id>                                项目组详情：状态/编制/任务板/最近派单回执流
#   org rate <gid> <sid> <good|bad>                熟手评价（M3 路由表；bad=下次派单避开）
#   org tag <gid> <sid> <tag>...                   技能标签（整组替换，空格分隔）
#   org member-retire <gid> <sid> [reason]         成员级退休（编制除名；本组悬账按中断收口，路由档案保留）
#   org review-seat status|set …                  评审池配置（W-REVIEWSEAT：enabled/size/ov——热生效）
#   org member-add <gid> <sid> [role] [engine] [model] [provider]  复拉入编（可覆盖引擎选择）
#   org exp append <text> <kind> [role] [project]  经验申报（W-EXPP1 团队经验库；kind=pitfall|practice|preference|fact|term，role/project 缺省 any/global；term=术语解码条目免自动淘汰）
#   org exp list [status|kind|role|/path]          经验库查询（参数按形状识别：active/retired、五 kind、角色名、锚路径）
#   org exp bump <id>                              经验加权（use_count+1；retired 条目触发复活）
#   org exp retire <id>                            经验淘汰（可恢复，不物理删）
#   org exp restore <id>                           恢复淘汰条目
#   org exp export [path]                          导出经验库备份（全量+计数校验和；缺省 org/exports/experience-<时间戳>.json）
#   org exp import <path>                          导入备份（normKey 合并去重：撞车 bump 不覆盖；坏文件/超 5MB 整单拒绝零写入）
#   org role list                                  岗位模板库查看（内置+用户合并视图，W-KWP1；用户库同 slug 覆盖内置）
#   org role show <slug>                           单岗位模板详情（name/audience/rows 逐行）
#   org patrol-suggest <key> <value> [reason]      巡查阈值调整提案（W-WATCHAGENT；恒出确认卡待用户面板决议——✓ 落 patrol-config 生效，无直写通道；key 词表见拒错回显）
#   org rule append <text> [audience] [scope]      立团队规则（W-RULES1；audience=all|leader|role:worker…，scope=team|项目路径，用户直写免卡）
#   org rule list [status] [audience|scope]        规则库查询（active/retired/superseded、all/leader/role:x、team/路径）
#   org rule retire <id>                           规则退役（停注可溯，不物理删）
#   org rule supersede <id> <text> [audience] [scope]  替代（新条入库+旧条停注指新）
#   org rule promote <exp_id> [text] [audience] [scope]  经验升格为规则（复制非搬移，promoted_from 溯源）
#   org join <gid> [role]                          自荐入编（X0 件2；本机会话→待确认卡，用户放行后入编）
#   org pm claim                                   值守 PM 位提认（X0 件6；出任命卡待用户拍板，未决零喂活）
#   org pm release                                 值守 PM 位让出（R1；清 override 直效——解锁/移交用）
#   org log-append "<文本>"                        台账补录（X0 件5；非 deck 会话工作一行入账）
#   org agent-teams [check|on]                     AGENT_TEAMS 实验特性协助（X0 件4；on=一键写入用户 settings env）
# 相对路径 anchor 以当前目录补全（deliver 同口径）。由 relay 物化与升级（ensureOrgCli）。
set -euo pipefail
# 冲刺 F-09：CCR_DATA_DIR/CCR_PORT/CCR_TOKEN 环境覆盖（沙盒/多实例隔离）。
# Leader 会话由 relay spawn，经 childEnv 继承 relay 的 CCR_* —— 沙盒 relay 拉起的
# Leader 调本 CLI 自动打到沙盒；生产无这些 env 时行为与旧版逐字节一致。
# 出口码（DEV-178 池件③）：0=服务端 ok:true；2=服务端 ok:false（stderr 附 error 原文，
# stdout 仍透传响应体）；3=响应非 JSON；网络/curl 层失败=curl 原码（拒连 7/超时 28 等）；
# 前置闸（用法/token 缺失等）=1。脚本消费方按 exit 码判成败，不再需要解析响应体。
data="\${CCR_DATA_DIR:-\$HOME/.cc-deck/data}"
token="\${CCR_TOKEN:-\$(cat "\$data/token" 2>/dev/null || true)}"
[ -z "$token" ] && { echo "未找到 token（\$data/token 或环境变量 CCR_TOKEN，relay 未初始化？）" >&2; exit 1; }
port="\${CCR_PORT:-\$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["port"])' "\$data/bridge.json" 2>/dev/null || true)}"
: "\${port:=8787}"

action="\${1:-}"
[ -z "$action" ] && { sed -n '3,33p' "$0" | sed 's/^# //' >&2; exit 1; }
shift || true

abs() { case "$1" in /*) printf '%s' "$1";; *) printf '%s' "$PWD/$1";; esac; }

case "$action" in
  status)
    body="$(python3 -c 'import json;print(json.dumps({"action":"status"},ensure_ascii=False))')"
    ;;
  review-seat)
    # W-REVIEWSEAT（1105 用户拍板）：评审池配置 CLI 口（与设置页同 orgAction 双口）。
    #   org review-seat status                    —— 配置+池现状+模型分布+团队 override
    #   org review-seat set <k=v> [k=v …]         —— k ∈ enabled=1|0 / size=1-8 / ov:<gid>=0-8（热生效）
    #   席位增删走 org member-add/remove（组=评审池 pg- 查 status 输出）
    case "\${1:-}" in
      status)
        body="$(python3 -c 'import json;print(json.dumps({"action":"review-seat-get"},ensure_ascii=False))')"
        ;;
      set)
        shift || true
        [ $# -ge 1 ] || { echo "用法: org review-seat set enabled=0|1 / size=1-8 / ov:<gid>=0-8（可多键）" >&2; exit 1; }
        body="$(python3 - "$@" <<'PYRS'
import json, sys
d = {"action": "review-seat-set"}
for a in sys.argv[1:]:
    k, _, v = a.partition("=")
    if k == "enabled":
        d["enabled"] = v.strip() in ("1", "true", "on")
    elif k == "size":
        n = int(v) if v.strip().isdigit() else 0
        if not (1 <= n <= 8): raise SystemExit("size 取值 1-8")
        d["default_size"] = n
    elif k.startswith("ov:"):
        gid = k[3:]
        n = int(v) if v.strip().isdigit() else -1
        if not (0 <= n <= 8): raise SystemExit("ov 取值 0-8")
        ov = d.get("team_override") or {}
        if n == 0: ov.pop(gid, None)
        else: ov[gid] = n
        d["team_override"] = ov
    else:
        raise SystemExit("未知键 " + k + "（enabled / size / ov:<gid>）")
print(json.dumps(d, ensure_ascii=False))
PYRS
)"
        ;;
      *)
        echo "用法: org review-seat status | set <enabled=0|1|size=1-8|ov:gid=0-8 …>" >&2; exit 1 ;;
    esac
    ;;
  join)
    # X0 件2（PRD §4.7 C+#4）：本机会话自荐入编——CLI 侧无 session 身份，带 cwd+ppid
    # 给 relay 定位自荐者；入编走待确认卡（用户面板放行，防任意混入）。
    [ $# -ge 1 ] || { echo "用法: org join <组id> [角色]   自荐入编（默认 worker；面板放行后生效）" >&2; exit 1; }
    role="\${2:-worker}"
    body="$(python3 -c 'import json,sys,os;print(json.dumps({"action":"join","gid":sys.argv[1],"role":sys.argv[2],"cwd":os.getcwd(),"pid":os.getppid()},ensure_ascii=False))' "$1" "$role")"
    ;;
  pm)
    # X0 件6（PRD §4.6 前半）+R1：claim=出卡待拍板（未决零喂活）；release=显式让位
    #（R1-B-F2 解锁出口：判活歧义窗/误锁席的唯一产品面出口，免卡直效+审计留痕）
    case "\${1:-}" in
      claim)
        body="$(python3 -c 'import json,os;print(json.dumps({"action":"pm-claim","cwd":os.getcwd(),"pid":os.getppid()},ensure_ascii=False))')"
        ;;
      release)
        body="$(python3 -c 'import json;print(json.dumps({"action":"pm-release"},ensure_ascii=False))')"
        ;;
      *) echo "用法: org pm claim   提认值守 PM 位（出任命卡待用户拍板，未决零喂活）" >&2; echo "      org pm release  让出值守位（清 override 直效；解锁/移交用）" >&2; exit 1 ;;
    esac
    ;;
  chain)
    # #92 W-NOTIFY2 D：派发→收帧→回执→收割 时间线一处可查（只读；org chain [id前缀] [条数=20]）
    body="$(python3 - "$@" <<'PY'
import json, sys
d = {"action": "chain", "tail": 20}
for a in [x for x in sys.argv[1:] if x]:
    if a.isdigit() and len(a) <= 3: d["tail"] = int(a)
    else: d["id"] = a
print(json.dumps(d, ensure_ascii=False))
PY
)"
    ;;
  log-append)
    # X0 件5（PRD §4.7 #7）：非 deck 会话工作手动补录台账（一行一条）。带 cwd 供
    # relay 归属项目组（cwd 落组锚内 → 行带 project_anchor，组详情回执流/活动可见）
    [ $# -ge 1 ] || { echo "用法: org log-append \\\"<做了什么>\\\"   补录一行已做工作入派单台账" >&2; exit 1; }
    body="$(python3 -c 'import json,sys,os;print(json.dumps({"action":"log-append","text":sys.argv[1],"cwd":os.getcwd()},ensure_ascii=False))' "$1")"
    ;;
  agent-teams)
    # X0 件4（PRD §4.7 #6）：AGENT_TEAMS 实验特性协助——check=探测现状；on=一键写入
    # 用户 settings env（Windows Terminal 会话变量限制见 docs 提示，写入后需新会话生效）。
    case "\${1:-check}" in
      check|on) ;;
      *) echo "用法: org agent-teams [check|on]" >&2; exit 1 ;;
    esac
    body="$(python3 -c 'import json,sys;print(json.dumps({"action":"agent-teams","mode":sys.argv[1]},ensure_ascii=False))' "\${1:-check}")"
    ;;
  auth-bypass)
    # W-PERMERR：用户明示授权「跳过权限确认」写入口（on=授权/off=撤销；撤销即收回）
    [ $# -ge 1 ] || { echo "用法: org auth-bypass <on|off>   授权/撤销「跳过权限确认」（生产环境显式跳过的放行条件）" >&2; exit 1; }
    case "$1" in
      on|off) ;;
      *) echo "用法: org auth-bypass <on|off>" >&2; exit 1 ;;
    esac
    body="$(python3 -c 'import json,sys;print(json.dumps({"action":"auth-bypass","on":sys.argv[1]=="on"},ensure_ascii=False))' "$1")"
    ;;
  create)
    [ $# -ge 3 ] || { echo "用法: org create <name> <anchor> <轻立项|正经立项>" >&2; exit 1; }
    a2="$(abs "$2")"
    body="$(python3 - "$1" "$a2" "$3" <<'PY'
import json, sys
print(json.dumps({"action":"project-create","name":sys.argv[1],"anchor":sys.argv[2],"tier":sys.argv[3]},ensure_ascii=False))
PY
)"
    ;;
  set)
    [ $# -ge 2 ] || { echo "用法: org set <id> <active|parked|archived> [note]" >&2; exit 1; }
    body="$(python3 - "$@" <<'PY'
import json, sys
d={"action":"project-status","id":sys.argv[1],"to":sys.argv[2]}
if len(sys.argv)>3: d["note"]=sys.argv[3]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  tier)
    [ $# -ge 3 ] || { echo "用法: org tier <id> <轻立项|正经立项> <reason>" >&2; exit 1; }
    body="$(python3 - "$@" <<'PY'
import json, sys
print(json.dumps({"action":"project-tier","id":sys.argv[1],"to":sys.argv[2],"reason":sys.argv[3]},ensure_ascii=False))
PY
)"
    ;;
  hold)
    [ $# -ge 2 ] || { echo "用法: org hold <id|-> <reason> [condition]" >&2; exit 1; }
    body="$(python3 - "$@" <<'PY'
import json, sys
gid="" if sys.argv[1]=="-" else sys.argv[1]
d={"action":"suggest-hold","reason":sys.argv[2]}
if gid: d["id"]=gid
if len(sys.argv)>3: d["condition"]=sys.argv[3]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  dispatch)
    remote=""
    if [ "\${1:-}" = "--remote" ]; then
      [ $# -ge 3 ] || { echo "用法: org dispatch --remote <dev> <anchor> <task> [gid] [title] [skills]" >&2; exit 1; }
      remote="$2"; shift 2
    fi
    [ $# -ge 2 ] || { echo "用法: org dispatch [--remote <dev>] <anchor> <task> [gid] [title] [skills]" >&2; exit 1; }
    anchor="$(abs "$1")"; shift
    task="$1"; shift || true
    gid=""; title=""; skills=""; role=""
    if [ $# -ge 1 ]; then gid="$1"; shift || true; fi
    if [ $# -ge 1 ]; then title="$1"; shift || true; fi
    if [ $# -ge 1 ]; then skills="$1"; shift || true; fi
    # W-WATCHAGENT：第 6 位可选 role（缺省 worker 不变；watchdog=巡查员上岗/复用——
    # 派单链 buildRoleInjection 命中岗位模板自然注入，会话入编 role=watchdog）
    if [ $# -ge 1 ]; then role="$1"; shift || true; fi
    if [ -n "$remote" ]; then
      body="$(python3 - "$remote" "$anchor" "$task" "$gid" "$title" "$skills" <<'PY'
import json, sys
d={"action":"dispatch-remote","dev":sys.argv[1],"anchor":sys.argv[2],"prompt":sys.argv[3]}
if sys.argv[4]: d["gid"]=sys.argv[4]
if sys.argv[5]: d["title"]=sys.argv[5]
if sys.argv[6]: d["skills"]=[t.strip() for t in sys.argv[6].split(",") if t.strip()]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    else
      body="$(python3 - "$anchor" "$task" "$gid" "$title" "$skills" "$role" <<'PY'
import json, sys
d={"action":"dispatch","anchor":sys.argv[1],"prompt":sys.argv[2]}
if sys.argv[3]: d["gid"]=sys.argv[3]
if sys.argv[4]: d["title"]=sys.argv[4]
if sys.argv[5]: d["skills"]=[t.strip() for t in sys.argv[5].split(",") if t.strip()]
if len(sys.argv)>6 and sys.argv[6]: d["role"]=sys.argv[6]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    fi
    ;;
  board)
    [ $# -ge 3 ] || { echo "用法: org board upsert|move|del <gid> <text|entry_id> [status]" >&2; exit 1; }
    body="$(python3 - "$@" <<'PY'
import json, sys
op, gid = sys.argv[1], sys.argv[2]
d={"action":"board","op":op,"gid":gid}
if op=="upsert":
    d["text"]=sys.argv[3]
    if len(sys.argv)>4: d["status"]=sys.argv[4]
else:
    d["entry_id"]=sys.argv[3]
    if len(sys.argv)>4: d["status"]=sys.argv[4]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  detail)
    [ $# -ge 1 ] || { echo "用法: org detail <id>" >&2; exit 1; }
    body="$(python3 - "$1" <<'PY'
import json, sys
print(json.dumps({"action":"project-detail","id":sys.argv[1]},ensure_ascii=False))
PY
)"
    ;;
  rate)
    [ $# -ge 3 ] || { echo "用法: org rate <gid> <sid> <good|bad>" >&2; exit 1; }
    body="$(python3 - "$@" <<'PY'
import json, sys
print(json.dumps({"action":"rate","gid":sys.argv[1],"sid":sys.argv[2],"rating":sys.argv[3]},ensure_ascii=False))
PY
)"
    ;;
  tag)
    [ $# -ge 3 ] || { echo "用法: org tag <gid> <sid> <tag>..." >&2; exit 1; }
    body="$(python3 - "$@" <<'PY'
import json, sys
print(json.dumps({"action":"tag","gid":sys.argv[1],"sid":sys.argv[2],"tags":sys.argv[3:]},ensure_ascii=False))
PY
)"
    ;;
  member-retire)
    [ $# -ge 2 ] || { echo "用法: org member-retire <gid> <sid> [reason]" >&2; exit 1; }
    reason="\${3:-}"
    body="$(python3 - "$1" "$2" "$reason" <<'PY'
import json, sys
d={"action":"member-retire","gid":sys.argv[1],"sid":sys.argv[2]}
if sys.argv[3]: d["reason"]=sys.argv[3]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  member-add)
    [ $# -ge 2 ] || { echo "用法: org member-add <gid> <sid> [role] [engine] [model] [provider]" >&2; exit 1; }
    role="\${3:-worker}"
    engine="\${4:-}"
    model="\${5:-}"
    provider="\${6:-}"
    body="$(python3 - "$1" "$2" "$role" "$engine" "$model" "$provider" <<'PY'
import json, sys
d={"action":"member-add","gid":sys.argv[1],"sid":sys.argv[2],"role":sys.argv[3]}
if sys.argv[4]: d["engine"]=sys.argv[4]
if sys.argv[5]: d["model"]=sys.argv[5]
if sys.argv[6]: d["provider"]=sys.argv[6]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  exp)
    # W-EXPP1 团队经验库（~/.cc-deck/org/experience.json）：append/list/bump/retire/restore
    [ $# -ge 1 ] || { echo "用法: org exp append|list|bump|retire|restore ..." >&2; exit 1; }
    op="$1"; shift
    body="$(python3 - "$op" "$@" <<'PY'
import json, sys
op = sys.argv[1]
args = sys.argv[2:]
if op == "append":
    if len(args) < 2:
        print("用法: org exp append <text> <kind> [role] [project]", file=sys.stderr); sys.exit(1)
    d={"action":"exp-append","text":args[0],"kind":args[1]}
    if len(args)>2 and args[2]: d["role_scope"]=args[2]
    if len(args)>3 and args[3]: d["project_scope"]=args[3]
elif op == "list":
    d={"action":"exp-list"}
    for a in args:
        if a in ("active","retired"): d["status"]=a
        elif a in ("pitfall","practice","preference","fact","term"): d["kind"]=a
        elif a.startswith("/"): d["project"]=a
        else: d["role"]=a
elif op == "export":
    d={"action":"exp-export"}
    if args and args[0]: d["path"]=args[0]
elif op == "import":
    if not args:
        print("用法: org exp import <导出文件路径>", file=sys.stderr); sys.exit(1)
    d={"action":"exp-import","path":args[0]}
elif op in ("bump","retire","restore"):
    if len(args) < 1:
        print("用法: org exp "+op+" <id>", file=sys.stderr); sys.exit(1)
    d={"action":"exp-"+op,"id":args[0]}
else:
    print("未知 exp 子命令: "+op, file=sys.stderr); sys.exit(1)
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  role)
    # W-KWP1 岗位模板库只读查看 + W-ROLE-BUILDER 写面（upsert=用户 CLI 主权面 direct
    # 直写——PM/agent 起草走 relay role-upsert 缺省出确认卡，用户端 ✓ 落库不代创建；
    # 手编 org/role-templates.json 仍是等价写面，upsert 增加原子写+.bak-builder 备份）
    [ $# -ge 1 ] || { echo "用法: org role list|show|upsert ..." >&2; exit 1; }
    op="$1"; shift
    body="$(python3 - "$op" "$@" <<'PY'
import json, sys
op = sys.argv[1]
args = sys.argv[2:]
if op == "list":
    d={"action":"role-list"}
elif op == "show":
    if not args:
        print("用法: org role show <slug>", file=sys.stderr); sys.exit(1)
    d={"action":"role-show","slug":args[0]}
elif op == "upsert":
    # org role upsert <岗位卡.json>（字段 slug/name/audience/rows[/suggested_tags]；
    # 文件或 -（stdin））——direct 直写（用户显式命令行=人为意图，org rule append 同款信任级）
    if not args:
        print("用法: org role upsert <岗位卡.json|->", file=sys.stderr); sys.exit(1)
    raw = sys.stdin.read() if args[0] == "-" else open(args[0], encoding="utf-8").read()
    try:
        card = json.loads(raw)
    except Exception as e:
        print("岗位卡 JSON 解析失败: "+str(e), file=sys.stderr); sys.exit(1)
    if not isinstance(card, dict):
        print("岗位卡必须是 JSON 对象（slug/name/audience/rows[/suggested_tags]）", file=sys.stderr); sys.exit(1)
    d={**card,"direct":True,"action":"role-upsert"} # P1-②修：action 键置尾——card 字段无法覆写改道任意 org 动作
else:
    print("未知 role 子命令: "+op+"（list|show|upsert）", file=sys.stderr); sys.exit(1)
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  rule)
    # W-RULES1 团队规则库（~/.cc-deck/org/rules.json）：append 直写带 direct 标记
    #（用户 CLI 主权面免卡；agent 提案走无 direct 的 HTTP 面出确认卡）。
    # audience: all|leader|role:worker|role:pm|role:team_pm|role:review|role:review_pm
    # scope: team | 项目目录路径（相对路径按当前目录补全）
    [ $# -ge 1 ] || { echo "用法: org rule append|list|retire|supersede|promote ..." >&2; exit 1; }
    op="$1"; shift
    body="$(python3 - "$op" "$@" <<'PY'
import json, sys, os
op = sys.argv[1]
args = sys.argv[2:]
def aud(v):
    return v.lower() if v else ""
def scope(v):
    if not v:
        return ""
    if v == "team":
        return "team"
    if v.startswith("project:"):
        return v
    if v.startswith("/"):
        return "project:" + v.rstrip("/")
    return "project:" + os.path.abspath(v).rstrip("/")
if op == "append":
    if len(args) < 1:
        print("用法: org rule append <text> [audience] [scope]", file=sys.stderr); sys.exit(1)
    d={"action":"rule-append","text":args[0],"direct":True,"created_by":"user"}
    if len(args)>1 and args[1]: d["audience"]=aud(args[1])
    if len(args)>2 and args[2]: d["scope"]=scope(args[2])
elif op == "list":
    d={"action":"rule-list"}
    for a in args:
        if a in ("active","retired","superseded"): d["status"]=a
        elif a=="team" or a.startswith("project:") or a.startswith("/"): d["scope"]=scope(a)
        else: d["audience"]=aud(a)
elif op == "retire":
    if len(args) < 1:
        print("用法: org rule retire <id>", file=sys.stderr); sys.exit(1)
    d={"action":"rule-retire","id":args[0]}
elif op == "supersede":
    if len(args) < 2:
        print("用法: org rule supersede <旧id> <新text> [audience] [scope]", file=sys.stderr); sys.exit(1)
    d={"action":"rule-supersede","id":args[0],"text":args[1],"created_by":"user"}
    if len(args)>2 and args[2]: d["audience"]=aud(args[2])
    if len(args)>3 and args[3]: d["scope"]=scope(args[3])
elif op == "promote":
    if len(args) < 1:
        print("用法: org rule promote <经验id> [text] [audience] [scope]", file=sys.stderr); sys.exit(1)
    d={"action":"exp-promote","id":args[0],"created_by":"user"}
    if len(args)>1 and args[1]: d["text"]=args[1]
    if len(args)>2 and args[2]: d["audience"]=aud(args[2])
    if len(args)>3 and args[3]: d["scope"]=scope(args[3])
else:
    print("未知 rule 子命令: "+op, file=sys.stderr); sys.exit(1)
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  patrol-suggest)
    # W-WATCHAGENT（1104 用户令，R1 修订）巡查阈值调整：恒出确认卡（R1-P0-F1 direct
    # 语义收口——CLI/agent/面板一律「建议+人批」，无直写通道；✓ 走用户面板或
    # confirm-decide 决议后 applyConfirmEffects 落效）。
    [ $# -ge 2 ] || { echo "用法: org patrol-suggest <key> <value> [reason]（恒出确认卡待面板决议；key 词表: CCR_PATROL_LIGHT_MS/CCR_PATROL_FULL_MS/CCR_BOARD_SUBMITTED_STALE_MS/CCR_PATROL_RECEIPT_STALE_H/CCR_PATROL_TODO_STALE_H/CCR_PATROL_DOING_STALE_MIN）" >&2; exit 1; }
    body="$(python3 - "$1" "$2" "\${3:-}" <<'PY'
import json, sys
try:
    val=float(sys.argv[2])
    if val==int(val): val=int(val)
except Exception:
    print("value 必须是数字（正数）: "+sys.argv[2], file=sys.stderr); sys.exit(1)
d={"action":"patrol-suggest","key":sys.argv[1],"value":val}
if len(sys.argv)>3 and sys.argv[3]: d["reason"]=sys.argv[3]
print(json.dumps(d,ensure_ascii=False))
PY
)"
    ;;
  queue)
    # v8-M3-S1（t-b563dc2a）：上游规划队列 plan-queue——「提前规划、批量放行」
    #（write 入队过闸/list 视图/hold 暂停/unhold 恢复/release 放行派发）。
    # brief 走文件或 stdin（- ），不经 argv——任务书多行长文本防引号地狱。
    [ \$# -ge 1 ] || { echo "用法: org queue write|list|hold|unhold|release ..." >&2; exit 1; }
    qcmd="\$1"; shift
    case "\$qcmd" in
      write)
        [ \$# -ge 4 ] || { echo "用法: org queue write <slug> <title> <anchor目录> <brief文件|-> [--gid <组id>] [--batch B] [--priority P0|P1|P2] [--deps slug1,slug2] [--estimate N]（brief 必含「任务步骤」「验收点」节+至少一处 file:line 行号锚——闸不过留 draft；gid 缺省按 anchor 解析组，解析不到拒收）" >&2; exit 1; }
        qslug="\$1"; qtitle="\$2"; qanchor="\$(abs "\$3")"; qbriefsrc="\$4"; shift 4
        qgid=""; qbatch=""; qprio=""; qdeps=""; qest=""
        while [ \$# -ge 1 ]; do
          case "\$1" in
            --gid) [ \$# -ge 2 ] || { echo "queue write: --gid 缺值（flag 须带一个项目组 id 参数）" >&2; exit 1; }; qgid="\$2"; shift 2 ;;
            --batch) [ \$# -ge 2 ] || { echo "queue write: --batch 缺值（flag 须带一个批次名参数）" >&2; exit 1; }; qbatch="\$2"; shift 2 ;;
            --priority) [ \$# -ge 2 ] || { echo "queue write: --priority 缺值（flag 须带一个 P0|P1|P2 参数）" >&2; exit 1; }; qprio="\$2"; shift 2 ;;
            --deps) [ \$# -ge 2 ] || { echo "queue write: --deps 缺值（flag 须带一个逗号分隔 slug 列表参数）" >&2; exit 1; }; qdeps="\$2"; shift 2 ;;
            --estimate) [ \$# -ge 2 ] || { echo "queue write: --estimate 缺值（flag 须带一个数字参数）" >&2; exit 1; }; qest="\$2"; shift 2 ;;
            *) echo "queue write: 未知参数: \$1（可用 flag: --gid/--batch/--priority/--deps/--estimate——手滑参数不再静默吞，r-fix B-2c）" >&2; exit 1 ;;
          esac
        done
        if [ "\$qbriefsrc" = "-" ]; then qbrief="\$(cat)"; else [ -f "\$qbriefsrc" ] || { echo "brief 文件不存在: \$qbriefsrc" >&2; exit 1; }; qbrief="\$(cat "\$qbriefsrc")"; fi
        [ -n "\$qbrief" ] || { echo "brief 为空（文件空或 - 未收到 stdin）" >&2; exit 1; }
        qbtmp="\$(mktemp)"; printf '%s' "\$qbrief" > "\$qbtmp" # brief 经临时文件入 python（heredoc 已占 stdin——管道会被顶掉）
        body="\$(Q_BRIEF_FILE="\$qbtmp" python3 - "\$qslug" "\$qtitle" "\$qanchor" "\$qgid" "\$qbatch" "\$qprio" "\$qdeps" "\$qest" <<'PY'
import json, os, sys
d={"action":"plan-queue","sub":"write","slug":sys.argv[1],"title":sys.argv[2],"anchor":sys.argv[3],"brief":open(os.environ["Q_BRIEF_FILE"],encoding="utf-8").read()}
if sys.argv[4]: d["gid"]=sys.argv[4]
if sys.argv[5]: d["batch"]=sys.argv[5]
if sys.argv[6]: d["priority"]=sys.argv[6]
if sys.argv[7]: d["depends_on"]=[t.strip() for t in sys.argv[7].split(",") if t.strip()]
if sys.argv[8]:
    try: d["token_estimate"]=int(float(sys.argv[8]))
    except Exception:
        print("estimate 必须是数字: "+sys.argv[8], file=sys.stderr); sys.exit(1)
print(json.dumps(d,ensure_ascii=False))
PY
)"
        rm -f "\$qbtmp"
        ;;
      list)
        qstatus=""; qbatch=""
        while [ \$# -ge 1 ]; do
          case "\$1" in
            --status) [ \$# -ge 2 ] || { echo "queue list: --status 缺值（flag 须带一个状态名参数）" >&2; exit 1; }; qstatus="\$2"; shift 2 ;;
            --batch) [ \$# -ge 2 ] || { echo "queue list: --batch 缺值（flag 须带一个批次名参数）" >&2; exit 1; }; qbatch="\$2"; shift 2 ;;
            *) echo "queue list: 未知参数: \$1（可用 flag: --status/--batch）" >&2; exit 1 ;;
          esac
        done
        body="\$(python3 - "\$qstatus" "\$qbatch" <<'PY'
import json, sys
d={"action":"plan-queue","sub":"list"}
if sys.argv[1]: d["status"]=sys.argv[1]
if sys.argv[2]: d["batch"]=sys.argv[2]
print(json.dumps(d,ensure_ascii=False))
PY
)"
        ;;
      hold)
        [ \$# -ge 1 ] || { echo "用法: org queue hold <id|slug> [--reason 原因]" >&2; exit 1; }
        qid="\$1"; shift
        qreason=""
        while [ \$# -ge 1 ]; do
          case "\$1" in
            --reason) [ \$# -ge 2 ] || { echo "queue hold: --reason 缺值（flag 须带一个原因文本参数）" >&2; exit 1; }; qreason="\$2"; shift 2 ;;
            *) echo "queue hold: 未知参数: \$1（可用 flag: --reason）" >&2; exit 1 ;;
          esac
        done
        body="\$(python3 - "\$qid" "\$qreason" <<'PY'
import json, sys
d={"action":"plan-queue","sub":"hold","id":sys.argv[1]}
if sys.argv[2]: d["reason"]=sys.argv[2]
print(json.dumps(d,ensure_ascii=False))
PY
)"
        ;;
      unhold)
        [ \$# -ge 1 ] || { echo "用法: org queue unhold <id|slug>" >&2; exit 1; }
        [ \$# -le 1 ] || { echo "queue unhold: 未知参数: \$2（本命令无 flag——只接 <id|slug>）" >&2; exit 1; }
        body="\$(python3 - "\$1" <<'PY'
import json, sys
print(json.dumps({"action":"plan-queue","sub":"unhold","id":sys.argv[1]},ensure_ascii=False))
PY
)"
        ;;
      release)
        qbatch=""
        while [ \$# -ge 1 ]; do
          case "\$1" in
            --batch) [ \$# -ge 2 ] || { echo "queue release: --batch 缺值（flag 须带一个批次名参数）" >&2; exit 1; }; qbatch="\$2"; shift 2 ;;
            *) echo "queue release: 未知参数: \$1（可用 flag: --batch）" >&2; exit 1 ;;
          esac
        done
        body="\$(python3 - "\$qbatch" <<'PY'
import json, sys
d={"action":"plan-queue","sub":"release"}
if sys.argv[1]: d["batch"]=sys.argv[1]
print(json.dumps(d,ensure_ascii=False))
PY
)"
        ;;
      plan)
        # v8-M3-S2（t-ff4962f5）：计划命令——cron 投影 timer 规则链／额度恢复阈值规则；
        # fire 后 executor 放行批次并重 arm（服务面）。--window 缺省 22-8（夜间窗纪律）。
        # F5（r-fix，C P3，t-841671fc）：七 flag 缺值守卫——悬空 flag（末位无值）旧裸
        # shift 2 在 set -u 下是「\$2: unbound variable」密码学错误（隔离复刻不带 set -u
        # 时是死循环）；具名响亮报错退出，勿再犯（write/release/hold case 同病面留排产）。
        pcron=""; pquota=""; pbatch=""; pwin=""; pexp=""; pflap=""; pgid=""
        while [ \$# -ge 1 ]; do
          case "\$1" in
            --cron) [ \$# -ge 2 ] || { echo "queue plan: --cron 缺值（flag 须带一个 cron 表达式参数）" >&2; exit 1; }; pcron="\$2"; shift 2 ;;
            --quota) [ \$# -ge 2 ] || { echo "queue plan: --quota 缺值（flag 须带一个 0-100 数值参数）" >&2; exit 1; }; pquota="\$2"; shift 2 ;;
            --batch) [ \$# -ge 2 ] || { echo "queue plan: --batch 缺值（flag 须带一个批次名参数）" >&2; exit 1; }; pbatch="\$2"; shift 2 ;;
            --window) [ \$# -ge 2 ] || { echo "queue plan: --window 缺值（flag 须带一个 from-to 小时对参数，如 22-8）" >&2; exit 1; }; pwin="\$2"; shift 2 ;;
            --expires-hours) [ \$# -ge 2 ] || { echo "queue plan: --expires-hours 缺值（flag 须带一个 1-24 整数参数）" >&2; exit 1; }; pexp="\$2"; shift 2 ;;
            --flap-ms) [ \$# -ge 2 ] || { echo "queue plan: --flap-ms 缺值（flag 须带一个非负毫秒参数）" >&2; exit 1; }; pflap="\$2"; shift 2 ;;
            --gid) [ \$# -ge 2 ] || { echo "queue plan: --gid 缺值（flag 须带一个项目组 id 参数）" >&2; exit 1; }; pgid="\$2"; shift 2 ;;
            *) echo "queue plan: 未知参数: \$1（可用 flag: --cron/--quota/--batch/--window/--expires-hours/--flap-ms/--gid——--cron 与 --quota 互斥）" >&2; exit 1 ;;
          esac
        done
        body="\$(python3 - "\$pcron" "\$pquota" "\$pbatch" "\$pwin" "\$pexp" "\$pflap" "\$pgid" <<'PY'
import json, sys
d={"action":"plan-queue","sub":"plan"}
if sys.argv[1]: d["cron"]=sys.argv[1]
if sys.argv[2]:
    try: d["quota"]=int(float(sys.argv[2]))
    except Exception:
        print("quota 必须是数值: "+sys.argv[2], file=sys.stderr); sys.exit(1)
if sys.argv[3]:
    if len(sys.argv[3]) > ${PLAN_BATCH_MAX}:
        print("batch 名过长（帽 ${PLAN_BATCH_MAX} 字，链键切片域防并链）: "+sys.argv[3][:24]+"…", file=sys.stderr); sys.exit(1)
    if ":" in sys.argv[3]:
        print("batch 名含 ':'（链键 plan-cron:<batch>:<cron> 以 ':' 为分隔符，跨批误报同批异写）——批名禁用冒号: "+sys.argv[3][:24]+"…", file=sys.stderr); sys.exit(1)
    d["batch"]=sys.argv[3]
if sys.argv[4]: d["window"]=sys.argv[4]
if sys.argv[5]:
    try: d["expires_hours"]=int(sys.argv[5])
    except Exception:
        print("expires-hours 必须是整数: "+sys.argv[5], file=sys.stderr); sys.exit(1)
if sys.argv[6]:
    try: d["flap_ms"]=int(sys.argv[6])
    except Exception:
        print("flap-ms 必须是整数: "+sys.argv[6], file=sys.stderr); sys.exit(1)
if sys.argv[7]: d["gid"]=sys.argv[7]
print(json.dumps(d,ensure_ascii=False))
PY
)"
        ;;
      *)
        echo "未知 queue 子命令: \$qcmd（write|list|hold|unhold|release|plan）" >&2; exit 1
        ;;
    esac
    ;;
  *)
    echo "未知子命令: $action" >&2; exit 1
    ;;
esac

post() { curl -sS -X POST "http://127.0.0.1:\${port}/api/org?token=\${token}" -H 'content-type: application/json' --data-binary "\$1"; }

# X1 跨机派单：阻塞回显（轮询 msg_id 终态 ≤25s——injected 0 / rejected|failed 3 / 超时 4）
if [ "\$action" = "dispatch" ] && [ -n "\${remote:-}" ]; then
  resp="\$(post "\$body")"
  mid="\$(printf '%s' "\$resp" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(d.get("data",{}).get("msg_id","") if d.get("ok") else "")
except Exception:
  print("")')"
  if [ -z "\$mid" ]; then echo "\$resp" >&2; exit 1; fi
  state=""
  for _ in \$(seq 1 25); do
    sleep 1
    st="\$(post "{\\\"action\\\":\\\"xmsg-status\\\",\\\"msg_id\\\":\\\"\$mid\\\"}")"
    state="\$(printf '%s' "\$st" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(d.get("data",{}).get("state","") if d.get("ok") else "")
except Exception:
  print("")')"
    case "\$state" in
      injected) echo "xmsg injected：对端值班位已接收（msg_id=\$mid）"; exit 0 ;;
      rejected*|failed*) echo "xmsg \$state（msg_id=\$mid）"; echo "指引：no-duty-target=对端无活跃 PM/值守会话；tenant/revoked/plaintext=安全闸拒——核对目标设备与开关后重试"; exit 3 ;;
    esac
  done
  echo "xmsg 在途（state=\${state:-pending} msg_id=\$mid，25s 窗口未到终态——稍后可再查：org 分诊侧留 msg_id）"; exit 4
fi

# —— DEV-178 池件③：通用尾响应体 ok 字段映射 exit 码（服务端 ok:false 不再伪装成功）——
# stdout 恒原样透传响应体（stdout 消费方零破坏——leader-harvest 判 '"ok":true' 在
# stdout、不看 exit 码）；exit 0=ok:true / 2=ok:false（stderr 追加服务端 error 原文）/
# 3=响应非 JSON（网关错页等）；curl 网络层失败（拒连 7/超时 28）exit 码经 set -e
# 原码直通维持非 0。exec 撤换为捕获执行：curl 参数与 URL 逐字节不变，仅多一步
# 响应体判定（脚本消费方只看 exit 码不再误判成功）。
resp="$(curl -sS --max-time 25 -X POST "http://127.0.0.1:\${port}/api/org?token=\${token}" -H 'content-type: application/json' --data-binary "$body")"
printf '%s' "$resp"
verdict="$(printf '%s' "$resp" | python3 -c 'import json,sys
try:
    d = json.load(sys.stdin)
except Exception:
    print("nonjson"); raise SystemExit(0)
if not isinstance(d, dict):
    print("nonjson"); raise SystemExit(0)
if d.get("ok"):
    print("ok"); raise SystemExit(0)
print("deny")
e = d.get("error")
sys.stderr.write("org: 服务端 ok:false——" + str(e) + "\\n" if e is not None else "org: 服务端 ok:false（无 error 字段）\\n")
')"
case "$verdict" in
  ok) exit 0 ;;
  deny) exit 2 ;;
  *) printf 'org: 响应非 JSON（服务端异常或网关错页）：%s\\n' "$(printf '%s' "$resp" | head -c 200)" >&2; exit 3 ;;
esac
`;

// 物化 ~/.cc-deck/bin/org（内容比对幂等；CCR_ORG_BIN_DIR 显式改落点便于测试，
// CCR_ORG_DIR 覆盖态=测试沙盒，不碰用户家目录）。失败静默——CLI 丢了可重跑补。
// DEV-192（DEV-191 P2-2）：CCR_DATA_DIR 隔离态（isDataDirIsolated 同口径）物化随
// data 目录走（<CCR_DATA_DIR>/bin/org，orgDir() 的 <CCR_DATA_DIR>/org 联动同构）
// ——修前 CCR_DATA_DIR-only 沙盒（常见测试 relay 形态，无 CCR_ORG_DIR/CCR_ORG_BIN_DIR）
// 落点仍解析生产位 ~/.cc-deck/bin/org 且整文件覆写为进程自带模板：12-06 21:09:05
// 生产位被 DEV-176 时代模板覆写回坏形即此机制实锤。取舍＝重定向进沙盒而非跳过：
// CCR_DATA_DIR 是合法多实例形态（F-09），模板运行时经 env 自发现（$CCR_DATA_DIR
// →token/bridge.json），落点搬进沙盒不失联、功能不减。
let orgCliBannerShown = false;
export function ensureOrgCli(): string | null {
  let target: string | null;
  if (process.env.CCR_ORG_BIN_DIR !== undefined) {
    target = process.env.CCR_ORG_BIN_DIR; // 原空串语义保留：空串 → 下方 !target 返回 null
    // hygiene4 件①（DEV-207＝DEV-203 反方 P2）：org 家族原唯一无闸的生产写旋钮——探针
    // K1 实锤该 env 指生产家时无抛直写 bin/org 模板。镜像 orgDir 显式 CCR_ORG_DIR 分支
    //（:124）闸语义：测试语境 × 生产数据在场 × 落点进生产家 → 抛。合法测试钉沙盒路径
    // 不受扰（钉错位置的正是要拦的）；空串=禁用语义非生产家路径，闸静默。抛在 try 外
    //（同缺省分支 :1664 口径）——不落「物化失败返回 null」静默桶。
    if (target) assertTestNotTouchingProd("ensureOrgCli", target);
  } else if (process.env.CCR_ORG_DIR) {
    return null; // 覆盖态=测试沙盒，不碰用户家目录（原口径不动）
  } else if (isDataDirIsolated()) {
    target = join(process.env.CCR_DATA_DIR as string, "bin", "org");
    // hygiene4 件②（同 orgDir 隔离分支镜像，探针 K2b）：CCR_DATA_DIR 指生产家内但≠
    // 缺省值时无抛直写生产 bin——resolveDataDir 同 env 有闸，双镜像补齐（三写口同判）。
    assertTestNotTouchingProd("ensureOrgCli", target);
    if (!orgCliBannerShown) {
      orgCliBannerShown = true;
      console.log(`[org] CCR_DATA_DIR 隔离：org CLI 物化随 data 目录走 → ${target}（显式 CCR_ORG_BIN_DIR 可覆盖）`);
    }
  } else {
    const prod = join(homedir(), ".cc-deck", "bin", "org");
    // hygiene2（DEV-200 件①＝DEV-195 反方 P3-①）：缺省物化=生产 bin——测试语境拒跑，
    // orgDir 缺省分支同款镜像（DL-P1-9 四条件闸：test-* runner × 生产数据在场 × 落
    // 生产家 × 未豁免才抛；生产 relay 入口非 test-* 永不触发，零扰动）。抛在 try 外
    // ——fail-fast 直达调用方，不落「物化失败返回 null」的静默桶（那是 IO 失败语义）。
    assertTestNotTouchingProd("ensureOrgCli", prod);
    target = prod;
  }
  if (!target) return null;
  try {
    let cur = "";
    try {
      cur = readFileSync(target, "utf-8");
    } catch {}
    if (cur === ORG_CLI_TEMPLATE) return target;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, ORG_CLI_TEMPLATE, "utf-8");
    chmodSync(target, 0o755);
    return target;
  } catch (e) {
    console.warn(`[org] 分诊 CLI 物化失败: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

// ---------- X0 件3（第三件）：用户家 ~/.claude/CLAUDE.md org 上下文广播段 ----------
// PRD §4.7 C+#4「SessionStart hook 广播」的持久形态：additionalContext 注入（#279，
// 每会话开始）覆盖 relay 在册会话；本段覆盖「用户项目目录直接开的任意 CLI 会话」的
// 可发现性——那些会话不经过 relay，只有读用户家 CLAUDE.md 一条通道。幂等 MARKER
// 追加（org CLAUDE.md 种子同机制）；CCR_ORG_DIR 覆盖态=测试沙盒不碰用户家
//（ensureOrgCli 同口径）；CCR_DATA_DIR 隔离态同不碰用户家（DEV-197 件①——跳过＋
// once 告警，见函数内注释）。失败静默（尽力而为的广播面，丢了下轮启动补）。
export const USER_CLAUDE_BROADCAST_MARKER = "## cc-deck 团队上下文（org 广播段）";
const USER_CLAUDE_BROADCAST_SECTION = `${USER_CLAUDE_BROADCAST_MARKER}

本机装有 cc-deck（多会话编排）：需要多会话协作/立项级任务时，可在项目目录运行
\`~/.cc-deck/bin/org status\` 查看团队，\`org join <组id>\` 自荐入编（面板放行生效），
\`org log-append "<做了什么>"\` 补录台账。单会话内子任务自理，无需接入。
（本段由 cc-deck 自动维护，可删除；删除后下次 relay 启动不重写——仅启动时补一次。）`;

let userClaudeBroadcastSkipBannerShown = false;
export function ensureUserClaudeBroadcast(): boolean {
  if (process.env.CCR_ORG_DIR || process.env.CCR_ORG_BIN_DIR) return false; // 测试沙盒：不碰用户家
  // DEV-197 件①（DEV-192 回执 P3-新①）：CCR_DATA_DIR 隔离态（isDataDirIsolated 同口径，
  // orgDir/ensureOrgCli 联动族）跳过＋once 告警——修前跳过条件只认 CCR_ORG_DIR/
  // CCR_ORG_BIN_DIR，CCR_DATA_DIR-only 沙盒 relay 在未种子机器（无 marker）上写真用户
  // ~/.claude/CLAUDE.md 广播段。取舍＝跳过而非 ensureOrgCli 的随沙盒走（#288）：广播段
  // 唯一消费通道是真用户家文件（不经 relay 的用户 CLI 会话只读 $HOME/.claude/CLAUDE.md），
  // 写 <CCR_DATA_DIR>/… 无任何读者=死字节，且 marker 双落点会把种子状态分叉；种子归属
  // 机器级生产实例，隔离实例不代机器发言——生产 relay 启动时自补（尽力而为语义本就
  // 「丢了下轮启动补」）。once 告警防热路径刷屏（orgDir 横幅同式）。
  if (isDataDirIsolated()) {
    if (!userClaudeBroadcastSkipBannerShown) {
      userClaudeBroadcastSkipBannerShown = true;
      console.log("[org] CCR_DATA_DIR 隔离：跳过用户家 ~/.claude/CLAUDE.md org 广播段种子（隔离实例不代机器发言；生产 relay 启动时自补）");
    }
    return false;
  }
  try {
    const home = homedir();
    const marker = join(home, ".claude", ".cc-deck-org-broadcast-seeded");
    if (existsSync(marker)) return false; // 已种子过（含用户删段后不再重写——删除即尊重）
    const p = join(home, ".claude", "CLAUDE.md");
    let cur = "";
    try {
      cur = readFileSync(p, "utf-8");
    } catch {}
    if (cur.includes(USER_CLAUDE_BROADCAST_MARKER)) { // 段在但标记丢（手搬过）：补标记即可
      writeFileSync(marker, String(Date.now()), "utf-8");
      return false;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, (cur ? cur.trimEnd() + "\n\n" : "") + USER_CLAUDE_BROADCAST_SECTION + "\n", "utf-8");
    writeFileSync(marker, String(Date.now()), "utf-8");
    return true;
  } catch {
    return false;
  }
}
