#!/usr/bin/env node
// fake-cli.js —— chaos 套件的「真 agent」腿（2026-12-09，Orca chaos 线首轮）。
//
// 经 CC_DECK_CLAUDE_PATH 被 relay 内 SDK（@anthropic-ai/claude-agent-sdk query()）以
// node 子进程拉起，stdin/stdout 走 stream-json 协议——对 relay 而言与真 Claude CLI
// 同形：spawn→init（session_id 回写链）→assistant→result 回合收口。它是**真子进程**
// （有自己的 pid，会被 relay 记进 state.cli_pid / events.ndjson），所以 kill -9 注入
// 打在它身上＝打在真链上，不是进程内桩。
//
// 行为控制（**每回合**重解析，场景可在两回合之间翻转形态）：
//   优先级：会话 cwd 下 .chaos-fake.json（{mode, turnDelayMs}）＞ 环境变量。
//   mode=normal（缺省）——每条用户消息延迟 turnDelayMs（缺省 300ms）后回 assistant
//     文本 + result(success)，随后待命下一条（回合间存活）。
//   mode=stall ——对用户消息只回一条 assistant 就**永不回 result**（事务中途挂起
//     形态：kill -9 / relay 死 orphan 探测的目标态）。
//   CHAOS_LOG ——生命周期台账（每行带 pid；红绿证证据源：「kill 时刻回合确在进行中」
//     由台账尾行=assistant 无 result 佐证）。
// resume：argv 带 --resume <sid> 时 init 回相同 session_id（relay 换代/续跑链的
// sdkId 对账面）。
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LOG = process.env.CHAOS_LOG;
const log = (s) => { try { if (LOG) appendFileSync(LOG, `${Date.now()} pid=${process.pid} ${s}\n`); } catch {} };
const emit = (obj) => { const line = JSON.stringify(obj); log(`emit ${obj.type}${obj.subtype ? ":" + obj.subtype : ""}`); process.stdout.write(line + "\n"); };

const argv = process.argv.slice(2);
log(`spawn argv=${JSON.stringify(argv)}`);
// resume 两种形态都接：--resume <sid>（空格）与 --resume=<sid>（SDK 实发形态）
const resumeIdx = argv.indexOf("--resume");
let resumedSid = resumeIdx >= 0 ? argv[resumeIdx + 1] : null;
if (!resumedSid) {
  const eq = argv.find((a) => a.startsWith("--resume="));
  if (eq) resumedSid = eq.slice("--resume=".length);
}

// 每回合重读的会话级配置（cwd 下 .chaos-fake.json）——场景在回合间翻转形态用
function config() {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), ".chaos-fake.json"), "utf-8"));
    return {
      mode: raw.mode === "stall" ? "stall" : "normal",
      turnDelayMs: Number.isFinite(raw.turnDelayMs) ? Number(raw.turnDelayMs) : 300,
      keepAlive: raw.keepAlive === true || process.env.CHAOS_FAKE_KEEPALIVE === '1',
    };
  } catch {
    return {
      mode: process.env.CHAOS_FAKE_MODE === "stall" ? "stall" : "normal",
      turnDelayMs: Number(process.env.CHAOS_TURN_DELAY_MS ?? 300) || 300,
      keepAlive: process.env.CHAOS_FAKE_KEEPALIVE === '1',
    };
  }
}

// 会话 id：resume 面回显原 id（换代链对账），新会话自造。
const SID = resumedSid ?? `fake-sess-${process.pid}-${Date.now().toString(36)}`;

emit({
  type: "system", subtype: "init", session_id: SID,
  model: "fake-cli", permissionMode: "default", hooks_applied: false,
  tools: [], mcp_servers: [],
});

let turns = 0;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { log(`stdin-unparseable ${line.slice(0, 120)}`); continue; }
    log(`stdin ${msg.type}${msg.request?.subtype ? ":" + msg.request.subtype : ""} ${String(msg.message?.content?.[0]?.text ?? msg.request?.subtype ?? "").slice(0, 80)}`);
    handle(msg);
  }
});

function textOf(msg) {
  const c = msg?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ");
  return "";
}

function handle(msg) {
  // 控制面：SDK 的 initialize / set_permission_mode / can_use_tool 等——一律成功回应
  // （不悬挂调用方）。request_id 按 SDK 读面（e.response.request_id）嵌在 response 内。
  if (msg.type === "control_request") {
    emit({ type: "control_response", response: { request_id: msg.request_id, subtype: "success" } });
    return;
  }
  if (msg.type !== "user") return;
  turns++;
  const text = textOf(msg);
  const myTurn = turns;
  const cfg = config();
  // assistant 先行（stall 模式也发——「事务中途」的可见形态），result 按模式定
  setTimeout(() => {
    emit({
      type: "assistant", parent_tool_use_id: null, session_id: SID,
      message: {
        id: `fake-msg-${myTurn}`, type: "message", role: "assistant", model: "fake-cli",
        content: [{ type: "text", text: `[fake-cli] turn#${myTurn} 收到：${text.slice(0, 200)}` }],
        stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    if (cfg.mode === "stall") { log(`stall: turn#${myTurn} 不发 result（挂起）`); return; }
    setTimeout(() => {
      emit({
        type: "result", subtype: "success", is_error: false, session_id: SID,
        duration_ms: cfg.turnDelayMs, duration_api_ms: cfg.turnDelayMs, num_turns: myTurn,
        result: `[fake-cli] 完成 turn#${myTurn}`,
        total_cost_usd: 0,
        usage: { input_tokens: 8, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        modelUsageInfo: {}, parent_tool_use_id: null,
      });
    }, cfg.turnDelayMs);
  }, 50);
}

process.stdin.on("end", () => {
  log("stdin end");
  // keepAlive 形态：relay 死后管道关闭不退场——模拟 detached CLI 孤儿（1104 撞车
  // 三部曲形态，PR #392 孪生守卫的被测对象）；缺省随管道死退场（普通 CLI 行为）。
  if (config().keepAlive) { log("keepAlive: 孤儿形态持活"); setInterval(() => {}, 1 << 30); return; }
  process.exit(0);
});
process.on("SIGTERM", () => { log("sigterm"); process.exit(0); });
log("ready");
