// datasrc-F 探针：源切换三态 toast 称谓真链验证（survey P2-8 收官批）。
// probe-connv4e 手法（真 Chrome headless + CDP + file:// index-005 + fetch 拦截 mock + SNAPSHOT 注帧）。
// 覆盖：①聚合行点击 toast=显式动作结果 ②generic 分支同源/切换两态（残留 DOM 兜底真链——
// 注入 legacy choice 夹具行点击，走真 document 级委托）③LAN 发件 pending toast＋副行同串
// ④不动面（local 行 toast/trigger 行名词形）⑤行为冻结（setSourceView 副作用/source-mode 键）。
// 直跑：cd relay && node probes/probe-datasrc-f.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
const require = createRequire(new URL("../node_modules/ws/package.json", import.meta.url));
const WebSocket = require("ws");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9990 + Math.floor(Math.random() * 60);
const PAGE = "file://" + decodeURIComponent(new URL("../../web-console/index-005.html", import.meta.url).pathname);
globalThis.__p = spawn(CHROME, ["--headless=new", "--disable-gpu", `--remote-debugging-port=${PORT}`, "--user-data-dir=/tmp/datasrc-f-" + Date.now(), "--window-size=1440,940", PAGE], { stdio: "ignore" });
const wait = (ms) => new Promise(r => setTimeout(r, ms));
await wait(2200);
for (let i = 0; i < 8; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/list`); break; } catch { await wait(1000); } }
const tab = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(t => t.type === "page");
const ws = new WebSocket(tab.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise(r => ws.once("open", r));
let seq = 0; const pend = new Map(); const errs = [];
ws.on("message", d => { const m = JSON.parse(d); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; } if (m.method === "Runtime.exceptionThrown") errs.push(String(m.params.exceptionDetails?.text).slice(0, 120)); });
const send = (method, params = {}) => new Promise(res => { const id = ++seq; pend.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, returnByValue: true })).result.result.value;
await send("Page.enable"); await send("Runtime.enable");
await send("Network.setBlockedURLs", { urls: ["*localhost:*", "*127.0.0.1:*", "*tauri.localhost*"] }); // 隔离真 relay（单源注帧——connv4a/e 同款）
await ev(`localStorage.setItem("ccd_servers", JSON.stringify([{ id: "srv-a", kind: "cloud", name: "公司中继", wsUrl: "wss://example-a.cc-deck.win/ws", token: "t1", cloud: { paired: true } }]))`);
await ev(`localStorage.setItem("cc-deck-005-token", "tok-probe")`);
await ev(`localStorage.setItem("ccr_acct", JSON.stringify({ token: "atk-test", user: "xdd" }))`);
const now = Date.now();
const snap = { type: "SNAPSHOT", payload: { relay_name: "本机 relay", token_valid: true, homedir: "/Users/u", sessions: [], logs: {}, notifications: [], pending_user_actions: [], org_confirms: [], acceptances: [], projects: [], receipts: [],
  acct_relays: [ // 第二源在场（在线 1）→ 聚合行注入条件成立（批F：cloudLinked || pairedCloud.length || acctOnlineCount）
    { dev: "rl-aabbcc01", name: "公司 Mac", online: true },
  ],
  relay_devices: [] } };
await send("Page.navigate", { url: PAGE }); // reload 在 file:// headless 有半死上下文竞态（BOOT-FAIL 实锤——connv4e 同款）——navigate 全新导航稳定
let booted = false;
for (let i = 0; i < 10; i++) { await wait(800); booted = await ev(`!!document.querySelector("#stage-desktop")`); if (booted) break; }
if (!booted) { console.error("BOOT-FAIL：#stage-desktop 未建"); try { globalThis.__p.kill(); } catch {} process.exit(1); }
await wait(500);
// ---------- mock（fetch 拦截——LAN 两口，connv4e 同款） ----------
await ev(`(() => {
  window.__ccDeck005Token = "tok-probe";
  window.__lanCalls = [];
  window.__mockLan = { mode: "ok", peers: [
    { dev: "rl-aabbccdd", name: "客厅小主机", conn: "none" },
    { dev: "rl-11223344", name: "书房 Mac", conn: "pending" },
  ] };
  window.__origFetch = window.fetch.bind(window);
  window.fetch = (url, opts) => {
    const u = String(url);
    if (u.includes("/api/lan-peers")) {
      const m = window.__mockLan;
      if (m.mode === "404") return Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 404, headers: { "content-type": "application/json" } }));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, mdns: true, peers: JSON.parse(JSON.stringify(m.peers)), self: "rl-self0001" }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (u.includes("/api/lan-connect-send")) {
      let body = {}; try { body = opts && opts.body ? JSON.parse(opts.body) : {}; } catch (_) {}
      window.__lanCalls.push({ dev: body.dev || "", op: body.op || "" });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, status: "pending" }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return window.__origFetch(url, opts);
  };
  return true;
})()`);
await ev(`window.__ccDeck005RouteWs = null; window.__ccDeck005MainWs = { readyState: 1, send: () => {} };`);
await ev(`window.__ccDeck005Frames.emit({ kind: "ws", state: "open" })`);
await ev(`window.__ccDeck005Frames.emit({ kind: "frame", source: "lan", frame: ${JSON.stringify(snap)} })`);
await wait(700);
await ev(`(() => { const b = document.querySelector('.rail-btn[data-domain="settings"]'); if (b) b.click(); return !!b; })()`);
await wait(900);
await ev("window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive()");
await wait(900);
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m); } };
const png = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); (await import("node:fs")).writeFileSync("/tmp/datasrc-f-" + name + ".png", Buffer.from(r.result.data, "base64")); };
const toastTxt = () => ev(`(() => { const t = document.getElementById("toast"); return t ? t.textContent : ""; })()`);

// ---------- 相一：聚合行点击（真 UI 路径：trigger 开菜单 → 聚合行） ----------
const menuState = () => ev(`(() => {
  const sw = document.querySelector('.windowbar .source-switcher');
  const menu = sw && sw.querySelector("[data-source-menu]");
  if (!menu) return JSON.stringify({ none: 1 });
  const agg = menu.querySelector('.source-option[data-source-choice="aggregate"]');
  const loc = menu.querySelector('.source-option[data-source-choice="local"]');
  return JSON.stringify({ none: 0, open: menu.classList.contains("open"),
    agg: agg ? { txt: (agg.querySelector("strong") || {}).textContent || "", active: agg.classList.contains("active") } : null,
    loc: loc ? { txt: (loc.querySelector("strong") || {}).textContent || "" } : null,
    rows: [...menu.querySelectorAll(".source-option[data-source-choice]")].map(o => o.dataset.sourceChoice) });
})()`);
await ev(`document.querySelector('.windowbar [data-source-trigger]').click()`); await wait(400);
let g = JSON.parse(await menuState());
ok(g.none === 0 && g.open === true, `①trigger 开菜单（真 UI 路径）`);
ok(g.agg && g.agg.txt === "聚合", `②聚合行在场+trigger 行名「聚合」词形冻结（:782/:866 不动——PM 口径②）`);
ok(g.loc && g.loc.txt === "本机", `③本机行名「本机」（第二源在场=聚合行注入条件成立：${g.rows.join(",")}）`);
await png("1-menu-open");
await ev(`document.querySelector('.windowbar .source-option[data-source-choice="aggregate"]').click()`); await wait(400);
let t = await toastTxt();
ok(t === "已切换数据源 · 聚合（全部源）", `④聚合行点击 toast 逐字=显式动作结果（「多源聚合」名词短语退役——实得「${t}」）`);
const aggState = await ev(`(() => ({ mode: document.body.dataset.sourceMode || "", ls: localStorage.getItem("cc-deck-005-source-mode") || "", menuClosed: !document.querySelector('.windowbar [data-source-menu]').classList.contains("open") }))()`);
ok(aggState.mode === "aggregate" && aggState.ls === "aggregate" && aggState.menuClosed, `⑤行为冻结：setSourceView("aggregate") 副作用全在（dataset.sourceMode=aggregate·source-mode 键=aggregate·菜单收起）`);
await png("2-aggregate-toast");
// 切回本机（local 行）——不动面 S4 toast 真链保持
await ev(`document.querySelector('.windowbar [data-source-trigger]').click()`); await wait(300);
await ev(`document.querySelector('.windowbar .source-option[data-source-choice="local"]').click()`); await wait(400);
t = await toastTxt();
ok(t === "视角：本机 relay · 连接保持", `⑥local 行 toast 不动面真链保持（S4 登记项——实得「${t}」）`);
const backState = await ev(`document.body.dataset.sourceMode || ""`);
ok(backState === "single", `⑦切回本机=sourceMode 归 single（切换逻辑冻结——非本批波及面回归绿）`);

// ---------- 相二：generic 分支两态（残留 DOM 兜底真链——legacy choice 夹具行过真委托） ----------
// 同一 JS 回合注入+点击：refreshSourceSwitchers 兜底循环会改写无 srcKey 行文案，避免竞态
const legacyClick = (active, label) => ev(`(() => {
  const menu = document.querySelector('.windowbar [data-source-menu]');
  const row = document.createElement("button");
  row.className = "source-option" + (${active ? "true" : "false"} ? " active" : "");
  row.type = "button";
  row.dataset.sourceChoice = "legacy";
  row.innerHTML = '<strong>${label}</strong>';
  menu.appendChild(row);
  row.click();
  return { cur: (menu.closest(".source-switcher").querySelector("[data-current-source]") || {}).textContent || "" };
})()`);
let r1 = await legacyClick(false, "旧源甲"); await wait(250);
t = await toastTxt();
ok(t === "已切换数据源 · 旧源甲", `⑧generic 切换态 toast 逐字（SRC_TOAST.switchTo——残留 DOM 兜底真链）`);
ok(r1.cur === "旧源甲", `⑨generic 分支 DOM 归位冻结（[data-current-source] 跟新=旧源甲）`);
let r2 = await legacyClick(true, "旧源乙"); await wait(250);
t = await toastTxt();
ok(t === "当前源 · 旧源乙（添加新源走下方 ＋ 入口）", `⑩generic 同源态（wasActive）toast 逐字（SRC_TOAST.sameSource 信息性保留——实得「${t}」）`);

// ---------- 相三：LAN 发件 pending（真链过 lanConnectSend→SRC_TOAST.lanSend） ----------
const lanInfo = () => ev(`(() => {
  const live = document.querySelector('[data-settings-live="remote-sources"]');
  if (!live) return JSON.stringify({ none: 1 });
  const btn = live.querySelector("[data-lan-connect]");
  const pend = [...live.querySelectorAll(".lan-peer-row")].find(x => (x.querySelector(".v8-swd") || {}).textContent.includes("已发起"));
  return JSON.stringify({ none: 0, btn: !!btn, btnDev: btn ? btn.getAttribute("data-lan-connect") : "",
    pendSub: pend ? (pend.querySelector(".v8-swd") || {}).textContent : "" });
})()`);
g = JSON.parse(await lanInfo());
ok(g.none === 0 && g.btn && g.btnDev === "rl-aabbccdd", `⑪源列表 LAN 待连行+发起钮（data-lan-connect=rl-aabbccdd）`);
ok(g.pendSub === "已发起 · 等待对方确认", `⑫LAN pending 副行词形（srcLanSubText 消费 SRC_TOAST.lanSend.pending——与发件 toast 同串单源真链）`);
await ev(`document.querySelector('[data-settings-live="remote-sources"] [data-lan-connect]').click()`); await wait(700);
t = await toastTxt();
const calls = await ev(`JSON.stringify(window.__lanCalls)`);
ok(t === "已发起 · 等待对方确认", `⑬LAN 发件 toast 逐字（P2-a 折入——实得「${t}」）`);
ok(calls.includes('"dev":"rl-aabbccdd"') && calls.includes('"op":"request"'), `⑭发起连接 POST lan-connect-send（行为冻结：${calls}）`);
await png("3-lan-send-toast");

// ---------- 相四：console 零异常 ----------
ok(errs.length === 0, `⑮console 零异常（${errs.length} 条${errs.length ? "：" + errs.slice(0, 2).join(" | ") : ""}）`);
console.log(`\ndatasrc-f probe：${pass} ok / ${fail} FAIL`);
try { globalThis.__p.kill(); } catch {}
process.exit(fail ? 1 : 0);
