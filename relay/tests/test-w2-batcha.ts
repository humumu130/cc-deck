// 借鉴批 A（DEV-72，borrow-wave2 §2/§3.5 选型卡落地）静态锚 + 纯函数直跑锁。
// 覆盖（W2-7 的 relay 行为面在 test-settings.ts W2-7 节真跑，此处锁**跨端接线锚**）：
//   §A W2-3 搜索即创建：空态分支落创建行（query 携带/esc）/容器级委托（rk 空态路径
//      outerHTML 重建，节点级监听活不过一次重渲）/CSS 平色行锚
//   §B W2-4 回合耗时头：回合切分（user 边界收口/末回合终态收口/WORKING 不收）/
//      duration_ms 优先/expanded "turn:" 前缀开合/tabular-nums 从出生
//   §C S-2 平色收尾：.queue-card:hover 与 .mobile-card:hover 零 translateY/零 shadow-hover
//   §D S-3 tabular-nums 尾账：组头/手机泳道头计数
//   §E W2-7 跨端接线：web 上报+双帧消费（SNAPSHOT/SETTINGS_UPDATED）+回声窗；
//      expo themeSet 上报+store 订阅消费；relay 快照单口（ws-server/cloud-client 同源）
// 直跑：cd relay && env -u CCR_ORG_DIR node --import tsx/esm tests/test-w2-batcha.ts
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sessionSrc = readFileSync(join(root, "web-console", "js", "session-domain.js"), "utf-8");
const settingsSrc = readFileSync(join(root, "web-console", "js", "settings-domain.js"), "utf-8");
const css = readFileSync(join(root, "web-console", "css", "tokens.css"), "utf-8") + readFileSync(join(root, "web-console", "css", "base.css"), "utf-8");
const expoThemeCtx = readFileSync(join(root, "expo-app", "src", "theme-context.tsx"), "utf-8");
const expoStore = readFileSync(join(root, "expo-app", "src", "store.ts"), "utf-8");
const expoProtocol = readFileSync(join(root, "expo-app", "src", "protocol.ts"), "utf-8");
const wsServerSrc = readFileSync(join(root, "relay", "src", "ws-server.ts"), "utf-8");
const cloudClientSrc = readFileSync(join(root, "relay", "src", "cloud-client.ts"), "utf-8");
const boardCmdsSrc = readFileSync(join(root, "relay", "src", "commands", "board-commands.ts"), "utf-8");

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
};

console.log("-- §A W2-3 搜索即创建");
{
  ok(sessionSrc.includes("data-search-create") && sessionSrc.includes("新建托管会话"), "A1 空态创建行在册（data-search-create + 文案）");
  ok(sessionSrc.includes('cr.dataset.searchCreate = sessionSearchQuery'), "A2 query 携带（dataset 传参——rk outerHTML 序列化可存活）");
  ok(sessionSrc.includes("esc(sessionSearchQuery)"), "A3 query esc 转义（XSS 面收口）");
  const del = sessionSrc.indexOf('UI.sessionList.addEventListener("click", (e) => { // W2-3');
  ok(del > 0 && sessionSrc.slice(del, del + 900).includes("openCreatePop()") && sessionSrc.slice(del, del + 900).includes("[data-create-field='prompt']"),
    "A4 容器级委托→openCreatePop+prompt 预填（节点级监听活不过 rk 空态重建）");
  ok(css.includes(".search-create-row") && /\.search-create-row:hover[^}]*--q-row-hov/.test(css), "A5 创建行 CSS 平色口径（quiet 染）");
  ok(!/\.search-create-row[^}]*translateY/.test(css) && !/\.search-create-row[^}]*shadow-hover/.test(css), "A6 创建行零位移零影加档");
}

console.log("-- §B W2-4 回合耗时头");
{
  ok(sessionSrc.includes("pushTurnHeader") && sessionSrc.includes('eRole === "user"') && sessionSrc.includes("turnOpen = { n: ++turnCount"),
    "B1 回合切分：用户消息边界开新回合（先收上一回合）");
  ok(sessionSrc.includes('pushTurnHeader("end", true)') && sessionSrc.includes('s.status !== "WORKING"'),
    "B2 末回合终态收口 + WORKING 活回合不收（dock 走秒已表）");
  ok(sessionSrc.includes('typeof s.duration_ms === "number" && s.duration_ms > 0 ? s.duration_ms'),
    "B3 终态末回合优先引擎权威 duration_ms（MERGE_KEYS 已带）");
  ok(sessionSrc.includes('expanded.has("turn:" + closeKey)') && sessionSrc.includes('"turn:" + turnTgl.dataset.turnToggle'),
    "B4 开合记账 expanded Set turn: 前缀（proc: 同机制）");
  ok(sessionSrc.includes('data-turn-toggle') && sessionSrc.includes('class="turn-head"') && sessionSrc.includes("turn-caret"),
    "B5 头部结构（原生 button=键盘可达 + caret 独立 span 可翻）");
  ok(css.includes(".turn-head") && /\.turn-head[^}]*tabular-nums/.test(css) && /\.turn-body[^}]*tabular-nums/.test(css),
    "B6 回合头 tabular-nums 从出生（S-3 口径）");
  ok(sessionSrc.includes("t.tools") && sessionSrc.includes("t.texts"), "B7 展开统计（工具/正文计数）");
}

console.log("-- §C S-2 mobile/team 卡平色收尾");
{
  const qh = /#d-team \.queue-card:hover|\.queue-card:hover \{[^}]*\}/;
  const m = css.match(/\.queue-card:hover \{[^}]*\}/);
  ok(!!m && !m[0].includes("translateY") && !m[0].includes("shadow-hover") && m[0].includes("--hover"),
    `C1 通用 .queue-card:hover 平色（去抬升/影加档，quiet 染）got=${m ? m[0].slice(0, 90) : "MISS"}`);
  const mc = css.match(/\.mobile-card:hover \{[^}]*\}/);
  ok(!!mc && !mc[0].includes("translateY") && !mc[0].includes("shadow-hover") && mc[0].includes("--q-row-hov"),
    `C2 .mobile-card:hover 平色（--q-row-hov 染，notify-card 同语言）got=${mc ? mc[0].slice(0, 90) : "MISS"}`);
  ok(qh.test(css), "C3 选择器存在性双检");
}

console.log("-- §D S-3 tabular-nums 尾账");
{
  const qg = css.match(/\.queue-group \{[^}]*\}/);
  ok(!!qg && qg[0].includes("tabular-nums"), "D1 组头（queue-group）计数 tabular");
  const ml = css.match(/\.mobile-lane-head \{[^}]*\}/);
  ok(!!ml && ml[0].includes("tabular-nums"), "D2 手机泳道头计数 tabular");
}

console.log("-- §E W2-7 主题偏好跨端接线");
{
  ok(settingsSrc.includes("themeSyncReport") && settingsSrc.includes('sendCommand("COMMAND_SETTINGS_UPDATE", { theme: next })'),
    "E1 web 显式切换上报（announce=true 路径——只同步用户显式选择）");
  ok(settingsSrc.includes('f.type === "SNAPSHOT"') && settingsSrc.includes("f.payload.settings.theme") && settingsSrc.includes('f.type === "SETTINGS_UPDATED"') && settingsSrc.includes("f.payload.theme"),
    "E2 web 双帧消费（SNAPSHOT 初载对齐 + SETTINGS_UPDATED 即时跟随）");
  ok(settingsSrc.includes("themeLocalWriteAt < 4000"), "E3 web 回声窗（本地刚写过不回踩）");
  ok(expoStore.includes('themeSet(theme: "dark" | "light")') && expoStore.includes('this.send("COMMAND_SETTINGS_UPDATE", { theme })'),
    "E4 expo 上报口（store.themeSet——empHomeSet 同模型）");
  ok(expoThemeCtx.includes("store.themeSet(next)") && expoThemeCtx.includes("store.subscribe") && expoThemeCtx.includes("empHome?.theme"),
    "E5 expo toggle 上报 + store 订阅消费（SNAPSHOT/SETTINGS_UPDATED 经 emit 收敛）");
  ok(expoThemeCtx.includes("AsyncStorage.getItem") && expoThemeCtx.includes("4000"), "E6 expo 首帧先本地（AsyncStorage）+ 回声窗");
  ok(expoProtocol.includes('theme?: "dark" | "light" | null'), "E7 expo 协议镜像 theme 键");
  ok(expoStore.includes('s.theme === "dark" || s.theme === "light" ? s.theme : null'), "E8 expo parseEmpHome 白名单收窄");
  ok(wsServerSrc.includes("settings: mgr.employeeHomeState()") && cloudClientSrc.includes("settings: this.mgr.employeeHomeState()"),
    "E9 relay 快照双落点同源单口（LAN ws-server + 云桥 cloud-client——#117 教训）");
  ok(boardCmdsSrc.includes("applyThemePreference") && boardCmdsSrc.includes("hasTheme"),
    "E10 命令分发两键独立路由（theme-only 不翻 employee_home）");
  ok(!readFileSync(join(root, "web-console", "css", "tokens.css"), "utf-8").includes("W2-7"),
    "E11 tokens.css 零触碰（W2-2 独占窗口铁律）");
}

console.log(`\nW2-BATCHA: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
