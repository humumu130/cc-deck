/* F6 首启自检＋存量会话只读扫描（DEV-115）——web 侧消费域。
 * 首启/升级后（每次控制台加载自动跑，60s 新鲜度防抖）拉一次 /api/firstboot-check：
 * 结果落设置→通用「体检报告」卡（红项带可执行建议）；「上次退出异常」另出会话列表
 * 顶部可关横幅（ dismissal 按 prevBootAt 锚持久——新一次异常会重新出现）。
 * 边界：HTTP API 仅 LAN/本机直连可达（云通道无 /api/* 反代，发版页同款限制）——
 * 拉不到时卡片如实降级展示，不静默假绿。设置卡壳（标题/重新体检钮/容器）由
 * settings-domain 六面板模板提供，本文件只管数据面渲染与接线（F8 doctor 同域
 * 最小冲突面：settings-domain.js 仅模板一处插卡，逻辑全在本文件）。 */
(() => {
  "use strict";

  const CACHE_KEY = "cc-deck-f6-health";          // {at, report}
  const DISMISS_KEY = "cc-deck-f6-exit-dismissed"; // 值=prevBootAt（新异常=新锚=横幅重现）
  const FRESH_MS = 60_000;

  const httpOrigin = () =>
    (typeof window.__ccDeck005HttpOrigin === "function" && window.__ccDeck005HttpOrigin()) || location.origin;
  const tokenOf = () => String(window.__ccDeck005Token || "");

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} };

  function fmtTime(ts) {
    const d = new Date(Number(ts) || 0);
    if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return "—";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  async function fetchReport() {
    const tok = tokenOf();
    if (!tok) throw new Error("token 未就绪");
    const url = `${httpOrigin()}/api/firstboot-check?token=${encodeURIComponent(tok)}`;
    // 老视图无 AbortSignal.timeout（Safari<16）：AbortController+定时器兜底，防悬挂死「体检中」
    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch (_) {} }, 15000);
    let res;
    try {
      res = await fetch(url, { signal: ac.signal });
    } finally { clearTimeout(timer); }
    const j = await res.json().catch(() => null);
    if (!res.ok || !j || !j.ok || !j.report) throw new Error("http " + res.status);
    return j.report;
  }

  function readCache() {
    try { const j = JSON.parse(lsGet(CACHE_KEY) || "null"); return j && j.report ? j : null; } catch (_) { return null; }
  }

  let lastReport = null;
  function storeReport(report) {
    lastReport = report;
    lsSet(CACHE_KEY, JSON.stringify({ at: Date.now(), report }));
  }

  // ---------- 设置卡渲染 ----------

  const LEVEL_TAG = {
    ok: '<span class="tag done" title="正常">绿</span>',
    warn: '<span class="tag action" title="注意">黄</span>',
    red: '<span class="tag" style="color:var(--error);border-color:var(--error)" title="需处理">红</span>',
  };

  function reportRows(report) {
    return report.checks.map((c) => {
      const subs = [];
      if (c.detail) subs.push(esc(c.detail));
      if (c.advice) subs.push("建议：" + esc(c.advice));
      return `<div class="v8-swrow"><div class="v8-swtxt">${esc(c.title)}${subs.length ? `<div class="v8-swd">${subs.join(" · ")}</div>` : ""}</div>${LEVEL_TAG[c.level] || ""}</div>`;
    }).join("");
  }

  function renderSettingsCard(report) {
    const host = document.querySelector("[data-health-report-live]");
    if (!host) return;
    if (!report) {
      host.innerHTML = '<div class="readonly-banner">体检暂不可用——等待 relay 连接（云通道/公司网形态下 HTTP 体检不可达，回到本机直连后可「重新体检」）</div>';
      return;
    }
    const { ok, warn, red } = report.summary;
    const sumBadge = red > 0
      ? `<span class="tag" style="color:var(--error);border-color:var(--error)">${red} 红需处理</span>`
      : (warn > 0 ? '<span class="tag action">有注意项</span>' : '<span class="tag done">全部正常</span>');
    const lead = report.freshInstall && red === 0
      ? '<div class="v8-swd">新装环境——以下为基线体检（无存量数据可扫）</div>'
      : "";
    host.innerHTML =
      `<div class="v8-swrow"><div class="v8-swtxt">${esc(ok)} 绿 · ${esc(warn)} 黄 · ${esc(red)} 红${lead}<div class="v8-swd">扫描于 ${fmtTime(report.generatedAt)} · 只读体检：扫描过程零写入，坏状态只报告不修改</div></div>${sumBadge}</div>`
      + reportRows(report);
  }

  // ---------- 会话列表顶部横幅（异常退出） ----------

  function bannerEl() { return document.querySelector(".health-exit-banner"); }

  function injectBannerStyle() {
    if (document.querySelector("style[data-f6-banner]")) return;
    const st = document.createElement("style");
    st.dataset.f6Banner = "1";
    st.textContent =
      ".health-exit-banner{margin:6px 8px;padding:5px 9px;border:1px solid color-mix(in srgb, var(--warn,#C08A3E) 45%,transparent);background:color-mix(in srgb, var(--warn,#C08A3E) 12%,transparent);color:var(--warn,#C08A3E);font-size:var(--fs-micro,10.5px);border-radius:8px;display:flex;align-items:center;gap:8px;text-align:left}"
      + ".health-exit-banner button{margin-left:auto;flex:none;background:none;border:none;color:inherit;font:inherit;cursor:pointer;padding:0 2px;opacity:.8}"
      + ".health-exit-banner button:hover{opacity:1}"
      + "@supports not (color: color-mix(in srgb, red, blue)){.health-exit-banner{border-color:var(--warn,#C08A3E);background:transparent}}";
    document.head.appendChild(st);
  }

  function syncExitBanner() {
    const report = lastReport;
    injectBannerStyle();
    const anchor = report && report.lastExit && report.lastExit.abnormal
      ? String(report.lastExit.prevBootAt ?? "")
      : null;
    if (!anchor || lsGet(DISMISS_KEY) === anchor) { bannerEl()?.remove(); return; } // 状态消失/已关 → 撤
    const list = document.querySelector("[data-session-list]");
    if (!list) return;
    let bn = bannerEl();
    // 审查 P1-2：renderMyList 首建 replaceChildren 会整清列表子节点（offlineui 横幅同款
    // 被清先例，其以哨值重评自救）——本横幅以 2s 幂等重挂守恒：被清/换锚即重插，已显式
    // 关闭（DISMISS_KEY=anchor）不再出现
    if (!bn || bn.dataset.anchor !== anchor || bn.closest("[data-session-list]") !== list) {
      if (bn) bn.remove();
      bn = document.createElement("div");
      bn.className = "health-exit-banner";
      bn.setAttribute("role", "status");
      bn.dataset.anchor = anchor;
      bn.innerHTML =
        `<span>上次 relay 退出异常（未正常关闭）· 已随本次重启恢复，如反复出现请查日志或体检报告</span>`
        + `<button type="button" data-health-exit-close title="关闭本次提示" aria-label="关闭异常退出提示">×</button>`;
      bn.querySelector("[data-health-exit-close]")?.addEventListener("click", () => {
        lsSet(DISMISS_KEY, anchor);
        bn.remove();
      });
      list.insertBefore(bn, list.firstChild);
    }
  }

  function maybeExitBanner(report) {
    lastReport = report || lastReport;
    syncExitBanner();
  }
  // 幂等守恒 tick：首帧渲染/源切换重建等一切清容器路径 2s 内自动补挂（有报告才动 DOM）
  setInterval(() => { if (lastReport) syncExitBanner(); }, 2000);

  // ---------- 拉取入口 ----------

  async function ensureHealthReport(opts) {
    const force = !!(opts && opts.force);
    const cached = readCache();
    if (!force && cached && Date.now() - cached.at < FRESH_MS) {
      lastReport = cached.report;
      renderSettingsCard(lastReport);
      maybeExitBanner(lastReport);
      return lastReport;
    }
    try {
      const report = await fetchReport();
      storeReport(report);
      renderSettingsCard(report);
      maybeExitBanner(report);
      return report;
    } catch (_) {
      // 审查 P2：拉取失败优先回显最近缓存（摘要行自带「扫描于」时刻，不假新）——
      // 无缓存才落降级文案
      if (cached) {
        lastReport = cached.report;
        renderSettingsCard(lastReport);
        syncExitBanner();
      } else {
        renderSettingsCard(null);
      }
      return null;
    }
  }

  // 重新体检钮（设置卡壳由 settings-domain 模板提供——委托接线不进该文件）
  document.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-health-rescan]");
    if (!btn) return;
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "体检中…";
    ensureHealthReport({ force: true }).finally(() => { btn.disabled = false; btn.textContent = orig; });
  });

  // 首启/升级自动体检：token 就绪轮询（壳探测/URL 解析后 __ccDeck005Token 才有值），
  // ≤15s；超时也跑（401 → 卡片如实降级），用户可手动「重新体检」补跑。
  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    if (tokenOf() || tries >= 15) {
      clearInterval(timer);
      void ensureHealthReport();
    }
  }, 1000);

  window.__ccDeck005Firstboot = { ensureHealthReport, rescan: () => ensureHealthReport({ force: true }), report: () => lastReport };
})();
