// DEV-255（DEV-254 web 侧）收纳来源开关 web-console 面：设置→通用「会话收纳」卡双开关行
// ＋会话列表归档接线（W-RETIRED 同款形态，载荷平行不混染）＋SETTINGS_UPDATED 在线跟随。
// 范式=test-005-leaderhide-web.ts（源文本在场 + blockFrom 提函数 eval 直跑）。
// 契约基线＝e4fd9997（DEV-254 relay 核心实码：SNAPSHOT collect{clients,cli}＋
// client_hidden_session_ids 双出口、/api/plugin-config 键 collectClientSessions/
// collectCliSessions、SETTINGS_UPDATED 广播 settingsState 单口——契约字段以实码为准）。
//
// 覆盖面：
//  A. settings-domain：「会话收纳」卡（两行文案任务书锚）＋缺省显示态零硬编码（占位
//     中性、active/aria-pressed 皆从 collectCfg() 插值）＋读写循环（GET/POST
//     /api/plugin-config 双键）＋点击分支（乐观翻转+失败/旧relay 不支持回滚）＋
//     帧订阅实时跟随（SNAPSHOT.settings / SETTINGS_UPDATED 双键）
//  B. session-domain：S 状态双键＋onSnapshot 锚定（缺席=旧 relay null 零过滤）＋
//     SETTINGS_UPDATED case→onSettingsUpdated→recomputeClientHidden→renderMyList
//     在线跟随；isThirdPartyClientSource/isClientHiddenSession/recomputeClientHidden
//     直跑；renderMyList 排除链＋「已隐藏的客户端会话」归档组（retired 先占）＋
//     observer 放行记账＋点击委托。契约口径：cli 桶=挡新增（无 cli 隐藏集——
//     隐藏集只覆盖第三方、只由 collectClientSessions 派生）
//  C. mobile.js：mobileClientHiddenIds 透传＋renderInbox 三链过滤＋归档组＋点击
//     分支（桌面同批同口径）
//  D. relay 契约对称（e4fd9997 实码锚定——web 侧消费的载荷字段双出口在场）
//
// 直跑：cd relay && env -u CCR_ORG_DIR node --import tsx/esm tests/test-session-src-web.ts
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const settingsDomain = readFileSync(join(root, "web-console", "js", "settings-domain.js"), "utf-8");
const sessionDomain = readFileSync(join(root, "web-console", "js", "session-domain.js"), "utf-8");
const mobileJs = readFileSync(join(root, "web-console", "js", "mobile.js"), "utf-8");
const wsServer = readFileSync(join(root, "relay", "src", "ws-server.ts"), "utf-8");
const cloudClient = readFileSync(join(root, "relay", "src", "cloud-client.ts"), "utf-8");
const typesTs = readFileSync(join(root, "relay", "src", "types.ts"), "utf-8");

let pass = 0, fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.error("  FAIL " + name); }
}
function blockFrom(needle: string, haystack: string): string {
  const i = haystack.indexOf(needle);
  if (i < 0) return "";
  const j = haystack.indexOf("{", i);
  if (j < 0) return "";
  let depth = 0;
  for (let k = j; k < haystack.length; k++) {
    if (haystack[k] === "{") depth++;
    else if (haystack[k] === "}") { depth--; if (depth === 0) return haystack.slice(i, k + 1); }
  }
  return "";

}
// 花括号体提取的反例：无块箭头函数（(s) => expr 单行形态）按语句边界提——
// blockFrom 的括号配对会把后续语句卷进来（首个 { 在别的函数体里）
function lineFrom(needle: string, haystack: string): string {
  const i = haystack.indexOf(needle);
  const j = i >= 0 ? haystack.indexOf(";", i) : -1;
  return i >= 0 && j > i ? haystack.slice(i, j) : "";
}

console.log("== A. settings-domain 会话收纳卡 ==");

console.log("-- A1-6 卡结构＋文案＋缺省显示态零硬编码 --");
{
  const cardStart = settingsDomain.indexOf("<h5>会话收纳</h5>");
  const cardEnd = settingsDomain.indexOf("<h5>会话列表</h5>", cardStart);
  ok(cardStart >= 0 && cardEnd > cardStart, "A1 「会话收纳」卡在场（通用面板，会话列表卡之前）");
  const cardBlock = cardStart >= 0 ? settingsDomain.slice(cardStart, cardEnd) : "";
  ok(cardBlock.includes('data-collect-clients-toggle') && cardBlock.includes('data-collect-cli-toggle'), "A2 双开关行标记（collect-clients/collect-cli toggle）");
  ok(cardBlock.includes("收纳第三方客户端会话") && cardBlock.includes("orca、multica 等客户端开的会话 · 关闭后只收纳本软件与终端 CLI"), "A3 第三方行主/副文案任务书锚（存句保留）");
  ok(cardBlock.includes("开＝恢复收纳") && cardBlock.includes("multica 完整恢复") && cardBlock.includes("orca 类无目录特征会话为扫描口只读降级（无实时态/远程审批/注入）"), "A3b 副文案降级语义三要素（01:14 契约增量#2：开＝恢复收纳／multica 完整恢复／orca 扫描口只读降级）");
  ok(cardBlock.includes("收纳终端 CLI 会话") && cardBlock.includes("自己在终端里开的 claude / codex 等会话"), "A4 CLI 行主/副文案任务书锚");
  ok(cardBlock.includes('toggle-switch${collectCfg().clients === true ? " active" : ""}'), "A5 active 态从 collectCfg() 插值（缺省显示态零硬编码——DEV-254 返修缺省翻 false）");
  ok(cardBlock.includes('aria-pressed="${collectCfg().clients === true}"') && cardBlock.includes('aria-pressed="${collectCfg().cli === true}"'), "A6 aria-pressed 同源插值（中性占位 null→false，拉真值后原位补）");
}

console.log("-- A7-10 读写循环（/api/plugin-config 通用循环）--");
{
  const fnR = blockFrom("async function refreshCollectCfg()", settingsDomain);
  ok(fnR.length > 0, "A7 refreshCollectCfg 在场");
  ok(fnR.includes('typeof j.config.collectClientSessions === "boolean"') && fnR.includes('typeof j.config.collectCliSessions === "boolean"'), "A8 GET 双键读取（typeof boolean 守卫——旧 relay 键缺席不覆盖占位）");
  const fnW = blockFrom("async function writeCollectCfg(params)", settingsDomain);
  ok(fnW.length > 0, "A9 writeCollectCfg 在场");
  ok(fnW.includes('collectClientSessions') && fnW.includes("collectCliSessions"), "A10 POST 回显双键落位");
  ok(fnW.includes("当前 relay 不支持该设置（需新版）"), "A11 旧 relay 白名单忽略未知键 → 回显键缺失按不支持回滚（不装已生效）");
}

console.log("-- A12-15 点击分支＋帧跟随 --");
{
  ok(settingsDomain.includes('const collectTog = event.target.closest("[data-collect-clients-toggle], [data-collect-cli-toggle]");'), "A12 点击分支选择器（双标记合一委托）");
  ok(settingsDomain.includes('await writeCollectCfg({ [ckey]: cnext ? "1" : "0" })'), "A13 乐观翻转后写落定才 toast（DEV-126③）");
  ok(settingsDomain.includes('COLLECT_CFG[ckey === "collectClientSessions" ? "clients" : "cli"] = !cnext;'), "A14 失败回滚开关态");
  ok(settingsDomain.includes('const p = fr.type === "SNAPSHOT" ? (fr.payload && fr.payload.settings) : fr.payload;'), "A15 帧订阅双帧取值（SNAPSHOT.settings / SETTINGS_UPDATED 载荷——settingsState 单口同形）");
  ok(settingsDomain.includes('typeof p.collect_clients !== "boolean" && typeof p.collect_cli !== "boolean"'), "A16 帧守卫（theme-only/旧 relay 帧零动作）");
  ok(settingsDomain.includes("setTimeout(() => { void refreshCollectCfg(); }, 0);"), "A17 初始拉真值补位（静态段中性占位→真值）");
}

console.log("== B. session-domain 列表归档＋在线跟随 ==");

console.log("-- B1-5 状态锚定（旧 relay 兼容）--");
{
  ok(sessionDomain.includes("collect: undefined, // DEV-255"), "B1 S.collect 状态键在场");
  ok(sessionDomain.includes("clientHiddenIds: null, // DEV-255"), "B2 S.clientHiddenIds 状态键在场");
  ok(sessionDomain.includes('Array.isArray(p.client_hidden_session_ids) ? new Set(p.client_hidden_session_ids.filter((x) => typeof x === "string")) : null'), "B3 onSnapshot 隐藏集锚定（缺席=旧 relay null 零过滤——retiredIds 同款口径）");
  ok(sessionDomain.includes('typeof p.collect.clients === "boolean" && typeof p.collect.cli === "boolean"'), "B4 onSnapshot 开关态锚定（collect 双出口同源）");
  const fnOS = blockFrom("function onSettingsUpdated(p) {", sessionDomain);
  ok(fnOS.length > 0, "B5 onSettingsUpdated 在场");
  ok(sessionDomain.includes('case "SETTINGS_UPDATED": onSettingsUpdated(m.payload); break;'), "B6 handleFrame SETTINGS_UPDATED case 接线在场");
  ok(fnOS.includes('typeof p.collect_clients !== "boolean" && typeof p.collect_cli !== "boolean"'), "B7 双键缺席零动作守卫（theme-only/旧 relay 帧不误伤）");
  ok(fnOS.includes("recomputeClientHidden();") && fnOS.includes("renderMyList();"), "B8 开关态更新→现算隐藏集→重渲（在线跟随，不等重连快照对账）");
}

console.log("-- B9-12 谓词直跑（isThirdPartyClientSource / isClientHiddenSession）--");
{
  const fnTP = lineFrom("const isThirdPartyClientSource = (s) =>", sessionDomain);
  ok(fnTP.length > 0, "B9 isThirdPartyClientSource 在场");
  ok(fnTP.includes('s === "orca" || s === "multica"'), "B10 端上镜像只认 orca/multica 显式来源");
  const tp3 = eval(fnTP.replace("const isThirdPartyClientSource = ", "(") + ")") as (s: unknown) => boolean;
  ok(tp3("orca") === true && tp3("multica") === true, "B11 orca/multica → 第三方");
  ok(tp3("cli") === false && tp3(undefined) === false && tp3("Orca") === false && tp3("") === false && tp3("garbage") === false, "B12 cli/缺省/大小写失配/垃圾 → 非第三方（R1 宁漏关不误伤）");
  const fnCH = lineFrom("const isClientHiddenSession = (x) =>", sessionDomain);
  ok(fnCH.length > 0, "B13 isClientHiddenSession 在场");
  const mkCH = (ids: string[] | null) => {
    const S = { clientHiddenIds: ids === null ? null : new Set(ids) };
    return eval(fnCH.replace("const isClientHiddenSession = ", "(") + ")") as (x: { session_id?: string } | null) => boolean;
  };
  ok(mkCH(null)({ session_id: "h1" }) === false, "B14 null（旧 relay）零过滤");
  ok(mkCH(["h1"])({ session_id: "h1" }) === true, "B15 Set 命中 → 隐藏");
  ok(mkCH(["h1"])({ session_id: "x2" }) === false && mkCH(["h1"])(null) === false, "B16 不命中/脏值不隐藏");
}

console.log("-- B17-21 隐藏集现算直跑（recomputeClientHidden）--");
{
  const fnRC = blockFrom("function recomputeClientHidden() {", sessionDomain);
  ok(fnRC.length > 0, "B17 recomputeClientHidden 在场");
  ok(fnRC.includes("S.collect && S.collect.clients === false"), "B18 判活口径（clients=false 才派生隐藏集——开关态即唯一事实源）");
  const fnTP = lineFrom("const isThirdPartyClientSource = (s) =>", sessionDomain);
  const tp3 = eval(fnTP.replace("const isThirdPartyClientSource = ", "(") + ")") as (s: unknown) => boolean;
  const mkRC = (collect: { clients: boolean; cli: boolean } | undefined, list: { session_id: string; external?: boolean; client_source?: string }[], hasSnapshot = true) => {
    const S = { hasSnapshot, collect, sessions: new Map(list.map((x) => [x.session_id, x])), clientHiddenIds: null as Set<string> | null };
    const isThirdPartyClientSource = tp3;
    const recompute = eval("(" + fnRC + ")") as () => void;
    recompute();
    return S.clientHiddenIds;
  };
  const thirdParty = [
    { session_id: "m1", external: true, client_source: "multica" },
    { session_id: "o1", external: true, client_source: "orca" },
  ];
  const others = [
    { session_id: "c1", external: true, client_source: "cli" },
    { session_id: "c2", external: true },
    { session_id: "t1" }, // 托管卡：external 无 → 结构上永不入隐藏集（软件内会话不受两开关影响）
  ];
  const rc1 = mkRC({ clients: false, cli: true }, [...thirdParty, ...others]);
  ok(rc1 !== null && rc1.size === 2 && rc1.has("m1") && rc1.has("o1"), "B19 clients=false → 外部第三方全隐藏（cli/无源/托管不进——镜像 relay 谓词）");
  const rc2 = mkRC({ clients: true, cli: false }, [...thirdParty, ...others]);
  ok(rc2 !== null && rc2.size === 0, "B20 clients=true → 空集（cli 开关不产生 cli 隐藏集——契约面只有第三方隐藏集，cli 桶=挡新增）");
  const rc3 = mkRC(undefined, [...thirdParty, ...others]);
  ok(rc3 !== null && rc3.size === 0, "B21 collect=undefined（开关态不在场）→ 不隐藏");
  const rc4 = mkRC({ clients: false, cli: true }, [...thirdParty], false);
  ok(rc4 === null, "B22 无快照基线不猜（hasSnapshot=false → 保持 null 等快照锚定）");
}

console.log("-- B23-31 renderMyList 排除链＋归档组＋记账＋点击 --");
{
  ok(sessionDomain.includes("const clientHiddenSessions = liveSessions.filter((x) => !isRetiredSession(x) && isClientHiddenSession(x));"), "B23 隐藏卡收集（retired 先占——两语义同卡时归退休组，平行不混染）");
  ok(sessionDomain.includes("const liveNonRetired = liveSessions.filter((x) => !isRetiredSession(x) && !isClientHiddenSession(x));"), "B24 主列表排除隐藏卡（同 retired 口径）");
  ok(sessionDomain.includes('data-client-hidden-toggle aria-expanded="'), "B25 归档组头标记（aria-expanded 展开态——W-RETIRED 同款折叠形态）");
  ok(sessionDomain.includes("已隐藏的客户端会话 · "), "B26 组名口径「已隐藏的客户端会话 · N」");
  ok(sessionDomain.includes("retiredMarkup + clientHiddenMarkup"), "B27 归档组拼装（retired 之后、.list-upper 尾部）");
  ok(sessionDomain.includes("S._clientArchHiddenIds = clientArchHidden.length ? new Set(clientArchHidden) : null;"), "B28 归档组折叠/搜索未命中记账（FB17 同口径）");
  ok(sessionDomain.includes("!(S._clientArchHiddenIds && S._clientArchHiddenIds.size > 0)") && sessionDomain.includes("!(S._clientArchHiddenIds && S._clientArchHiddenIds.has(k))"), "B29 observer 完整性检查放行（miss 判定＋循环判定两处——防「缺卡→重渲→仍缺」死循环）");
  ok(sessionDomain.includes('const ctog = e.target.closest("[data-client-hidden-toggle]");'), "B30 点击委托分支在场（容器级——rk reconcile 子树替换不掉监听）");
  ok(sessionDomain.includes("S._clientHiddenGroupOpen = S._clientHiddenGroupOpen !== true;"), "B31 组头展开翻转（会话内记忆——mobileProjOpen 同款口径）");
  // R2 纪律：sessions 全量不滤（隐藏卡照常在册——归档组渲染吃的就是全量卡）
  const snapSessionsLine = 'S.sessions = new Map(p.sessions.filter((x) => x && typeof x.session_id === "string").map((x) => [x.session_id, x]));';
  const snapIdx = sessionDomain.indexOf(snapSessionsLine);
  ok(snapIdx >= 0 && !sessionDomain.slice(snapIdx, sessionDomain.indexOf(";", snapIdx)).includes("client_hidden"), "B32 onSnapshot sessions 建卡全量不滤（R2——隐藏集止步下发面，sessions 不因隐藏过滤）");
}

console.log("== C. mobile.js 手机壳同口径 ==");

console.log("-- C1-8 透传＋过滤＋归档组＋点击 --");
{
  const fnM = blockFrom("const mobileClientHiddenIds = () => {", mobileJs);
  ok(fnM.length > 0, "C1 mobileClientHiddenIds 透传在场");
  ok(fnM.includes("S.clientHiddenIds instanceof Set"), "C2 透传判定（Set 落地；缺席/null → 空集合零过滤）");
  const mkMobile = (S: unknown) => {
    const b2Api = () => ({ S });
    return eval(fnM.replace("const mobileClientHiddenIds = ", "(") + ")") as () => Set<string>;
  };
  ok(mkMobile({ clientHiddenIds: new Set(["m1"]) })().has("m1"), "C3 透传命中");
  ok(mkMobile({ clientHiddenIds: null })().size === 0, "C4 null（旧 relay）→ 空集合（零过滤不误伤）");
  ok(mkMobile(undefined)().size === 0, "C5 b2Api 缺席不炸、零集合");
  ok(mobileJs.includes("!leaderIds.has(s.session_id) && !retiredIds.has(s.session_id) && !clientHiddenIds.has(s.session_id)"), "C6 renderInbox 主列表三链过滤（leader/retired/clientHidden）");
  ok(mobileJs.includes('data-client-hidden-toggle') && mobileJs.includes("已隐藏的客户端会话"), "C7 归档组头标记＋组名（桌面同批同口径）");
  ok(mobileJs.includes('desired.push(["client-hidden", clientHiddenMarkup])'), "C8 rk keyed 装配（desired 推送——未变组零触碰）");
  ok(mobileJs.includes("retiredMarkup + clientHiddenMarkup"), "C9 fallback innerHTML 拼装（无 rk 时）");
  ok(mobileJs.includes('const cGrp = target.closest("[data-client-hidden-toggle]");') && mobileJs.includes("mobileClientHiddenOpen = !mobileClientHiddenOpen;"), "C10 点击分支（展开账翻转＋重渲）");
}

console.log("== D. relay 契约对称（web 侧消费面所依赖的载荷字段）==");
{
  ok(wsServer.includes("collect: mgr.collectSwitches()"), "D1 ws-server SNAPSHOT.collect 直连快照");
  ok(wsServer.includes("client_hidden_session_ids: mgr.clientHiddenSessionIds()"), "D2 ws-server SNAPSHOT 隐藏集直连快照");
  ok(cloudClient.includes("collect: this.mgr.collectSwitches()") && cloudClient.includes("client_hidden_session_ids: this.mgr.clientHiddenSessionIds()"), "D3 cloud-client 云快照同源同步（#117 教训——云桥手机同享）");
  ok(typesTs.includes("collect_clients?: boolean") && typesTs.includes("collect_cli?: boolean"), "D4 SETTINGS_UPDATED 载荷双键（EmployeeHomeSettingsPayload settingsState 单口）");
  ok(typesTs.includes("client_hidden_session_ids?: string[]"), "D5 SnapshotPayload 隐藏集字段（平行 retired_session_ids，不复用字段名）");
}

console.log(`\nDEV-255 web 断言：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);