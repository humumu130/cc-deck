// Cloudflare 形态云桥：Worker 入口只做 upgrade + token 鉴权，
// 连接全部交给唯一的 RouterDO 实例（WebSocket Hibernation API，
// 空闲时 DO 休眠不计费）。路由逻辑与 Node 形态共用
// ../../cloud-bridge/src/router.ts 的 CloudRouter，协议完全一致。
import { DurableObject } from "cloudflare:workers";
import { CloudRouter } from "../../cloud-bridge/src/router.ts";
import { TenantService, type TenantDb, type TenantStore } from "../../cloud-bridge/src/tenant.ts";
import { parseAlertPayload, buildAlertFrame, createAlertLimiter } from "../../cloud-bridge/src/alert.ts";
import { handleAuth, verifyAccountToken } from "./auth.ts"; // W-ACCOUNT 件一：账号层（注册/登录/acct 验证）

interface Env {
  CLOUD_TOKEN: string;
  DL?: KVNamespace;
  PUBLIC_TOKEN?: string; // 可选：开源公共桥场景的公开 token（与 CLOUD_TOKEN 任一匹配即放行，连接统一受 DO 内限流保护）
  ROUTER: DurableObjectNamespace<RouterDO>;
  ASSETS?: Fetcher; // [assets] 静态托管绑定：/app 路径映射网页控制台
  // T1a（PRD §4.4）：桥主密钥（wrangler secret put ADMIN_KEY）。在场=租户层开启
  //（名册/登录流/过滤六触点）；缺省=纯配对模型现状零差异（渐进开关 §5）
  ADMIN_KEY?: string;
}

// DO storage 形态租户名册（PRD §4.5：CF=RouterDO storage 单键整库）——
// 与 Node 形态 FileStore 同一 TenantStore 接口，双形态同构的落点
class DoStore implements TenantStore {
  constructor(private ctx: DurableObjectState) {}
  async load(): Promise<TenantDb | null> {
    const db = (await this.ctx.storage.get<TenantDb>("tenant-db")) ?? null;
    if (db && db.v !== 1) return null;
    return db;
  }
  async save(db: TenantDb): Promise<void> {
    await this.ctx.storage.put("tenant-db", db);
  }
}

// #28 审查补：/view/ results POST 每 IP 限流窗（isolate 内存级，见使用处注释）
const postHits = new Map<string, number[]>();

// #29（B-P0-1 根治）：rl- dev 必须持对应公钥——devId 口径 = 公钥原始字节前 8 字节
// hex（与 relay/src/e2e.ts devId、Node 桥 index.ts rlDevOfRk 一致）。桥侧 rl- 注册
// 此前无鉴权：持 token 者可冒真实 relay 的 dev 注册 + 上报假 rk，发现帧把「真 dev +
// 假公钥」喂给浏览器/expo 写进配对锚 → 后续密封永久指向攻击者公钥（web/expo 侧
// 过滤是纵深，这里是断根）。现行 relay 自 7b7cd3a 起连桥恒带 rk 且 dev 即派生值，
// 收紧零影响。wb-/ph-/wt- 无所有权证明，顶替 DoS 面为协议固有，不在本刀范围
function rlDevOfRk(rk: string): string | null {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(rk)) return null; // nacl 32 字节公钥恒 43 字符 + '='
  const bin = atob(rk);
  if (bin.length !== 32) return null;
  let hex = "";
  for (let i = 0; i < 8; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
  return "rl-" + hex;
}

// #29 残留备案转正（托管版零安全头，2026-10-01）：Worker 出口统一补安全响应头，
// 覆盖 assets 转发页（run_worker_first 含 /——_headers 文件在 binding 转发下语义
// 不可靠，出口处补是唯一全覆盖点）与 KV 直出的 /view/ 页。四头皆不破坏自家页面
//（预览 iframe 均为 blob: 同源）；严格 CSP 故意不上——托管静态页=web-console 本体，
// 单文件应用带内联脚本，没有 Tauri set_csp 那样的自动哈希注入，script-src 'self'
// 会当场砸掉云版控制台。HSTS 不带 includeSubDomains：cc-*.humumu.online 的姊妹
// 子域不归本 Worker 管辖，不替它们做承诺
const SEC_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "SAMEORIGIN",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000",
};
function withSecHeaders(res: Response): Response {
  // WS upgrade（101/webSocket）原样放行：Response 构造器拒 101，且安全头对已建立
  // 的双向通道无意义；上游已带同名的响应不覆盖
  if (res.webSocket || res.status === 101) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SEC_HEADERS)) if (!headers.has(k)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}


// ---------- #CORSBRIDGE 云桥浏览器通道 CORS（1028 Nova 联不通根修） ----------
// 手机 App 无同源策略；网页/Nova（webview）fetch 云桥必过 CORS——原响应无
// ACAO 头=浏览器把 401/400/200 全报「网络错误」（用户 ×49 实锤），轮询降级
// 通道（为公司代理掐 WS 设计）在浏览器域整体失效。桥帧为 nacl.box 密文+token
// 鉴权，开放 CORS 不减安全面（预检放行 content-type 即可）。
const CLOUD_PATHS = new Set(["/cloud", "/cloud-poll", "/wan"]);
function cloudCorsHeaders(req: Request): Record<string, string> {
  return {
    "access-control-allow-origin": req.headers.get("origin") ?? "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
  };
}
function cloudCorsWrap(req: Request, res: Response): Response {
  // 通道例外（1028 深夜抢修）：①Upgrade 请求（ws 101）与②非 200-599 状态一律透传
  // ——Response 构造器不接受 101，且 101 响应的 .webSocket 属性重建即丢：包壳=新
  // ws 连接全炸（旧连接部署前建立故桥上仍见在线，新连全进不来=双端远程断链实锤）。
  if (req.headers.get("upgrade")) return res;
  if (res.status < 200 || res.status > 599) return res;
  try { const u = new URL(req.url); if (!CLOUD_PATHS.has(u.pathname)) return res; } catch { return res; }
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(cloudCorsHeaders(req))) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === "OPTIONS") {
      try { const u = new URL(req.url); if (CLOUD_PATHS.has(u.pathname)) return new Response(null, { status: 204, headers: cloudCorsHeaders(req) }); } catch {}
    }
    return cloudCorsWrap(req, withSecHeaders(await routeFetch(req, env)));
  },
};



async function routeFetch(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
    // #24 域名分层：cc-deck.humumu.online = 新主域（/=项目主页、/app=网页控制台、/dl=下载）；
    // cc.humumu.online = 旧域（文档路径 301 平移；/cloud /cloud-poll /wan /health 的 ws/API 通道双域常驻，
    // ws upgrade 不跟随 301——relay 与手机正在用的桥连接绝不能断，烘焙地址收口留给后续版本）
    const NEW_HOST = "cc-deck.humumu.online";
    // 双域统一：根路径 = 项目主页（#24a 起 /dl/ 保留为别名）；/app = 网页控制台。
    // 旧域根不再 301 到控制台——根是门面，控制台是工具（配对链接已改 /app#…）
    if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/index") {
      if (!env.ASSETS) return new Response("assets unavailable", { status: 503 });
      return env.ASSETS.fetch(new Request("https://assets.local/site/index.html"));
    }
    if (url.pathname === "/app" || url.pathname.startsWith("/app/")) {
      if (!env.ASSETS) return new Response("assets unavailable", { status: 503 });
      // 2026-10-14 用户定版：/app 主路径升级=新壳 index-005（v8 视觉还原已部署）；
      // 旧稳定壳退 /app-old（=assets 根 index.html，直链仍可用）
      if (url.pathname === "/app") {
        return env.ASSETS.fetch(new Request("https://assets.local/index-005.html", req));
      }
      const inner = url.pathname.slice(5).replace(/^\/+/, "") || "index-005";
      return env.ASSETS.fetch(new Request("https://assets.local/" + inner + url.search, req));
    }
    // 005 新壳对照入口（新旧壳共存，2026-10-07 用户拍板）：/app 主路径 = 旧版稳定壳
    //（assets 根 index.html），/app2 = web-console/index-005.html；子路径透传同 /app 口径。
    // 默认走无扩展 /index-005——带 .html 会被 assets 默认 html_handling（pretty URL）
    // 307 规范化到 /index-005 多跳一跳透传客户端（线上 /app2 首跳 307 实测，2026-10-07）
    if (url.pathname === "/app2" || url.pathname.startsWith("/app2/")) {
      if (!env.ASSETS) return new Response("assets unavailable", { status: 503 });
      const inner = url.pathname.slice(5).replace(/^\/+/, "") || "index-005";
      return env.ASSETS.fetch(new Request("https://assets.local/" + inner + url.search, req));
    }
    // #36 URL 正名：/download/ 为规范路径，/dl/ 保留为永久别名（已烘进 0.3.33 各端的旧链接零破坏）
    if (url.pathname.startsWith("/download/")) url.pathname = "/dl/" + url.pathname.slice(10);

    // W-ACCOUNT 件一：账号注册/登录口（POST JSON，per-IP 限流在 auth.ts 内——PBKDF2 前置）
    if ((url.pathname === "/auth/register" || url.pathname === "/auth/login") && req.method === "OPTIONS") {
      // W-ACCOUNT 审查修（security P1-1③）：账密公共 API 预检放行——Tauri 壳（tauri.localhost）
      // /新主域/任意控制台源的登录 POST 带自定义头时预检必经；无凭证概念（body 自含），ACAO:* 无损
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
      } });
    }
    if ((url.pathname === "/auth/register" || url.pathname === "/auth/login") && req.method === "POST") {
      {
        // W-ACCOUNT 审查修：跨源控制台（Tauri 壳/新主域）可读响应——ACAO:*（公共账密 API 无凭证面）
        const r = await handleAuth(req, env as { DL?: KVNamespace });
        const h = new Headers(r.headers); h.set("access-control-allow-origin", "*");
        return new Response(r.body, { status: r.status, headers: h });
      }
    }

    if (url.pathname === "/health") {
      // 转发进 DO 拿设备列表（与 Node 形态 /health 对齐；会唤醒 DO，无连接时即刻再休眠）
      const stub = env.ROUTER.get(env.ROUTER.idFromName("main"));
      return stub.fetch(new Request("https://router/health"));
    }
    // P0-3/T1（DEV-43）桥直推告警：POST /alert——relay/壳全死时的独立触达腿
    //（哨兵/wakeup 外发 → 桥 → 手机明文帧）。Bearer 桥 token（CLOUD_TOKEN 或
    // PUBLIC_TOKEN——本机哨兵缺省持公开 token）；定向投递/限流/校验在 DO 内
    //（与 Node 形态共享 cloud-bridge/src/alert.ts 单源语义）
    if (url.pathname === "/alert") {
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
      const auth = req.headers.get("authorization") ?? "";
      const tok = auth.replace(/^Bearer\s+/i, "") || (url.searchParams.get("token") ?? "");
      // #28 审查补同款前置：!env.CLOUD_TOKEN 时模板串会拼出假口令放行
      if (!env.CLOUD_TOKEN || (tok !== env.CLOUD_TOKEN && !(env.PUBLIC_TOKEN && tok === env.PUBLIC_TOKEN))) {
        return new Response("unauthorized", { status: 401 });
      }
      const cl = Number(req.headers.get("content-length") ?? "0");
      if (cl > 8192) return new Response("too large", { status: 413 });
      const stub = env.ROUTER.get(env.ROUTER.idFromName("main"));
      return stub.fetch(new Request("https://router/alert", {
        method: "POST",
        headers: { "content-type": "application/json", "x-alert-ip": req.headers.get("CF-Connecting-IP") ?? "?" },
        body: await req.text(),
      }));
    }
    // 安装包分发（/dl/<file>）：文件放 KV（ECS 镜像对 CF 境外出口 403），
    // 全程不出 Cloudflare——公司只需能开本域即可下载。文件名白名单防滥用
    if (url.pathname.startsWith("/view/")) {
      // 文档/设计稿在线预览（KV 直出 text/html 内联打开；/dl/ 是 attachment 下载，
      // HTML 设计稿要看不能下——2026-09-16 relay/连接区重设计提案走此通道）
      // #28 安全收窄（2026-10-01）：此前 GET 键名白名单 ^[\w.-]+$ 等于把整个 DL KV
      //（安装包/签名/dmg/验收单结果）全部暴露成 /view/ 可读——键名可猜即事实公开
      // #29-fix（2026-10-02 方案 b，用户拍板「堵写不堵读」）：GET 读面从 #29 B 面
      // 的「acceptance 系 + 硬名单」放宽为 HTML/JSON 文档类通用——#29 收得太死，
      // 误伤合法文档页（xhs-ccdeck-v6.html 审稿页 404 实锤）。写面不松：POST 提交
      // 仍锁 acceptance 系 + 每 IP 限流 + per-sheet 密钥；acceptance-*.results.json
      // 匿名读仍 401（下方 Bearer 分支先行接管，通用读不经过它）；.key 键（#28 提交
      // 密钥）不在 .html/.json 扩展名集合内，HTTP 层照旧永不可读。
      const doc = url.pathname.slice(6);
      if (!/^[\w.-]+$/.test(doc) || !env.DL) return new Response("bad name", { status: 400 });
      const ACC_RESULTS_RE = /^acceptance-[0-9a-f]{32}\.results\.json$/;
      const PREVIEW_KEYS = new Set(["acc-132.html"]); // 存量设计稿预览（2026-09-16 重设计提案）
      // #175+#28 验收单云通道提交端点：公司网浏览器打不开家庭 LAN，云版表单页
      //（/view/acceptance-<id>.html，出单工具上传）把勾选结果 POST 到同名 .results.json
      // 键（read-merge-write append 上限 50 条，家庭 relay 每 60s 拉回）。
      // #28 起加 per-sheet 密钥：出单工具另传 acceptance-<id>.key，填表链接以
      // fragment（…html#<key>）分发——fragment 不进服务器日志/Referer/CF 缓存键，
      // 页面 JS 提交时带上，此处对照 KV。缺失/不符 403：断「拿到 id → 伪造全 ✓ →
      // relay 拉回假关单」链。老单（无 .key 键，存量 12 张均已 submitted）一律 403，
      // 不留豁免口。
      if (req.method === "POST") {
        if (!ACC_RESULTS_RE.test(doc)) return new Response("bad name", { status: 400 });
        // #28 审查补：每 IP 提交限流（10 次/60s，内存级——Worker isolate 生命周期内
        // 有效，跨 isolate 不共享但配合边缘分发足够）。持 key 者灌 50+ 条会挤掉未及
        // 拉回的合法提交（rolling 帽）+ 烧穿账号 KV 写配额殃及其他验收单
        const ip = req.headers.get("CF-Connecting-IP") ?? "?";
        const now = Date.now();
        const arr = (postHits.get(ip) ?? []).filter((t) => now - t < 60_000);
        if (arr.length >= 10) return new Response("rate limited", { status: 429 });
        arr.push(now);
        postHits.set(ip, arr);
        if (postHits.size > 1000) for (const [k, v] of postHits) if (v.every((t) => now - t >= 60_000)) postHits.delete(k);
        const body = await req.text();
        if (body.length > 65536) return new Response("too large", { status: 413 });
        let rows: unknown;
        let key: unknown;
        try {
          const parsed = JSON.parse(body) as { rows?: unknown; key?: unknown };
          rows = parsed.rows;
          key = parsed.key;
        } catch {
          return new Response("bad json", { status: 400 });
        }
        if (!Array.isArray(rows) || rows.length === 0 || rows.length > 500) return new Response("bad rows", { status: 400 });
        const sheetId = doc.slice("acceptance-".length, doc.indexOf(".results.json"));
        const expectKey = await env.DL.get(`acceptance-${sheetId}.key`);
        if (!expectKey || typeof key !== "string" || key.length !== 32 || key !== expectKey) {
          // #28 审查补：文案对老单（从未有 #key 链接）不能误导——指引回家庭网
          return new Response('{"ok":false,"error":"密钥缺失或不符：请核对链接是否完整（含 # 后缀）；旧单请改用家庭网链接填写"}', {
            status: 403,
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          });
        }
        // #28 审查补：键值若被误写成非法 JSON，type:"json" 会 reject 冒泡成 500 且
        // 永久卡死该单（每次 POST 都炸、须手工清 KV）——兜住当空数组重建即自愈
        let cur: unknown = null;
        try {
          cur = await env.DL.get(doc, { type: "json" });
        } catch { /* 坏值当 null 重建 */ }
        const hist = Array.isArray(cur) ? (cur as { at: number; ua: string; k?: string; rows: unknown }[]) : [];
        // #28 审查补：条目带唯一 k（nonce）——relay 侧按 k 去重（内容签名会把
        // 「改回原判」的合法重复内容静默吞掉，A→B→A′ 中 A′ 永久丢失）
        hist.push({ at: Date.now(), ua: (req.headers.get("user-agent") ?? "").slice(0, 100), k: crypto.randomUUID(), rows });
        await env.DL.put(doc, JSON.stringify(hist.slice(-50)));
        return new Response('{"ok":true}', {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      // GET results.json = relay 回流专用读面（提交数组含全部勾选+备注，不该让任何
      // 拿到 id 的互联网读走）：与 /cloud 桥同源的 token 做 Bearer。部署顺序注意：
      // relay 带 header 的新版先发（旧 Worker 忽略未知 header），Worker 验证后发——
      // 反序会让存量 relay 回流 401 断流（KV 数组仍在，relay 升级后幂等补齐）
      if (ACC_RESULTS_RE.test(doc)) {
        const auth = req.headers.get("authorization") ?? "";
        // #28 审查补：!env.CLOUD_TOKEN 前置——secret 漏绑/环境名拼错时模板串会拼出
        // 字面量 "Bearer undefined"，攻击者发同名 header 即通过（string !== undefined
        // 恒真的对照组写法在 218 行安全，唯独这里的拼接有此陷阱）
        if (!env.CLOUD_TOKEN || auth !== `Bearer ${env.CLOUD_TOKEN}`) return new Response("unauthorized", { status: 401 });
        const val = await env.DL.get(doc);
        if (val === null) return new Response("[]", { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
        return new Response(val, { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      // 无后缀规范化前置（保留 2026-09-24「手抄丢了 .html 也能打开」行为，且对 json
      // 同样不误补）：非 .html/.json 结尾的键名先补 .html 再查——副作用即安全增益：
      // .key（#28 提交密钥）等任何其他后缀/无后缀键经补后缀后永远寻址不到原键值。
      // 门=扩展名白名单（文档类），门内不问键名前缀
      let page = doc;
      if (!/\.(html|json)$/i.test(page) && !PREVIEW_KEYS.has(page)) page += ".html";
      if (!/\.(html|json)$/i.test(page) && !PREVIEW_KEYS.has(page)) return new Response("not found", { status: 404 });
      const html = await env.DL.get(page, { type: "text" });
      if (!html) return new Response("not found", { status: 404 });
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url.pathname.startsWith("/dl/")) {
      let name = url.pathname.slice(4);
      // /dl/<file> KV 直出（≤25MiB）：Range/206 断点续传（2026-09-17）——手机更新器的
      // .part + Range 续传拿到 200 会弃包全量重下，公司长传输被防火墙掐断后永远差
      // 最后一口气（用户实测"下到 99% 就重下"死循环）。KV 值全量读进内存可承受
      const dlOut = (obj: ArrayBuffer, filename: string): Response => {
        // 非 ASCII 文件名（中文，#219）：Headers 值必须是 ByteString，中文直接进
        // filename 会 throw 500——RFC 5987 filename* 主用 + percent-encoded filename
        // 兜底老浏览器；ASCII 名 encodeURIComponent 为恒等，行为不变
        const fnAscii = encodeURIComponent(filename);
        const base: Record<string, string> = {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${fnAscii}"; filename*=UTF-8''${fnAscii}`,
          "cache-control": "no-store",
          "accept-ranges": "bytes",
          "content-length": String(obj.byteLength),
        };
        const range = req.headers.get("range");
        const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range.trim()) : null;
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), obj.byteLength - 1) : obj.byteLength - 1;
          if (start >= obj.byteLength || start > end) {
            return new Response(null, { status: 416, headers: { "content-range": `bytes */${obj.byteLength}` } });
          }
          return new Response(obj.slice(start, end + 1), {
            status: 206,
            headers: { ...base, "content-range": `bytes ${start}-${end}/${obj.byteLength}`, "content-length": String(end - start + 1) },
          });
        }
        return new Response(obj, { status: 200, headers: base });
      };
      // /dl/ 无文件名：开源项目落地页（2026-09-09 设计稿 v2 全量内联移植：吸顶导航+侧栏圆点 / 终端×手机
      // 主视觉 / bento 特性 / 三步接入 / 下载卡 / CTA / 页脚）。CSS/JS/favicon 全内联零外部请求；
      // 版本三处（hero 徽章 / lead / 桌面卡副标）由 scripts/version.mjs 单一事实源同步——改版本只改
      // VERSION 后跑 node scripts/version.mjs --write，勿在此手改版本号
      if (name === "") {
        // 项目主页：静态资产 web-console/site/（放文件即部署；版本/事实校正直接改 html，version.mjs 第五落点自动同步）
        if (!env.ASSETS) return new Response("assets unavailable", { status: 503 });
        return env.ASSETS.fetch(new Request("https://assets.local/site/index.html"));
      }
      // #219（2026-10-02，dev 8f1b789）：pathname 是百分号编码原样（中文名 %E4%B8%AD…），
      // 解码后再用——此前 /^\w.-+$/ 不认 %，中文名一律 400。KV 键是扁平字符串、无文件
      // 系统路径语义，校验只需拦控制字符/路径分隔符/空名：Unicode 字母数字（\p{L}\p{N}）
      // 放行；解码后的 name 同时用于下文 KV get 与下载文件名（与上传侧键对齐）
      try {
        name = decodeURIComponent(name);
      } catch {
        return new Response("bad name", { status: 400 });
      }
      if (!/^[\p{L}\p{N}_.-]+$/u.test(name) || !env.DL) return new Response("bad name", { status: 400 });
      // #28 审查补（P0，两审查交叉实锤）：/dl/ 此前对任何过键名校验的键通用直出，
      // 把 /view/ 专门保护的两类键整个旁路——GET /dl/acceptance-<id>.key 明文回
      // per-sheet 密钥（伪造提交通行证）、/dl/…results.json 绕过 Bearer 读全部勾选。
      // 本分支只服务安装包/公开产物：验收单键（acceptance- 前缀）与密钥/结果后缀
      // 一律 404（与不存在键同形，不做存在性侧信道）。KV 实测键画像：安装包
      //（cc-deck-*/snap-*）+ acc-132.html 预览，无 acceptance- 开头的安装包
      if (/^acceptance-/.test(name) || name.endsWith(".key") || name.endsWith(".results.json")) {
        return new Response("not found", { status: 404 });
      }
      // #29（B-P3 允许清单）：通用直出只服务安装包/公开产物形态（cc-deck-* 各端
      // 安装包、tauri-* updater 清单与签名、snap-* 快照指针）——将来误传的任意私货
      //（内网信息/临时文件）不自动变成公网可下。白名单外 404（与不存在键同形，
      // 不做存在性侧信道）；acc-132.html 预览走 /view/ 白名单，不在此列。
      // #29-fix（2026-10-02 事故复盘）：允许清单漏了 App OTA 的两份更新清单
      // latest.json / latest-test.json（updates.ts 的 CF 通道 URL）——23:31 部署
      // 后 CF 前置通道检查更新全 404，公司网用户（ECS 裸 IP 被墙）检查更新失明，
      // 复活 #89。两键是纯公开产物（版本号+下载直链），补入允许清单。
      // #220 放行（dev 8f1b789）：固定名 cc-deck.apk（点号）不匹配前缀 cc-deck-
      //（横线）曾被守卫误杀 404、专属 KV 直出成死代码——豁免之，走下文直出/302 分支
      if (
        name !== "cc-deck.apk" &&
        !/^(cc-deck-|tauri-|snap-)/.test(name) &&
        !/^latest(-test)?\.json$/.test(name)
      ) {
        return new Response("not found", { status: 404 });
      }
      // #15 时代的 cc-deck.apk 302 ECS 已废（2026-09-17）：R8 后 APK 16MB < KV 25MiB，
      // 改 KV 直出优先（公司网络屏蔽 ECS 裸 IP，302 对公司死路=更新 99% 循环根因）；
      // KV 未上传时 302 ECS 兜底（家庭 Wi-Fi 可达）
      if (name === "cc-deck.apk") {
        const { value: apk, metadata } = await env.DL.getWithMetadata("cc-deck.apk", { type: "arrayBuffer" });
        if (apk) {
          const fn = (metadata as { filename?: string } | null)?.filename ?? name;
          return dlOut(apk, fn);
        }
        return new Response(null, {
          status: 302,
          headers: { location: "http://8.133.211.170:8888/cc-deck.apk", "cache-control": "no-store" },
        });
      }
      // 测试包直发（2026-09-14）：cc-deck-0.5.1-test.apk（38MB > KV 25MiB 上限）302 ECS
      if (name === "cc-deck-0.5.1-test.apk") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://8.133.211.170:8888/cc-deck-0.5.1-test.apk", "cache-control": "no-store" },
        });
      }
      // 快照版最新（2026-09-15）：主页快照版按钮指向，302 ECS。2026-09-16 起指向
      // 版本化文件名（KV 指针 snap-latest-version 提供，如 cc-deck-0.5.1-snap.7.apk）——
      // 用户反馈"每次都叫 latest 没法区分"；指针缺失回落旧稳定名
      if (name === "cc-deck-snap-latest.apk") {
        let ver = "";
        try {
          ver = (await env.DL.get("snap-latest-version")) ?? "";
        } catch {}
        const target = /^[\w.-]+$/.test(ver)
          ? `http://8.133.211.170:8888/cc-deck-${ver}.apk`
          : "http://8.133.211.170:8888/cc-deck-snap-latest.apk";
        return new Response(null, { status: 302, headers: { location: target, "cache-control": "no-store" } });
      }
      // 快照版 exe（2026-09-16）：KV 直出（2.5MB < 25MiB 上限）——公司网络屏蔽 ECS 裸 IP，
      // 302 对公司死路（同 #67：KV 是唯一全通路径）；KV 未上传时 302 ECS 兜底。
      // 下载文件名取 KV metadata.filename（版本化，如 "CC Deck_0.5.1-snap.7_x64-setup.exe"），
      // 稳定 URL 换新版后用户落盘的文件不再都叫 snap-latest
      if (name === "cc-deck-snap-latest-setup.exe") {
        const { value: exe, metadata } = await env.DL.getWithMetadata(name, { type: "arrayBuffer" });
        if (exe) {
          const fn = (metadata as { filename?: string } | null)?.filename ?? name;
          return dlOut(exe, fn);
        }
        return new Response(null, {
          status: 302,
          headers: { location: "http://8.133.211.170:8888/cc-deck-snap-latest-setup.exe", "cache-control": "no-store" },
        });
      }
      // #67 测试包 cc-deck-test.exe：走 KV 通用直出（exe 5MB < 25MiB 上限；
      // ECS 回源被阿里云对 CF 境外出口 403 挡死，302 后公司又屏蔽裸 IP——KV 是唯一全通路径）
      const obj = await env.DL.get(name, { type: "arrayBuffer" });
      if (!obj) return new Response("not found", { status: 404 });
      // no-store：/dl/<file> 是稳定地址，KV 换新版后二次下载必须拿到新文件，
      // 绝不能让浏览器用缓存的旧安装包（索引页 HTML 才保留 max-age=300）
      return dlOut(obj, name);
    }
    if (url.pathname !== "/cloud" && url.pathname !== "/cloud-poll" && url.pathname !== "/wan") {
      return new Response("not found", { status: 404 });
    }
    const tok = url.searchParams.get("token") ?? "";
    if (tok !== env.CLOUD_TOKEN && !(env.PUBLIC_TOKEN && tok === env.PUBLIC_TOKEN)) {
      return new Response("unauthorized", { status: 401 });
    }
    const dev = url.searchParams.get("dev") ?? "";
    if (dev.length < 1 || dev.length > 64) {
      return new Response("bad dev", { status: 400 });
    }
    // #29（B-P0-1 根治，与 Node 桥同刀）：rl- dev 必须持对应公钥（dev=rl-<公钥前
    // 8 字节 hex>），冒名注册真实 relay dev + 假 rk 一律拒——否则发现帧把假公钥喂给
    // 浏览器/expo 写进配对锚。放外层 fetch（不唤醒 DO 即拒）
    if (dev.startsWith("rl-")) {
      const rk = url.searchParams.get("rk") ?? "";
      if (rlDevOfRk(rk) !== dev) return new Response("bad rk", { status: 401 });
    }
    // 单 DO 实例承载全部连接，路由表才互相可见。
    // 必须转发原始 Request——用 req.url 字符串会丢 Upgrade 头，握手即 500
    const stub = env.ROUTER.get(env.ROUTER.idFromName("main"));
    return stub.fetch(req);
}

export class RouterDO extends DurableObject {
  // 公共桥防滥用限流（家用规模远够不着阈值，只有真滥用才触发）：
  //   总连接（WS+轮询）≤ 600、dev 数 ≤ 400、每 dev 上行帧率 30/s（突发 60）
  private static MAX_CONNS = 600;
  private static MAX_DEVS = 400;
  private static RATE_PER_SEC = 30;
  private static RATE_BURST = 60;
  private buckets = new Map<string, { tokens: number; last: number }>();
  // P0-3/T1（DEV-43）：/alert 独立限流桶（突发 5、10s 回 1——真事故 handful 条够）
  private alertLimiter = createAlertLimiter(5, 10_000);

  // connId 用随机 id（tag[1]），dev 存 tag[0]：
  // 同 dev 重连时新旧 connId 不同，CloudRouter 的顶替守卫才不会误判
  // HTTP 长轮询会话（connId = "poll:"+sid）没有 WebSocket，下行帧入队等 GET 来取
  private polls = new Map<string, { dev: string; queue: string[]; resolver: (() => void) | null; lastSeen: number; closed: boolean }>();
  // T1a 租户服务（ADMIN_KEY 在场才装配）：constructor 里建（router 字段就绪后）
  declare env: Env; // W-ACCOUNT：原 ctor 参数属性 private env 与基类 public env 冲突（TS2415）——改显式字段
  private tenantSvc: TenantService | null = null;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.env = env;
    if (this.env.ADMIN_KEY) {
      this.tenantSvc = new TenantService({
        store: new DoStore(ctx),
        adminKey: this.env.ADMIN_KEY,
        send: (connId, frame) => this.deliver(connId, frame),
        onKick: (dev) => {
          const conn = this.router.connOfDev(dev);
          if (conn) {
            this.router.unregister(conn);
            this.closeConn(conn, 4003, "revoked");
            console.log(`[cloud-bridge] kick dev=${dev} live line closed`);
          }
        },
      });
      this.router.setTenant(this.tenantSvc);
    }
  }
  private router = new CloudRouter({
    hooks: {
      send: (connId, frame) => {
        if (connId.startsWith("poll:")) {
          const s = this.polls.get(connId.slice(5));
          if (s && !s.closed) {
            if (s.queue.length >= 500) s.queue.shift(); // 丢最旧：旧日志可靠 last_seq 补发，pong/ACK 等新帧不能丢
            s.queue.push(frame);
            s.resolver?.();
            s.resolver = null;
          }
          return;
        }
        for (const ws of this.ctx.getWebSockets(connId)) {
          try {
            // #373 下行解信封：目标为 /wan 手表时 {to,from,data:{t:"wan",frame}} → 明文 frame。
            // #29（B-P2）：仅对 /wan 注册连接（附件带 wanTo）解封——此前对任意目标
            // 盲目解封，持 token 者可把伪装信封 {t:"wan",frame:"<任意帧>"} 解开后直投
            // 任意在线设备（内层帧的 from 语义完全丢失，接收方视作桥/relay 下发）。
            // 常规帧只多一次原有 JSON.parse，仅命中信封形态才读附件，无热路径开销
            let out = frame;
            try {
              const env = JSON.parse(frame) as { data?: { t?: string; frame?: unknown } };
              if (env?.data?.t === "wan" && typeof env.data.frame === "string" && this.attachOf(ws)?.wanTo) {
                out = env.data.frame;
              }
            } catch { /* 非信封帧原样发 */ }
            ws.send(out);
          } catch (e) {
            // 目标连接濒死时 send 会抛；不兜住会沿 webSocketMessage 冒泡，
            // 把发送方连接一起 1011 踢掉（桥无缓冲，此帧只能丢弃）
            // W-CLOUDFIX（#149）：send 失败=该连接已死但 close 事件可能迟到/丢失
            // （半开），路由位不腾则后续帧持续 ROUTE_MISS——立即 unregister 让
            // 设备重连的 register 顶替路径干净（幂等：close 事件迟到时再 unregister
            // 是 no-op）
            this.router.unregister(connId);
            console.log(`[cloud-bridge] send failed conn=${connId} (unregistered): ${e}`);
          }
        }
      },
      close: (connId, code, reason) => {
        if (connId.startsWith("poll:")) {
          const s = this.polls.get(connId.slice(5));
          if (s) {
            s.closed = true; s.resolver?.(); s.resolver = null;
            this.polls.delete(connId.slice(5));
          }
          return;
        }
        for (const ws of this.ctx.getWebSockets(connId)) {
          try {
            ws.close(code, reason);
          } catch {
            // 已在关闭流程中
          }
        }
      },
    },
    log: (m) => console.log(`[cloud-bridge] ${m}`),
  });

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      this.rehydrate();
      // 只回计数不回 dev 列表：公共桥 /health 无鉴权，dev id 虽是公钥派生非机密，
      // 也没必要向任意访客暴露在线设备元数据
      return Response.json({ ok: true, bridge: "cloudflare", devices: this.router.devs().length });
    }
    // P0-3/T1（DEV-43）桥直推告警（外层 worker 已过 token 鉴权；限流在此补——
    // 休眠复活后 alertBuckets 清零可接受，公共桥限流是防滥用兜底非精确配额）
    if (url.pathname === "/alert") {
      const ip = req.headers.get("x-alert-ip") ?? "?";
      if (!this.alertLimiter.ok(ip)) return new Response("rate limited", { status: 429 });
      let parsed: ReturnType<typeof parseAlertPayload> = null;
      try { parsed = parseAlertPayload(JSON.parse(await req.text() || "null") as unknown); } catch { parsed = null; }
      if (!parsed) return new Response("bad request", { status: 400 });
      this.rehydrate();
      const conn = this.router.connOfDev(parsed.to);
      if (!conn) {
        console.log(`[cloud-bridge] alert dev=${parsed.to} offline (from ${ip})`);
        return Response.json({ ok: false, error: "target offline" }, { status: 404 });
      }
      this.deliver(conn, buildAlertFrame(parsed));
      console.log(`[cloud-bridge] alert dev=${parsed.to} delivered (from ${ip})`);
      return Response.json({ ok: true, delivered: true });
    }
    if (url.pathname !== "/cloud" && url.pathname !== "/cloud-poll" && url.pathname !== "/wan") return new Response("not found", { status: 404 });
    // #373 /wan 手表明文透传：to=目标 relay dev 必填（该连接的固定投递目标）。
    // #29（B-P2）：to 强制 rl- 前缀——该通道语义就是「手表→自家 relay」，放宽到
    // 任意 dev 等于给手表开了「向任意在线设备投明文帧」的口子（外层 fetch 已过
    // token，这里补形态校验）
    const wanTo = url.pathname === "/wan" ? url.searchParams.get("to") ?? "" : "";
    if (url.pathname === "/wan" && (!wanTo.startsWith("rl-") || wanTo.length > 64)) return new Response("bad to", { status: 400 });
    const dev = url.searchParams.get("dev") ?? "";
    const rk = url.searchParams.get("rk") ?? ""; // relay 连接上报公钥（发现帧下发；浏览器连接不带）
    if (dev.length < 1 || dev.length > 64) return new Response("bad dev", { status: 400 });
    // 容量门禁：唤醒后按附件/轮询表重建的存活连接计数，超限拒新连（429）。
    // 清扫必须先于门禁：否则 polls 撑爆后所有请求 429、永远到不了 ensurePoll
    // 里的清扫，死 sid 永久占据容量把合法用户全锁死
    this.rehydrate();
    this.sweepPolls();
    const connCount = this.ctx.getWebSockets().length + this.polls.size;
    // #29（B-P3 off-by-one）：>= 才是「最多 MAX 个」——> 会让门禁放到 MAX+1
    if (connCount >= RouterDO.MAX_CONNS || this.router.devs().length >= RouterDO.MAX_DEVS) {
      return new Response("bridge busy", { status: 429 });
    }

    // W-ACCOUNT 审查修（security P2-2）：acct 验证上移到一切传输分支之前——poll 口原在
    // 验证块之前 return，带 acct 的 poll 升级被静默忽略（违反本批「401 硬拒不静默」契约，
    // poll 降级形态下免码配对死）。无效 token 此处 401；有效则 acct 常量在下方 ws/poll 两路共用
    let acct: string | undefined;
    {
      const acctTok = url.searchParams.get("acct");
      if (acctTok) {
        try {
          acct = await verifyAccountToken(acctTok, this.env as { DL?: KVNamespace });
        } catch (e) {
          console.log(`[cloud-bridge] reject acct dev=${dev}: ${e instanceof Error ? e.message : e}`);
          return new Response("invalid account token", { status: 401 });
        }
      }
    }
    // HTTP 长轮询兜底传输：公司 TLS 解密代理掐 WS 升级（返回 200 非 101）时，
    // 浏览器退化为 POST 上行 + GET 长挂下行，路由/顶替/E2E 协议与 ws 完全一致
    if (url.pathname === "/cloud-poll") {
      const sid = url.searchParams.get("sid") ?? "";
      if (sid.length < 1 || sid.length > 64) return new Response("bad sid", { status: 400 });
      // 限流键用源 IP 而非 URL 里的 dev：poll 路径 dev 是每次请求的参数，
      // 攻击者轮换 dev 即可无限领新令牌桶。GET（建会话长挂）也要耗令牌，
      // 否则占坑洪水完全免费。正常网页 1-2 会话每 20s 一个 GET，30/s/IP 无感
      const ip = req.headers.get("CF-Connecting-IP") ?? dev;
      if (req.method === "POST") {
        // Content-Length 预检 + 限流都先于读 body：超大请求也要耗令牌，
        // 且 8MB body 进内存再 parse/stringify 放大 3 倍，几并发即打爆 DO
        const cl = Number(req.headers.get("content-length") ?? "0");
        if (cl > 8 << 20) { void req.body?.cancel().catch(() => undefined); return new Response("too large", { status: 413 }); }
        if (!this.rateOk(ip)) { void req.body?.cancel().catch(() => undefined); return new Response("rate limited", { status: 429 }); }
        // 读 body 必须先于 409 座位检查（#395）：wrangler dev（workerd）不替未读的
        // 请求 body 清管道，早退响应后残字节留在 keep-alive 连接上，同源复用该连接
        // 的下一请求（undici fetch 池）即错位 → 500 Network connection lost（生产边缘
        // 统一收口 body 无此症，纯本地 dev server 形态）。先把 body 读完再判座位，
        // 管道零残留；限流闸仍在读之前，DoS 姿态不变
        const body = await req.text();
        if (body.length > 8 << 20) return new Response("too large", { status: 413 });
        if (!this.ensurePoll(dev, sid, acct)) return new Response("dev busy via websocket", { status: 409 });
        this.router.handleFrame("poll:" + sid, body);
        return Response.json({ ok: true });
      }
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      // 仅新建会话扣令牌：流式期间浏览器收帧即重 GET（sid 不变）不该被限流，
      // 而占坑攻击必须不断换新 sid——正好逐次扣
      if (!this.polls.has(sid) && !this.rateOk(ip)) return new Response("rate limited", { status: 429 });
      const s = this.ensurePoll(dev, sid, acct);
      if (!s) return new Response("dev busy via websocket", { status: 409 });
      const waitMs = Math.min(Number(url.searchParams.get("wait") ?? "20") || 20, 25) * 1000;
      if (s.queue.length === 0 && !s.closed) {
        await new Promise<void>((r) => {
          s.resolver = r;
          setTimeout(r, waitMs);
        });
        s.resolver = null;
      }
      const frames = s.queue.splice(0, s.queue.length);
      return Response.json({ frames, closed: s.closed });
    }

    // 唤醒可能由新连接触发：先按附件重建路由表，同 dev 顶替才能正确踢旧连接
    this.rehydrate();

    // 顶替：踢掉同 dev 的旧连接（休眠唤醒后 getWebSockets 只返回存活的）
    let replaced = 0;
    for (const old of this.ctx.getWebSockets(dev)) {
      try {
        old.close(4000, "replaced");
        replaced++;
      } catch {
        // ignore
      }
    }
    // W-CLOUDFIX2（#149 续）：DO 生命周期日志常驻（attach/顶替计数）——手机 socket
    // 秒死排产：wrangler tail 直接看「谁杀了 socket」（close code/reason 在
    // webSocketClose 侧成对打印）
    console.log(`[do-life] attach dev=${dev} conn=${"?"} replaced=${replaced} ip=${req.headers.get("CF-Connecting-IP") ?? "?"}`);

    const connId = crypto.randomUUID();
    // T1a 连接准入（adapter 层双保险，与 Node 桥同刀）：revoked 恒拒+dtok 验签。
    // 拒绝发生在 acceptWebSocket 之前——连接不进路由表（外部视角=未注册）
    if (this.tenantSvc) {
      const dtok = url.searchParams.get("dtok") ?? undefined;
      const admit = await this.tenantSvc.checkAdmission(dev, dtok).catch(() => ({ ok: false as const, reason: "admission error" }));
      if (!admit.ok) {
        console.log(`[cloud-bridge] reject admission dev=${dev}: ${admit.reason}`);
        return new Response("device rejected", { status: 401 });
      }
    }
    // W-ACCOUNT 件一：acct 验证已上移至传输分支前（见上 poll 修）；此处仅 rn+附件
    const rn = (url.searchParams.get("rn") ?? "").slice(0, 24); // W-ACCOUNT：relay 显示名（纯显示，休眠唤醒随附件重建）
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [dev, connId]);
    // rk 进 attachment：DO 休眠唤醒 rehydrate 重建路由表时带回，发现帧不因唤醒丢公钥
    pair[1].serializeAttachment(JSON.stringify({ dev, connId, rk, wanTo: wanTo || undefined, ip: req.headers.get("CF-Connecting-IP"), acct, rn: rn || undefined }));
    try {
      this.router.register(connId, dev, rk || undefined, acct, rn || undefined);
    } catch (e) {
      // T1a：revoked register 抛（触点①）——accept 后立即掐线
      try { pair[1].close(4003, "device revoked"); } catch { /* 已关 */ }
      console.log(`[cloud-bridge] register rejected dev=${dev}: ${e instanceof Error ? e.message : e}`);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // 每 source（源 IP，本地 dev 兜底）令牌桶帧率限流（上行帧/轮询请求）；
  // 超限返回 false，调用方踢连接/拒请求
  // 2026-09-09 断连风暴根因：relay auto-resume 给落后设备补帧是合法洪峰（几百帧/秒级），
  // 通用 30/s 限流直接 ws.close(4291) 杀连接 → 重连再补帧 → 自喂养死循环（ECS 桥无限流器独稳）。
  // 修：rl- 中继按枢纽配额（150/s，突发 500）；其余维持防滥用档；超限仍断（真滥用兜底）
  private rateOk(source: string, hubBudget = false): boolean {
    const now = Date.now();
    if (this.buckets.size > 2000) {
      for (const [k, b] of this.buckets) {
        if (now - b.last > 600_000) this.buckets.delete(k);
      }
    }
    let b = this.buckets.get(source);
    const cap = hubBudget ? 500 : RouterDO.RATE_BURST;
    const rate = hubBudget ? 150 : RouterDO.RATE_PER_SEC;
    if (!b) {
      b = { tokens: cap, last: now };
      this.buckets.set(source, b);
    }
    // Math.max 防 CF 边缘时钟回拨把 elapsed 算成负、桶被扣穿；换档时按新 cap 取 min
    const elapsed = Math.max(0, now - b.last);
    b.tokens = Math.min(cap, b.tokens + (elapsed / 1000) * rate);
    b.last = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // 轮询会话按 sid 记账：每次请求 touch，>120s 没来即过期（sweepPolls 清扫）。
  // 每次请求都 register（同 connId 幂等不顶替自己）——DO 被逐出后路由表丢失，
  // 下一个 POST/GET 即重挂，relay→浏览器方向的帧不再 ROUTE_MISS。
  // register 用会话既有的 p.dev：他人 POST 猜中 sid 时不能把会话改道到自己名下。
  // 同 dev 轮换 sid 占坑由 router 的顶替语义天然化解：新 sid register 踢掉旧
  // poll 会话（close hook 移出 polls），同 dev 在线 poll 会话恒 ≤ 1。
  // #29（B-P2 poll 顶替）：新 poll 会话不得顶替同 dev 的活跃 WebSocket——register
  // 的顶替语义会把它 4000 踢下线，持 token 者 POST 猜中 dev 即可免费踢任意在线
  // 设备（poll 创建本该是纯兜底动作）。浏览器只有 WS 升级失败才降级 poll（彼时
  // WS 已断，无冲突）；返回 null 由调用方回 409
  private ensurePoll(dev: string, sid: string, acct?: string): { dev: string; queue: string[]; resolver: (() => void) | null; lastSeen: number; closed: boolean } | null {
    let p = this.polls.get(sid);
    if (!p) {
      const cur = this.router.connOfDev(dev);
      if (cur && !cur.startsWith("poll:")) return null;
      p = { dev, queue: [], resolver: null, lastSeen: Date.now(), closed: false };
      this.polls.set(sid, p);
    }
    p.lastSeen = Date.now();
    try {
      // W-ACCOUNT 复审记账②：poll 会话注册带 acct——免码配对（sa 信封）在轮询降级形态同活
      this.router.register("poll:" + sid, p.dev, undefined, acct);
    } catch {
      // T1a：revoked 设备 poll 会话同样拒（同钥拒重入——poll 兜底传输不是绕道口）
      return null;
    }
    return p;
  }

  // 死会话清扫。必须在容量门禁之前调用（见 fetch 内注释）
  private sweepPolls(): void {
    const now = Date.now();
    for (const [s, p] of this.polls) {
      if (now - p.lastSeen > 120_000) {
        p.closed = true; p.resolver?.(); p.resolver = null;
        this.polls.delete(s);
        this.router.unregister("poll:" + s);
      }
    }
  }

  // 本地 workerd 的 webSocketMessage 里 ws.tags 未暴露（undefined），
  // 但 serializeAttachment/deserializeAttachment 可用——connId 存附件；
  // getWebSockets(tag) 的 tag 过滤仍然有效（顶替/定向发送用它）
  private attachOf(ws: WebSocket): { dev?: string; connId?: string; rk?: string; ip?: string; wanTo?: string } | undefined {
    const raw = (ws as { deserializeAttachment?: () => unknown }).deserializeAttachment?.();
    if (typeof raw !== "string") return undefined;
    try {
      return JSON.parse(raw) as { dev?: string; connId?: string; rk?: string; ip?: string; wanTo?: string };
    } catch {
      return undefined;
    }
  }

  // 休眠唤醒后 CloudRouter 内存表已丢，但 WebSocket 与附件还在运行时：
  // 首个事件到达时按附件重建路由表，否则 handleFrame 全部静默丢弃、对端 ROUTE_MISS
  private rehydrated = false;
  // T1a 租户管理帧回执出口：poll 会话入队 / ws 直发（不拆 wan 信封——管理帧
  // 只回发起连接，wan 连接的上行恒为信封形态到不了管理帧分支）
  private deliver(connId: string, frame: string): void {
    if (connId.startsWith("poll:")) {
      const s = this.polls.get(connId.slice(5));
      if (s && !s.closed) {
        if (s.queue.length >= 500) s.queue.shift();
        s.queue.push(frame);
        s.resolver?.();
        s.resolver = null;
      }
      return;
    }
    for (const ws of this.ctx.getWebSockets(connId)) {
      try {
        ws.send(frame);
      } catch { /* 濒死连接——丢弃回执 */ }
    }
  }
  private closeConn(connId: string, code: number, reason: string): void {
    if (connId.startsWith("poll:")) {
      const s = this.polls.get(connId.slice(5));
      if (s) {
        s.closed = true;
        s.resolver?.();
        s.resolver = null;
        this.polls.delete(connId.slice(5));
      }
      return;
    }
    for (const ws of this.ctx.getWebSockets(connId)) {
      try {
        ws.close(code, reason);
      } catch { /* 已在关闭流程 */ }
    }
  }
  private rehydrate(): void {
    if (this.rehydrated) return;
    this.rehydrated = true;
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachOf(ws);
      if (a?.dev && a.connId) {
        try {
          this.router.register(a.connId, a.dev, a.rk || undefined, (a as { acct?: string }).acct, (a as { rn?: string }).rn); // W-ACCOUNT：附件 acct/rn 重建（休眠唤醒）
        } catch {
          // T1a：revoked 设备休眠唤醒重建时 register 抛——掐线（同钥拒重入）
          try { ws.close(4003, "device revoked"); } catch { /* 已关 */ }
        }
      }
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    this.rehydrate();
    const a = this.attachOf(ws);
    if (!a?.connId) return;
    if (!this.rateOk(a.ip ?? a.dev ?? "?", (a.dev ?? "").startsWith("rl-"))) {
      try { ws.close(4291, "rate limited"); } catch { /* 已在关闭流程 */ }
      this.router.unregister(a.connId);
      return;
    }
    // 链路级心跳回显（#146）：{t:"hb"}→{t:"hb_ack"}（与 Node 桥 index.ts 同款，
    // 防 CF 对协议层 ping 的代答骗过端到端探活），不进路由
    try {
      if ((JSON.parse(message) as { t?: unknown }).t === "hb") {
        try { ws.send(JSON.stringify({ t: "hb_ack" })); } catch { /* 已在关闭流程 */ }
        return;
      }
    } catch { /* 非 JSON 帧照走原路由 */ }
    // #373 /wan 上行包信封：手表明文帧 → {to:wanTo, data:{t:"wan",from,frame}}
    if (a.wanTo) {
      this.router.handleFrame(
        a.connId,
        JSON.stringify({ to: a.wanTo, data: { t: "wan", from: a.dev, frame: message } }),
      );
      return;
    }
    this.router.handleFrame(a.connId, message);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    this.rehydrate();
    const a = this.attachOf(ws);
    const connId = a?.connId;
    // W-CLOUDFIX2：close 成对日志（dev+code+reason+wasClean）——4000=顶替/4291=限流/
    // 1001=对端正常关/1006=异常断（网络/edge）/1011=服务端错。秒死排产的主证据面
    console.log(`[do-life] close dev=${a?.dev ?? "?"} conn=${connId ?? "?"} code=${code} clean=${wasClean} reason=${JSON.stringify(reason)}`);
    if (connId) this.router.unregister(connId);
  }
}
