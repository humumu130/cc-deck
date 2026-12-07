    (() => {
      const desktopScreens = [...document.querySelectorAll(".desktop-screen")];
      const railButtons = [...document.querySelectorAll(".rail-btn")];
      const stages = { desktop: document.querySelector("#stage-desktop"), mobile: document.querySelector("#stage-mobile") };
      const toast = document.querySelector("#toast");
      const connectionChips = [...document.querySelectorAll(".connection-chip")];
      const themeToggles = [...document.querySelectorAll("[data-theme-toggle]")];
      // #158-②③ 桌面壳平台化：class 供 mac 圆点让位/⌘文案/路径展示分支（浏览器不加 class）。
      // W15：Windows 标准壳走系统标题栏（自绘三钮退役，winbtns 常隐）；W-NOVAVAR B2：
      // nova 壳（decorations=false，壳侧 INIT_SCRIPT 注入 __CCDECK_NOVA，此脚本之前已就位）
      // 叠加 nova-tauri——自绘三钮等无框专属 UI 只认 .nova-tauri，标准 win-tauri 不再
      // 误开（P1-2 双标题栏根修）
      const IS_MAC = /Mac/i.test(navigator.userAgent);
      if (window.__TAURI__?.window) {
        const tauriClasses = [IS_MAC ? "mac-tauri" : "win-tauri"];
        if (window.__CCDECK_NOVA) tauriClasses.push("nova-tauri");
        document.documentElement.classList.add(...tauriClasses);
        // W-UIPOLISH ②：nova 圆角的全屏退直角——窗口盖满屏幕且无菜单栏偏移（screenY≤8，
        // 全屏态菜单栏隐藏窗口顶到 0；窗口态恒 y≥25 菜单栏高）才挂 is-native-fullscreen，
        // frame 圆角清零防四角透明缺角。仅比宽高会误伤「窗口恰好=逻辑分辨率」的机器
        //（1440×900 屏 + conf 默认 1440×900 窗口，真机实测误判）；resize 即判即切。
        // 8px 容差吸收系统菜单/坞隐显的像素差
        const fsSync = () => {
          const full = window.innerWidth >= screen.width - 8 && window.innerHeight >= screen.height - 8 && window.screenY <= 8;
          document.documentElement.classList.toggle("is-native-fullscreen", full);
        };
        window.addEventListener("resize", fsSync);
        fsSync();
      }
      const MOD_KEY = (k) => IS_MAC ? "⌘" + k : "Ctrl+" + k;
      let mobileReturn = "inbox";
      let toastTimer = null;
      // ⑥d 定版：005 壳出包版本（原 ⑥c-1 预发常量名退役，与全仓 VERSION 单一事实源统一）
      // console-guardrails ④：常量单源——唯一定义在 index-005.html 头部
      // window.__ccDeck005Version（build-plugin 回写该处）；此处读值（老壳 index.html
      // 内联本文件时回落其行内 CONSOLE_VERSION 由 html 定义先行的 <script> 提供）
      const CONSOLE_VERSION = window.__ccDeck005Version || "dev";
      window.__ccDeck005Version = CONSOLE_VERSION; // ⑥c-2：移动端 IIFE 单一版本源
      // #158-批3 桌面壳版本（旧壳 8252-8266 范式）：INIT_SCRIPT 的 ccDeck 桥未暴露
      // appVersion——直接 __TAURI__.core.invoke("app_version")（返回壳 package.json 版本）。
      // 到位后刷新已渲染的消费点（关于面板 tag / 设置队列卡副行）；浏览器无壳 reject/无
      // core——回落 CONSOLE_VERSION（那才是它的身份）。移动端经 ccdeck:shellver 事件重渲
      if (!window.__shellVerTried) {
        window.__shellVerTried = true;
        try {
          const core = window.__TAURI__ && window.__TAURI__.core;
          if (core && typeof core.invoke === "function") {
            void core.invoke("app_version").then((v) => {
              if (typeof v !== "string" || !v.trim()) return;
              window.__shellVer = v;
              const tag = document.querySelector("[data-settings-version-tag]");
              if (tag) tag.textContent = v + " 通道";
              try { window.dispatchEvent(new CustomEvent("ccdeck:shellver")); } catch (_) {}
              checkConsoleShellVersion(); // console-guardrails ①：壳版本到位即比对（横幅三态见函数头注）
            }, () => {});
          }
        } catch (_) {}
      }
      // ---------- console-guardrails ① 版本错配横幅（1030 黄底事故防再犯） ----------
      // 运行端 console 停 0.7.0-test.4 达 22 天/安装包版本 test.75 说谎的观测兜底：
      // 壳版本（Tauri app_version，异步到位）vs 界面版本（__ccDeck005Version，构建期
      // 烙印）。三态：①错配（core 或通道序号落后）→ 顶部非阻断横幅（刷新/更新数据可
      // 同步——非阻断=不挡操作）；②一致 → 无横幅；③ browser/PWA（无 Tauri invoke，
      // __shellVer 恒缺）→ 静默跳过（shellVer 探测链天然只在 invoke 成功后写值）。
      // nova 变体后缀剥除后比对（壳 0.7.0-test.75-nova ≡ 0.7.0-test.75）。
      function parseChannelVer(v) {
        const m = /^(\d+\.\d+\.\d+)(?:-(test|snap|dev))?(?:\.(\d+))?/.exec(String(v || "").trim());
        if (!m) return null;
        return { core: m[1], channel: m[2] || "", seq: Number(m[3] || 0) };
      }
      function consoleShellMismatch(shellV, consoleV) {
        const a = parseChannelVer(shellV), b = parseChannelVer(consoleV);
        if (!a || !b) return null; // 解析不出（占位/自定义）→ 不判（宁漏勿误）
        if (a.core !== b.core) return a.core > b.core ? "core" : "lead";
        if (a.channel !== b.channel) return "channel";
        if (a.seq > b.seq) return "seq";
        return null;
      }
      function renderVersionBanner(kind, shellV) {
        let el = document.getElementById("cc-ver-mismatch");
        if (!kind) { if (el) el.remove(); return; }
        if (!el) {
          el = document.createElement("div");
          el.id = "cc-ver-mismatch";
          el.className = "ver-mismatch-banner";
          const bar = document.querySelector(".windowbar") || document.body.firstElementChild;
          (bar && bar.parentNode ? bar.parentNode : document.body).insertBefore(el, bar.nextSibling);
        }
        el.textContent = kind === "lead"
          ? "壳 v" + shellV + " 落后于界面 v" + (window.__ccDeck005Version || "?") + " · 更新壳（重装/升级安装包）后可同步"
          : "界面 v" + (window.__ccDeck005Version || "?") + " 落后于壳 v" + shellV + " · 刷新页面或点「更新数据」可同步（分发链不同步的观测兜底）";
        el.setAttribute("data-mismatch", kind);
      }
      function checkConsoleShellVersion() {
        const shellV = window.__shellVer;
        if (!shellV) return; // browser/PWA：无壳版本静默（护栏①三态之三）
        const kind = consoleShellMismatch(shellV, window.__ccDeck005Version);
        renderVersionBanner(kind, shellV);
        const tag = document.querySelector("[data-settings-version-tag]");
        if (tag && shellV) tag.textContent = "壳 v" + shellV + " · 界面 v" + (window.__ccDeck005Version || "?") + "（" + ((parseChannelVer(window.__ccDeck005Version) || {}).channel || "—") + " 通道）"; // 关于页双版本并显（错配恒可见；通道动态取，审查P2-2）
      }
      if (window.__shellVer) checkConsoleShellVersion(); // shellVer 已在（重载/热启动）即查
      // win-font-aa（1101 用户 2K 屏锯齿）：渲染环境探针——关于页一行显示 DPR+平台。
      // 真凶定位链：DPI 感知已 PerMonitorV2（exe manifest 实证）排除位图拉伸；剩主嫌=
      // 分数 DPR（125%/150% 缩放）下 Chromium 禁用 ClearType 子像素 AA（LCD text 仅
      // DSF=1 启用）→ 低对比小字灰度 AA 发毛。用户回报此行即完成归因（1.25/1.5=分数
      // 档坐实；1 或 2=整数档另有因）。
      let probeMq = null;
      function fillRenderProbe() { // 具名非 IIFE：设置抽屉 DOM 建成后才有效元素（setupSettingsDomain 调用点在 :4389 附近）——init 期跑=querySelector 落空
        const el = document.querySelector("[data-settings-render-probe]");
        if (!el) return;
        try {
          const dpr = Number(window.devicePixelRatio) || 1;
          const frac = Math.abs(dpr - Math.round(dpr)) > 0.01;
          const plat = /Windows/.test(navigator.userAgent) ? "Windows" : /Mac/.test(navigator.userAgent) ? "macOS" : "Linux";
          el.textContent = "渲染环境：" + plat + " · 缩放 " + Math.round(dpr * 100) + "%（DPR " + dpr.toFixed(2) + (frac ? " · 分数档=文字子像素 AA 关闭（Windows 显示缩放 125%/150% 的已知观感，仅 100% 整数档恢复子像素 AA，200% 是像素密度变锐——见 docs/windows-cleartype.md）" : " · 整数档") + "）";
          // 跨屏拖动/系统缩放改档时 DPR 变——重臂监听自刷新（2K+1080p 混搭场景行内容随屏走）
          try {
            if (probeMq && probeMq.removeEventListener) probeMq.removeEventListener("change", fillRenderProbe);
            probeMq = matchMedia("(resolution: " + dpr + "dppx)");
            if (probeMq.addEventListener) probeMq.addEventListener("change", fillRenderProbe);
          } catch (_) { /* matchMedia 不可用静默 */ }
        } catch (_) { el.textContent = ""; }
      }
      window.__ccDeck005FillRenderProbe = fillRenderProbe; // 诊断口暴露（CDP/远程排障可再调）
      window.addEventListener("ccdeck:shellver", checkConsoleShellVersion);
      // #158-⌘文案 Windows 显示 Ctrl+：启动时全树替换静态 ⌘ 文案（设置卡 ⌘K 搜索 · ⌘N 新建会话；
      // W-TOPBAR ②：windowbar ⌘K 教学提示已退役，walker 全树扫不受影响）；
      // 动态模板走 MOD_KEY 分支。只改命中 text node，禁对容器整体 textContent 赋值——会摧毁子树
      if (!IS_MAC) {
        const swap = (s) => s.replace(/⌘K/g, "Ctrl+K").replace(/⌘N/g, "Ctrl+N").replace(/⌘/g, "Ctrl+"); /* W-BLANKSET2：replaceAll→正则 g（WebView2<85 兼容） */
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (n.textContent.includes("⌘")) n.textContent = swap(n.textContent);
        }
      }

      function ensureThemeSymbols() {
        const sprite = document.querySelector(".icon-sprite");
        // #143 盲评S-2：页面有两个 .icon-sprite，只查第一个会误判缺失重复注入同名 symbol（无效 HTML）；
        // 判重一律走 document.getElementById 全文档口径（<use href> 按文档序取第一个，行为不变）
        if (!sprite) return;
        if (!document.getElementById("#icon-sun")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-sun" viewBox="0 0 24 24"><path d="M12 5a7 7 0 1 0 0 14 7 7 0 1 0 0-14Zm-1-5h2v3h-2Zm0 21h2v3h-2ZM0 11h3v2H0Zm21 0h3v2h-3ZM3.5 4.9l1.4-1.4L7 5.6 5.6 7Zm13.5 13.5 2.1 2.1-1.4 1.4-2.1-2.1ZM3.5 19.1l2.1-2.1L7 18.4l-2.1 2.1ZM17 5.6l2.1-2.1 1.4 1.4-2.1 2.1Z"></path></symbol>');
        if (!document.getElementById("#icon-moon")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-moon" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></symbol>');
        if (!document.getElementById("#icon-server")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-server" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="6" rx="1"></rect><rect x="3" y="14" width="18" height="6" rx="1"></rect><line x1="7" y1="7" x2="7.01" y2="7"></line><line x1="7" y1="17" x2="7.01" y2="17"></line></symbol>');
        if (!document.getElementById("#icon-layers")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-layers" viewBox="0 0 24 24"><polygon points="12 2 21 7 12 12 3 7 12 2"></polygon><polyline points="3 12 12 17 21 12"></polyline><polyline points="3 17 12 22 21 17"></polyline></symbol>');
        if (!document.getElementById("#icon-sliders")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-sliders" viewBox="0 0 24 24"><line x1="4" y1="6" x2="20" y2="6"></line><line x1="4" y1="12" x2="20" y2="12"></line><line x1="4" y1="18" x2="20" y2="18"></line><circle cx="9" cy="6" r="2"></circle><circle cx="15" cy="12" r="2"></circle><circle cx="10" cy="18" r="2"></circle></symbol>');
        if (!document.getElementById("#icon-package")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-package" viewBox="0 0 24 24"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line><line x1="16.5" y1="9.4" x2="7.5" y2="4.21"></line></symbol>');
        if (!document.getElementById("#icon-file-text")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-file-text" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="8" y1="13" x2="16" y2="13"></line><line x1="8" y1="17" x2="16" y2="17"></line><line x1="8" y1="9" x2="10" y2="9"></line></symbol>');
        if (!document.getElementById("#icon-code")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-code" viewBox="0 0 24 24"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline><line x1="14" y1="4" x2="10" y2="20"></line></symbol>');
        if (!document.getElementById("#icon-archive")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-archive" viewBox="0 0 24 24"><path d="M3 6h18v14H3Z"></path><path d="M3 6l2-3h14l2 3M8 10h8M10 14h4"></path></symbol>');
        if (!document.getElementById("#icon-keyboard")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-keyboard" viewBox="0 0 24 24"><rect x="2" y="6" width="20" height="12" rx="2"></rect><line x1="6" y1="10" x2="6.01" y2="10"></line><line x1="10" y1="10" x2="10.01" y2="10"></line><line x1="14" y1="10" x2="14.01" y2="10"></line><line x1="18" y1="10" x2="18.01" y2="10"></line><line x1="6" y1="14" x2="6.01" y2="14"></line><line x1="10" y1="14" x2="10.01" y2="14"></line><line x1="14" y1="14" x2="14.01" y2="14"></line><line x1="18" y1="14" x2="18.01" y2="14"></line></symbol>');
        if (!document.getElementById("#icon-image")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-image" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><path d="m21 15-5-5L5 21"></path></symbol>');
        if (!document.getElementById("#icon-clock")) sprite.insertAdjacentHTML("beforeend", '<symbol id="icon-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></symbol>');
        const info = document.getElementById("#icon-info");
        if (info) info.innerHTML = '<circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line>';
      }

      function applyTheme(theme, announce = false) {
        const next = theme === "light" ? "light" : "dark";
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem("cc-deck-theme", next); } catch (_) {}
        // W-NOVAFIX B7：桌面壳同步 Tauri 窗口主题——Windows 系统标准标题栏（nova 变体
        // decorations=true）颜色随窗口主题而非页面 CSS；不同步则浅色模式下顶栏仍深色。
        // capabilities 已含 core:window:allow-set-theme；浏览器形态无 __TAURI__ 自动跳过。
        try { window.__TAURI__?.window?.getCurrentWindow()?.setTheme(next === "light" ? "light" : "dark"); } catch (_) {}
        // #B3-1 theme-color meta 随主题（PWA/移动端浏览器 chrome 底色）
        document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next === "light" ? "#F1F2F5" : "#04080E");
        themeToggles.forEach((toggle) => {
          const icon = toggle.querySelector(".theme-toggle-icon");
          const label = toggle.querySelector("[data-theme-label]");
          const value = toggle.querySelector("[data-theme-value]");
          const target = next === "light" ? "深色" : "浅色";
          if (icon) icon.innerHTML = `<use href="#icon-${next === "light" ? "moon" : "sun"}"></use>`;
          if (label) label.textContent = `${next === "light" ? "浅色" : "深色"}主题 · 点击切换${target}`;
          if (value) value.textContent = next === "light" ? "浅色" : "深色";
          toggle.title = `切换${target}主题`;
          toggle.setAttribute("aria-label", toggle.title);
        });
        if (announce) {
          showToast(`已切换到${next === "light" ? "浅色" : "深色"}主题`);
          // W2-7 主题偏好全端同步（borrow-wave2 §2 D4）：用户显式切换即上报 relay
          //（settings.json theme 键=唯一事实源，relay 广播 SETTINGS_UPDATED 扇出全部
          // 已连端）。announce=false 的恢复/远端应用路径不上报（防回声环）。上报失败
          // 静默（本地已生效，下次他端切换以 relay 为准自然收敛——弱一致非阻断面）。
          themeSyncReport(next);
        }
      }

      // ---------- W2-7 主题偏好全端同步（borrow-wave2 D4「一端操作三端同步」）----------
      // 链路：本地显式切换 → COMMAND_SETTINGS_UPDATE{theme} → relay 落盘+广播
      // SETTINGS_UPDATED（LAN+cloud 全扇出）→ 各端静默应用；接入首帧先读本地
      // localStorage 渲染（防黑屏闪烁）→ SNAPSHOT 到达即对齐 relay 已表态值。
      // 边界：只同步用户显式选择（announce=true 上报），不跟随系统；relay 未表态
      //（theme=null/旧 relay 缺键）不动本地；本地刚写过 4s 内不回踩（回声/迟快照竞速）。
      let themeLocalWriteAt = 0;
      function themeSyncReport(next) {
        themeLocalWriteAt = Date.now();
        const b4 = window.__ccDeck005B4;
        if (b4 && typeof b4.sendCommand === "function") {
          void b4.sendCommand("COMMAND_SETTINGS_UPDATE", { theme: next }).then((ack) => {
            if (ack && ack.ok === true) showToast("主题已同步到已连接端");
          });
        }
      }
      function themeSyncApply(theme, opts = {}) {
        if (theme !== "dark" && theme !== "light") return;
        if (Date.now() - themeLocalWriteAt < 4000) return; // 本地刚写过：回声/迟快照不抢用户刚选的值
        if (document.documentElement.dataset.theme === theme && !opts.force) return; // 同值零动作（不重toast）
        applyTheme(theme, opts.announce === true);
      }
      // SNAPSHOT 初载对齐＋SETTINGS_UPDATED 即时跟随（帧总线订阅——地基唯一 WS 的全帧面）
      window.__ccDeck005Frames?.subscribe((ev) => {
        if (!ev || ev.kind !== "frame" || !ev.frame) return;
        const f = ev.frame;
        if (f.type === "SNAPSHOT" && f.payload && typeof f.payload.settings === "object" && f.payload.settings) {
          themeSyncApply(f.payload.settings.theme); // 首帧先本地后快照：null=未表态不动本地
        } else if (f.type === "SETTINGS_UPDATED" && f.payload) {
          themeSyncApply(f.payload.theme, { announce: true }); // 他端切换→本端跟随出提示（本端回声已被 4s 窗吃掉）
        }
      });

      function applyCardDensity(density, announce = false) {
        const next = ["compact", "standard", "relaxed"].includes(density) ? density : "standard";
        document.body.dataset.cardDensity = next;
        try { localStorage.setItem("cc-deck-card-density", next); } catch (_) {}
        document.querySelectorAll("[data-card-density-option]").forEach((button) => {
          button.classList.toggle("active", button.dataset.cardDensityOption === next);
          button.setAttribute("aria-pressed", String(button.dataset.cardDensityOption === next));
        });
        if (announce) showToast(`卡片密度：${({ compact: "紧凑", standard: "标准", relaxed: "宽松" })[next]}`);
      }

      function wireCardDensityControls(root = document) {
        root.querySelectorAll("[data-card-density-option]").forEach((button) => {
          button.setAttribute("aria-pressed", String(button.dataset.cardDensityOption === document.body.dataset.cardDensity));
        });
      }

      // ===== W-UIPOLISH4 件十六（2026-10-12 用户方案）：字号调试临时面板 =====
      // 5 滑杆按类 override --fs-* token：body inline style（压过密度档=调试语义可接受），
      // localStorage 持久（ccd-fs-debug），不进 token 源码；调参结果由 PM 固化回 token 后
      // 面板退役。默认值=回退后的原始档（与 token 源保持同步，见 --fs-* 定义处注释）。
      const FS_DEBUG = {
        msg:   { label: "消息内容", tokens: ["--fs-A"], def: 14 },
        title: { label: "卡片标题", tokens: ["--srow-name-size", "--fs-A-item"], def: 15 },
        desc:  { label: "卡片描述", tokens: ["--srow-sub-size", "--fs-B"], def: 12 },
        ui:    { label: "界面 UI",  tokens: ["--fs-C", "--fs-D", "--fs-E"], def: 11 },
        mono:  { label: "等宽代码", tokens: ["--fs-F"], def: 12 },
      };
      const FS_DEBUG_KEY = "cc-deck-005-fs-debug";
      function fsDebugStore() {
        try { const v = JSON.parse(localStorage.getItem(FS_DEBUG_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
      }
      function applyFsDebug() { // boot + 每次 input/reset 后调用；越界/缺省=清 inline 回 token 源
        const saved = fsDebugStore();
        for (const key of Object.keys(FS_DEBUG)) {
          const px = Number(saved[key]);
          const ok = Number.isFinite(px) && px >= 10 && px <= 22;
          for (const tok of FS_DEBUG[key].tokens) {
            if (ok) document.body.style.setProperty(tok, px + "px");
            else document.body.style.removeProperty(tok);
          }
        }
      }
      function wireFsDebugPanel(root = document) { // 面板（重）建后回填滑杆位
        const saved = fsDebugStore();
        for (const key of Object.keys(FS_DEBUG)) {
          const input = root.querySelector('[data-settings-panel="general"] [data-fs-slider="' + key + '"]');
          if (!input) continue;
          const val = root.querySelector('[data-settings-panel="general"] [data-fs-val="' + key + '"]');
          const px = Number(saved[key]);
          input.value = String(Number.isFinite(px) ? px : FS_DEBUG[key].def);
          if (val) val.textContent = input.value + "px";
        }
      }
      document.addEventListener("input", (ev) => { // 滑杆实时生效（range 拖动逐档回调）
        const input = ev.target && ev.target.closest ? ev.target.closest("[data-fs-slider]") : null;
        if (!input) return;
        const key = input.dataset.fsSlider;
        if (!FS_DEBUG[key]) return;
        const px = Math.max(10, Math.min(22, Math.round(Number(input.value) || FS_DEBUG[key].def)));
        const saved = fsDebugStore();
        if (px === FS_DEBUG[key].def) delete saved[key]; else saved[key] = px; // 回默认=不落 override
        try { localStorage.setItem(FS_DEBUG_KEY, JSON.stringify(saved)); } catch {}
        applyFsDebug();
        const val = document.querySelector('[data-fs-val="' + key + '"]');
        if (val) val.textContent = px + "px";
      });
      document.addEventListener("click", (ev) => { // 本项重置 / 全部重置
        const one = ev.target && ev.target.closest ? ev.target.closest("[data-fs-reset-one]") : null;
        if (one) {
          const key = one.dataset.fsResetOne;
          if (FS_DEBUG[key]) {
            const saved = fsDebugStore();
            delete saved[key];
            try { localStorage.setItem(FS_DEBUG_KEY, JSON.stringify(saved)); } catch {}
            applyFsDebug(); wireFsDebugPanel(document);
          }
          return;
        }
        if (ev.target && ev.target.closest && ev.target.closest("[data-fs-reset-all]")) {
          try { localStorage.removeItem(FS_DEBUG_KEY); } catch {}
          applyFsDebug(); wireFsDebugPanel(document);
        }
      });
      applyFsDebug(); // boot：恢复上次调试值（本脚本在 body 尾，document 已就绪）

      let tablistSequence = 0;

      function wireSegmentTabSemantics(buttons, panes) {
        const tablist = buttons[0]?.parentElement;
        if (!tablist || tablist.dataset.ariaTabsReady) return;
        tablist.dataset.ariaTabsReady = "1";
        tablist.setAttribute("role", "tablist");
        const prefix = `tablist-${++tablistSequence}`;
        buttons.forEach((button, index) => {
          const pane = panes[index];
          const tabId = button.id || `${prefix}-tab-${index + 1}`;
          const panelId = pane?.id || `panel-${prefix}-${index + 1}`;
          button.id = tabId;
          button.setAttribute("role", "tab");
          button.setAttribute("aria-controls", panelId);
          button.tabIndex = -1;
          if (pane) {
            pane.id = panelId;
            pane.setAttribute("role", "tabpanel");
            pane.setAttribute("aria-labelledby", tabId);
          }
        });
        buttons.forEach((button, index) => {
          button.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return; // #B3-6 修饰键组合让位全局键链（Alt/Ctrl+←→ 是切数据源，旧壳 #67 同口径）
            event.preventDefault();
            const direction = event.key === "ArrowRight" ? 1 : -1;
            const nextIndex = (index + direction + buttons.length) % buttons.length;
            buttons[nextIndex].click();
            buttons[nextIndex].focus();
          });
        });
        function activateTab(index) {
          buttons.forEach((button, buttonIndex) => {
            const active = buttonIndex === index;
            button.setAttribute("aria-selected", String(active));
            button.tabIndex = active ? 0 : -1;
          });
          panes.forEach((pane, paneIndex) => pane?.setAttribute("aria-hidden", String(paneIndex !== index)));
        }
        return activateTab;
      }

      function wireSegmentTabs(buttons, panes, activeIndex = 0) {
        const activateAriaTab = wireSegmentTabSemantics(buttons, panes);
        const activate = (index) => {
          buttons.forEach((button, buttonIndex) => button.classList.toggle("active", buttonIndex === index));
          panes.forEach((pane, paneIndex) => pane.classList.toggle("active", paneIndex === index));
          activateAriaTab?.(index);
        };
        buttons.forEach((button, index) => button.addEventListener("click", () => activate(index)));
        activate(activeIndex);
      }

      // FB6 检查器恢复+外扩：折叠态与拖宽值按屏持久化（localStorage），载入即还原；
      // 左沿 resizer 拖拽调宽 260-640px。W-NOVAUI ③：宽度落点从 grid 内联列宽改 --inspector-w
      // 变量（浮层化后 screen 只有两列，inspector 宽由自身 width 承载；collapsed 类 42px 覆盖）
      function inspectorStateKey(screen) { return "cc-deck-005-inspector-" + (screen.id || "x"); }
      function inspectorWidthKey(screen) { return "cc-deck-005-inspector-w-" + (screen.id || "x"); }
      function applyInspectorWidth(screen) {
        let w = null;
        try { w = Number(localStorage.getItem(inspectorWidthKey(screen))); } catch (_) {}
        if (Number.isFinite(w) && w >= 260 && w <= 640) screen.style.setProperty("--inspector-w", Math.round(w) + "px");
        else screen.style.removeProperty("--inspector-w");
      }
      function setInspectorCollapsed(screen, collapsed) {
        const inspector = screen.querySelector(".inspector");
        if (!inspector) return;
        screen.classList.toggle("inspector-collapsed", collapsed);
        inspector.classList.toggle("collapsed", collapsed);
        if (!collapsed) applyInspectorWidth(screen); // 展开回放记忆宽；收起只切类（整块 display:none）
        // 件六：两态把手文案恒定（收起钮 ›/展开把手 ‹——箭头指向=面板移动方向），
        // 不再随态切换文案（两钮本就各自只在自己态显形）
      }

      function applyInspectorBreakpoint() {
        // 件六：默认语义反转——所有域第四列默认收起；localStorage 记过 "expanded"（用户
        // 展开过）才展开。旧键 "collapsed" 语义兼容（仍收起）
        desktopScreens.forEach((screen) => {
          setInspectorCollapsed(screen, screen.dataset.inspectorManual !== "expanded");
        });
      }

      function initInspectors() {
        desktopScreens.forEach((screen) => {
          const inspector = screen.querySelector(".inspector");
          if (!inspector) return;
          try { if (localStorage.getItem(inspectorStateKey(screen)) === "expanded") screen.dataset.inspectorManual = "expanded"; } catch (_) {} // 件六：只认展开记忆，默认收起
          // 件六：两态把手都挂 screen（inspector overflow:hidden 会裁骑缝负偏移）——
          // 收起钮经 --inspector-w 变量贴面板左缘（拖宽实时跟随），展开把手贴 screen 右缘
          const button = document.createElement("button");
          button.className = "inspector-toggle";
          button.type = "button";
          button.dataset.inspectorToggle = "true";
          button.textContent = "›"; // 面板将向右收起退出
          button.title = "收起证据检查器";
          button.setAttribute("aria-label", button.title);
          screen.appendChild(button);
          // 复用 [data-inspector-toggle] 地基全局委托（免新增监听），仅收起态由 CSS 显形
          const expand = document.createElement("button");
          expand.className = "inspector-expand";
          expand.type = "button";
          expand.dataset.inspectorToggle = "true";
          expand.textContent = "‹"; // 面板将向左展开进入
          expand.title = "展开证据检查器";
          expand.setAttribute("aria-label", expand.title);
          screen.appendChild(expand);
          const resizer = document.createElement("div"); // FB6 外扩
          resizer.className = "inspector-resizer";
          resizer.title = "拖动调整检查器宽度";
          resizer.addEventListener("pointerdown", (ev) => {
            if (inspector.classList.contains("collapsed")) return;
            ev.preventDefault();
            const startX = ev.clientX;
            const startW = inspector.getBoundingClientRect().width;
            try { resizer.setPointerCapture(ev.pointerId); } catch (_) {}
            const onMove = (e) => {
              const w = Math.max(260, Math.min(640, startW - (e.clientX - startX)));
              screen.style.setProperty("--inspector-w", Math.round(w) + "px");
            };
            const onUp = () => {
              resizer.removeEventListener("pointermove", onMove);
              resizer.removeEventListener("pointerup", onUp);
              try { localStorage.setItem(inspectorWidthKey(screen), String(Math.round(inspector.getBoundingClientRect().width))); } catch (_) {}
            };
            resizer.addEventListener("pointermove", onMove);
            resizer.addEventListener("pointerup", onUp);
          });
          inspector.prepend(resizer);
        });
        applyInspectorBreakpoint();
        window.addEventListener("resize", applyInspectorBreakpoint);
      }

      // W-TOPBAR ⑤：第二列拖宽——queue 右缘 7px 把手，横向拖实时调宽（钳 180-420px），
      // 宽度按屏记忆（localStorage），双击把手恢复默认 327px（W-TOPBAR ⑧：rail 62px 之半
      // +31px，用户拍板加宽）。有第二列的屏（会话/团队等
      // 带列表列的域）统一生效；落点与 inspector 拖宽同范式（屏级 CSS 变量 + pointer capture）
      function queueWidthKey(screen) { return "cc-deck-queue-w-shared"; } /* #201⑨：分域键→全域单键（一列宽调整全域生效；旧分域键自然废弃不迁移） */
      function applyQueueWidth(screen) {
        let w = null;
        try { w = Number(localStorage.getItem(queueWidthKey(screen))); } catch (_) {}
        if (Number.isFinite(w) && w >= 235 && w <= 420) screen.style.setProperty("--queue-w", Math.round(w) + "px"); // W-V8R 批7：下限 327→235（v8 列表栏 235px；旧记忆 <235 视为无效回默认 235）
        else screen.style.removeProperty("--queue-w");
      }
      function initQueueResizers() {
        document.querySelectorAll(".desktop-screen").forEach((screen) => {
          const queue = screen.querySelector(".queue");
          if (!queue) return;
          applyQueueWidth(screen);
          const resizer = document.createElement("div");
          resizer.className = "queue-resizer";
          resizer.title = "拖动调整列表宽度 · 双击恢复默认";
          resizer.addEventListener("pointerdown", (ev) => {
            ev.preventDefault();
            try { resizer.setPointerCapture(ev.pointerId); } catch (_) {}
            const onMove = (e) => {
              const w = Math.max(327, Math.min(420, e.clientX - screen.getBoundingClientRect().left)); // ⑧ 下限同步默认 327
              screen.style.setProperty("--queue-w", Math.round(w) + "px");
            };
            const onUp = () => {
              resizer.removeEventListener("pointermove", onMove);
              resizer.removeEventListener("pointerup", onUp);
              try { localStorage.setItem(queueWidthKey(screen), String(parseInt(getComputedStyle(screen).getPropertyValue("--queue-w")) || queue.getBoundingClientRect().width)); } catch (_) {}
            };
            resizer.addEventListener("pointermove", onMove);
            resizer.addEventListener("pointerup", onUp);
          });
          resizer.addEventListener("dblclick", () => {
            screen.style.removeProperty("--queue-w");
            try { localStorage.removeItem(queueWidthKey(screen)); } catch (_) {}
          });
          screen.append(resizer); // 挂 screen 层：域脚本 replaceChildren 重建 queue 不丢把手
        });
      }


      function showToast(message) {
        const mode = document.querySelector("#stage-mobile.active") ? "mobile" : "desktop";
        const host = document.querySelector(mode === "mobile" ? ".mobile-frame" : ".desktop-frame");
        if (host && toast.parentElement !== host) host.append(toast);
        toast.textContent = message;
        toast.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.classList.remove("show"), 2200);
      }

      function setMode(mode) {
        closeTransientOverlays();
        Object.entries(stages).forEach(([key, stage]) => stage.classList.toggle("active", key === mode));
        const host = document.querySelector(mode === "mobile" ? ".mobile-frame" : ".desktop-frame");
        if (host && toast.parentElement !== host) host.append(toast);
      }

      let lastNonSettingsDomain = "session"; // FB9：设置 queue × 的返程票
      function setDesktopDomain(domain) {
        closeTransientOverlays();
        // W-NOVAUI ④：FB20 隐藏期兜底随开关退役——rail 项目入口恒显，project 域直达不再改写
        if (domain !== "settings") lastNonSettingsDomain = domain;
        const screen = document.querySelector(`#d-${domain}`);
        if (!screen) return;
        desktopScreens.forEach((item) => item.classList.toggle("active", item === screen));
        railButtons.forEach((button) => button.classList.toggle("active", button.dataset.domain === domain));
        // B16 域切换 toast 退役：rail 高亮已是即时可瞥反馈，弹toast 反遮内容
        // W-WBARSLIM（1109 三路裁决案② D10 下沉）：renderWindowbarHint 域切换重渲随 hint 位退役——各域提示真路径=第三列 head-sub/横幅直写（session [data-sub-dir]/team head-sub meta/project bootBanner），不再经顶栏集中路由。
      }

      // ---------- FB2 hint 集中路由——W-WBARSLIM（1109 三路裁决案② D10 下沉）退役 ----------
      // windowbar 瘦身为纯 chrome 条后 hint 域提示位退役（C 路 1109 实证死位：session 已走
      // 第三列 head（W-TOPBAR ②/W-UIFB ③ 合并裁决 head-sub）；team/project 内容本就在各域
      // 第三列头/横幅在场=原写点重复投递）。windowbarHintStore/renderer/__ccDeck005SetWindowbarHint
      // 跨块写点（bridge-core×3/team×1/session×1/settings×1）全数清退，grep 零残留为验收点。
      window.__ccDeck005SourceDisplayName = sourceDisplayName; // W-UIFB ①：跨块消费（head 源徽标「本机」同口径）

      function openMobileRoot(root) {
        const target = document.querySelector(`#m-${root}`);
        if (!target) return;
        mobileReturn = root;
        document.querySelectorAll(".mobile-screen").forEach((screen) => screen.classList.toggle("active", screen === target));
        document.querySelectorAll(".mobile-nav [data-mobile-root]").forEach((button) => button.classList.toggle("active", button.dataset.mobileRoot === root));
        if (root === "inbox") {
          const list = target.querySelector(".mobile-content");
          if (list) list.scrollTop = 0;
        }
      }

      const engineIconFor = (engineClass = "") => engineClass === "claude" ? "chat" : engineClass === "codex" ? "code" : engineClass === "trae" ? "sliders" : "server";
      const engineBadgeMarkup = (item) => window.__ccDeck005EngineBadgeHtml // UI 精修二批：品牌单表借道（旧 sprite 降级兜底）
              ? window.__ccDeck005EngineBadgeHtml(item.engineClass, item.engine)
              : `<span class="engine-badge ${item.engineClass}"><svg class="engine-icon" aria-hidden="true"><use href="#icon-${engineIconFor(item.engineClass)}"></use></svg>${item.engine}</span>`;

      // FB19 源色块（地基同款）：按源名哈希取色，与 B2 会话卡同一套八色环
      const sessionSourcePalette = ["#3E8E7E", "#5B8FA8", "#8A7AB5", "#A8763E", "#7D9A3C", "#B55F7A", "#4E85C0", "#9A8A4E"];
      const sessionSourceColor = (source) => {
        const s = String(source || "");
        if (!s) return "var(--source)";
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
        return sessionSourcePalette[h % sessionSourcePalette.length];
      };
      // UIPOLISH2 件一（2026-10-11 用户拍板）：会话卡头像底色改引擎品牌色淡彩（方圆打架根治的另一半——
      // 形状圆形化在 CSS，颜色在此）。engineClass → --engine-* token 直映；未知引擎回落源色八色环。
      // 与 B2 端 myCardMarkup 的 b2AvaColor 逐字节同构（两渲染路径 DOM 必须一致，observer 完整性检查依赖）
      // rebase 作用域修：本段（件E 源徽章/卡渲染 helper 族）原基线作用域内有 esc，dev
      // 重构后 esc 仅存于 :1390/:1699 嵌套域——块首自持定义（与彼处逐字符同款）
      const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
      const sessionAvaColor = (item) => ({
        claude: "var(--engine-claude)", codex: "var(--engine-codex)", trae: "var(--engine-trae)",
        qwen: "var(--engine-qwen)", codebuddy: "var(--engine-codebuddy)", zcode: "var(--engine-zcode)",
      }[item.engineClass] || sessionSourceColor(item.source));
      const sessionCtaMarkup = (item) => item.tagClass === "action" || item.tagClass === "danger" ? `<button type="button" class="srow-cta">处理</button>` : "";
      // W-WINPAIR-R6 件九：源徽章带 FB19 八色环源色（同名恒色——与头像回落色同环）；单源隐藏由
      // body[data-source-count="1"] CSS 管（B2 渲染拍维护，聚合两源自 >1 显形）
      const sourceBadgeMarkup = (item) => `<span class="source-badge" style="color:${sessionSourceColor(item.source)};border-color:${sessionSourceColor(item.source)};background:var(--identity-bg);background:color-mix(in srgb, ${sessionSourceColor(item.source)} 14%, transparent)">${item.source}</span>`; // 件E 徽章配色 1117 用户令移除（data-src-slug 随退）；P1-1：内联面同模式收敛——静态兜底在前（.source-badge 类同值 var(--identity-bg)，旧内核 parse 期丢 color-mix 后显式回退不再依赖类层）
      const renderSessionCard = (item, variant) => variant === "mobile" ? `<div class="mobile-card${item.primary ? " primary" : ""}" data-open-detail="${item.id}"><div class="row"><span class="avatar ${item.avatar}"><svg class="icon-status" aria-hidden="true"><use href="#icon-${item.icon}"></use></svg></span><strong>${item.title}</strong></div><p>${item.summary}</p><div class="identity-cluster">${item.tag ? `<span class="tag ${item.chipClass}">${item.tag}</span>` : ""}${engineBadgeMarkup(item)}${sourceBadgeMarkup(item)}</div></div>` : `<div class="queue-card${item.selected ? " selected" : ""}" data-session-card="${item.id}"><span class="srow-ava" style="--srow-ava-c:${sessionAvaColor(item)}">${(item.title || "·").trim().charAt(0).toUpperCase()}<i class="status-dot ${item.status}"></i></span><span class="srow-main"><span class="srow-r1"><strong title="${item.title}">${item.title}</strong>${item.time ? `<time class="srow-time">${item.time}</time>` : ""}</span><span class="srow-r2"><span class="srow-r2-t">${item.summary}</span>${item.status === "working" ? `<span class="srow-sec" data-work-sec="${item.workSecs || 0}">${item.workSecs || 0}s</span>` : ""}</span>${item.tag || item.source || item.pinned ? `<span class="srow-r3">${item.pinned ? `<span class="tag pin-flag">置顶</span>` : ""}${item.tag ? `<span class="tag ${item.chipClass}">${item.tag}</span>` : ""}${sourceBadgeMarkup(item)}</span>` : ""}</span>${sessionCtaMarkup(item)}</div>`;

function connectLan(ctx) {
  const cfg = ctx.cfg;
  if (!cfg.wsUrl || !cfg.token) { ctx.status = "offline"; ctx.statusText = "未配置"; ctx.failKind = "none"; setConn(ctx, "offline", "未配置"); return; }
  clearTimeout(ctx.reconnectTimer);
  const url = cfg.wsUrl + "?token=" + encodeURIComponent(cfg.token);
  setConn(ctx, "connecting", "连接中");
  try { ctx.ws && ctx.ws.close(); } catch {}
  const w = new WebSocket(url);
  ctx.ws = w;
  if (viewSource() !== "cloud") window.__ccDeck005MainWs = w; // #143 盲评A-1 止血：主连接标记——B4 桥命令通道固定走此 socket（ACK 回主连接，不再借道 B2 串台弹错）；W-WINPAIR-R2：云视角时命令面归云 shim，本机建连不抢
  window.__ccDeck005Frames.emit({ kind: "ws", state: "connecting", source: "lan" }); // #150 R2：建连即广播 connecting（桥恢复 connecting/online/offline 三态，消除 R1 遗留重连窗口显未连接）
  clearTimeout(ctx.lanHsTimer);
  ctx.lanHsTimer = setTimeout(() => {
    ctx.lanHsTimer = 0;
    if (ctx.ws !== w || w.readyState !== WebSocket.CONNECTING) return;
    try { w.close(); } catch {}
    setConn(ctx, "offline", "连接超时", "transport");
    scheduleReconnect(ctx);
  }, 8000);
  w.onopen = () => {
    if (ctx.ws !== w) return;
    clearTimeout(ctx.lanHsTimer); ctx.lanHsTimer = 0;
    ctx.reconnectDelay = RETRY_BASE_MS; // #40web 连上即归零退避
    linkQ.onOpen("lan"); // [W-LINKQUALITY] 段①记账：首连/断后恢复（downtime+attempts 随补报上行）
    setConn(ctx, "online", "已连接");
    syncTeamBind(); // #143 Leader 接线（B3-C3）：注入命令 Promise 通道；W-WINPAIR-R2：并行多源下按视角源在线性统一绑定
    window.__ccDeck005Frames.emit({ kind: "ws", state: "open", source: "lan" }); // #150 R1：总线广播连接事件（桥 connection→online）
  };
  w.onclose = (ev) => {
    if (ctx.ws !== w) return;
    clearTimeout(ctx.lanHsTimer); ctx.lanHsTimer = 0;
    linkQ.onDrop("lan", "close", ev && ev.code); // [W-LINKQUALITY] 段①记账+attempts 计数（重试轮每 close 递增，open 归零）
    // [W-LINKQUALITY] 端上反馈：干转改「重连中（已尝试 N 次）」——断连可见不再是静默 offline
    const tries = linkQ.attempts("lan");
    setConn(ctx, "offline", tries > 1 ? "重连中 · 已尝试 " + tries + " 次" : "已断开 · 重连中", "transport");
    syncTeamBind(); // #143 Leader 接线：离线禁决议 + 飞行中命令判未达（可重试）；W-WINPAIR-R2 统一口径
    window.__ccDeck005Frames.emit({ kind: "ws", state: "close", source: "lan" }); // #150 R1：先广播断开（订阅者先结算飞行命令），再排重连
    scheduleReconnect(ctx);
  };
  w.onerror = () => {};
  w.onmessage = (ev) => {
    if (ctx.ws !== w) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "COMMAND_ACK") Team.onAck(msg.payload || msg); // #143 Leader 接线（B3-C4）：ACK 消费；#150 R1 不再 return——ACK 同帧进总线，桥侧 ackWaiters 在总线结算
    else {
      if (msg.seq !== undefined) ctx.lastSeq = Math.max(ctx.lastSeq, msg.seq);
      onEvent(ctx, msg); // halfconn：_lastFrameAt 刷新内聚于 onEvent（地基帧统一入口）
    }
    window.__ccDeck005Frames.emit({ kind: "frame", frame: msg, source: "lan" }); // #150 R1 帧总线：地基唯一持连，原始帧（含 COMMAND_ACK）统一 fan-out，域脚本不再各自分接；W-WINPAIR-R2 带 source 标记（订阅方按视角门控）
  };
}


      function closeRowMenu() {
        document.querySelector("#row-menu")?.classList.remove("open");
      }

      function closeTransientOverlays() {
        closeRowMenu();
        document.querySelectorAll(".artifact-sheet-backdrop.open, .source-menu.open, .artifact-menu.open").forEach((overlay) => {
          overlay.classList.remove("open");
          overlay.closest(".source-switcher")?.querySelector("[data-source-trigger]")?.setAttribute("aria-expanded", "false");
        });
        document.querySelectorAll("[data-pair-pop], [data-pair-back]").forEach((el) => el.remove()); // W-NOVAFIX B1 配对弹窗随 Esc/切域收口
        document.querySelectorAll("[data-add-pop], [data-add-back]").forEach((el) => el.remove()); // W-WINPAIR 添加服务器弹窗同口径收口
        document.querySelectorAll("[data-filter-pop]").forEach((el) => el.remove()); // FB17 筛选浮菜单同口径收口
        document.querySelectorAll("#b2-create-pop, [data-create-back]").forEach((el) => el.remove()); // B10 新建弹窗同口径收口（B2 域 IIFE 内函数，地基直删 DOM 免耦合）
        document.querySelectorAll("[data-source-trigger][aria-expanded='true']").forEach((trigger) => trigger.setAttribute("aria-expanded", "false"));
        window.__ccDeck005NotifyPanel?.close(); // #119 通知弹窗随 Esc/切域/切形态统一收口
      }

      // ---------- W-NOVAFIX B3b/c：source-menu 接线（此前只有静态壳无开合） ----------
      // trigger 开合 / 选项切换 / 模式切换 / 管理入口跳设置；source-badge 胶囊与 Ctrl+K / ⌘K
      // 同入此浮层（快速切换）。活动舞台优先（桌面 windowbar / 各移动屏 sourcebar 各一份壳）。
      function activeSourceSwitcher() {
        const stage = document.querySelector(".mode-stage.active") || document;
        return stage.querySelector(".source-switcher [data-source-menu]")?.closest(".source-switcher")
          || document.querySelector(".desktop-frame .source-switcher [data-source-menu]")?.closest(".source-switcher")
          || null;
      }
      // W-WBARSLIM 遗产（菜单防裁）：.queue 容器 overflow:hidden 会横向裁掉 276px 下拉，
      // 该宿主开菜单时改 fixed 定位（trigger rect 实算坐标）；W-SRCPILL 回迁后宿主=windowbar，
      // 此分支现况恒早退（守卫留兜底不删）；windowbar/mobile 宿主维持原 absolute。
      function placeSourceMenu(menu) {
        if (!menu.closest(".queue")) return;
        const trigger = menu.closest(".source-switcher")?.querySelector("[data-source-trigger]");
        if (!trigger) return;
        const r = trigger.getBoundingClientRect();
        menu.style.position = "fixed";
        menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 284)) + "px";
        menu.style.top = (r.bottom + 8) + "px";
        menu.style.zIndex = "80";
      }
      function openSourceMenu() {
        closeTransientOverlays();
        const switcher = activeSourceSwitcher();
        if (!switcher) return;
        const menu = switcher.querySelector("[data-source-menu]");
        menu?.classList.add("open");
        if (menu) placeSourceMenu(menu); // W-WBARSLIM 遗产：.queue 内宿主 fixed 防裁（现宿主=windowbar，恒早退兜底）
        switcher.querySelector("[data-source-trigger]")?.setAttribute("aria-expanded", "true");
      }
      function closeSourceMenu(switcher) {
        switcher?.querySelector("[data-source-menu]")?.classList.remove("open");
        switcher?.querySelector("[data-source-trigger]")?.setAttribute("aria-expanded", "false");
      }

      // ---------- FB1 source-menu 浮窗完整性：真实源名/连接态/摘要从 B4 桥同步到全部壳 ----------
      // （windowbar + 四条移动 sourcebar；静态壳里的「当前源 / —」占位到此退役）
      // W-UIFB ①：trigger 胶囊重做——内容只留源名+连接图标（摘要/⌄ 退役），图标四态
      function sourceDotClass(state) {
        return state === "online" ? "status-connected" : state === "connecting" ? "status-reconnecting" : "status-disconnected";
      }
      function sourceConnClass(state) {
        return state === "online" ? "conn-on" : state === "connecting" ? "conn-wait" : state === "unconfigured" ? "conn-idle" : "conn-fail";
      }
      // W-UIFB ①：源名展示口径——桌面壳 location.host 即本机 relay（tauri.localhost 等），展示「本机」；
      // W-WINPAIR-R7②：源改名表（原始 relay_name→用户命名，localStorage 持久）全链跟随——
      // 顶栏胶囊/源列表/会话卡源徽章/设置页云桥行都经此映射，新名即显
      const SOURCE_NAMES_KEY = "cc-deck-005-source-names";
      function sourceNameOverrides() {
        try { return JSON.parse(localStorage.getItem(SOURCE_NAMES_KEY) || "{}") || {}; } catch { return {}; }
      }
      function setSourceNameOverride(rawName, displayName) {
        const map = sourceNameOverrides();
        const k = String(rawName || "");
        if (!k) return;
        if (displayName && String(displayName).trim()) map[k] = String(displayName).trim().slice(0, 40);
        else delete map[k];
        try { localStorage.setItem(SOURCE_NAMES_KEY, JSON.stringify(map)); } catch {}
      }
      function sourceDisplayName(name) {
        const n = String(name || "");
        if (/^(tauri\.localhost|localhost|127\.0\.0\.1)(:|$)/.test(n)) return "本机";
        const overrides = sourceNameOverrides();
        return (Object.prototype.hasOwnProperty.call(overrides, n) && overrides[n]) || n;
      }
      // W-UIFB ①：连接图标（旧版 connChip 线条电脑图标同形移植）注入 trigger 壳。
      // W-STATUSBAR-OVERHAUL 曾改桌面 windowbar 壳纯状态点（CSS 渲染 7px 圆点，绿/琥珀/灰）、
      // SVG 只注入移动 sourcebar 壳——用户 1102 实锤推翻：桌面壳也用电脑图标，此后全壳统一
      // 注入本 SVG（状态色随 sourceDotClass/sourceConnClass）。
      const SOURCE_CONN_SVG = '<svg viewBox="0 0 16 13" width="13" height="11" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.2" y="1.5" width="13.6" height="9" rx="1.6"/><path d="M5.5 12.5h5" stroke-linecap="round"/></svg>';
      document.querySelectorAll("[data-source-conn]").forEach((el) => {
        el.innerHTML = SOURCE_CONN_SVG;
      });
      // halfconn 徽标诚实（1104 用户实锤「显示未连接但消息还在到」）：视角源下行近期
      // （45s，盖 relay 20s 心跳两拍）仍有帧 = 链路半通（重连窗/HTTP 轮询降级/桥中转抖动），
      // 徽标显「重连中」而非「未连接」——状态面不再说谎（上行通不通由发送路径自愈兜底）
      const RECONNECT_GRACE_MS = 45000;
      function sourceDownstreamAlive() {
        const c = viewSource() === "cloud" ? cloudCtx : ctx;
        return !!(c && c._lastFrameAt && Date.now() - c._lastFrameAt < RECONNECT_GRACE_MS);
      }
      // halfconn：帧到达驱动的徽标重渲（节流 2s）——半连接窗口内（offline + 帧仍在到）
      // 胶囊从「未连接」翻「重连中」只靠连接事件刷不到，帧面补一拍（rAF 合帧）
      let _badgeRefreshAt = 0;
      function scheduleConnBadgeRefresh() {
        if (Date.now() - _badgeRefreshAt < 2000) return;
        _badgeRefreshAt = Date.now();
        requestAnimationFrame(() => { try { refreshSourceSwitchers(); } catch {} });
      }
      // halfconn R1（A审 P1-① 补）：45s 到期反向翻转（重连中→未连接）无帧事件可依——
      // 秒针拍（下方 1s interval）检测 alive 态位变化驱动一刷（转发到该 interval 内执行）
      let _halfconnAliveSeen;
      // ---------- CONNV4 批F：源胶囊下拉多源化（1122 用户实锤——三台在线只显示 2 圆+聚合，第 3 台无处显示） ----------
      // 下拉是单云源时代结构（cloudRow 单行承载 cloudCtx 前台指针），批A 只改了设置页源列表卡、
      // 漏改胶囊；批B 池化后此缺口暴露。本批纯 UI 接线：每个已知源一行（acct 同账号+共享库已
      // 配对源），点击走 activateAcctRelay/activateCloudServer 既有切换链（池化=秒切不断后台）。
      // 数据链与设置页 sourceListRows 同源（acctAcctRelays 缓存含离线 online:false + 已配对
      // cloudSharedCloudServers）；排序口径一致：本机→在线同账号（名字序）→离线同账号（灰显）→配对码源。
      // 调用时序注记：本段先于 const acctAcctRelays/ctxPool 定义，但 refreshSourceSwitchers 全部
      // 调用点都在函数体内（IIFE 求值完成后才跑）——TDZ 窗口无调用，直引安全。
      // 下拉行数据装配（纯读）：[{key,choice,dev,id,name,tag,sub,dot,offline}]
      // key=行对账锚（acct:dev / srv:id）；dot 三态入 sourceDotClass；sub=副行（上次在线/会话数/地址）
      // datasrc-B（t-7595391d）：acct 段行装配上收 srcAcctRowData（与 sourceListRows/mobileSourceLaneRows
      // 三口同源——排序/显隐判据单源）；下拉私有装配 connv4fAcctRelayList 直删零残留。
      function connv4fMenuSources() {
        const rows = [];
        for (const r of srcAcctRowData()) {
          const offline = r.offline;
          const pc = ctxPool.get("acct:" + r.dev); // 批B 池内 ctx：已连源显会话数、冷连期显连接中
          const sub = offline ? connLastSeenText(r.ts)
            : pc && pc.status === "online" && pc.hasSnapshot ? String(pc.sessions.size) + " 会话"
            : pc && pc.status === "connecting" ? "连接中…"
            : "同账号 · 点击连接";
          rows.push({ key: "acct:" + r.dev, choice: "acct", dev: r.dev, name: r.name, tag: "账号", tip: SRC_TRUST_TIP.acct, // datasrc-D：下拉 tag title 带通道信任级
            sub, dot: offline ? "offline" : (pc && pc.status === "connecting" ? "connecting" : "online"), offline });
        }
        const servers = cloudSharedCloudServers().filter((s) => s && s.cloud && s.cloud.paired); // 共享库已配对源（未配对条目走设置页输码流，不进下拉）
        for (const s of servers) {
          const isFg = srcServerFacts(s).isFg; // datasrc-B：逐条事实单源（idMatch/isFg/paired 与 sdelServerRows 同源；池化指针语义分岔保留在事实层）
          const disp = sdelDisplayName(s, isFg); // 在线 fg 显对端 relay 名（改名映射同源），否则条目名/地址
          const sub = isFg ? (cloudCtx.status === "connecting" ? "连接中…" : cloudCtx.failKind === "unpaired" ? "未配对 · 输码" : (s.wsUrl ? hostOf(s.wsUrl) : "云桥")) : (s.wsUrl ? hostOf(s.wsUrl) : "未配置");
          rows.push({ key: "srv:" + s.id, choice: "server", id: String(s.id), name: disp, tag: "配对", tip: SRC_TRUST_TIP.pair, // datasrc-D：下拉 tag title 带通道信任级
            sub, dot: isFg ? (cloudCtx.status === "online" ? "online" : cloudCtx.status === "connecting" ? "connecting" : "offline") : "offline", offline: false });
        }
        return rows;
      }
      function refreshSourceSwitchers() {
        const bridge = window.__ccDeck005B4;
        const state = bridge ? bridge.connection : "connecting";
        const online = !!bridge && state === "online" && bridge.hasSnapshot;
        const v = viewSource();
        const cloudLinked = cloudUIOn(); // 云链已激活（决定云桥行是否注入）
        const cloudActive = v === "cloud"; // 视角（决定哪行 active；aggregate 时两行皆非）
        const pairedCloud = (typeof cloudSharedCloudServers === "function" ? cloudSharedCloudServers() : []).filter((s) => s && s.cloud && s.cloud.paired);
        // CONNV4 批F：多源行清单+在场性（acct 在线数——胶囊箭头/聚合行的「有第二源」判据扩容）
        const srcDesired = connv4fMenuSources();
        const acctOnlineCount = srcDesired.filter((d) => d.choice === "acct" && !d.offline).length;
        // fg 源键（行 active 态随视角）：acct 源=cfg.id（"acct:dev"）；服务器源=本位 cfg.id 加 srv: 前缀对齐行键
        const fgSrcKey = v === "cloud" && cloudCtx.cfg ? (cloudCtx.cfg.acct ? String(cloudCtx.cfg.id || "") : (cloudCtx === homeCtx ? "srv:" + String(cloudCtx.cfg.id || "") : "")) : "";
        // W-WINPAIR-R5 件六①：trigger 文本=视角源名（不等快照——云快照滞后时不再恒显「本机」）：
        // cloud→云源名（快照 relay_name 优先，未达显桥地址）；aggregate→「聚合 · 全部源」；local→本机
        let name;
        if (!bridge || state === "unconfigured") name = "＋ 添加";
        else if (v === "aggregate") name = "聚合"; /* W-PILL4 ② 文案简化 */
        else if (v === "cloud") name = (cloudCtx.hasSnapshot && cloudCtx.relayName)
          ? sourceDisplayName(String(cloudCtx.relayName))
          : ((cloudCtx.cfg && cloudCtx.cfg.wsUrl) ? hostOf(cloudCtx.cfg.wsUrl) : "云桥");
        else name = sourceDisplayName(String(bridge.relayName || "relay"));
        const count = bridge && bridge.sessions ? bridge.sessions.size : 0;
        const summary = !bridge || state === "unconfigured" ? "点开菜单添加源" : online ? String(count) + " 会话" : state === "connecting" ? "连接中…" : "已断开 · 自动重连中"; /* W-PILL4 ③：去「· 在线」状态词 */
        document.querySelectorAll(".source-switcher").forEach((switcher) => {
          // W-STATUSBAR-OVERHAUL：桌面 windowbar 壳=状态胶囊（未连接后缀「· 未连接」+
          // 多源下拉箭头）；移动 sourcebar 壳保持旧形态（纯源名）。
          // 宿主沿革（datasrc-strata 收口）：W-WBARSLIM 曾迁会话侧栏头（选择器双写兜底即该代
          // 地层疤）→W-SRCPILL 1109 晚用户实锤回迁 windowbar；现宿主恒在 windowbar 内，单写即足。
          const isBar = !!switcher.closest(".windowbar");
          const multiSource = !!(cloudLinked || pairedCloud.length || acctOnlineCount); /* CONNV4 批F：同账号在线源也是第二源（纯 acct 场景箭头不再缺失） */
          switcher.querySelectorAll("[data-source-dot]").forEach((el) => { el.className = "source-dot " + sourceDotClass(state); });
          switcher.querySelectorAll("[data-source-conn]").forEach((el) => { el.className = "source-conn " + sourceConnClass(state); });
          switcher.querySelectorAll("[data-current-source]").forEach((el) => {
            if (isBar && bridge && state !== "unconfigured" && !online) {
              el.innerHTML = "";
              el.append(document.createTextNode(name));
              const note = document.createElement("span");
              note.className = "src-conn-note";
              note.textContent = sourceDownstreamAlive() ? " · 重连中" : " · 未连接"; // halfconn 徽标诚实：下行仍活不谎报未连接
              el.append(note);
            } else { el.textContent = name; }
          });
          if (isBar) switcher.querySelectorAll("[data-source-trigger]").forEach((tr) => {
            let chev = tr.querySelector(".src-chev");
            if (multiSource && !chev) {
              chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
              chev.setAttribute("class", "icon-inline src-chev");
              chev.setAttribute("aria-hidden", "true");
              const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
              use.setAttribute("href", "#icon-chev-down");
              chev.append(use);
              tr.append(chev);
            } else if (!multiSource && chev) { chev.remove(); }
          });
          // W-WINPAIR 云桥源行 → CONNV4 批F 多源化：单云源时代 cloudRow（cloudCtx 前台指针单行）
          // 退役——每个已知源一行（acct 同账号：在线名字序在前、离线灰显殿后；共享库已配对源
          // 随其后），聚合行殿后。数据全进多源行（老行承载的 fg 指针视角由行 active 态承接）。
          const menu = switcher.querySelector("[data-source-menu]");
          if (menu) {
            const localRow = menu.querySelector('.source-option[data-source-choice="local"]');
            // 多源行对账（data-src-key=acct:dev / srv:id 锚）：源消失即撤行，增改就地更新；
            // 依序插到聚合行/添加钮前（已就位节点 insertBefore=no-op 移动——序漂移自愈）
            let lastSrcRow = null;
            const anchor = menu.querySelector('.source-option[data-source-choice="aggregate"]') || menu.querySelector("[data-source-add]");
            if (localRow && anchor) {
              const byKey = new Map([...menu.querySelectorAll(".source-option[data-src-key]")].map((el) => [el.dataset.srcKey, el]));
              for (const el of byKey.values()) if (!srcDesired.some((d) => d.key === el.dataset.srcKey)) el.remove(); // 登出/删条目→行即撤
              for (const d of srcDesired) {
                let el = byKey.get(d.key);
                if (!el) {
                  el = document.createElement("button");
                  el.className = "source-option";
                  el.type = "button";
                  el.dataset.sourceChoice = d.choice;
                  el.dataset.srcKey = d.key;
                  if (d.dev) el.dataset.srcDev = d.dev;
                  if (d.id) el.dataset.srcId = d.id;
                }
                menu.insertBefore(el, anchor);
                el.innerHTML = '<span class="source-dot ' + sourceDotClass(d.dot) + '"></span><strong>' + esc(d.name) + '</strong>'
                  + (d.offline ? '<span class="tag" title="' + esc(d.sub) + '">离线</span>' : "")
                  + '<span class="tag" title="来源：' + esc(d.tag) + (d.tip ? " · " + esc(d.tip) : "") + '">' + esc(d.tag) + '</span>' // datasrc-D：tag title 带通道信任级（acct/pair）
                  + "<small>" + esc(d.sub) + "</small>";
                el.classList.toggle("src-off", !!d.offline); // 离线灰显仍可点（点击走冷连 ≤3s 现行语义）
                el.classList.toggle("active", v === "cloud" && d.key === fgSrcKey); // 行 active 态随视角（fg 源行亮）
                el.title = d.offline ? d.name + " · 离线 · 点击尝试连接" : d.name + " · 点击切换视角";
                lastSrcRow = el;
              }
            } else {
              menu.querySelectorAll(".source-option[data-src-key]").forEach((el) => el.remove()); // 无本机行锚的异常宿主不留孤儿行
            }
            // W-WINPAIR-R3：聚合=源列表特殊行（与其他源平级平权；test.20 ②——两钮并排退役）。
            // 有第二源（云链激活/共享库已配对源/同账号源在线——批F 扩）才注入——单源聚合无意义
            let aggRow = menu.querySelector('.source-option[data-source-choice="aggregate"]');
            if (cloudLinked || pairedCloud.length || acctOnlineCount) {
              if (!aggRow && localRow) {
                aggRow = document.createElement("button");
                aggRow.className = "source-option";
                aggRow.type = "button";
                aggRow.dataset.sourceChoice = "aggregate";
                aggRow.innerHTML = '<span class="source-dot status-disconnected"></span><strong>聚合</strong>'; /* W-PILL4 ②③：文案简化+small 副行退役 */
                (lastSrcRow || localRow).after(aggRow);
              }
            } else if (aggRow) { aggRow.remove(); aggRow = null; }
            if (aggRow) {
              const bothOn = ctx.status === "online" && (cloudCtx.status === "online" || !cloudLinked);
              /* W-PILL4 ③：small 三态副行退役（计数/「全部源合并展示」/等待提示全去）——只留状态灯 */
              aggRow.querySelector(".source-dot")?.setAttribute("class", "source-dot " + sourceDotClass(bothOn ? "online" : "connecting"));
              aggRow.classList.toggle("active", v === "aggregate");
            }
            if (localRow) {
              // W-WINPAIR-R2：并行保活——本机行连接点显本机链自身状态（不再因视角切走显离线）
              localRow.classList.toggle("active", v === "local");
              localRow.querySelector("strong").textContent = "本机";
              localRow.querySelector("small").textContent = cloudActive ? "点击切回本机" : v === "aggregate" ? "聚合展示中 · 点击回单源" : summary;
              localRow.querySelector(".source-dot")?.setAttribute("class", "source-dot " + sourceDotClass(cloudLinked && cloudActive ? (ctx.status === "online" ? "online" : "offline") : state));
            }
          }
          switcher.querySelectorAll(".source-option[data-source-choice]").forEach((option) => {
            const choice = option.dataset.sourceChoice;
            if (choice === "local" || choice === "aggregate" || option.dataset.srcKey) return; // 本机/聚合/多源行已分别渲染（批F：多源行随 srcKey 锚跳过——不被兜底覆盖文案）
            const strong = option.querySelector("strong");
            const small = option.querySelector("small");
            if (strong) strong.textContent = name;
            if (small) small.textContent = summary;
            option.querySelector(".source-dot")?.setAttribute("class", "source-dot " + sourceDotClass(state));
          });
        });
      }
      // FB1：源显示模式持久化——载入恢复 body 态 + 五壳按钮归位（此前仅点击壳内生效、刷新即丢）
      function initSourceModeState() {
        let saved = null;
        try { saved = localStorage.getItem("cc-deck-005-source-mode"); } catch (_) {}
        const mode = saved === "aggregate" ? "aggregate" : "single";
        document.body.dataset.sourceMode = mode;
        document.querySelectorAll(".source-switcher [data-source-mode]").forEach((el) => el.classList.toggle("active", el.dataset.sourceMode === mode));
      }

      // ---------- #158-批4a 外链兜底收口（改动 3）：全文件外链点击统一走此 helper ----------
      // 桌面→ccDeck.openExternal（失败 catch 降级复制）；浏览器→window.open 探路，被拦（返回 null）
      // 再合成 a[target=_blank noopener noreferrer] 点击并复制链接兜底——弹窗拦截器吞掉时用户至少
      // 拿到「链接已复制」反馈。幂等挂 window，消费点（B4 验收单/地基更新与诊断/mobile 下载）点击期解析。
      // W-NOTIFYFIX（1105 用户实锤「打开验收单」死钮）：降级链五段此前后任一段都可能静默——
      // 裸 sharedToast 对 #toast 缺失形态 `if(!t) return` 零反馈、a.click 被吞无感知、壳侧非
      // http(s) 校验静默 Ok（配套 main.rs 已改 Err）。本批纪律：**任何降级都必须可见反馈**
      // ——统一走 bridge toast()（__ccDeck005B4 惰性查节点+错误级样式，release-domain 同款
      // 消费面）+console.error 留痕（devtools/日志侧可查），#toast 缺失兜底 body 直挂。
      if (!window.__ccDeck005OpenUrl) {
        const sharedToast = (msg, isError) => {
          try { console.error("[openUrl]", msg); } catch (_) {}
          const viaBridge = window.__ccDeck005B4 && typeof window.__ccDeck005B4.toast === "function";
          if (viaBridge) { window.__ccDeck005B4.toast(msg, isError ? "error" : undefined); return; }
          // bridge 未就绪兜底（本 helper 幂等挂载先于 B4 暴露的极端时序）：自挂 toast 节点
          let t = document.getElementById("toast");
          if (!t) { t = document.createElement("div"); t.id = "toast"; (document.body || document.documentElement).appendChild(t); }
          t.textContent = (isError ? "⚠ " : "") + msg;
          t.classList.add("show");
          clearTimeout(sharedToast._t);
          sharedToast._t = setTimeout(() => t.classList.remove("show"), 3200);
        };
        const copyLink = async (url) => {
          try { await navigator.clipboard.writeText(url); sharedToast("链接已复制 · 可粘贴到浏览器打开"); return true; }
          catch (e) { sharedToast("打开被拦截 · 链接：" + url, true); return false; }
        };
        window.__ccDeck005OpenUrl = async function openExternalUrl(url) {
          const u = String(url || "");
          if (!/^https?:\/\//i.test(u)) { sharedToast("无效链接（非 http/https）：" + u.slice(0, 80), true); return false; }
          if (window.ccDeck && typeof window.ccDeck.openExternal === "function") {
            // [W-NOTIFYDEAD]（1127 二现）：壳 IPC 悬挂形态（WebView2 消息被吞永不结算——#268
            // Canceled 前科族）await 即永挂：无错无 toast=死钮。6s 竞速超时转「可见失败」——
            // toast+复制兜底，绝不静默。成功路径 resolve 保持零多余 toast（probe-notifyfix B1 锚）。
            let hangTimer = 0;
            try {
              await Promise.race([
                window.ccDeck.openExternal(u),
                new Promise((_, rej) => { hangTimer = setTimeout(() => rej(new Error("open-timeout")), 6000); }),
              ]);
              clearTimeout(hangTimer);
              return true;
            } catch (e) {
              clearTimeout(hangTimer);
              if (e && e.message === "open-timeout") { sharedToast("系统浏览器打开超时（6s 无响应）——链接已转复制，请粘贴到浏览器打开", true); return copyLink(u); }
              sharedToast("系统浏览器打开失败，已转复制兜底：" + (e && e.message ? String(e.message).slice(0, 60) : "?"), true); return copyLink(u);
            }
          }
          let opened = null;
          try { opened = window.open(u, "_blank", "noopener,noreferrer"); } catch (e) { opened = null; }
          if (opened) { try { opened.opener = null; } catch (_) {} return true; }
          // window.open 被拦：合成 a 点击（沙箱禁 window.open 但放行锚点导航的场景）+ 复制兜底
          const a = document.createElement("a");
          a.href = u; a.target = "_blank"; a.rel = "noopener noreferrer";
          document.body.appendChild(a);
          try { a.click(); } catch (e) { sharedToast("锚点导航失败：" + (e && e.message ? String(e.message).slice(0, 60) : "?"), true); }
          a.remove();
          return copyLink(u);
        };
      }

      function setupStubTabs() {
        document.querySelectorAll(".segment-bar, .mobile-detail-tabs, .mobile-team-tabs").forEach((bar) => {
          if (bar.closest(".settings-panel") || bar.closest("#d-settings")) return; // ⑥c-1：设置域已由 setupSettingsDomain 重建六面板，不让位 stub。件十四（2026-10-10）：原排除只查 .settings-panel——设置域 head 的「连接/设备/配对记录」segment-bar 在 workspace-head 不在 panel 内，漏网被 stub 包摄：六面板被裹进 originalPane + 建「×× · 此面板即将开放」占位 pane 与真面板争 body（切连接卡子 tab 再切设置卡 → 别卡第三列显示「即将开放」占位，用户实测复现）；排除补 #d-settings 根修
          const buttons = [...bar.querySelectorAll("button")];
          // W-TABPAGE 修复（R4 断链）：#d-session 的 segment-bar 在 header.workspace-head 内——
          // R4（#128）将会话 head 迁出 .workspace 到 .session-detail 级后，closest(".workspace")
          // 落空 → 本域包摄+wireSegmentTabs 整体跳过 → 四 tab 死钮、任务/输出物/更多内容全数
          // 内联堆进消息流（用户「全都堆在绘画面板上」实锤来源）。补 .session-detail 解析位，
          // 恢复 R4 前的包摄语义（body 仍唯一定位 .workspace-body=#session-body）。
          const host = bar.closest(".workspace, .mobile-screen, .session-detail");
          const body = host?.querySelector(".workspace-body, .mobile-content");
          if (!body || !buttons.length) return;
          const initialIndex = Math.max(0, buttons.findIndex((button) => button.classList.contains("active")));
          const originalPane = document.createElement("div");
          originalPane.className = "workspace-pane";
          originalPane.append(...body.childNodes);
          const panes = buttons.map((button, index) => {
            if (index === initialIndex) return originalPane;
            const pane = document.createElement("div");
            pane.className = "workspace-pane";
            pane.dataset.stub = host.closest("[data-stub]")?.dataset.stub || "B7";
            const placeholder = document.createElement("div");
            placeholder.className = "readonly-banner";
            placeholder.textContent = button.textContent.trim() + " · 此面板即将开放";
            pane.append(placeholder);
            return pane;
          });
          body.replaceChildren(...panes);
          wireSegmentTabs(buttons, panes, initialIndex);
        });
      }

      // ---------- ⑥c-1 设置域 B6：六面板装配（原型 setupSettingsContent 同构）+ 真数据经 B4 桥 ----------
      const SETTINGS_PANELS = ["general", "provider", "connections", "identity", "extensions", "about"];
      const SETTINGS_TITLES = ["通用", "Agent 引擎", "连接与设备", "团队身份模板", "扩展", "关于"];
      const SETTINGS_SUBS = {
        connections: "relay · 云桥 · 已配设备 · 异常项单独处理",
        provider: "六引擎接入 · 状态取自 relay 引擎目录",
        general: "通知 · 显示 · 密度与字号",
        shortcuts: "页面快捷键 · 全局呼出键",
        identity: "角色缺省引擎 · 开团时可逐成员覆盖",
        extensions: "验收 · 登记 · 产物",
        about: "版本 · 检查更新 · 手机 App",
      };
      // FB9：设置开关键统一账——slug 映射（W-NOVAUI ④：project-rail 键随开关退役删除，
      // rail 项目入口恒显不再可配置）
      const SETTINGS_TOGGLE_KEYS = { sound: "notify-sound", notify: "desktop-notify", statusline: "status-line", deliverpop: "deliver-pop" }; /* W-DELIVERQUIET：交付类到达弹窗（缺省关=静默——与族缺省开反向，读经 deliverPopOn） */
      function settingsToggleState(key) {
        const slug = SETTINGS_TOGGLE_KEYS[key] || key;
        try { const v = localStorage.getItem("cc-deck-005-" + slug); return v === null ? true : v !== "0"; } catch (_) { return true; }
      }
      // W-DELIVERQUIET（1109 用户实锤「右下角老是弹」）：dispatch 交付类到达 FX（OS 弹窗+短滴）
      // 缺省静默——高密度收割期「worker 已交付 · 待收割」弹窗轰炸根治；信息不丢（通知面板照常
      // 累积+未读标+铃铛摆动）。缺省关与 toggle 族缺省开反向：显式 === "1" 才开（勿走
      // settingsToggleState——它缺省 true 会复活轰炸）。
      function deliverPopOn() {
        try { return localStorage.getItem("cc-deck-005-deliver-pop") === "1"; } catch (_) { return false; }
      }
      // 件G：会话卡状态行开关（默认开）——html[data-statusline] 消费（base.css 件G 段）
      try { document.documentElement.setAttribute("data-statusline", settingsToggleState("statusline") ? "on" : "off"); } catch (_) {}
      // FB9 通知反馈：短滴声（WebAudio 合成，零外部资源）+ 桌面通知（权限授予才弹，静音防与 OS 双响）
      let dingCtx = null;
      function playNotifyDing() {
        try {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          dingCtx = dingCtx || new AC();
          if (dingCtx.state === "suspended") void dingCtx.resume();
          const t0 = dingCtx.currentTime;
          const gain = dingCtx.createGain();
          gain.gain.setValueAtTime(0.0001, t0);
          gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.5);
          gain.connect(dingCtx.destination);
          [880, 1174.66].forEach((freq, i) => {
            const osc = dingCtx.createOscillator();
            osc.type = "sine";
            osc.frequency.value = freq;
            osc.start(t0 + i * 0.12);
            osc.stop(t0 + 0.5);
            osc.connect(gain);
          });
        } catch (_) {}
      }
      async function ensureNotifyPermission() {
        if (!("Notification" in window)) { showToast("此环境不支持桌面通知"); return; }
        if (Notification.permission === "default") { try { await Notification.requestPermission(); } catch (_) {} }
        if (Notification.permission !== "granted") showToast("桌面通知权限未授予 · 可在浏览器站点权限里开启");
      }
      function desktopNotifyText(title, body) {
        if (!settingsToggleState("notify")) return;
        if (!("Notification" in window) || Notification.permission !== "granted") return;
        try { new Notification(String(title || "CC Deck"), { body: String(body || "").slice(0, 120), silent: true, tag: "cc-deck-notify" }); } catch (_) {}
      }
      window.__ccDeck005NotifyFx = { ding: playNotifyDing, desktop: desktopNotifyText, soundOn: () => settingsToggleState("sound"), deliverPop: deliverPopOn };
      // FB10 界面字号：四档（小/标准/大/特大），body 属性 + CSS --ui-scale 落位（W-UIFIX C：
      // 纯排版缩放，zoom 整体缩放退役），localStorage 记忆
      function applyUiScale(scale, announce = false) {
        const v = ["90", "100", "110", "125"].includes(scale) ? scale : "100";
        document.body.dataset.uiScale = v;
        try { localStorage.setItem("cc-deck-005-ui-scale", v); } catch (_) {}
        document.querySelectorAll("[data-ui-scale-option]").forEach((button) => {
          button.classList.toggle("active", button.dataset.uiScaleOption === v);
          button.setAttribute("aria-pressed", String(button.dataset.uiScaleOption === v));
        });
        if (announce) showToast("界面字号：" + ({ "90": "小", "100": "标准", "110": "大", "125": "特大" })[v] + (v === "100" ? "" : " · 全界面等比缩放"));
      }
      // #158-批3 呼出/收起快捷键文案（改绑录制 UI 留 test.5）：桌面壳侧 setup 已注册默认
      // Alt+D（main.rs DEFAULT_TOGGLE_KEY）；localStorage ccd_toggle_key 记忆旧壳改绑值
      //（""=已注销）。浏览器无壳不注册——维持「未设置」不撒谎
      function toggleHotkeyDisplay() {
        if (!(window.__TAURI__ || window.ccDeck)) return "未设置";
        let saved = null;
        try { saved = localStorage.getItem("ccd_toggle_key"); } catch (_) { saved = null; }
        const combo = saved === null ? "alt+d" : saved;
        if (!combo) return "未设置";
        return combo.split("+").map((part) => part === "space" ? "Space" : part.charAt(0).toUpperCase() + part.slice(1)).join("+");
      }
      // ---------- #158-批3 检查更新真实现（旧壳 8597-8655 范式） ----------
      // 浏览器形态（无 __TAURI__.updater）返回 null——网页端确实随 relay 部署更新，假文案
      // 对该形态是正确的。Mac / snap / dev 通道门控（UPDATER_BLOCKED）：tauri-latest 清单
      // 无 mac 条目，check 判有更新而下载必炸；test 包 endpoint 构建期烙 test 清单可在线升
      const UPDATER_BLOCKED = /Mac/i.test(navigator.platform || navigator.userAgent)
        || /-(snap|dev)\./i.test(CONSOLE_VERSION);
      // UIPOLISH2 件七（2026-10-11 用户拍板）：检查与安装拆链——check 只查不装（原实现 available 即
      // downloadAndInstall 静默装，自动覆盖用户安装位；test.15 被降级覆盖事故同族风险）；安装收口
      // shellInstallUpdate，只被提醒对话框「立即更新」触发。pendingUpdateObj 是 tauri update 对象
      // （不可序列化），进程内缓存由 install 消费
      let pendingUpdateObj = null;
      async function shellCheckUpdate() {
        const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("网络超时")), ms))]);
        if (!(window.__TAURI__ && window.__TAURI__.updater)) return null; // 浏览器：无更新通道（随 relay 部署更新），先于门控判定
        if (UPDATER_BLOCKED) return { blocked: true };
        const u = await withTimeout(window.__TAURI__.updater.check(), 10000); // #385 网络黑洞：check 无内置超时，外层 race 兜底
        if (u && u.available) {
          pendingUpdateObj = u;
          return { available: true, version: u.version, current: u.currentVersion, notes: typeof u.body === "string" ? u.body : "" };
        }
        return { available: false, version: u && u.currentVersion };
      }
      async function shellInstallUpdate() { // 件七：仅对话框「立即更新」/导出对象消费；120s 超时沿用原口径
        const u = pendingUpdateObj;
        if (!u) return { ok: false, error: "没有待安装的更新" };
        const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("网络超时")), ms))]);
        try { await withTimeout(u.downloadAndInstall(), 120000); return { ok: true }; }
        catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
      }
      window.__ccDeck005Updater = { check: shellCheckUpdate, install: shellInstallUpdate, blocked: () => UPDATER_BLOCKED }; // 手机 IIFE 复用同一链（openDialog/ignoredVersion 在下方挂载）
      // ---------- 件七：更新提醒对话框（版本号 + notes + 立即更新/忽略此版本） ----------
      const UPDATE_IGNORE_KEY = "cc-deck-update-ignored";
      function updateIgnoredVersion() { try { return localStorage.getItem(UPDATE_IGNORE_KEY) || ""; } catch (_) { return ""; } }
      function openUpdateDialog(info) {
        document.getElementById("update-confirm-backdrop")?.remove();
        const bd = document.createElement("div");
        bd.id = "update-confirm-backdrop";
        bd.className = "update-dialog-backdrop";
        const notes = String(info.notes || "").trim();
        bd.innerHTML = '<div class="update-dialog" role="alertdialog" aria-label="发现新版本">'
          + '<h3>发现新版本 <span class="upd-ver">v' + escapeHtml(String(info.version || "")) + "</span></h3>"
          + '<div class="upd-cur">当前 v' + escapeHtml(String(info.current || CONSOLE_VERSION)) + " · 更新将在重启后生效</div>"
          + (notes ? '<div class="upd-notes">' + escapeHtml(notes) + "</div>" : "")
          + '<div class="upd-actions"><button type="button" class="secondary-btn" data-upd-ignore>忽略此版本</button><button type="button" class="primary-btn" data-upd-install>立即更新</button></div>';
        const closeBd = () => { bd.remove(); document.removeEventListener("keydown", onKey, true); };
        const onKey = (e) => { if (e.key === "Escape") closeBd(); };
        document.addEventListener("keydown", onKey, true);
        bd.addEventListener("click", async (ev) => {
          if (ev.target === bd) { closeBd(); return; } // 点背景=本次不更新（不记忽略）
          if (ev.target.closest("[data-upd-ignore]")) {
            try { localStorage.setItem(UPDATE_IGNORE_KEY, String(info.version || "")); } catch (_) {}
            closeBd();
            showToast("已忽略 v" + String(info.version || "") + " · 更新的版本号会再次提醒");
            const status = document.querySelector('[data-settings-panel="about"] [data-update-status]');
            if (status) status.textContent = "已忽略 v" + String(info.version || "") + "（手动检查仍可见）";
            return;
          }
          if (!ev.target.closest("[data-upd-install]")) return;
          const btn = bd.querySelector("[data-upd-install]");
          btn.disabled = true; btn.textContent = "下载安装中…";
          const r = await window.__ccDeck005Updater.install(); // 走导出对象便于测试桩替换
          if (r.ok) {
            bd.querySelector(".upd-actions").innerHTML = '<button type="button" class="primary-btn" data-upd-relaunch>重启应用</button>';
            const status = document.querySelector('[data-settings-panel="about"] [data-update-status]');
            if (status) status.textContent = "新版已下载 · 重启后生效";
            showToast("新版本已就绪，重启 CC Deck 后生效");
            bd.querySelector("[data-upd-relaunch]").addEventListener("click", () => {
              // 壳层暂无 process 插件（relaunch 需 L3 加 capability——回执备案另开小批）；Windows NSIS
              // 被动安装完成会自行拉起新版，此处 close 兜底 + 文案引导
              try { const t = window.__TAURI__; if (t && t.process && t.process.relaunch) { t.process.relaunch(); return; } } catch (_) {}
              try { window.close(); } catch (_) {}
              showToast("若窗口未自动重开，请手动重启 CC Deck", 5000);
            });
          } else {
            btn.disabled = false; btn.textContent = "立即更新";
            showToast("更新失败：" + r.error);
          }
        });
        document.body.appendChild(bd);
      }
      window.__ccDeck005Updater.openDialog = openUpdateDialog; // 桌面启动链/手动检查/手机域共用（headless 断言同入口）
      window.__ccDeck005Updater.ignoredVersion = updateIgnoredVersion;
      // 手动检查（设置页关于面板）：状态行驱动 + 超时给手动下载入口（exe 更新 endpoint 在
      // GitHub，国内/公司网常连不上）；浏览器形态保持原 toast 文案不动
      async function manualCheckUpdate() {
        const status = document.querySelector('[data-settings-panel="about"] [data-update-status]');
        const btn = document.querySelector('[data-settings-panel="about"] [data-update-check]');
        if (status) status.textContent = "检查中…";
        if (btn) btn.disabled = true;
        try {
          const r = await shellCheckUpdate();
          if (r && r.blocked) {
            if (status) status.textContent = "此版本请手动更新（Mac / 快照与开发通道不走在线升级）";
            showToast("此版本请手动更新（Mac / 快照与开发通道不走在线升级）", 5000);
          } else if (r === null) {
            if (status) status.textContent = "当前已是最新版本";
            showToast("当前已是最新版本 · 网页端随 relay 部署更新");
          } else if (r.available) {
            // UIPOLISH2 件七：手动检查同样弹提醒对话框（不再自动下载安装）；状态行提示发现新版
            if (status) status.textContent = "发现新版 → v" + r.version;
            openUpdateDialog(r);
          } else {
            if (status) status.textContent = "已是最新 v" + (r.version || "");
          }
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          if (status) status.textContent = "检查更新失败";
          if (/超时|timeout|network|fetch/i.test(msg)) {
            showToast("检查超时（网络受限），可手动下载新版本", 6000);
            void window.__ccDeck005OpenUrl("https://cc.humumu.online/dl/"); // #158-批4a：外链统一兜底链（被拦降级复制+toast）
          } else {
            showToast("检查更新失败：" + msg);
          }
        } finally {
          if (btn) btn.disabled = false;
        }
      }
      // ---------- W-MIG 设置导出/导入（设置迁移手动通道：换壳/换 identifier 分仓/换机）----------
      // 壳的影子备份（desktop-storage-shadow.json）只覆盖本机同 deck_root 的迁移；
      // 导出文件跨机可用。导出 = 全量 localStorage dump；壳形态走 saveArtifact 落
      // 「下载」目录（b64 通道，与产物下载同链），浏览器形态 Blob + a.download
      function exportSettings() {
        const o = {};
        try {
          for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); }
        } catch (e) { showToast("导出失败：localStorage 不可读"); return; }
        const json = JSON.stringify(o, null, 2);
        const name = "cc-deck-settings-" + new Date().toISOString().slice(0, 10) + ".json";
        if (window.ccDeck && typeof window.ccDeck.saveArtifact === "function") {
          try {
            const u8 = new TextEncoder().encode(json);
            let s = "";
            for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
            window.ccDeck.saveArtifact(name, btoa(s))
              .then((p) => showToast("已导出到 " + p))
              .catch((e) => showToast("导出失败：" + (e && e.message ? e.message : e)));
          } catch (e) { showToast("导出失败：" + e); }
        } else {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
          a.download = name;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
          showToast("已导出 " + name);
        }
      }
      // 导入 = 覆盖式恢复（导出文件即全量 dump）：清空 → 逐键写回 → 刷新生效；
      // 两段确认（导入钮武装 3s）防误触——覆盖现行设置不可逆
      function importSettingsFile(file) {
        file.text().then((txt) => {
          let obj;
          try { obj = JSON.parse(txt); } catch (e) { showToast("导入失败：文件不是合法 JSON"); return; }
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) { showToast("导入失败：内容须为设置导出的 JSON 对象"); return; }
          try {
            localStorage.clear();
            for (const k in obj) { try { localStorage.setItem(k, String(obj[k])); } catch (_) {} }
          } catch (e) { showToast("导入失败：" + e); return; }
          showToast("设置已导入 · 正在刷新…");
          setTimeout(() => { try { location.reload(); } catch (_) {} }, 600);
        }).catch(() => showToast("导入失败：文件读取失败"));
      }
      // ---------- #158-批3 连接诊断（桌面形态，旧壳 relayStatus 11917-11959 消费范式） ----------
      // relayStatus 透出 { port:端口在听, embedded, node, err }——err（Node 过旧/spawn 失败）
      // 优先直出；缺 node 给安装引导（点击 openExternal nodejs.org）；端口在听显示运行端口。
      // fetch 带 6s 陈旧窗（帧事件高频重渲不刷屏 invoke）；结果只进小字行不动主行
      let relayDiag = null, relayDiagAt = 0, relayDiagBusy = false;
      // #206：一键安装点击+进度事件（一次性文档级委托——按钮在诊断行内动态渲染）
      if (!window.__ccDeckNodeInstallWired) {
        window.__ccDeckNodeInstallWired = true;
        document.addEventListener("click", (ev) => {
          const btn = ev.target.closest("[data-node-install]");
          if (!btn || btn.disabled) return;
          const status = document.querySelector("[data-node-install-status]");
          const setSt = (t) => { if (status) status.textContent = t; };
          btn.disabled = true; btn.textContent = "安装中…";
          setSt("开始下载…");
          if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
            window.__TAURI__.core.invoke("node_install").catch((e) => { setSt("启动安装失败：" + e); btn.disabled = false; btn.textContent = "重试"; });
          } else { setSt("仅桌面 App 内可用——浏览器形态请用 nodejs.org 手动安装"); btn.disabled = false; btn.textContent = "一键安装"; }
        });
        if (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen) {
          window.__TAURI__.event.listen("node-install-progress", (ev) => {
            const p = ev && ev.payload || {};
            const status = document.querySelector("[data-node-install-status]");
            const btn = document.querySelector("[data-node-install]");
            if (status) status.textContent = String(p.detail || p.stage || "");
            if (btn && p.stage === "error") { btn.disabled = false; btn.textContent = "重试"; }
            if (btn && p.stage === "done") btn.textContent = "已安装";
          });
        }
      }
      function paintRelayDiagRow(host) {
        const d = relayDiag;
        if (!d) { if (host) host.textContent = ""; return; }
        if (d.err) {
          host.textContent = String(d.err).slice(0, 64) + " · 点击查看安装方法";
          host.title = String(d.err);
          host.dataset.diag = "err";
        } else if (d.node === false) {
          // #206（W-NODE 定稿）：一键安装框——应用内下载 Node 官方包到 CC Deck 数据目录
          //（不碰系统）+nodejs.org 手动备选；进度事件驱动；装完 relay 自动拉起无需重启
          host.dataset.diag = "node";
          host.innerHTML = '<span>缺少 Node.js 运行时</span>'
            + '<button class="secondary-btn" data-node-install type="button" style="margin:0 8px;padding:2px 10px">一键安装</button>'
            + '<a href="https://nodejs.org" target="_blank" rel="noreferrer" style="font-size:var(--fs-C);color:var(--brand)">或到 nodejs.org 下载 LTS（装完重启 CC Deck）</a>'
            + '<span data-node-install-status style="display:block;font-size:var(--fs-C);color:var(--dim);margin-top:2px"></span>';
        } else if (d.port) {
          host.textContent = "内置服务运行中 · 端口 " + ((localRelayInfo && localRelayInfo.port) || relayPortOfCfg());
          host.title = "";
          host.dataset.diag = "ok";
        } else {
          host.textContent = "未检测到本机 relay 服务";
          host.title = "";
          host.dataset.diag = "none";
        }
      }
      function paintRelayDiag() { document.querySelectorAll("[data-relay-diag]").forEach((el) => paintRelayDiagRow(el)); }
      async function refreshRelayDiag() {
        paintRelayDiag();
        if (relayDiagBusy) return;
        if (relayDiag && Date.now() - relayDiagAt < 6000) return;
        if (!(window.ccDeck && typeof window.ccDeck.relayStatus === "function")) return;
        relayDiagBusy = true;
        try {
          const st = await window.ccDeck.relayStatus();
          relayDiag = st && typeof st === "object" ? { port: st.port === true, node: st.node, err: typeof st.err === "string" ? st.err : "" } : null;
          relayDiagAt = Date.now();
        } catch (_) { /* 保留上次结果 */ }
        finally { relayDiagBusy = false; }
        paintRelayDiag();
      }
      function relayPortOfCfg() {
        try { return String(ctx.cfg.wsUrl || "").match(/:(\d+)\//)?.[1] || (location.port || "8787"); } catch (_) { return location.port || "8787"; }
      }
      // 自测/排障钩子：绕过 6s 陈旧窗强刷诊断行（正常运行不消费）
      window.__ccDeck005RelayDiag = { refresh: refreshRelayDiag, stale: () => { relayDiagAt = 0; } };
      function setupSettingsDomain() {
        const section = document.querySelector("#d-settings");
        const queue = section?.querySelector(".queue");
        const body = section?.querySelector(".workspace-body");
        if (!section || !queue || !body || body.dataset.settingsReady) return;
        queue.classList.add("settings-nav");
        // ===== W-BLANKSET2 诊断钩子·逐段包裹（test.33；摘除=去 safe() 包裹还原直呼）=====
        const segErrors = [];
        const safe = (name, fn) => {
          try { fn(); } catch (e) { segErrors.push(name + "：" + ((e && e.message) || e)); if (window.__blankset2Paint) window.__blankset2Paint(); }
        };
        const segBanner = () => segErrors.length
          ? '<div data-blankset2-seg style="background:#3B0A0A;color:#FF9B9B;font:11px/1.5 Consolas,Menlo,monospace;padding:6px 10px;white-space:pre-wrap;border-bottom:2px solid #FF6B6B">⚠ 设置初始化分段错误：\n' + segErrors.map((s) => "· " + s).join("\n") + "</div>"
          : "";

        /* W2-1 用量额度（DEV-71，2026-11-29）：设置→通用「用量额度」卡——总开关＋双阈值。
         * 状态源 relay /api/plugin-config（GET config.usageQuota + quotaThresholds），
         * 快照 usage_quota 只回显采集面；初始渲染用缺省值占位，refreshQuotaCfg 拉真值后
         * 原位补值（静态段一次渲染不重建）。写面同端点 POST（布尔/数值键白名单）。 */
        const QUOTA_CFG = { on: true, warn: 80, stop: 100, fetched: false };
        function quotaCfg() { return QUOTA_CFG; }
        function quotaApiUrl() {
          const t = String((ctx.cfg && ctx.cfg.token) || relayToken || window.__ccDeck005Token || "");
          if (!t) return null;
          const base = shellProbe && localRelayInfo ? "http://127.0.0.1:" + (localRelayInfo.port || 8787) : location.origin;
          return base + "/api/plugin-config?token=" + encodeURIComponent(t);
        }
        function patchQuotaCard() {
          const tog = body.querySelector("[data-quota-toggle]");
          if (tog) { tog.classList.toggle("active", QUOTA_CFG.on); tog.setAttribute("aria-pressed", String(QUOTA_CFG.on)); }
          const w = body.querySelector("[data-quota-warn]"); if (w) w.value = String(QUOTA_CFG.warn);
          const s = body.querySelector("[data-quota-stop]"); if (s) s.value = String(QUOTA_CFG.stop);
        }
        async function refreshQuotaCfg() {
          const base = quotaApiUrl();
          if (!base) return;
          try {
            const r = await fetch(base, { signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined });
            if (r.status === 404) return; // 旧 relay 无此 API：保缺省占位（卡可看不生效）
            const j = await r.json().catch(() => null);
            if (!r.ok || !j || !j.ok) return;
            QUOTA_CFG.on = !!(j.config && j.config.usageQuota);
            if (j.quotaThresholds && Number.isFinite(Number(j.quotaThresholds.warn))) QUOTA_CFG.warn = Number(j.quotaThresholds.warn);
            if (j.quotaThresholds && Number.isFinite(Number(j.quotaThresholds.stop))) QUOTA_CFG.stop = Number(j.quotaThresholds.stop);
            QUOTA_CFG.fetched = true;
            patchQuotaCard();
          } catch (_) { /* 拉取失败零打扰：保占位渲染（动作后再试） */ }
        }
        /* DEV-126③：写面回布尔（true=落定生效）——调用方 toast 等落定后再弹：成功才
         * 弹「已保存/已开启」，失败由此处单弹错误 toast（旧形态调用方 void 不 await，
         * 失败时先「已保存」再「保存失败」双 toast 连弹）。 */
        async function writeQuotaCfg(params) {
          const base = quotaApiUrl();
          if (!base) { showToast("relay token 未就绪，设置未保存", "error"); return false; }
          try {
            const qs = new URLSearchParams(params).toString();
            const r = await fetch(base + "&" + qs, { method: "POST", signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined });
            const j = await r.json().catch(() => null);
            if (!r.ok || !j || !j.ok) throw new Error("http " + r.status);
            QUOTA_CFG.on = !!(j.config && j.config.usageQuota);
            if (j.quotaThresholds && Number.isFinite(Number(j.quotaThresholds.warn))) QUOTA_CFG.warn = Number(j.quotaThresholds.warn);
            if (j.quotaThresholds && Number.isFinite(Number(j.quotaThresholds.stop))) QUOTA_CFG.stop = Number(j.quotaThresholds.stop);
            patchQuotaCard();
            return true;
          } catch (_) { showToast("额度设置保存失败（relay 不可达）", "error"); return false; }
        }

        /* DEV-255（DEV-254 web 侧）会话收纳双开关：collectClientSessions（第三方客户端
         * 总开关）＋collectCliSessions（终端 CLI）——读写同走 /api/plugin-config 通用
         * 循环（W2-1 同款先例，relay 加键即得端点零改动）。缺省显示态零硬编码
         * （DEV-254 返修缺省翻 false 后，true/false 都不能当占位假设）：初始渲染中性
         * 占位（不 active），refreshCollectCfg 拉真值后原位补值（静态段一次渲染不
         * 重建）；开关行帧跟随见下方「面板切换装配段」订阅（SNAPSHOT/SETTINGS_UPDATED
         * 双键到达即补值，不等技术重连）。 */
        const COLLECT_CFG = { clients: null, cli: null }; // null=未拉到（中性占位）——真值只来自 relay（GET / 帧）
        function collectCfg() { return COLLECT_CFG; }
        function patchCollectCard() {
          const ct = body.querySelector("[data-collect-clients-toggle]");
          if (ct) { ct.classList.toggle("active", COLLECT_CFG.clients === true); ct.setAttribute("aria-pressed", String(COLLECT_CFG.clients === true)); }
          const it = body.querySelector("[data-collect-cli-toggle]");
          if (it) { it.classList.toggle("active", COLLECT_CFG.cli === true); it.setAttribute("aria-pressed", String(COLLECT_CFG.cli === true)); }
        }
        async function refreshCollectCfg() {
          const base = quotaApiUrl();
          if (!base) return;
          try {
            const r = await fetch(base, { signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined });
            if (r.status === 404) return; // 旧 relay 无此 API：保中性占位（卡可看不生效）
            const j = await r.json().catch(() => null);
            if (!r.ok || !j || !j.ok || !j.config) return;
            if (typeof j.config.collectClientSessions === "boolean") COLLECT_CFG.clients = j.config.collectClientSessions;
            if (typeof j.config.collectCliSessions === "boolean") COLLECT_CFG.cli = j.config.collectCliSessions;
            patchCollectCard();
          } catch (_) { /* 拉取失败零打扰：保中性占位（动作后再试） */ }
        }
        async function writeCollectCfg(params) {
          const base = quotaApiUrl();
          if (!base) { showToast("relay token 未就绪，设置未保存", "error"); return false; }
          try {
            const qs = new URLSearchParams(params).toString();
            const r = await fetch(base + "&" + qs, { method: "POST", signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined });
            const j = await r.json().catch(() => null);
            if (!r.ok || !j || !j.ok) throw new Error("http " + r.status);
            if (typeof (j.config || {}).collectClientSessions !== "boolean" && typeof (j.config || {}).collectCliSessions !== "boolean") {
              showToast("当前 relay 不支持该设置（需新版）", "error");
              return false; // 旧 relay 白名单忽略未知键——回显键缺失按不支持处理，不装已生效
            }
            if (typeof j.config.collectClientSessions === "boolean") COLLECT_CFG.clients = j.config.collectClientSessions;
            if (typeof j.config.collectCliSessions === "boolean") COLLECT_CFG.cli = j.config.collectCliSessions;
            patchCollectCard();
            return true;
          } catch (_) { showToast("收纳设置保存失败（relay 不可达）", "error"); return false; }
        }

        /* W-SETTINGS3 批2：组尾注释降回灰字内联（视觉清单：全宽橙描边提示框非 V3 语言）；#270 文案精简——与卡内同义注释去重，仅保留卡内一行 */
        safe("六面板静态段", () => {
        body.innerHTML = `
<div class="settings-panel workspace-pane" data-settings-panel="general"><div class="v8-sethead"><div class="t">通用</div><div class="s">外观 · 快捷键 · 通知 · 工作方式 · 更多</div></div><div class="v8-setcard"><h5>外观</h5><div class="v8-swrow"><div class="v8-swtxt">界面字号</div><div class="density-control" role="group" aria-label="界面字号"><button type="button" data-ui-scale-option="90">小</button><button type="button" data-ui-scale-option="100">标准</button><button type="button" data-ui-scale-option="110">大</button><button type="button" data-ui-scale-option="125">特大</button></div></div><div class="v8-swrow"><div class="v8-swtxt">卡片密度</div><div class="density-control" role="group" aria-label="卡片密度"><button type="button" data-card-density-option="compact">紧凑</button><button type="button" data-card-density-option="standard">标准</button><button type="button" data-card-density-option="relaxed">宽松</button></div></div><div class="v8-swrow"><div class="v8-swtxt">空闲置灰</div><select class="idle-dim-select" data-idle-dim-input aria-label="空闲置灰"><option value="15">15 分钟</option><option value="30">30 分钟</option><option value="60">1 小时</option><option value="-1">永不</option></select></div></div><div class="v8-setcard"><h5>快捷键</h5><div class="v8-swrow"><div class="v8-swtxt">全局搜索<span class="kbd-inline-chip">${escapeHtml(keyDisplay("search"))}</span></div><button class="kbd-chip" type="button" data-keymap-chip="search" title="点击修改快捷键">修改</button></div><div class="v8-swrow"><div class="v8-swtxt">新建会话<span class="kbd-inline-chip">${escapeHtml(keyDisplay("new"))}</span></div><button class="kbd-chip" type="button" data-keymap-chip="new" title="点击修改快捷键">修改</button></div><div class="v8-swrow"><div class="v8-swtxt">呼出 / 收起面板<span class="kbd-inline-chip">${escapeHtml(toggleHotkeyDisplay())}</span></div><button class="kbd-chip" type="button" data-keymap-chip="toggle" title="${window.ccDeck || window.__TAURI__ ? "点击修改全局快捷键" : "浏览器形态不支持全局快捷键"}">修改</button></div><div class="v8-swrow"><div class="v8-swtxt">切换会话<span class="kbd-inline-chip">${escapeHtml(kbmodDisplay("↑↓"))}</span></div><button class="kbd-chip" type="button" data-kbmod-chip="session" title="点击切换 Alt/Ctrl 修饰键">修改</button></div><div class="v8-swrow"><div class="v8-swtxt">切换数据源<span class="kbd-inline-chip">${escapeHtml(kbmodDisplay("←→"))}</span></div><button class="kbd-chip" type="button" data-kbmod-chip="source" title="点击切换 Alt/Ctrl 修饰键">修改</button></div><div class="v8-swrow"><div class="v8-swtxt">恢复默认键位<div class="v8-swd">清除全部自定义键位</div></div><button class="secondary-btn" type="button" data-keymap-reset>重置</button></div></div><div class="v8-setcard"><h5>通知</h5><div class="v8-swrow"><div class="v8-swtxt">通知声音</div><button class="toggle-switch${settingsToggleState("sound") ? " active" : ""}" data-settings-toggle="sound" type="button" aria-pressed="${settingsToggleState("sound")}" title="切换通知声音"></button></div><div class="v8-swrow"><div class="v8-swtxt">桌面通知</div><button class="toggle-switch${settingsToggleState("notify") ? " active" : ""}" data-settings-toggle="notify" type="button" aria-pressed="${settingsToggleState("notify")}" title="切换桌面通知"></button></div><div class="v8-swrow"><div class="v8-swtxt">交付到达弹窗<div class="v8-swd">worker 交付类到达的右下角系统弹窗与提示音（默认关——面板条目与未读标不受影响）</div></div><button class="toggle-switch${deliverPopOn() ? " active" : ""}" data-settings-toggle="deliverpop" type="button" aria-pressed="${deliverPopOn()}" title="切换交付到达弹窗"></button></div></div>
<div class="v8-setcard"><h5>用量额度</h5><div class="v8-swrow"><div class="v8-swtxt">额度采集与告警<div class="v8-swd">订阅额度微条（会话头部右端）＋阈值告警：达警告阈值发橙色提醒，断服推手机红告警——关=停采集与告警</div></div><button class="toggle-switch${quotaCfg().on ? " active" : ""}" data-quota-toggle type="button" aria-pressed="${quotaCfg().on}" title="切换额度采集与告警"></button></div><div class="v8-swrow"><div class="v8-swtxt">警告阈值<div class="v8-swd">5h 窗口已用达此值发橙色「需要你看」提醒</div></div><div class="quota-pct-field"><input class="quota-pct-input" data-quota-warn type="number" min="1" max="99" step="1" value="${quotaCfg().warn}" aria-label="额度警告阈值百分比"><span>%</span></div></div><div class="v8-swrow"><div class="v8-swtxt">断服阈值<div class="v8-swd">达此值判定断服：红告警＋云桥推手机</div></div><div class="quota-pct-field"><input class="quota-pct-input" data-quota-stop type="number" min="2" max="100" step="1" value="${quotaCfg().stop}" aria-label="额度断服阈值百分比"><span>%</span></div></div></div><div class="v8-setcard"><h5>会话收纳</h5><div class="v8-swrow"><div class="v8-swtxt">收纳第三方客户端会话<div class="v8-swd">orca、multica 等客户端开的会话 · 关闭后只收纳本软件与终端 CLI · 开＝恢复收纳：multica 完整恢复，orca 类无目录特征会话为扫描口只读降级（无实时态/远程审批/注入）</div></div><button class="toggle-switch${collectCfg().clients === true ? " active" : ""}" data-collect-clients-toggle type="button" aria-pressed="${collectCfg().clients === true}" title="切换收纳第三方客户端会话"></button></div><div class="v8-swrow"><div class="v8-swtxt">收纳终端 CLI 会话<div class="v8-swd">自己在终端里开的 claude / codex 等会话</div></div><button class="toggle-switch${collectCfg().cli === true ? " active" : ""}" data-collect-cli-toggle type="button" aria-pressed="${collectCfg().cli === true}" title="切换收纳终端 CLI 会话"></button></div></div><div class="v8-setcard"><h5>会话列表</h5><div class="v8-swrow"><div class="v8-swtxt">会话卡状态行<div class="v8-swd">关闭后卡片只显标题行且高度收小；异常/错误信息仍显示</div></div><button class="toggle-switch${settingsToggleState("statusline") ? " active" : ""}" data-settings-toggle="statusline" type="button" aria-pressed="${settingsToggleState("statusline")}" title="切换会话卡状态行"></button></div><div class="v8-swrow"><div class="v8-swtxt">已隐藏的远程会话卡<div class="v8-swd">删除远程卡时选「仅本机隐藏」的记录（本机不显，源端仍在）</div></div></div><div class="settings-list" data-settings-live="hidden-remote"></div></div>
<div class="v8-setcard"><h5>体检报告</h5><div class="v8-swrow"><div class="v8-swtxt">存量数据体检<div class="v8-swd">首启/升级后自动跑一次只读体检：会话数据可读性 · 存储完整性 · 配置键 · 上次退出状态——扫描零写入，坏状态只报告不修改</div></div><button class="secondary-btn" type="button" data-health-rescan>重新体检</button></div><div class="settings-list" data-health-report-live></div></div><div class="v8-setcard"><h5>维护</h5><div class="v8-swrow"><div class="v8-swtxt">清理退休会话<div class="v8-swd">一键删除已退休成员的会话卡（会话列表归档组一并清空）；路由档案保留，复拉走成员管理</div></div><button class="secondary-btn" type="button" data-retired-purge>清理</button></div></div><div class="v8-setcard" data-review-seat-card><h5>评审席 · 全局评审池</h5><div class="settings-list" data-review-seat-live></div><div class="conn-card-foot"><span class="v8-escape">路由：worker 互审 → 团队专属席 → 全局池（异构优先）→ PM 兜底；席位随团队编制自动增减</span></div></div></div></div>
<div class="settings-panel workspace-pane" data-settings-panel="provider"><div class="v8-sethead"><div class="t">Agent 引擎</div><div class="s">各引擎接入与登录状态 · 引擎 = 可用于派单干活的 AI 编程工具（Claude/Codex/Trae…）</div></div><div class="v8-setcard"><h5>已接入引擎</h5><div class="settings-list" data-settings-live="provider"></div></div><!-- 件E 徽章配色：1117 用户令整功能移除（放引擎页不合适+不要此功能） --></div>
<div class="settings-panel workspace-pane active" data-settings-panel="connections"><div class="v8-sethead"><div class="t">连接与设备</div><div class="s">连到别的电脑 · 让别的设备连到本机</div></div><div class="v8-setcard" data-conn-section="account"><h5>账号</h5><div class="settings-list" data-settings-live="account"></div></div><!-- CONNV3 test.24 账号卡启用（升顶——发现层插顶叙事） --><div class="v8-setcard" data-conn-remote-card data-conn-section="sources"><div class="setcard-head"><h5>源列表</h5><button class="row-share" data-settings-add type="button" title="输入对方电脑的 8 位配对码，把它加进来">＋ 添加</button></div><div class="settings-list" data-settings-live="remote-sources"></div><div class="v8-escape conn-foot-link"><a href="#" data-settings-help>查看连接帮助 ↗</a></div></div><div class="v8-setcard" data-conn-section="this-machine"><h5>这台电脑</h5><div class="settings-list" data-settings-live="connections"></div><div class="v8-swrow"><div class="v8-swtxt">连进来的设备<div class="v8-swd">手机配对后出现在这里 · 踢出后需重新配对</div></div><button class="row-share" data-settings-pair type="button" title="弹出配对码与二维码，让手机或另一台电脑连到这台电脑">出示配对码</button></div><div class="settings-list" data-settings-live="devices"></div><div class="conn-diagbar" data-conn-section="diag" data-cloud-diag hidden></div><!-- CONNV4 批A：诊断行迁「这台电脑」卡底（PRD R3 定案——源列表卡零诊断元素；.conn-diagbar 选择器/1Hz 刷新词表零改续喂） --></div><div class="v8-setcard" data-conn-section="nearby" hidden></div><!-- CONNV4 批D 裁决（connv4d）：LAN 待连段归宿=源列表卡内段4（1117 用户排序口径：离线同账号之后、配对码源之前——独立卡位无法嵌入段序故退役，此保留位继续 hidden；渲染见 lanPeersRows()） -->
<div class="settings-panel workspace-pane" data-settings-panel="identity"><div class="v8-sethead"><div class="t">团队身份模板</div><div class="s">建团时的角色缺省引擎</div></div><div class="v8-setcard"><h5>预置角色</h5><div class="settings-list" data-settings-live="identity"></div></div><div class="v8-escape">模板只是初始值 · 开团可逐成员覆盖。</div></div>
<div class="settings-panel workspace-pane" data-settings-panel="extensions"><div class="v8-sethead"><div class="t">扩展</div><div class="s">随软件发行的内建能力</div></div><div class="v8-setcard"><h5>内建扩展 · 随软件发行</h5><div class="v8-swrow"><span class="v8-swico ext-ico">✓</span><div class="v8-swtxt">acceptance · 验收体系<span class="kbd-inline-chip">内建</span></div><span class="tag done">已启用</span></div><div class="v8-swrow"><span class="v8-swico ext-ico">↗</span><div class="v8-swtxt">deliver · 输出物登记<span class="kbd-inline-chip">内建</span></div><span class="tag done">已启用</span></div><div class="v8-swrow"><span class="v8-swico ext-ico">▧</span><div class="v8-swtxt">artifacts · 产物看板<span class="kbd-inline-chip">内建</span></div><span class="tag done">已启用</span></div><div class="v8-escape">内建不可卸载 · 停用开关待注册表就绪后生效。</div></div><details class="v8-setcard" style="padding:12px 14px"><summary style="cursor:pointer;font-weight:650;font-size:var(--fs-D)">权限声明（只读）</summary><div class="v8-swrow"><div class="v8-swtxt">acceptance<div class="v8-swd">读任务板 · 写验收单（出单 · 回填 · 收单）· 发重要提醒</div></div><span class="kbd-inline-chip">manifest v1</span></div><div class="v8-swrow"><div class="v8-swtxt">deliver<div class="v8-swd">写输出物登记 · 读项目</div></div><span class="kbd-inline-chip">manifest v1</span></div><div class="v8-swrow"><div class="v8-swtxt">artifacts<div class="v8-swd">读输出物 · 读项目</div></div><span class="kbd-inline-chip">manifest v1</span></div></div></div></div></div></details>
<div class="settings-panel workspace-pane" data-settings-panel="about"><div class="v8-sethead"><div class="t">关于</div><div class="s">版本 · 更新 · 开源</div></div><div class="v8-setcard about-hero"><div class="logo">cc-<b>deck</b></div><div class="ver"><span data-settings-version-tag>${escapeHtml((window.__shellVer || CONSOLE_VERSION) + " 通道")}</span></div><div style="margin-top:12px"><button class="primary-btn" data-update-check type="button">检查更新</button></div><div class="v8-swd" style="margin-top:8px" data-update-status>当前已是最新版本</div><div class="v8-swd" style="margin-top:4px" data-settings-render-probe title="字体渲染环境探针（win-font-aa 批）：分数 DPR=Chromium 禁用 ClearType 子像素抗锯齿（Windows 125%/150% 缩放典型态）——发毛报告请连此行一起回报"></div></div><div class="v8-setcard"><h5>开源</h5><div class="v8-swrow"><div class="v8-swtxt">源码与发版记录</div><a class="kbd-inline-chip" data-about-link="https://github.com/humumu130/cc-deck" style="text-decoration:none">github.com/humumu130/cc-deck</a></div><div class="v8-swrow"><div class="v8-swtxt">项目主页</div><a class="kbd-inline-chip" data-about-link="https://cc.humumu.online" style="text-decoration:none">cc.humumu.online</a></div></div><div class="v8-setcard"><h5>手机端</h5><div class="v8-swrow"><div class="v8-swtxt">下载手机 App</div><span class="qr-placeholder" aria-label="下载二维码占位">二维码</span><!-- DEV-29 P1-1：占位文案五字→二字——about 面板盒 44px（base.css:743 覆写）装不下 fs-micro×5 字折行破相；二维码接线后本占位整体退役 --></div></div><div class="v8-setcard"><h5>设置迁移</h5><div class="v8-swrow"><div class="v8-swtxt">导出设置</div><button class="secondary-btn" data-settings-export type="button">导出</button></div><div class="v8-swrow"><div class="v8-swtxt">导入设置<div class="v8-swd">覆盖现有设置</div></div><button class="secondary-btn" data-settings-import type="button">导入</button></div><input type="file" accept="application/json,.json" data-settings-import-file hidden></div><!-- 件H3：旧关于页图纸卡退役（无 live 渲染接线恒隐藏）；现行图纸入口=项目域第七 tab（W-SRCMENU2 ⑥） --></div>`;
        });


        safe("控件接线段", () => {
        wireCardDensityControls(body);
        wireFsDebugPanel(body); // 件十六：字号调试面板回填已存值/默认值
        // W-MIG 设置导入文件选择（change 委排在设置 body 上——导入钮武装确认后触发选档）
        body.addEventListener("change", (event) => {
          const f = event.target.closest("[data-settings-import-file]");
          if (f && f.files && f.files[0]) { importSettingsFile(f.files[0]); f.value = ""; }
        });
        // 件B：已隐藏远程卡恢复（click 委托；件E 徽章配色段 1117 用户令移除）
        body.addEventListener("click", (event) => {
          const hr = event.target.closest("[data-hidden-restore]");
          if (hr && window.__ccDeck005RemoteHidden) {
            window.__ccDeck005RemoteHidden.remove(hr.dataset.hiddenRestore);
            showToast("已恢复显示（源机快照到达后回列表）");
            const live = body.querySelector('[data-settings-live="hidden-remote"]');
            if (live) renderHiddenRemoteLive(live);
          }
        });
        // W-SETTINGS3 批1：V3 setnav foot——版本与连接态常驻导航底（活读壳版本/桥连接态）
        const navFoot = queue.querySelector("[data-settings-nav-foot]");
        if (navFoot) navFoot.innerHTML = escapeHtml(String(window.__shellVer || CONSOLE_VERSION)) + "<br>本机 relay · 已连接";
        // W-SETTINGS3 批3：设置域密度双档——comfortable 默认；点击切档挂 #d-settings
        // data-settings-density（CSS 变量联动行距/卡留白）+ localStorage ccd_settings_density 持久
        });
        safe("密度与本地存储段", () => {
        const DENSITY_KEY = "ccd_settings_density";
        const applySettingsDensity = (mode) => {
          const m = mode === "compact" ? "compact" : "comfortable";
          section.dataset.settingsDensity = m;
          body.querySelectorAll("[data-settings-density-option]").forEach((b) => b.classList.toggle("active", b.dataset.settingsDensityOption === m));
        };
        applySettingsDensity((() => { try { return localStorage.getItem(DENSITY_KEY) || "comfortable"; } catch (_) { return "comfortable"; } })());
        body.addEventListener("click", (event) => {
          const btn = event.target.closest("[data-settings-density-option]");
          if (!btn) return;
          const m = btn.dataset.settingsDensityOption === "compact" ? "compact" : "comfortable";
          try { localStorage.setItem(DENSITY_KEY, m); } catch (_) {}
          applySettingsDensity(m);
        });
        // FB9 设置 queue 头 ×：返回进入设置前的域（设置无独立关闭语义，等价「关门走人」）
        queue.querySelector(".queue-head .icon-btn")?.addEventListener("click", () => setDesktopDomain(lastNonSettingsDomain));
        // FB9/FB3 移动设置「扫码添加新设备」与桌面同链（云形态输码 / LAN 弹配对四件套）
        document.querySelector("#m-settings")?.addEventListener("click", (event) => {
          if (!event.target.closest("[data-settings-pair]")) return;
          if (cloudMode) { openCloudPairUI(); showToast("输入对方的 8 位配对码配对（对方电脑「这台电脑」卡「出示配对码」领取）"); return; }
          openLanPairDialog();
        });
        // #160 空闲置灰时长（旧壳 #121 口径）：change 提交（空/非法回落 30），存
        // ccd_idle_dim_min 后经 __ccDeck005IdleDim 钩子回写 B2 闭包并立即重渲生效；
        // Enter 直接 blur 走 change（旧壳 #121②：WebView 回车不触发 change 只失焦触发）
        const idleDimInput = body.querySelector("[data-idle-dim-input]");
        if (idleDimInput) {
          const __dimV = String(window.__ccDeck005IdleDim ? window.__ccDeck005IdleDim.get() : 30);
          if (idleDimInput.tagName === "SELECT" && !Array.from(idleDimInput.options).some((o) => o.value === __dimV)) idleDimInput.appendChild(new Option(__dimV === "-1" ? "永不" : __dimV + " 分钟", __dimV, true, true));
          idleDimInput.value = __dimV;
          idleDimInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
          idleDimInput.addEventListener("change", () => {
            const raw = idleDimInput.value.trim();
            let v = raw === "" ? 30 : Math.trunc(Number(raw));
            if (!Number.isFinite(v)) v = 30;
            idleDimInput.value = String(v);
            try { localStorage.setItem("ccd_idle_dim_min", String(v)); } catch (_) {}
            if (window.__ccDeck005IdleDim) window.__ccDeck005IdleDim.set(v);
          });
        }
        });
        safe("面板切换装配段", () => {
        body.dataset.settingsReady = "1";
        const panels = [...body.querySelectorAll("[data-settings-panel]")];
        const cards = [...queue.querySelectorAll(".queue-card")];
        const title = section.querySelector(".workspace-head h2");
        const segmentBar = section.querySelector(".workspace-head .segment-bar");
        const activateSettings = (index) => {
          const key = SETTINGS_PANELS[index] || "connections";
          panels.forEach((panel) => panel.classList.toggle("active", panel.dataset.settingsPanel === key));
          cards.forEach((card, cardIndex) => card.classList.toggle("selected", cardIndex === index));
          if (title) title.textContent = SETTINGS_TITLES[index] || "设置";
          // W-WBARSLIM：setWindowbarHint("settings","") 随 hint 位退役（件十二-A 语义已恒真）
          if (segmentBar) segmentBar.style.display = key === "connections" ? "flex" : "none";
        };
        cards.forEach((card, index) => { card.dataset.settingsIndex = String(index); });
        queue.addEventListener("click", (event) => {
          const card = event.target.closest(".queue-card[data-settings-index]");
          if (card) activateSettings(Number(card.dataset.settingsIndex));
        });
        const connectionPanes = [...body.querySelectorAll('[data-settings-panel="connections"] > .settings-connection-tabs')];
        wireSegmentTabs([...section.querySelectorAll(".workspace-head .segment-bar button")], connectionPanes);
        // W2-1（DEV-71）：额度双阈值输入——change（失焦/回车）即写 relay，域外值由 relay
        // 钳位回正（patchQuotaCard 回显矫正值）。倒挂（warn≥stop）由 readQuotaThresholds
        // 矫正后回显，不在端上硬拦（与 relay 单一矫正口径一致）。
        // DEV-126③：「已保存」toast 等写落定后弹（成功才弹）；失败=writeQuotaCfg 单弹
        // 错误 toast＋输入回显旧值（未生效不装已生效）。
        body.addEventListener("change", (event) => {
          const inp = event.target.closest("input[data-quota-warn], input[data-quota-stop]");
          if (!inp) return;
          const key = inp.hasAttribute("data-quota-warn") ? "usageQuotaWarnPct" : "usageQuotaStopPct";
          const v = Math.round(Number(inp.value));
          if (!Number.isFinite(v) || v < 1 || v > 100) { inp.value = String(inp.hasAttribute("data-quota-warn") ? QUOTA_CFG.warn : QUOTA_CFG.stop); showToast("阈值需 1-100 的整数", "error"); return; }
          void (async () => {
            // 成功文案读服务端矫正回显值（QUOTA_CFG 已吃响应）——倒挂/域外被 relay 钳位
            // 后，toast 与卡片回显一致，不报未被采信的请求值（审查 P3-6）
            if (await writeQuotaCfg({ [key]: String(v) })) showToast("额度阈值已保存（" + (inp.hasAttribute("data-quota-warn") ? QUOTA_CFG.warn : QUOTA_CFG.stop) + "%）");
            else inp.value = String(inp.hasAttribute("data-quota-warn") ? QUOTA_CFG.warn : QUOTA_CFG.stop);
          })();
        });
        // W2-1：初始拉真值补位（静态段渲染用缺省占位）——setTimeout 0 待闭包 let 变量
        //（relayToken 等）求值完成后跑（本段渲染先于其声明行执行，直调会 TDZ）。
        setTimeout(() => { void refreshQuotaCfg(); }, 0);
        setTimeout(() => { void refreshCollectCfg(); }, 0); // DEV-255：收纳双开关初始拉真值补位（中性占位→真值；帧到达先于拉取时帧值即真值）
        // W2-1：QUOTA_UPDATED 增量帧到达也补位（会话域钩子——阈值随帧回显最新）
        window.__ccDeck005QuotaRefresh = (q) => {
          if (q && typeof q === "object" && Number.isFinite(Number(q.warnPct)) && Number.isFinite(Number(q.stopPct))) {
            const changed = Number(q.warnPct) !== QUOTA_CFG.warn || Number(q.stopPct) !== QUOTA_CFG.stop || QUOTA_CFG.on !== !!q.enabled;
            QUOTA_CFG.warn = Number(q.warnPct); QUOTA_CFG.stop = Number(q.stopPct); QUOTA_CFG.on = !!q.enabled;
            if (changed) patchQuotaCard();
          }
        };
        // DEV-255（DEV-254 web 侧）：收纳来源开关行实时跟随——SNAPSHOT（settings 单口
        // 双键与 collect 同源）与 SETTINGS_UPDATED 载荷到达即原位补值（值同 patch 幂等
        // 零闪：本端 POST 后 relay 广播回声与回显一致）。列表侧跟随在 session-domain
        // 域同帧处理（onSettingsUpdated→隐藏集现算→renderMyList）。
        window.__ccDeck005Frames?.subscribe((ev) => {
          if (!ev || ev.kind !== "frame" || !ev.frame) return;
          const fr = ev.frame;
          if (fr.type !== "SNAPSHOT" && fr.type !== "SETTINGS_UPDATED") return;
          const p = fr.type === "SNAPSHOT" ? (fr.payload && fr.payload.settings) : fr.payload; // settingsState 单口：SNAPSHOT.settings / SETTINGS_UPDATED 载荷同形
          if (!p || typeof p !== "object") return;
          if (typeof p.collect_clients !== "boolean" && typeof p.collect_cli !== "boolean") return; // 旧 relay/theme-only 帧零动作
          if (typeof p.collect_clients === "boolean") COLLECT_CFG.clients = p.collect_clients;
          if (typeof p.collect_cli === "boolean") COLLECT_CFG.cli = p.collect_cli;
          patchCollectCard();
        });
        body.addEventListener("click", (event) => {
          const toggle = event.target.closest("[data-settings-toggle]");
          // W2-1（DEV-71）：额度总开关——relay 侧 plugin-config usageQuota 键（非 localStorage
          // 客户端偏好：关=relay 停采集停告警，三端同态）。关后微条/告警随下一拍停（采集
          // 定时器仍在跑但整拍 no-op），重开即恢复——无需重启 relay。
          const quotaToggle = event.target.closest("[data-quota-toggle]");
          if (quotaToggle) {
            const next = !quotaToggle.classList.contains("active");
            quotaToggle.classList.toggle("active", next);
            quotaToggle.setAttribute("aria-pressed", String(next));
            QUOTA_CFG.on = next;
            // DEV-126③：成功 toast 等写落定后弹；失败回滚开关态（错误 toast 由
            // writeQuotaCfg 单弹——旧形态 void 不 await，先弹「已开启/已关闭」双 toast）
            void (async () => {
              if (await writeQuotaCfg({ usageQuota: next ? "1" : "0" })) showToast("额度采集与告警已" + (next ? "开启" : "关闭"));
              else {
                quotaToggle.classList.toggle("active", !next);
                quotaToggle.setAttribute("aria-pressed", String(!next));
                QUOTA_CFG.on = !next;
              }
            })();
            return;
          }
          // DEV-255（DEV-254 web 侧）：收纳来源双开关——relay plugin-config 双键
          //（collectClientSessions/collectCliSessions，三端同态：关=relay 三采集口拒建卡
          // ＋存量第三方按源隐藏）。开关态实时读（缺省显示态零硬编码）；成功 toast 等写
          // 落定后弹、失败回滚（DEV-126③ 同款）；旧 relay 键缺失由 writeCollectCfg 单弹
          // 「不支持」并回滚。
          const collectTog = event.target.closest("[data-collect-clients-toggle], [data-collect-cli-toggle]");
          if (collectTog) {
            const ckey = collectTog.hasAttribute("data-collect-clients-toggle") ? "collectClientSessions" : "collectCliSessions";
            const cnext = !collectTog.classList.contains("active");
            collectTog.classList.toggle("active", cnext);
            collectTog.setAttribute("aria-pressed", String(cnext));
            COLLECT_CFG[ckey === "collectClientSessions" ? "clients" : "cli"] = cnext;
            void (async () => {
              const label = ckey === "collectClientSessions" ? "收纳第三方客户端会话" : "收纳终端 CLI 会话";
              (await writeCollectCfg({ [ckey]: cnext ? "1" : "0" })) ? showToast(label + "已" + (cnext ? "开启" : "关闭")) : (() => {
                collectTog.classList.toggle("active", !cnext);
                collectTog.setAttribute("aria-pressed", String(!cnext));
                COLLECT_CFG[ckey === "collectClientSessions" ? "clients" : "cli"] = !cnext;
              })();
            })();
            return;
          }
          if (toggle) {
            const key = toggle.dataset.settingsToggle;
            const next = !toggle.classList.contains("active");
            toggle.classList.toggle("active", next);
            toggle.setAttribute("aria-pressed", String(next));
            try { localStorage.setItem("cc-deck-005-" + (SETTINGS_TOGGLE_KEYS[key] || key), next ? "1" : "0"); } catch (_) {}
            if (key === "sound") {
              showToast("通知声音已" + (next ? "开启" : "关闭"));
              if (next) playNotifyDing();
            } else if (key === "statusline") { // 件G：状态行开关——关=两行卡+高度收小；异常态升格不受影响
              document.documentElement.setAttribute("data-statusline", next ? "on" : "off");
              showToast("会话卡状态行已" + (next ? "开启" : "关闭"));
            } else if (key === "deliverpop") { // W-DELIVERQUIET：交付类到达弹窗（缺省关）
              showToast("交付到达弹窗已" + (next ? "开启" : "关闭") + " · 通知面板条目不受影响");
            } else {
              showToast("桌面通知已" + (next ? "开启" : "关闭"));
              if (next) void ensureNotifyPermission();
            }
            return;
          }
          if (event.target.closest("[data-settings-pair]")) {
            // 云形态：配对=输 8 位码（码即信任锚）；LAN/桌面形态走 B1 弹窗（复制链接 / 转云配对）
            if (cloudMode) { openCloudPairUI(); showToast("输入对方的 8 位配对码配对（对方电脑「这台电脑」卡「出示配对码」领取）"); return; }
            openLanPairDialog();
            return;
          }
          if (event.target.closest("[data-settings-share]")) {
            // #45 行级分享（2026-10-10）：与「＋ 配对新设备」同链——云形态输码 / LAN 弹 B1 四件套
            if (cloudMode) { openCloudPairUI(); return; }
            openLanPairDialog();
            return;
          }
          // #102 批 B：引擎目录未登录行/「立即登录」钮 → 弹登录卡（二维码扫码即登录）
          const engLoginRow = event.target.closest("[data-engine-login]");
          if (engLoginRow) {
            const eng = engLoginRow.dataset.engineLogin || "";
            if (eng && window.__ccDeck005LoginCard) window.__ccDeck005LoginCard.open(eng);
            return;
          }
          // W-ENGDIST-A 件③：未安装引擎「一键安装」钮 → 调安装器+行内进度+终态刷新
          const engInstallBtn = event.target.closest("[data-engine-install]");
          if (engInstallBtn) {
            installEngine(engInstallBtn.dataset.engineInstall || "", engInstallBtn);
            return;
          }
          if (event.target.closest("[data-settings-add-provider]")) { showToast("provider 接入在 relay 侧配置 · 见组织角色缺省引擎"); return; } // 件H2：按钮已移除（本行保留兜底——旧 DOM/书签页残留点击不再裸响）
          // 件十五：关于页项目主页/仓库链接——统一走 __ccDeck005OpenUrl（桌面 openExternal /
          // 浏览器直开，既有跨形态打开链）
          const aboutLink = event.target.closest("[data-about-link]");
          if (aboutLink) { void window.__ccDeck005OpenUrl(aboutLink.dataset.aboutLink); return; }
          // W-DESIGNHUB 图纸打开：relay 相对路径经 HttpOrigin 拼绝对地址（桌面形态
          // location 是 tauri.localhost，相对路径必断链——#158-批4a 验收单同款口径）
          // ——件H3：关于页「系统设计图纸」卡已移除（本委托随卡退役；图纸正入口=项目域第七 tab）
          // FB9 footer 两钮接线：帮助走仓库 README 外链；验证按桥的实连态给结论（不伪造通过）
          if (event.target.closest("[data-settings-help]")) { void window.__ccDeck005OpenUrl("https://github.com/humumu130/cc-deck#readme"); return; }
          if (event.target.closest("[data-settings-verify]")) {
            const b = window.__ccDeck005B4;
            if (b && b.connection === "online" && b.hasSnapshot) showToast("验证完成 · " + (window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(b.relayName) : b.relayName) + " 在线 · " + (b.sessions ? b.sessions.size : 0) + " 会话在册");
            else if (b && b.connection === "connecting") showToast("验证中 · 连接建立中，首批数据到达后自动同步");
            else showToast("验证未通过 · relay 未连接（自动重连中）");
            return;
          }
          // #158-批3 连接诊断行：err / 缺 Node 态可点——跳 nodejs.org 安装引导（批4a 走统一外链兜底链）
          const diagRow = event.target.closest('[data-relay-diag][data-diag="err"], [data-relay-diag][data-diag="node"]');
          if (diagRow) { void window.__ccDeck005OpenUrl("https://nodejs.org/zh-cn"); return; }
          if (event.target.closest("[data-update-check]")) { void manualCheckUpdate(); return; }
          // W-MIG 设置导出/导入：导入两段确认（armed → 「确认导入？」3s 窗）防误触覆盖
          if (event.target.closest("[data-settings-export]")) { exportSettings(); return; }
          const importBtn = event.target.closest("[data-settings-import]");
          if (importBtn) {
            if (importBtn.dataset.armed) {
              importBtn.dataset.armed = ""; importBtn.textContent = "导入";
              const fileInput = document.querySelector('[data-settings-panel="about"] [data-settings-import-file]');
              if (fileInput) fileInput.click();
            } else {
              importBtn.dataset.armed = "1"; importBtn.textContent = "确认导入？";
              setTimeout(() => { importBtn.dataset.armed = ""; importBtn.textContent = "导入"; }, 3000);
            }
            return;
          }
          const uiScaleBtn = event.target.closest("[data-ui-scale-option]"); // FB10：字号档点击（委排在设置 body 上，与密度档分离——密度档另有全局委排）
          if (uiScaleBtn) { applyUiScale(uiScaleBtn.dataset.uiScaleOption, true); return; }
          // W-ICON② 快捷键自定义接线：单组合类点 chip 进捕获态；方向键档点 chip 循环 Alt/Ctrl
          const keyChip = event.target.closest("[data-keymap-chip]");
          if (keyChip) {
            if (keyChip.dataset.keymapChip === "toggle" && !(window.ccDeck || window.__TAURI__)) { showToast("浏览器形态不支持全局快捷键"); return; }
            startKeyCapture(keyChip.dataset.keymapChip, keyChip);
            return;
          }
          const kbmodChip = event.target.closest("[data-kbmod-chip]");
          if (kbmodChip) {
            const nextMod = kbMod() === "ctrl" ? "alt" : "ctrl";
            try { localStorage.setItem(KBMOD_STORE, nextMod); } catch (_) {}
            refreshKeyChips();
            showToast("方向键修饰键已切换为 " + (nextMod === "alt" ? "Alt" : "Ctrl"));
            return;
          }
          if (event.target.closest("[data-keymap-reset]")) { resetKeymap(); return; }
          if (event.target.closest("[data-retired-purge]")) { // [W-RETIRED] 一键清退休会话（用户 1030：手工逐张清太麻烦）——relay 侧名单单源判定+既有删链
            const bridge = window.__ccDeck005B4;
            if (!bridge || typeof bridge.sendCommand !== "function") { showToast("命令通道未就绪"); return; }
            showToast("正在清理退休会话…");
            bridge.sendCommand("COMMAND_ORG_ACTION", { action: "retired-purge" }).then((ack) => {
              if (ack && ack.ok) showToast("已清理退休会话 " + (((ack.data || {}).purged) || 0) + " 张");
              else showToast((ack && ack.error) || "清理未确认（relay 未连接或旧版不支持）");
            });
            return;
          }
        });
        activateSettings(SETTINGS_PANELS.indexOf("connections")); // W-SETTINGS3 批1：面板序 V3 化后默认页仍=连接与设备（source-manage「管理与配对新源」跳入语义不变；旧序 0=connections）
        });
      }
      function initSettingsLiveData() {
        const bridge = window.__ccDeck005B4;
        if (!bridge) return;
        const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
        const oneLine = (t) => { const v = String(t ?? "").replace(/\s+/g, " ").trim(); return v.length > 160 ? v.slice(0, 160) + "…" : v; }; // #102 批 A：auth_hint 单行化（本块独立定义，不跨 script 块借对话域同名函数）
        const ENGINE_SHORT = { claude: "Claude", codex: "Codex", trae: "Trae", "qwen-code": "Qwen", codebuddy: "CodeBuddy", zcode: "ZCode" };
        const ENGINE_BADGE = { claude: "claude", codex: "codex", trae: "trae", "qwen-code": "qwen", codebuddy: "codebuddy", zcode: "zcode" };
        // ---------- #280-A 失焦根修：settings-live 容器统一写口 ----------
        // 旧版 connLive 等容器无条件 innerHTML 整块重写——输入框在容器内，下一帧
        // SNAPSHOT/心跳到达即重渲（1-2s 节奏）=用户实锤「自动失焦+已输入内容消失」。
        // 统一写口：焦点在容器内可编辑元素上时跳过本轮重写（值/焦点/IMe 全保），
        // 焦点真正离开容器后补刷一帧（focusout 委托，容器内互切不触发）。
        const liveSkipped = new WeakSet();
        function liveSetHtml(el, html) {
          if (!el) return;
          const a = document.activeElement;
          if (a && el.contains(a) && a.matches && a.matches("input, select, textarea, [contenteditable='true']")) {
            liveSkipped.add(el);
            return; // 输入中：跳过本轮，等 focusout 补刷（防打字被 innerHTML 清掉）
          }
          liveSkipped.delete(el);
          el.innerHTML = html;
        }
        document.addEventListener("focusout", (ev) => {
          const t = ev.target;
          const live = t && t.closest && t.closest("[data-settings-live]");
          if (!live || !liveSkipped.has(live)) return;
          const next = ev.relatedTarget; // 容器内互切（input→保存钮）不算离开
          if (next && live.contains(next)) return;
          liveSkipped.delete(live);
          if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
        });
        // ---------- CONNV4 批C-件二（connv4c2）：连入设备台账+双键（桥侧 POST /api/device-admin） ----------
        // 桥侧 PR#145（fix/connv4c1）：list 混源台账（dev/kind/name/paired_at/last_seen/online/
        // trust/cooldown_until/ignored_at/note）+kick/ignore/unignore 三写（kick 分型：手机类=作废
        // 配对信任需重配对；账号类（网页/手表/其他）=断开+24h 冷却；ignore=拉黑常驻；unignore=恢复）。
        // UI 四原则：①不假成功——写面 500/503/网络败统一人话失败 toast（C1R1 P1 同族纪律 UI 面）
        // ②确认走页内双钮条（sdel-confirm-bar 同款——Nova 壳原生 confirm() 被桥默认拒，:4023 实锤）
        // ③刷新只「卡开+动作后」（list 重拉，不轮询——桥侧 online 判据实时性足够）④旧 relay 404=
        // 能力缺席回落旧台账链（relay_devices 渲染零改续用，能力位口径同 deliverables）。
        // 军规：小标签 ≤3 字（手机/电脑/网页/手表/在线/离线/冷却中/已忽略）；红=错误系（踢钮）、
        // 橙=交互系——踢钮红描边即交互按钮用红系的唯一例外（destructive 语义，评审 R2 双键口径）。
        const DEV_ADMIN = { cache: null, unsupported: false, inFlight: false, pending: null, oldDevices: null };
        // CONNV4 批E：wb- 聚合行虚拟键（pending/确认条/data-devadmin-row 三处共用）——下划线
        // 形态在后端 dev 正则（^[a-z]{2}-[0-9a-f]{6,64}$）外，与真设备号零碰撞
        const WB_AGG_KEY = "__wb-agg__";
        const DEV_KIND_TXT = { phone: "手机", watch: "手表", web: "网页", lan: "局域网", other: "电脑" };
        const DEV_KIND_ICON = { phone: "icon-phone", watch: "icon-phone", web: "icon-globe", lan: "icon-desktop", other: "icon-desktop" }; // 无 icon-watch 字形：手表复用 phone 形，类型 tag 消歧；lan=LAN 邻居中继（connv4d fix1）复用 desktop 形（批D+批E 并）
        const devAdminUrl = () => {
          // token 链尾挂 __ccDeck005Token 全局活镜像（:1874 canonical/:1921 壳探测更新——
          // acctLanToken :4384 同款先例：ctx.cfg/闭包 relayToken 在浏览器 file:// 无 wsUrl
          // 形态恒空，镜像恒在）
          const t = String((ctx.cfg && ctx.cfg.token) || relayToken || window.__ccDeck005Token || "");
          if (!t) return null;
          const base = shellProbe && localRelayInfo ? "http://127.0.0.1:" + (localRelayInfo.port || 8787) : location.origin;
          return base + "/api/device-admin?token=" + encodeURIComponent(t);
        };
        async function fetchDevAdminList() {
          const url = devAdminUrl();
          if (!url || DEV_ADMIN.inFlight) return;
          DEV_ADMIN.inFlight = true;
          try {
            const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "list" }), signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined });
            if (r.status === 404) { DEV_ADMIN.unsupported = true; return; } // 旧 relay 无此 API：回落旧链（本轮会话不再试）
            const j = await r.json().catch(() => null);
            if (!r.ok || !j || !j.ok || !Array.isArray(j.devices)) throw new Error("bad list");
            DEV_ADMIN.cache = j.devices;
            DEV_ADMIN.unsupported = false;
          } catch (_) { /* 拉取失败零打扰：保旧渲染（动作后/重开会话再试） */ }
          finally { DEV_ADMIN.inFlight = false; }
        }
        async function devAdminWrite(action, dev) {
          const url = devAdminUrl();
          if (!url) return false;
          try {
            const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, dev }), signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
            const j = await r.json().catch(() => null);
            return r.ok && j && j.ok === true; // 500/503/400/网络败统一 false——失败分支人话示警，不假成功
          } catch (_) { return false; }
        }
        function devAdminToast(msg, isErr) {
          try { if (window.__ccDeck005B4 && typeof window.__ccDeck005B4.toast === "function") { window.__ccDeck005B4.toast(msg, isErr ? "error" : undefined); return; } } catch (_) {}
          showToast(msg); // bridge 未就绪兜底（域内 2.2s toast）
        }
        async function devAdminRun(action, dev) {
          DEV_ADMIN.pending = null;
          const okRun = await devAdminWrite(action, dev);
          if (!okRun) { devAdminToast("操作未生效：管理数据写入失败", true); }
          else if (action === "kick") {
            // P1-A（C2R1 返修）：成功反馈兑现确认条的分型承诺——手机类=作废配对信任需重配对；
            // 账号类（网页/手表/其他）=断开+24h 冷却（桥侧 PR#145 kick 语义）。kind 回查与确认条
            // 同源（cache/oldDevices 双查），目标行被挤掉的边角回落 other=账号类文案。
            const d = (DEV_ADMIN.cache || []).find((x) => x && x.dev === dev) || (DEV_ADMIN.oldDevices || []).find((x) => x && x.id === dev);
            const kind = d && DEV_KIND_TXT[d.kind] ? d.kind : "other";
            devAdminToast(kind === "phone" ? "已踢出 · 对方需重新配对后才能再连" : "已断开 · 24 小时内不再自动重连");
          }
          else if (action === "ignore") devAdminToast("已忽略 · 该设备不再自动连入，可在列表底部恢复");
          else devAdminToast("已恢复 · 对方需重新配对/确认后再连");
          await fetchDevAdminList(); // P2-b 口径（C2R1 返修）：动作后始终重拉读面（成败都刷，非「失败不重拉」）——503/网络败时 fetchDevAdminList catch 保旧台账，行态如实
          if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
        }
        // CONNV4 批E：聚合行「断开当前连接」——对全部在线无名 wb- 逐个 kick（主 token 共享：
        // 断=当前 ws 全下线，各上 24h 冷却=账号类 kick 语义）。串行 for-await（写库不并发）；
        // 部分失败人话计数不假成功（C2R1 同族纪律）；结束统一重拉+重渲。
        async function wbAggKickAll() {
          DEV_ADMIN.pending = null;
          const targets = (DEV_ADMIN.cache || []).filter((d) => d && d.kind === "web" && !String(d.name || "").trim() && !(Number(d.ignored_at || 0) > 0) && d.online === true);
          if (!targets.length) { devAdminToast("没有在线的网页连接", true); }
          else {
            let okN = 0;
            for (const d of targets) { if (await devAdminWrite("kick", d.dev)) okN++; }
            devAdminToast(okN === targets.length ? "已断开 · " + okN + " 个网页连接 · 24 小时内不再自动重连" : "部分未生效：" + okN + "/" + targets.length + " 已断开（可重试）", okN !== targets.length);
          }
          await fetchDevAdminList();
          if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
        }
        function renderDevAdminRows(devLive) {
          const now = Date.now();
          const relTime = (ts) => { const m = Math.max(1, Math.round((now - Number(ts || 0)) / 60_000)); return m < 60 ? m + " 分钟" : m < 1440 ? Math.round(m / 60) + " 小时" : Math.round(m / 1440) + " 天"; };
          const list = (DEV_ADMIN.cache || []).filter((d) => d && typeof d.dev === "string");
          const known = new Set(list.map((d) => d.dev));
          // 旧台账并集去重：同 dev 键只留 admin 行（管理态/双键都在 admin 行）；admin 缺席的旧行尾插（无管理钮——旧形态只读）
          const legacy = (DEV_ADMIN.oldDevices || []).filter((d) => d && typeof d.id === "string" && !known.has(d.id));
          // CONNV4 批E（评审 R6）：无名 wb- 纯网页行聚合「网页 ×N」一行——主 token 共享语义
          //（真踢除=per-device token 独立立项不在本批），行内只给「断开当前连接」（对全部
          // 在线 wb- peerKicker）。带名字的 wb- 行（配对过的网页源）不聚合照旧逐行；忽略行
          // 沉底管理区不进聚合组。判定与 wbAggKickAll/mobile 只读台账（__ccDeck005DevAdminLedger
          // 消费侧）三处同构：kind==="web" && 无名 && 非 ignored。
          const isWbPure = (d) => d.kind === "web" && !String(d.name || "").trim() && !(Number(d.ignored_at || 0) > 0);
          const act = list.filter((d) => !isWbPure(d) && !(Number(d.ignored_at || 0) > 0));
          const ign = list.filter((d) => Number(d.ignored_at || 0) > 0); // 忽略行沉底
          const wbPure = list.filter(isWbPure); // 聚合组（活动区内独立一行，置 named 行之后——临时网页端次要信息位）
          const wbOn = wbPure.filter((d) => d.online === true);
          const rowHtml = (d) => {
            const kind = DEV_KIND_TXT[d.kind] ? d.kind : "other";
            const ignored = Number(d.ignored_at || 0) > 0;
            const coolLeft = Number(d.cooldown_until || 0) - now;
            const cooling = coolLeft > 0;
            const on = d.online === true && !ignored;
            const name = String(d.name || "").trim() || (DEV_KIND_TXT[kind] + "设备");
            const sub = ignored ? "已忽略 · " + relTime(d.ignored_at) + "前标记"
              : on ? "当前在线 · 已连 " + relTime(d.paired_at)
              : "上次在线 " + relTime(d.last_seen) + " 前" + (cooling ? " · 冷却剩 " + Math.max(1, Math.round(coolLeft / 3_600_000)) + " 小时" : "");
            const dev = esc(d.dev);
            // connv4d fix1（P1-2）：rl-（LAN 邻居）行不带「踢」——relay 侧 gate 已拒
            //（无持久连接可断/冷却无消费方），UI 同步分型防点了恒 400 的死钮；
            // 「忽略」（预拒）与「恢复」（解除拒绝记忆）保持——两写已放行。
            const isLan = kind === "lan";
            const adminTag = ignored ? '<span class="tag">已忽略</span>' : cooling ? '<span class="tag" title="冷却剩 ' + Math.max(1, Math.round(coolLeft / 3_600_000)) + ' 小时（期间不自动重连）">冷却中</span>' : "";
            const keys = ignored
              ? '<button class="row-share" data-devadmin-unignore="' + dev + '" type="button" title="解除忽略：对方需重新配对/确认后再连">恢复</button>'
              : (isLan ? "" : '<button class="row-share devadmin-kick" data-devadmin-kick="' + dev + '" type="button" title="' + (kind === "phone" ? "踢出：作废配对信任，对方需重新配对" : "断开：24 小时内不再自动重连") + '">踢</button>') +
                '<button class="row-share" data-devadmin-ignore="' + dev + '" type="button" title="永久忽略该设备（不再自动连入），可在列表底部恢复">忽略</button>';
            return '<div class="v8-swrow dev-row' + (ignored ? " dev-ignored" : "") + '" data-devadmin-row="' + dev + '"><span class="v8-swico dev-ico ' + esc(kind) + '"><svg class="icon-inline" aria-hidden="true"><use href="#' + DEV_KIND_ICON[kind] + '"></use></svg></span><div class="v8-swtxt">' + esc(name) + '<div class="v8-swd">' + sub + '</div></div><span class="tag">' + DEV_KIND_TXT[kind] + '</span><span class="tag ' + (on ? "done" : "") + '">' + (on ? "在线" : "离线") + "</span>" + adminTag + '<div class="devadmin-keys">' + keys + "</div></div>";
          };
          const p = DEV_ADMIN.pending;
          const confirmHtml = p ? (() => {
            if (p.dev === WB_AGG_KEY) { // 批E：聚合行确认条（断开全部在线网页连接——账号类 kick 语义）
              return '<div class="devadmin-confirm" data-devadmin-confirm="' + WB_AGG_KEY + '"><span class="txt">断开全部 ' + wbOn.length + ' 个网页连接 · 24 小时内不再自动重连</span>' +
                '<button class="row-share" data-devadmin-cancel type="button">取消</button>' +
                '<button class="row-share devadmin-kick" data-devadmin-go="' + WB_AGG_KEY + '" type="button">确认断开</button></div>';
            }
            const d = list.find((x) => x.dev === p.dev) || (DEV_ADMIN.oldDevices || []).find((x) => x && x.id === p.dev);
            const kind = d && DEV_KIND_TXT[d.kind] ? d.kind : "other";
            const msg = p.action === "ignore" ? "永久忽略，可在下方恢复" : kind === "phone" ? "踢出后需重新配对" : "断开并 24 小时内不再自动重连";
            const verb = p.action === "ignore" ? "忽略" : "踢出";
            return '<div class="devadmin-confirm" data-devadmin-confirm="' + esc(p.dev) + '"><span class="txt">' + esc(msg) + "</span>" +
              '<button class="row-share" data-devadmin-cancel type="button">取消</button>' +
              '<button class="row-share devadmin-kick" data-devadmin-go="' + esc(p.dev) + '" type="button">确认' + verb + "</button></div>";
          })() : "";
          const parts = [];
          for (const d of act) { parts.push(rowHtml(d)); if (p && p.dev === d.dev && p.action !== "unignore") parts.push(confirmHtml); }
          if (wbPure.length) { // 批E 聚合行：「网页 ×N」（在线数/总数副行）+仅「断开当前连接」（R6 定案——单行钮语义，非逐行管理）
            parts.push('<div class="v8-swrow dev-row" data-devadmin-row="' + WB_AGG_KEY + '"><span class="v8-swico dev-ico web"><svg class="icon-inline" aria-hidden="true"><use href="#icon-globe"></use></svg></span>'
              + '<div class="v8-swtxt">网页 ×' + wbPure.length + '<div class="v8-swd">' + (wbOn.length ? "在线 " + wbOn.length + " / " + wbPure.length + " · 共用主 token · 断开=全部当前网页连接下线" : "全部离线 · 共 " + wbPure.length + " 个网页端") + '</div></div>'
              + '<span class="tag">网页</span><span class="tag ' + (wbOn.length ? "done" : "") + '">' + (wbOn.length ? "在线" : "离线") + "</span>"
              + '<div class="devadmin-keys">' + (wbOn.length ? '<button class="row-share devadmin-kick" data-devadmin-wbkick type="button" title="断开当前连接：对全部 ' + wbOn.length + ' 个在线网页端断连（24 小时内不再自动重连）">断开</button>' : "") + "</div></div>");
            if (p && p.dev === WB_AGG_KEY) parts.push(confirmHtml);
          }
          for (const d of ign) { parts.push(rowHtml(d)); if (p && p.dev === d.dev) parts.push(confirmHtml); }
          if (p && !parts.includes(confirmHtml) && confirmHtml) parts.push(confirmHtml); // 目标行被刷新挤掉的兜底（确认条不丢）
          for (const d of legacy) {
            const on = d.online === true;
            parts.push('<div class="v8-swrow dev-row"><span class="v8-swico dev-ico ' + esc(String(d.kind || "browser")) + '"><svg class="icon-inline" aria-hidden="true"><use href="#icon-' + (d.kind === "phone" ? "phone" : d.kind === "browser" ? "globe" : "desktop") + '"></use></svg></span><div class="v8-swtxt">' + esc(String(d.name || "未知设备")) + '<div class="v8-swd">旧台账记录（升级 relay 后可管理）</div></div><span class="tag ' + (on ? "done" : "") + '">' + (on ? "在线" : "离线") + "</span></div>");
          }
          liveSetHtml(devLive, parts.join("") || '<div class="v8-escape">暂无客户端连接记录 · 点上方「出示配对码」可添加手机或另一台电脑。</div>');
        }
        if (!window.__ccDeck005DevAdminWired) { // 点击委托一次挂载（render 多拍不叠监听）
          window.__ccDeck005DevAdminWired = true;
          window.__ccDeck005DevAdminRefresh = () => { void fetchDevAdminList().then(() => { if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive(); }); };
          // CONNV4 批E：台账只读口（mobile「这台电脑」反向视图最小面——005-mobile IIFE 消费；
          // null=未拉到/旧 relay 404（unsupported 同 null——消费侧回落 relay_devices 旧链））
          window.__ccDeck005DevAdminLedger = () => (DEV_ADMIN.unsupported ? null : DEV_ADMIN.cache);
          document.addEventListener("click", (ev) => {
            const kick = ev.target.closest("[data-devadmin-kick]");
            const ign = ev.target.closest("[data-devadmin-ignore]");
            const unign = ev.target.closest("[data-devadmin-unignore]");
            const go = ev.target.closest("[data-devadmin-go]");
            const cancel = ev.target.closest("[data-devadmin-cancel]");
            const wbKick = ev.target.closest("[data-devadmin-wbkick]"); // 批E：聚合行断开钮（确认条走 pending 同链）
            if (wbKick) { DEV_ADMIN.pending = { dev: WB_AGG_KEY, action: "kick" }; }
            else if (kick) { DEV_ADMIN.pending = { dev: kick.dataset.devadminKick, action: "kick" }; }
            else if (ign) { DEV_ADMIN.pending = { dev: ign.dataset.devadminIgnore, action: "ignore" }; }
            else if (unign) { void devAdminRun("unignore", unign.dataset.devadminUnignore); return; }
            else if (go) {
              const pp = DEV_ADMIN.pending;
              if (pp && pp.dev === go.dataset.devadminGo) {
                if (pp.dev === WB_AGG_KEY) { void wbAggKickAll(); return; } // 批E：聚合确认→批量断开全部在线 wb-
                void devAdminRun(pp.action, pp.dev); return;
              }
            }
            else if (cancel) { DEV_ADMIN.pending = null; }
            else return;
            if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
          });
        }

        const render = () => {
          const section = document.querySelector("#d-settings");
          const bodyEl = section?.querySelector(".workspace-body");
          if (!section || !bodyEl?.dataset.settingsReady) return;
          const snap = bridge.snapshot && typeof bridge.snapshot === "object" ? bridge.snapshot : {};
          const caps = snap.source_capabilities || {};
          const catalog = Array.isArray(caps.engine_catalog) ? caps.engine_catalog : null;
          // #158-批3 状态遮蔽修复（审查 R4）：快照只在连接层仍在线/连接中时兜底「在线」——
          // WS 已断（offline/unconfigured）时曾收过 SNAPSHOT 也显示实际态，不再假「在线」
          const connState = bridge.hasSnapshot && bridge.connection !== "offline" && bridge.connection !== "unconfigured" ? "online" : bridge.connection;
          const stateText = connState === "online" ? "在线" : connState === "connecting" ? "连接中" : "未连接";
          const desktopForm = !!(window.__TAURI__ || window.ccDeck); // #280-A：提升出分支（devLive 在分支外消费）
          const connLive = section.querySelector('[data-settings-live="connections"]');
          const remoteLive = section.querySelector('[data-settings-live="remote-sources"]');
          // #280-A IA 重梳：远程源独立卡（云形态整块由云槽渲染，本卡隐藏防双份）
          if (section.querySelector("[data-conn-remote-card]")) section.querySelector("[data-conn-remote-card]").hidden = false; // CONNV3 三态矩阵（v2）：https 云形态不再整卡隐藏——「源列表」卡恒可见（卡头「＋ 添加」=云形态唯一添加入口，v1 整卡 hidden 会连坐丢失；槽 data-cloud-settings-slot 保留为云内容兜底注入位）
          if (connLive) {
            if (cloudMode) {
              // 缝合点 d：云形态连接面板整块交给云链模块渲染（云桥状态行/本页设备行/输码表单/重试钮）
              // CONNV3 三态矩阵（v2）：https 云形态下「源列表」卡不再隐藏——服务器列表/空态引导
              // 注入本卡 remote-sources 容器（与壳内切云形态同款内容流 cloudSettingsRows(false)）；
              // connLive 槽承载云身份域（本设备/输码/诊断——renderCloudUI 注入），各归其位防混排
              // CONNV3 审查 P1：cloudSettingsRows(false) 的 cloudUIOn() 尾块在本形态（https 云）会把
              // 本设备/诊断/输码表单追加进「源列表」卡——与 connLive 槽 cloudSelfRows 双份。此处只注
              // 服务器域（sdelServerRows/空态引导行——与 cloudSettingsRows 空态同文案），身份域归槽。
              if (remoteLive) {
                // CONNV4 批A：云形态同源注入 sourceListRows（五段序——本机置顶+acct 三态+配对码源；
                // 旧手拼 servers+acct 双段与空态分叉逻辑上收单口）
                liveSetHtml(remoteLive, sourceListRows());
              }
              liveSetHtml(connLive, '<div data-cloud-settings-slot></div>');
              renderCloudUI();
            } else {
              // #158-批3：桌面形态加 relay 诊断小字行（relayStatus 病因透出）；端口行优先取
              // 探测命中端口（tauri.localhost 的 location.port 是空，8787 硬编会误导多端口变体）
              const shellDiag = !!(window.ccDeck && typeof window.ccDeck.relayStatus === "function");
              const relayPort = (localRelayInfo && localRelayInfo.port) || location.port || "8787";
              // #45 行级分享钮（2026-10-10）：旧壳 srv-share 语义对位——恒渲染、未在线置灰，
              // 点击开 B1 配对弹窗（openLanPairDialog，QR/码/链接/设备四件套）；云形态行由
              // cloudSettingsRows 渲染（未配对时自带输码表单），不进此分支
              const shareOn = connState === "online";
              const shareBtn = '<button class="row-share" data-settings-share type="button"' + (shareOn ? "" : " disabled")
                + ' title="' + (shareOn ? "手机扫一下接入这台电脑（同网直连 · 跨网云桥，自动路由）" : "relay 未在线 · 连接后可分享") + '">分享</button>';
              // W-V8R 批6（连接与设备 v8 化）：relay 卡=relaystat 形态（v8 setpage-conn：
              // 绿点+主行+meta+动作钮右置），远程源/本页设备行=swrow 形态（v8 已配设备卡行）
              // #280-A IA 重梳（用户裁定「逻辑混乱」）：原 connLive 单列混排四类关注点
              //（relay 状态/远程源列表/源名编辑/本设备行）——拆三卡：本机 relay（状态+源名
              // 编辑同卡=同主体）、远程源（cloudSettingsRows(false) 不含源名行）、本设备与
              // 配对（devLive）。写口全走 liveSetHtml（#280-A 失焦根修：输入中跳过重写）。
              // conn-page-v2 ⑤：状态一行紧凑（名称·状态·端口一气呵成，meta 行/诊断行
              // 并入 title 悬浮——三行说一件事退役）；③④：分享旁「编辑」ghost 钮点开
              // 行内单行改名（常驻 3 行改名块退役，源名编辑行仅云槽/移动端保留）；
              // ②：验证全部连接收纳为本卡 ghost 小钮（footer 独立区退役）
              const relayDispName = esc(window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(bridge.relayName) : bridge.relayName);
              const diagHtml = shellDiag ? '<p class="relay-diag" data-relay-diag role="note"></p>' : "";
              liveSetHtml(connLive,
                `<div class="v8-relaystat" title="${relayDispName} · ${stateText} · 端口 ${relayPort}">${diagHtml}<span class="v8-rdot2 ${connState === "online" ? "" : "off"}"></span><div class="st">${relayDispName} · ${stateText} · 端口 ${relayPort}</div><div class="relaystat-acts">${shareBtn}<button class="row-share" data-conn-rename-open type="button"${connState === "online" ? "" : " disabled"} title="重命名本机源名称">编辑</button><button class="row-share" data-settings-verify type="button" title="逐项探测 relay 与各引擎连通性">验证</button></div></div>` +
                (window.__ccDeck005ConnRenameOpen
                  ? '<div class="conn-rename-row"><input class="composer-input" data-relay-name-input type="text" maxlength="12" placeholder="新名称" aria-label="源名称"><span class="rname-count" data-relay-name-count aria-live="polite">0/12</span><button class="primary-btn" data-relay-name-save type="button">保存</button><button class="row-share" data-conn-rename-close type="button">取消</button></div><div class="v8-swd conn-rename-hint">留空恢复主机名 · 回车提交</div>'
                  : ""));
              // W-SDEL 远程源区（多条+连接/编辑/删除；死条目清理不依赖云链激活态）——
              // withName=false：源名编辑归本机 relay 卡，云形态槽内仍自带（cloudSettingsRows() 缺省 true）
              liveSetHtml(remoteLive, sourceListRows()); // CONNV4 批A：五段序单口（本机置顶+acct 三态+配对码源——cloudSettingsRows(false) 退役）
              void fetchLanPeers(); // CONNV4 批D：LAN 段数据源（节流 5s 异步——本拍吃缓存，到达后 refresh 重渲；https/无 token 形态静默隐藏段）
              if (shellDiag) void refreshRelayDiag();
            }
          }
          // conn-page-v2 ⑧：模块③=以本机为源的客户端清单（SNAPSHOT.relay_devices 真实
          // 台账：设备图标+名称+在线/最近在线；桌面 App 版本行退役=关于页重复概念）。
          // 旧 relay 无字段 → 本页设备单行兼容（能力位判在场，与 deliverables 同口径）
          const devLive = section.querySelector('[data-settings-live="devices"]');
          if (devLive) {
            const devices = Array.isArray(snap.relay_devices) ? snap.relay_devices.filter((d) => d && typeof d.id === "string") : null;
            DEV_ADMIN.oldDevices = devices || []; // CONNV4C2：新旧台账合并的旧侧（admin 缺席行尾插去重）
            if (DEV_ADMIN.cache) {
              // CONNV4C2 新链：桥侧 /api/device-admin 台账（管理态+双键），快照重渲吃缓存（不轮询）
              renderDevAdminRows(devLive);
            } else if (!DEV_ADMIN.unsupported) {
              // P2-a（C2R1 返修）：token 全空（devAdminUrl null 连请求都不发）或壳形态探测落空
              //（base=tauri.localhost fetch 恒败）=本轮永不发起拉取的形态——占位不再宣称
              //「正在读取…」（假态恒驻），换诚实口径（与下方旧链无台账 escape 同句族）。
              // token 后续到位/探测命中时 render 重评即自动恢复常链，无状态钉死。
              if (!devAdminUrl() || (shellProbe && !localRelayInfo)) {
                liveSetHtml(devLive, '<div class="v8-escape">当前 relay 版本未下发客户端台账（升级 relay 后此处显示已连终端清单）。</div>');
              } else {
                // 首开（或上次拉取失败）：占位+异步首拉——成功换新链渲染，404 落回旧链（能力位）
                liveSetHtml(devLive, '<div class="v8-escape">正在读取连入设备台账…</div>');
                void fetchDevAdminList().then(() => {
                  const dl = document.querySelector('[data-settings-live="devices"]');
                  if (!dl) return;
                  if (DEV_ADMIN.cache) renderDevAdminRows(dl);
                  else if (DEV_ADMIN.unsupported && typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
                });
              }
            } else {
            // 旧链（旧 relay 无 device-admin API）：relay_devices 渲染零改续用——conn-page-v2 ⑧ 原语义
            const relSeen = (ts) => {
              const m = Math.max(1, Math.round((Date.now() - Number(ts || 0)) / 60_000));
              if (m < 60) return m + " 分钟前在线";
              if (m < 60 * 24) return Math.round(m / 60) + " 小时前在线";
              return Math.round(m / 1440) + " 天前在线";
            };
            const DEV_ICON = { phone: "icon-phone", desktop: "icon-desktop", browser: "icon-globe" }; // conn-page-v2 P2-4b：browser 独立 globe 字形（与 desktop 不再同形）
            const relTime = (ts) => { const m = Math.max(1, Math.round((Date.now() - Number(ts || 0)) / 60_000)); return m < 60 ? m + " 分钟前" : m < 1440 ? Math.round(m / 60) + " 小时前" : Math.round(m / 1440) + " 天前"; };
            // P2-4a 护栏：first_seen 缺失（旧台账/mock 数据）不渲染「两万天前」——回落当前在线（与 tag 同义仅降级路径，真台账恒有 first_seen）
            const firstSeenSub = (d) => { const fs0 = Number(d.first_seen || 0); return fs0 > 0 && Date.now() - fs0 < 3650 * 1440_000 ? "首次连接 " + relTime(fs0) : "当前在线"; };
            const rows = devices && devices.length
              ? devices.slice(0, 8).map((d) => {
                  const on = d.online === true;
                  return '<div class="v8-swrow dev-row"><span class="v8-swico dev-ico ' + esc(String(d.kind || "browser")) + '"><svg class="icon-inline" aria-hidden="true"><use href="#' + (DEV_ICON[d.kind] || "icon-desktop") + '"></use></svg></span><div class="v8-swtxt">' + esc(String(d.name || "未知设备")) + '<div class="v8-swd">' + (on ? firstSeenSub(d) : relSeen(d.last_seen)) + "</div></div>" + '<span class="tag ' + (on ? "done" : "") + '">' + (on ? "在线" : "离线") + "</span></div>";
                }).join("")
              : devices
                ? '<div class="v8-escape">暂无客户端连接记录 · 点上方「出示配对码」可添加手机或另一台电脑。</div>'
                : '<div class="v8-swrow"><span class="v8-swico dev-ico browser"><svg class="icon-inline" aria-hidden="true"><use href="#icon-desktop"></use></svg></span><div class="v8-swtxt">' + (desktopForm ? "桌面 App（本机）" : "浏览器 · 本设备") + '<div class="v8-swd">本页即已连客户端 · 配对 token ' + (connState === "unconfigured" ? "未配置" : "已就绪") + "</div></div>" + '<span class="tag ' + (connState === "unconfigured" ? "" : "done") + '">' + (connState === "unconfigured" ? "待配对" : "在线") + "</span></div>" +
                  '<div class="v8-escape">当前 relay 版本未下发客户端台账（升级 relay 后此处显示已连终端清单）。</div>';
            liveSetHtml(devLive, rows);
            }
          }
          // W-ACCOUNT 件三：账号卡（登录/注册+已登录态+设备计数）——写口同 liveSetHtml（#280-A 失焦保护同享）
          acctMaybeRehydrate(snap); // 件三补：无凭据但 relay 已绑→拉取再水化（异步，回帧后下轮 render 生效）
          const acctLive = section.querySelector('[data-settings-live="account"]');
          if (acctLive) liveSetHtml(acctLive, accountSettingsRows());
          const provLive = section.querySelector('[data-settings-live="provider"]');
          if (provLive) {
            // W-ZCODE-C（1111 拍板 C）：zcode 产品化标注——短句升格+完整口径进 title。
            //（同源常量副本：session-domain.js ZCODE_NOTE + expo NewSessionModal——三处同步改）。
            // 复评触发器：官方 npm 分发出现时复评（届时撤本特判+engine-catalog unsupported 分支）。
            const ZCODE_NOTE = "无官方 npm 分发 · CLI 已开源（zai-org/ZCode），社区包未经供应链审计暂不接入 · GLM 用户可走 claude 别名桥接 · 官方 npm 分发出现时复评";
            if (!catalog) liveSetHtml(provLive, '<div class="v8-escape">该 relay 未下发引擎目录（旧版本）· 引擎状态不可用。</div>'); /* W-SETTINGS3 批2：空态蓝描边 banner 退役，回 V3 灰字内联说明 */
            else liveSetHtml(provLive, catalog.map((e) => {
              if (!e || typeof e.id !== "string") return "";
              const ok = e.state === "ready";
              const na = e.state === "needs_auth"; // #102 批 A：装了未登录——黄点+登录指引（不混「待装」）
              const label = esc(e.label) || esc(ENGINE_SHORT[e.id]) || esc(e.id);
              const copy = ok
                ? (Array.isArray(e.models) && e.models.length ? `已接 · ${e.models.length} 个模型` : "已接 · 使用引擎默认模型")
                : na
                  ? esc(oneLine(e.auth_hint || "请先完成引擎登录"))
                  : (e.id === "zcode" ? "未接入 · 无官方分发" : e.state === "unsupported" ? "未接入" : "未安装"); // W-ENGINESLIM（1106 用户令）：二字短标——与新建会话下拉 engineStateText 同口径；W-ZCODE-C：zcode 升产品短句
              const tag = ok ? '<span class="tag done">已接</span>' : na ? '<span class="tag authn">未登录</span>' : e.state === "unsupported" ? '<span class="tag">未接入</span>' : '<span class="tag">待装</span>';
              // #102 批 B：未登录行加「立即登录」钮（点行同效）——弹登录卡扫码即登录
              const loginBtn = na ? `<button class="row-share" data-engine-login="${esc(e.id)}" type="button" title="拉起登录面板，扫码完成登录">立即登录</button>` : "";
              // W-ENGDIST-A 件③：未安装+可装引擎（qwen/codex/codebuddy/trae；zcode unsupported 不给）加「一键安装」钮
              const installBtn = (!ok && !na && e.state === "unavailable" && ENGINE_INSTALLABLE[e.id]) ? `<button class="row-share" data-engine-install="${esc(e.id)}" type="button" title="npm 一键安装（trae 为源码+venv 全链）；进度显示在行内，完成后自动刷新引擎状态">一键安装</button>` : "";
              // W-SETTINGS3 批2：引擎行 v8-swrow 行式化（V3 swrow：徽标左+label/描述+态右）
              // W-ENGINESLIM-R1（A 审 P1·1106 用户令②视觉面）：与新建会话下拉同款——徽章
              //（图标+名称文字）即标签，v8-swtxt 不再并排 label 名称重复（A 审实锤双显）；
              // 引擎名进行 title/aria-label（可访问性不丢）；needs_auth 黄点保留（信号位），
              // 其 title 升「名 · 扫码提示」全量（旧 title 只 auth_hint 丢名）。
              const rowTitle = esc(`${label}${na ? " · 点此扫码登录 · " + oneLine(e.auth_hint || "") : " · " + copy}${!ok && !na && e.id === "zcode" ? " · " + ZCODE_NOTE : ""}`); // W-ZCODE-C：zcode 完整口径入 title（面板短句后唯一查询口——同 naTitle 链口径）
              return `<div class="v8-swrow engine-row${ok ? "" : " engine-off"}"${na ? ` data-engine-login="${esc(e.id)}"` : ""} title="${rowTitle}" aria-label="${rowTitle}"><span class="v8-swico engine-badge ${ENGINE_BADGE[e.id] || ""}">${window.__ccDeck005EngineMarkHtml ? window.__ccDeck005EngineMarkHtml(e.id, ENGINE_SHORT[e.id] || e.id) : ""}${esc(ENGINE_SHORT[e.id] || e.id)}</span><div class="v8-swtxt">${na ? '<span class="eng-auth-dot" aria-hidden="true"></span>' : ""}<div class="v8-swd v8-swd-solo">${copy}</div></div>${loginBtn || installBtn || tag}</div>`;
            }).join(""));
          }
          // 件B：已隐藏远程卡恢复行（renderHiddenRemoteLive 挂 window 供 click 委托复渲）
          const hiddenLive = section.querySelector('[data-settings-live="hidden-remote"]');
          if (hiddenLive) window.__ccDeck005RenderHiddenRemote(hiddenLive);
          // 件E 徽章配色渲染：1117 用户令移除

          // 件H3（1029 用户 21:5x）：关于页「系统设计图纸」卡移除——空态常显不可点击无信息量；
          // 图纸正入口=项目域第七 tab（W-SRCMENU2 ⑥，能力位同源 SNAPSHOT.design_docs）
          const idLive = section.querySelector('[data-settings-live="identity"]');
          if (idLive) {
            const roleMap = new Map();
            (catalog || []).forEach((e) => (Array.isArray(e && e.default_for_roles) ? e.default_for_roles : []).forEach((role) => { if (role && !roleMap.has(role)) roleMap.set(role, e); }));
            // W-MODE 协作模式段（团队域面板顶）：能力位=SNAPSHOT.collab_mode（undefined=
            // 旧 relay 不渲染，deliverables 同口径）。两态分段钮复用 density-control
            // 语言；点击走 COMMAND_ORG_ACTION（接线在下方独立委托，闭包内有 bridge）
            const cm = snap.collab_mode;
            // W-SETTINGS3 批2：协作模式行+角色行 v8 化（V3 tplrow：ico 左+名/描述+引擎 chip 右）
            const cmRow = (cm === "leader" || cm === "no-leader")
              ? '<div class="v8-swrow"><span class="v8-swico"><svg class="icon-inline" aria-hidden="true"><use href="#icon-users"></use></svg></span><div class="v8-swtxt">协作模式<div class="v8-swd">无 Leader 隐藏 Leader 卡 · 团队看板照常</div></div><div class="density-control collab-mode-control" role="group" aria-label="协作模式"><button type="button" data-collab-mode-option="leader"' + (cm === "leader" ? ' class="active"' : "") + '>有 Leader</button><button type="button" data-collab-mode-option="no-leader"' + (cm === "no-leader" ? ' class="active"' : "") + '>无 Leader</button></div></div>'
              : "";
            liveSetHtml(idLive, cmRow + (roleMap.size
              ? [...roleMap.entries()].map(([role, e]) => `<div class="v8-swrow"><span class="v8-swico">${esc(String(role).trim().charAt(0).toUpperCase() || "·")}</span><div class="v8-swtxt">${esc(role)}</div><span class="kbd-inline-chip">${esc(e.label || ENGINE_SHORT[e.id] || e.id)}</span></div>`).join("")
              : '<div class="v8-escape">无预置角色模板 · 建团时在组织侧配置角色缺省引擎。</div>'));
          }
          const cards = [...section.querySelectorAll(".queue .queue-card")];
          const setSub = (index, text) => { const p = cards[index]?.querySelector("p"); if (p) p.textContent = text; };
          setSub(0, cloudUIOn() ? "云桥 " + (window.__ccDeck005CloudUI ? window.__ccDeck005CloudUI.stateLabel() : "未连接") + " · 输码可配对" : "relay " + stateText + " · 本页即已配设备");
          const readyN = catalog ? catalog.filter((e) => e && e.state === "ready").length : 0;
          setSub(1, catalog ? readyN + " 引擎已接 · " + (catalog.length - readyN) + " 待装/未接入" : "引擎目录未下发");
          setSub(5, "v" + (window.__shellVer || CONSOLE_VERSION) + " · 通道");
        };
        bridge.subscribe(() => { const g = window.__ccDeck005DeskRender; if (g) g.run(render); else render(); }); // W-MOBILE-PERF：桌面台不在视跳渲记脏（回桌面 flush 补渲）
        render();
        // W-SDEL 借道：服务器条目增删改后主动刷设置页实时区（bridge.subscribe 只随桥事件走，
        // 删本地条目无桥事件——不借道则 else 分支 DOM 停留旧列表）
        window.__ccDeck005RefreshSettingsLive = render;
        // W-MODE 协作模式分段钮：COMMAND_ORG_ACTION {action:"collab-mode"} → ACK ok 后
        // 乐观更新快照缓存并重渲（多端最终一致由 relay COLLAB_MODE_UPDATED 帧兜底；
        // 旧 relay orgAction default 拒 → toast 报错不切态）
        // W-REVIEWSEAT（1105 用户拍板）：评审席卡——SNAPSHOT.review_seat 数据源+
        // REVIEW_SEAT_UPDATED 增量（subscribe 随桥事件重渲）；操作走 review-seat-set
        // （三键热生效）；旧 relay 无键=能力位缺席渲染轻提示（向前兼容）。
        const rsRender = () => {
          // W-SECTIONCRASH（P0 热修，用户实锤 ReferenceError :1660）：rsRender 定义在 render
          // 闭包（const section :1491，:1647 闭合）之外，engineslim 挪动后 section 越界引用
          // → 设置页布线区运行时崩=「连不上」假象（静态 node --check/probe 均不执行此路径拦
          // 不住）。自取与 :1491 同款选择器，判空风格与下方 box 一致——不回挪代码位置（最小刀）
          const section = document.querySelector("#d-settings");
          if (!section) return;
          const box = section.querySelector("[data-review-seat-live]");
          if (!box) return;
          const rs = bridge.snapshot && bridge.snapshot.review_seat;
          if (!rs) { box.innerHTML = '<div class="v8-escape" style="padding:8px 2px">旧 relay——升级后可用评审池配置</div>'; return; }
          const dist = Object.entries(rs.pool?.engine_dist || {}).map(([k, n]) => k + "×" + n).join(" · ") || "（空池）";
          const teams = (rs.teams || []).filter((t) => t.declared > 0 || t.actual > 0).map((t) =>
            `<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0"><span>${t.name}<span class="v8-escape">（实际 ${t.actual} 席）</span></span><span style="display:flex;gap:6px;align-items:center"><button class="row-share" data-review-seat-ov="${t.gid}" data-review-seat-d="-1" title="专属席目标数 -1">−</button><b style="min-width:14px;text-align:center">${t.declared}</b><button class="row-share" data-review-seat-ov="${t.gid}" data-review-seat-d="1" title="专属席目标数 +1">＋</button></span></div>`).join("");
          const enabled = rs.enabled !== false;
          box.innerHTML =
            `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0"><span>评审池<span class="v8-escape">（全团队共用）</span></span><button class="row-share" data-review-seat-toggle="${enabled ? "0" : "1"}">${enabled ? "已启用 · 点按停用" : "已停用 · 点按启用"}</button></div>` +
            `<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0"><span>池大小（编制上限）<span class="v8-escape">${rs.pool?.size ?? 0} 席在编 · 引擎分布 ${dist}</span></span><span style="display:flex;gap:6px;align-items:center"><button class="row-share" data-review-seat-size="-1">−</button><b style="min-width:14px;text-align:center">${rs.default_size}</b><button class="row-share" data-review-seat-size="1">＋</button></span></div>` +
            (teams ? `<div style="padding:3px 0 0"><div class="v8-escape" style="padding-bottom:2px">团队专属席（优先于全团队共用池）</div>${teams}</div>` : "");
        };
        bridge.subscribe(rsRender);
        rsRender();
        document.addEventListener("click", (event) => {
          const tg = event.target.closest("[data-review-seat-toggle],[data-review-seat-size],[data-review-seat-ov]");
          if (!tg) return;
          const snap = bridge.snapshot || {};
          const rs = snap.review_seat;
          let body = null;
          if (tg.hasAttribute("data-review-seat-toggle")) body = { enabled: tg.getAttribute("data-review-seat-toggle") === "1" };
          else if (tg.hasAttribute("data-review-seat-size")) {
            const d = Number(tg.getAttribute("data-review-seat-size"));
            body = { default_size: Math.max(1, Math.min(8, (rs?.default_size ?? 2) + d)) };
          } else if (tg.hasAttribute("data-review-seat-ov")) {
            const gid = String(tg.getAttribute("data-review-seat-ov"));
            const d = Number(tg.getAttribute("data-review-seat-d"));
            const cur = { ...((rs && rs.team_override) || {}) };
            const next = Math.max(0, Math.min(8, (cur[gid] ?? 0) + d));
            body = { team_override: { ...cur, [gid]: next } }; // W-REVIEWSEAT-R2：删行=显式发 0（store 逐键合并 0=删）——整表省键在合并语义下=旧值保留（R1 回归实锤）
          }
          if (!body) return;
          tg.disabled = true;
          bridge.sendCommand("COMMAND_ORG_ACTION", { action: "review-seat-set", ...body }).then((ack) => {
            tg.disabled = false;
            if (ack && ack.ok) {
              bridge.sendCommand("COMMAND_ORG_ACTION", { action: "review-seat-get" }).then((g) => {
                if (g && g.ok && g.data && g.data.config && bridge.snapshot) { bridge.snapshot.review_seat = g.data.config; rsRender(); }
              });
              showToast("评审池配置已更新（热生效）");
            } else showToast("未生效：" + ((ack && ack.error) || "relay 未确认"));
          });
        });
        document.addEventListener("click", (event) => {
          const btn = event.target.closest("[data-collab-mode-option]");
          if (!btn) return;
          const mode = btn.dataset.collabModeOption === "no-leader" ? "no-leader" : "leader";
          if (bridge.snapshot && bridge.snapshot.collab_mode === mode) return; // 已在目标态（重渲染竞态防抖）
          btn.disabled = true;
          bridge.sendCommand("COMMAND_ORG_ACTION", { action: "collab-mode", mode }).then((ack) => {
            btn.disabled = false;
            if (ack && ack.ok) {
              if (bridge.snapshot && typeof bridge.snapshot === "object") bridge.snapshot.collab_mode = mode;
              render();
              showToast("协作模式已切换为「" + (mode === "no-leader" ? "无 Leader" : "有 Leader") + "」" + (mode === "no-leader" ? " · 常驻 Leader 卡已隐藏" : ""));
            } else {
              showToast("切换未生效：" + ((ack && ack.error) || "relay 未确认"));
            }
          });
        });
      }

      const params = new URLSearchParams(location.search);
      const isHttpPage = location.protocol.startsWith("http");
      const wsUrl = isHttpPage
        ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws"
        : "";
      let relayToken = params.get("token") || "";
      if (wsUrl) {
        try {
          if (relayToken) localStorage.setItem("cc-deck-005-token", relayToken);
          else relayToken = localStorage.getItem("cc-deck-005-token") || "";
        } catch (_) {}
      }
      window.__ccDeck005Token = relayToken; // W-NOVAFIX B2：域脚本空态文案活读当前 token（桌面壳探测命中后于此更新）
      if (params.get("token") && isHttpPage) {
        const cleanUrl = new URL(location.href);
        cleanUrl.searchParams.delete("token");
        history.replaceState(null, "", cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
      }
      // P0 连接接线（对齐旧壳探测链）：URL ?token= > localStorage > 桌面壳 invoke > loopback /local-info。
      // 桌面壳页面源是 http://tauri.localhost，裸 fetch /local-info 带 Origin 进不了 relay 白名单
      // （ws-server 只认 localhost/127.0.0.1/本机 LAN IP）——探测走壳侧 probe_local 命令（同进程
      // 无 Origin 头，与 Electron preload 同信任模型）；浏览器形态页面即 relay 同源服务，当前端口直探。
      const shellProbe = (() => {
        try {
          if (window.ccDeck && typeof window.ccDeck.probeLocal === "function") return () => window.ccDeck.probeLocal();
          const core = window.__TAURI__ && window.__TAURI__.core;
          if (core && typeof core.invoke === "function") return () => core.invoke("probe_local");
        } catch (_) {}
        return null;
      })();
      async function probeLocalRelay() {
        if (shellProbe) {
          try {
            const j = await shellProbe();
            return j && j.ok && j.port && j.token ? { port: Number(j.port), token: String(j.token), lanIp: String(j.lan_ip || "") } : null;
          } catch (_) { return null; }
        }
        if (!isHttpPage) return null;
        // R2-P2（A 审）：浏览器探针仅当页面自身回环 served 才有效——浏览器把 127.0.0.1 解析到
        // 访问者本机，跨机形态（手机/他机浏览器访问本页）探到的是访问者自己的回环，命中其
        // 同端口 relay 会把别机 token 灌进本页 cfg（投毒自持，R1 每轮探针放大了该存量面）；
        // 壳形态走 shellProbe（Rust 直探本机）不受此限
        if (location.hostname !== "127.0.0.1" && location.hostname !== "localhost") return null;
        const port = location.port || (location.protocol === "https:" ? "443" : "80");
        try {
          const r = await fetch("http://127.0.0.1:" + port + "/local-info", { signal: AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined });
          if (!r.ok) return null;
          const j = await r.json().catch(() => null);
          return j && j.ok && j.token ? { port: Number(j.port) || Number(port), token: String(j.token), lanIp: String(j.lan_ip || "") } : null;
        } catch (_) { return null; }
      }
      // #158-批3 探测命中统一落库：token 无条件写最新（#21 教训：relay 换代/令牌轮换后旧
      // token 被 401 拒且永不自愈——不等缓存空）；探测结果留 localRelayInfo 供诊断行消费
      let localRelayInfo = null;
      function applyLocalProbe(probed) {
        localRelayInfo = { port: probed.port, token: probed.token, lanIp: probed.lanIp || "" };
        if (shellProbe) ctx.cfg.wsUrl = "ws://127.0.0.1:" + probed.port + "/ws";
        relayToken = probed.token;
        ctx.cfg.token = relayToken;
        window.__ccDeck005Token = relayToken; // W-NOVAFIX B2：域脚本活读点同步刷新
        try { localStorage.setItem("cc-deck-005-token", relayToken); } catch (_) {}
      }
      let bootProbeRetried = false; // 首探落空的 2.5s 补试只排一次（其后的持续自愈=每轮重连前探针先行，见 scheduleReconnect [W-LOCALTOKEN]）
      // W-NOVAFIX B1：LAN/桌面形态配对链接与弹窗。桌面壳 location 是 tauri.localhost 不可分享
      // ——用探测结果（local-info 的 lan_ip + port）拼 LAN 可达地址；浏览器形态页面即 relay，
      // location.origin 直用。云形态不走此链（openCloudPairUI 输码）。
      function lanShareLink() {
        const t = String((ctx.cfg && ctx.cfg.token) || relayToken || "");
        if (shellProbe && localRelayInfo) {
          const host = localRelayInfo.lanIp || "127.0.0.1";
          const port = localRelayInfo.port || 8787;
          return "http://" + host + ":" + port + "/app2?token=" + encodeURIComponent(t);
        }
        return location.origin + "/app2?token=" + encodeURIComponent(t);
      }
      // FB3 配对 UI 四件套（参照旧版 relay 页两栏制）：①二维码（手机扫码直入）②8 位配对码
      // （本机 relay 领码，手机 App「添加电脑 → 云桥」输入）③分享链接+复制钮 ④已连接设备列表。
      // 云形态不进此弹窗（openCloudPairUI 输码链）
      function drawPairQr(canvas, text) {
        try {
          const q = new QRCode(0, QRErrorCorrectLevel.M);
          q.addData(text);
          q.make();
          const n = q.getModuleCount(), pad = 2, scale = 4;
          canvas.width = canvas.height = (n + pad * 2) * scale;
          const g = canvas.getContext("2d");
          if (!g) return false;
          g.fillStyle = "#fff";
          g.fillRect(0, 0, canvas.width, canvas.height);
          g.fillStyle = "#10151C";
          for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) g.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
          return true;
        } catch (_) { return false; }
      }
      async function fetchLanPairCode() {
        const t = String((ctx.cfg && ctx.cfg.token) || relayToken || "");
        if (!t) throw new Error("token 未就绪");
        const base = shellProbe && localRelayInfo ? "http://127.0.0.1:" + (localRelayInfo.port || 8787) : location.origin;
        const r = await fetch(base + "/api/pair-code?token=" + encodeURIComponent(t), { method: "POST", signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined });
        if (!r.ok) throw new Error("http " + r.status);
        const j = await r.json();
        if (!j || !j.code) throw new Error("响应缺码");
        return { code: String(j.code), ttlMs: Number(j.expires_in || 0) * 1000 }; // #FB3-TTL：relay expires_in 单位=秒（pairing.ts issue 返回 eff/1000），旧码当毫秒除 60000 恒显「1 分钟内有效」
      }
      // W-ENGDIST-A 件③：引擎一键安装（POST 启动+GET 轮询进度→终态行内呈现+刷新引擎态）。
      // 安装为长任务（npm -g/clone/uv sync 分钟级）——异步态机在 relay 侧，前端 1.2s 轮询；
      // done 后 refreshAllData() 重连拉新 SNAPSHOT（engine_catalog 随快照刷新——引擎行自动翻绿）。
      const ENGINE_INSTALLABLE = { "qwen-code": 1, codex: 1, codebuddy: 1, trae: 1 };
      const engInstallBusy = new Set();
      async function installEngine(id, btn) {
        if (engInstallBusy.has(id)) return;
        engInstallBusy.add(id);
        const row = btn.closest(".v8-swrow");
        const desc = row ? row.querySelector(".v8-swd") : null;
        const origDesc = desc ? desc.textContent : "";
        const setDesc = (t) => { if (desc) desc.textContent = t; };
        btn.disabled = true; btn.textContent = "安装中…";
        try {
          const t = String((ctx.cfg && ctx.cfg.token) || relayToken || "");
          if (!t) throw new Error("token 未就绪");
          const base = shellProbe && localRelayInfo ? "http://127.0.0.1:" + (localRelayInfo.port || 8787) : location.origin;
          const r = await fetch(base + "/api/engine-install?token=" + encodeURIComponent(t), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ engine: id }), signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) throw new Error(j.error || "http " + r.status);
          if (!j.started) { setDesc("该引擎正在安装中（另一入口已启动）——下方进度同步"); }
          // 轮询直至终态（15 分钟帽——clone+uv sync 网络慢场景）
          const deadline = Date.now() + 15 * 60_000;
          for (;;) {
            await new Promise((res) => setTimeout(res, 1200));
            const g = await fetch(base + "/api/engine-install?token=" + encodeURIComponent(t) + "&engine=" + encodeURIComponent(id)).then((x) => x.json()).catch(() => null);
            const st = g && g.ok && g.state;
            if (!st) continue;
            const tail = (st.log || []).slice(-2).join(" · ");
            setDesc(`${st.state === "running" ? "⏳ 安装中" : st.state === "done" ? "✓ 安装完成" : "✗ 安装失败"}：${tail || st.summary || ""}`);
            if (st.state !== "running" || Date.now() > deadline) break;
          }
          showToast(`引擎 ${id} 安装流程结束——刷新引擎状态`);
          refreshAllData();
        } catch (e) {
          showToast("安装启动失败：" + (e instanceof Error ? e.message : String(e)));
          setDesc(origDesc);
        } finally {
          engInstallBusy.delete(id);
          btn.disabled = false; btn.textContent = "一键安装";
        }
      }
      function pairDeviceRows() {
        const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
        const bridge = window.__ccDeck005B4;
        const snapOk = !!(bridge && bridge.hasSnapshot && bridge.connection !== "offline" && bridge.connection !== "unconfigured");
        const relayPort = (localRelayInfo && localRelayInfo.port) || location.port || "8787";
        const relayNameRaw = bridge ? String(bridge.relayName || "relay") : "relay";
        const relayName = window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(relayNameRaw) : relayNameRaw; // 件十三：命名映射统一
        const desktopForm = !!(window.__TAURI__ || window.ccDeck);
        const dot = (on) => '<span class="source-dot' + (on ? "" : " status-disconnected") + '"></span>';
        return '<div class="pair-dev">' + dot(snapOk) + '<strong>本机 relay · ' + esc(relayName) + '</strong><small>端口 ' + esc(String(relayPort)) + '</small></div>'
          + '<div class="pair-dev">' + dot(true) + '<strong>' + (desktopForm ? "桌面 App（本机）" : "浏览器 · 本设备") + '</strong><small>token 已就绪</small></div>'
          + '<div class="pair-dev"><span class="source-dot status-reconnecting"></span><strong>云桥</strong><small>跨网络中转 · 手机在外的接入通道</small></div>';
      }
      // 私网段 hostname 判定（LAN 分享路可信域；对齐旧壳 index.html PRIV_IP_RE 口径
      // ——回环/公网域名不进 LAN 路：手机够不着，交给云桥）
      const PRIV_IP_RE = /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./;
      // 0.7 批1 件2：手机 App 扫码真因修复——配对 QR 换 v2 智能码。旧 QR 落 app2 网页
      // 链接，手机 parseScanPayload 只认 JSON 智能码 / ws 直连格式，必然解析失败。
      // 智能码 = ccdeck-add v2 {lan, cloud} 双路并存，手机扫码侧 probeLanWs 2.5s 真实
      // 握手探测自主择路（同网直连 / 跨网云桥）。构建口径对齐旧壳 buildSmartShareParts
      // （index.html :11696）：LAN 路取探测 lan_ip 组 ws 直连址（私网段 hostname 才可信
      // ——公网域名/回环手机够不着，交给云路）；云路仅 relay 接了云桥才有（CLOUD_INFO
      // 拿桥址+桥 token+relay 身份）。配对码一次性短时效——只领一枚，8 位码框与 QR
      // 云路共用（两处分领会互踢码）；弹层仍开则到期前 30s 重领重画。
      function buildSmartPairParts() {
        const t = String((ctx.cfg && ctx.cfg.token) || relayToken || "");
        let lan = null;
        try {
          let host = "", port = 0;
          if (shellProbe && localRelayInfo) { host = localRelayInfo.lanIp || ""; port = localRelayInfo.port || 8787; }
          else if (isHttpPage && location.hostname) { host = location.hostname; port = Number(location.port) || (location.protocol === "https:" ? 443 : 80); }
          if (host && t && PRIV_IP_RE.test(host)) lan = { url: "ws://" + host + ":" + port + "/ws", token: t };
        } catch (_) {}
        return fetchLanPairCode().then((pc) => {
          const code = pc.code;
          const b4 = window.__ccDeck005B4;
          const cloudQ = b4 && typeof b4.sendCommand === "function"
            ? b4.sendCommand("COMMAND_CLOUD_INFO", {}).then((ci) => {
                const info = ci && ci.ok && ci.cloudInfo;
                return info && info.cloud && info.bridge && info.rd && info.rk
                  ? { bridge: String(info.bridge), bt: String(info.bt || ""), rd: String(info.rd), rk: String(info.rk), code }
                  : null;
              })
            : Promise.resolve(null);
          return cloudQ.then((cloud) => ({ code, ttlMs: pc.ttlMs, lan, cloud }));
        });
      }
      // 智能码落 QR：lan/cloud 至少一路在场才调（全空维持 app2 链接兜底不动）
      function drawSmartPairQr(cv, parts) {
        const payload = JSON.stringify(Object.assign(
          { t: "ccdeck-add", v: 2 },
          parts.lan ? { lan: parts.lan } : {},
          parts.cloud ? { cloud: parts.cloud } : {},
        ));
        if (!drawPairQr(cv, payload)) return false;
        const col = cv.closest(".pair-qr-col");
        const small = col && col.querySelector("small");
        if (small) small.innerHTML = "手机扫码即连 · 同网直连<br>跨网走云桥自动择路"; // 1013 件4：一行太长是左栏被撑宽元凶之一，拆两行紧凑排
        return true;
      }
      function openLanPairDialog() {
        document.querySelectorAll("[data-pair-pop], [data-pair-back]").forEach((el) => el.remove());
        const back = document.createElement("div");
        back.className = "pair-pop-backdrop";
        back.dataset.pairBack = "";
        const pop = document.createElement("div");
        pop.className = "source-menu pair-pop";
        pop.dataset.pairPop = "";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-modal", "true");
        pop.setAttribute("aria-label", "出示配对码");
        const link = lanShareLink();
        let smartTimer = null;
        pop.innerHTML = '<div class="source-menu-head pair-head-row"><span>出示配对码</span><button type="button" class="create-x" data-pair-close aria-label="关闭" title="关闭">✕</button></div>'
          + '<div class="pair-grid">'
          + '<div class="pair-qr-col"><canvas data-pair-qr width="10" height="10"></canvas><small>手机扫码直接加入</small></div>'
          + '<div class="pair-info">'
          + '<div class="pair-code-box"><div class="pair-code-digits" data-pair-code>····<br>····</div><span class="pair-code-note" data-pair-code-note>正在领取 8 位配对码…</span></div>'
          + '<div class="pair-link-row"><input readonly value="' + link.replace(/"/g, "&quot;") + '" aria-label="配对链接"><button class="secondary-btn" type="button" data-pair-copy>复制</button></div>'
          + '</div></div>'
          + '<div class="source-menu-head">已连接设备</div>'
          + '<div class="pair-devs">' + pairDeviceRows() + '</div>'
          + '<div class="pair-foot"><a class="pair-cloud-link" data-pair-cloud>云通道配对页 ↗</a><button class="primary-btn" type="button" data-pair-close>完成</button></div>';
        const close = () => { if (smartTimer) clearTimeout(smartTimer); pop.remove(); back.remove(); };
        back.addEventListener("click", close);
        pop.addEventListener("click", async (event) => {
          if (event.target.closest("[data-pair-copy]") || event.target.closest(".pair-link-row input")) {
            let ok = false;
            try { await navigator.clipboard.writeText(link); ok = true; } catch (_) {}
            showToast(ok ? "配对链接已复制 · 发给同网络的设备打开" : "复制失败 · 链接：" + link);
            return;
          }
          if (event.target.closest("[data-pair-cloud]")) {
            void window.__ccDeck005OpenUrl("https://cc.humumu.online/app2");
            showToast("云配对页已打开 · 在该页输入 8 位配对码");
            return;
          }
          if (event.target.closest("[data-pair-close]")) { close(); return; }
        });
        const host = document.querySelector(".mode-stage.active") || document.body;
        host.append(back, pop);
        // ①二维码：先落 app2 链接（即时兜底，浏览器打开配对页链路不变；qr.js 加载
        // 失败留白不阻断），智能码就绪后重画——手机 App 只认 ccdeck-add 智能码
        //（0.7 批1 件2 真因修复），两路全败维持链接并如实提示
        const cv = pop.querySelector("[data-pair-qr]");
        if (cv && !drawPairQr(cv, link)) cv.closest(".pair-qr-col")?.querySelector("small")?.replaceWith(Object.assign(document.createElement("small"), { textContent: "码图不可用 · 用下方链接" }));
        // ②8 位配对码 + 智能码同源同码（一次性码分领互踢）：领码成功即填码框，
        // lan/cloud 任一路就绪即重画 QR；弹层仍开则在到期前 30s 重领重画。
        // 领码失败（旧 relay 未开配对 / 桌面壳跨源被拦）降级提示
        const applySmart = () => {
          const digits = pop.querySelector("[data-pair-code]");
          const note = pop.querySelector("[data-pair-code-note]");
          return buildSmartPairParts().then((parts) => {
            if (!pop.isConnected) return;
            if (smartTimer) { clearTimeout(smartTimer); smartTimer = null; } // 重领前必清旧续期器（防 QR 画失败等分支双倍重领）
            if (digits) digits.replaceChildren(parts.code.slice(0, 4), document.createElement("br"), parts.code.slice(4)); // 1013 件1：两组四位分两行（原单行在右栏受压时折行贴边）
            const mins = Math.max(1, Math.round((parts.ttlMs || 300000) / 60000));
            if (note) note.innerHTML = "手机 App「添加电脑」输入 ·<br>" + mins + " 分钟内有效"; // 1013 件1 追补：右栏 200px 档自然断行会把「5」孤在行尾（mins 数字安全免转义），定死「·」后断行
            if (cv && (parts.lan || parts.cloud)) {
              drawSmartPairQr(cv, parts);
              const ttl = parts.ttlMs || 300000;
              if (ttl > 40000) smartTimer = setTimeout(() => { void applySmart().catch(() => {}); }, ttl - 30000);
            }
          });
        };
        void applySmart().catch(() => {
          if (!pop.isConnected) return;
          const note = pop.querySelector("[data-pair-code-note]");
          if (note) note.textContent = "领码失败 · 用二维码或链接配对";
          const col = cv && cv.closest(".pair-qr-col");
          const small = col && col.querySelector("small");
          if (small) small.textContent = "智能码未就绪 · 本码供浏览器打开配对页";
        });
      }
      async function bootstrapConnection() {
        // 缝合点 a：https 公网页面（/app2 经 CF Worker 出面）走云桥链——loopback ws:// 被混合
        // 内容策略掐死、桌面探测链不适配公网形态；tauri / http LAN 形态保持原探测链不动。
        if (cloudMode) { bootstrapCloud(); return; }
        // W-WINPAIR-R2 壳内持久回连（并行保活）：上次会话激活过云桥且共享库有已配对云源——
        // 云链与本机 LAN **并行**起（本机探测链继续走，不 return 不停链）；视角按持久偏好恢复。
        if (!cloudMode && shellProbe && !shellCloud && lsGet(SHELL_CLOUD_KEY) === "1"
            && cloudSharedCloudServers().some((s) => s.cloud && s.cloud.paired)) {
          shellCloud = true;
          bootstrapCloud(); // 并行起云；命令面由下方视角恢复/setSourceView 决定
          const saved = lsGet("cc-deck-005-source-view");
          const wasAggregate = lsGet("cc-deck-005-source-mode") === "aggregate"; // 先存：setSourceView 会写 mode 键
          setSourceView(saved === "cloud" ? "cloud" : "local");
          if (wasAggregate) setSourceView("aggregate"); // 上次聚合视图一并恢复
        }
        // 桌面壳：location.host 是 tauri.localhost（非 relay），ws 落探测回的回环端口；浏览器形态
        // 页面即 relay 同源服务，wsUrl 维持 location 推导不变。探测全败不炸——回落未配置引导。
        if (shellProbe || (isHttpPage && !relayToken)) {
          const probed = await probeLocalRelay();
          if (probed) applyLocalProbe(probed);
        }
        ctx.probing = false;
        connectLan(ctx);
        if (!ctx.cfg.wsUrl || !ctx.cfg.token) {
          // 桌面形态首探落空 2.5s 补试一次（旧壳 12316-12343 模式）：壳拉起内嵌 relay 有冷启动
          // 竞态（Defender 冷扫描可让 relay 起过壳的就绪窗口），补试命中即落库重走连接链
          if (shellProbe && !bootProbeRetried) {
            bootProbeRetried = true;
            setTimeout(async () => {
              if (ctx.stopped) return;
              const again = await probeLocalRelay();
              if (again) {
                applyLocalProbe(again);
                ctx.probing = false;
                connectLan(ctx);
                renderSessionList();
              }
            }, 2500);
          }
          const b4 = window.__ccDeck005B4;
          if (b4 && typeof b4.markUnconfigured === "function") b4.markUnconfigured();
          renderSessionList();
        }
      }

// [W-LINKQUALITY]（1104 用户实锤×N）段①端侧遥测：断连/重连事件本地记（断连时 ws 已死
// 无法即时上行——补报是唯一可靠通道）。R1（A审 P0/P1-1）补报改 **ws 帧上行**
// （COMMAND_TELEMETRY_LINK）：不再 POST /api/telemetry/link——原链读全仓零写点的幽灵键
// ccd_cfg（恒早退=web 两段全形态死）且 CF worker 无 /api/* 反代（云形态恒 404）；帧通道
// 一处修通 web-lan/web-cloud（LAN ws 直发/云桥密封 shim 同命令面）。at-least-once 发送+
// 服务端事件指纹去重（重发不双记账）。attempts 计数供「重连中（已尝试 N 次）」反馈。
const linkQ = (() => {
  const q = [];
  const st = { lan: { openAt: 0, dropAt: 0, attempts: 0 }, cloud: { openAt: 0, dropAt: 0, attempts: 0 } };
  function note(src, ev) { q.push(Object.assign({ ts: Date.now(), src }, ev)); if (q.length > 300) q.splice(0, q.length - 300); }
  // 帧上行通道（R1）：按事件 src 分流——web-lan→ctx.ws、web-cloud→cloudCmdShim（密封）；
  // 两源可能指向不同 relay，各记各账。通道未开=留队列（周期拍/下次 onOpen 再试）
  const frameOf = (dest) => {
    if (dest === "cloud") return (typeof cloudCmdShim !== "undefined" && cloudCtx.status === "online") ? cloudCmdShim : null;
    return ctx.ws && ctx.ws.readyState === 1 ? ctx.ws : null;
  };
  function take(dest, n) { const out = []; for (let i = 0; i < q.length && out.length < n;) { if (q[i].src === "web-" + dest) out.push(q.splice(i, 1)[0]); else i += 1; } return out; }
  return {
    onOpen(chain) {
      const s = st[chain]; const now = Date.now();
      if (s.dropAt > 0) note("web-" + chain, { kind: "reconnect", downtimeMs: now - s.dropAt, attempts: Math.max(1, s.attempts) });
      else note("web-" + chain, { kind: "connect" });
      s.openAt = now; s.dropAt = 0; s.attempts = 0;
      setTimeout(() => { try { linkQ.flush(); } catch {} }, 2500);
    },
    onDrop(chain, reason, code) {
      const s = st[chain];
      if (s.openAt > 0) { note("web-" + chain, { kind: "drop", reason: String(reason || "close").slice(0, 100), ...(code ? { code } : {}), connectedMs: Date.now() - s.openAt }); s.openAt = 0; }
      if (s.dropAt === 0) s.dropAt = Date.now();
      s.attempts += 1;
    },
    attempts(chain) { return st[chain].attempts; },
    flush: linkQFlush, // 逃逸导出（onOpen 闭包 this 脆弱——具名函数单口，周期/可见性拍共用）
  };
  function linkQFlush() {
    for (const dest of ["lan", "cloud"]) {
      const w = frameOf(dest);
      if (!w || !q.some((e) => e.src === "web-" + dest)) continue;
      // 整队分批（R1·P2③：原单次 100 条+唯一触发 onOpen=长断连积压滞留；现 200/批×4 拍清，
      // 服务端单批 200 截同口径）——fire-and-forget：发送失败 unshift 回队，下次拍重试
      for (let guard = 0; guard < 4; guard += 1) {
        const batch = take(dest, 200);
        if (!batch.length) break;
        try { w.send(JSON.stringify({ command_id: "lq-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8), type: "COMMAND_TELEMETRY_LINK", payload: { events: batch }, ts: Date.now() })); }
        catch { q.unshift(...batch); break; }
      }
    }
  }
})();
// R1·P2③：flush 触发补——onOpen 单次 → +30s 周期拍 + 可见性拍（长断连积压不再滞留）
setInterval(() => { try { linkQ.flush(); } catch {} }, 30_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { try { linkQ.flush(); } catch {} } });

// [W-LINKQUALITY] 诊断卡渲染：linkqCard（index.html 骨架）——近 24h 断连/重连 P50·P95
// 分段摘要。惰性拉取（卡片可见时一次性+点击强刷；6s 陈旧窗）；无数据如实「暂无事件」。
(function wireLinkqCard() {
  let at = 0, busy = false;
  const fmt = (ms) => ms == null ? "—" : (ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : ms + "ms");
  // R1（A审 P0）：取数同改 ws 帧命令（get:"summary"→ack.data 回 LinkSummary）——原链读
  // 幽灵键 ccd_cfg+HTTP GET（云形态 CF 无 /api/* 恒死）；帧通道 LAN 优先云兜底，ack 按
  // command_id 从帧总线结算（与 B2 ackWaiters 同观测面），4s 超时兜底
  function linkqSummaryFrame() {
    if (ctx.ws && ctx.ws.readyState === 1) return ctx.ws;
    if (typeof cloudCmdShim !== "undefined" && cloudCtx.status === "online") return cloudCmdShim;
    return null;
  }
  async function fill(force) {
    const el = document.getElementById("linkqSummary");
    if (!el || busy) return;
    if (!force && Date.now() - at < 6000) return;
    busy = true;
    try {
      const w = linkqSummaryFrame();
      if (!w) { el.textContent = "未连接任何源"; return; }
      const cid = "lqsum-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      const j = await new Promise((resolve) => {
        let off = () => {};
        off = window.__ccDeck005Frames.subscribe((ev) => {
          const f = ev && ev.frame;
          if (!f || f.type !== "COMMAND_ACK" || f.command_id !== cid) return;
          off(); clearTimeout(t); resolve(f);
        });
        const t = setTimeout(() => { off(); resolve(null); }, 4000);
        try { w.send(JSON.stringify({ command_id: cid, type: "COMMAND_TELEMETRY_LINK", payload: { get: "summary" }, ts: Date.now() })); }
        catch { off(); clearTimeout(t); resolve(null); }
      });
      if (!j) { el.textContent = "拉取失败（超时）"; return; }
      if (!j.ok) { el.textContent = "拉取失败（" + (j.error || "relay 拒绝") + "）"; return; }
      at = Date.now();
      const d = (j && typeof j.data === "object" && j.data) ? j.data : {};
      const bySrc = typeof d.dropsBySrc === "object" && d.dropsBySrc ? d.dropsBySrc : {};
      const srcKeys = Object.keys(bySrc);
      const drops = Number(d.drops) || srcKeys.reduce((n, k) => n + (Number(bySrc[k]) || 0), 0);
      if (!drops && !Number(d.reconnects)) { el.textContent = "暂无事件（哨已布）"; return; }
      el.textContent = "断连 " + drops + " 次 · 重连 P50 " + fmt(d.reconnectP50Ms) + " / P95 " + fmt(d.reconnectP95Ms) + (d.avgAttempts != null ? " · 均试 " + d.avgAttempts + " 次" : "");
      const SEG_ZH = { bridge: "桥段（家 Mac↔CF）", "web-lan": "桌面·本机源", "web-cloud": "桌面·云桥源", rn: "手机" };
      el.title = srcKeys.map((k) => (SEG_ZH[k] || k) + "：断 " + (Number(bySrc[k]) || 0) + " 次").join("\n") || "分段数据待积累";
    } catch { el.textContent = "拉取失败"; }
    finally { busy = false; }
  }
  document.addEventListener("click", (ev) => {
    if (ev.target.closest && ev.target.closest("#linkqCard")) { void fill(true); }
  });
  let wired = 0;
  const tick = setInterval(() => {
    const el = document.getElementById("linkqSummary");
    if (el && el.offsetParent !== null) { if (!wired) { wired = 1; void fill(false); } }
    else wired = 0;
  }, 4000);
  tick.unref && tick.unref();
})();

      const RETRY_BASE_MS = 500; /* [W-LINKQUALITY] 提速①：起步 1s→0.5s（0.5/1/2/4/8/15 曲线——常见断连 ≤5s 恢复目标主刀） */
      const sessionList = document.querySelector("#d-session [data-session-list]");
      const ctx = {
        cfg: { wsUrl, token: relayToken },
        ws: null,
        sessions: new Map(),
        lastSeq: 0,
        status: "offline",
        statusText: "未连接",
        probing: isHttpPage && !relayToken, // P0 连接接线：token 探测期占位（探测全败回落引导文案）
        reconnectDelay: RETRY_BASE_MS,
        reconnectTimer: null,
        lanHsTimer: null,
        stopped: false,
        hasSnapshot: false,
        selectedSessionId: null,
        relayName: location.host,
      };
      // #158-批3 B2 新建表单浏览钮判定（旧壳 activeIsLocalRelay 8748-8758 口径的 005 简化）：
      // 当前源 ws 指向回环——目录对话框选的是这台电脑的文件系统，远程源该路径不存在
      window.__ccDeck005LocalRelayLoopback = () => {
        try {
          const h = new URL(String(ctx.cfg.wsUrl || "").replace(/^ws/i, "http")).hostname;
          return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
        } catch (_) { return false; }
      };
      // #158-批4a：验收单等页内生成链接的绝对地址源——按当前实连 ws 地址换 http origin（云形态
      // wss://cc.humumu.online/cloud → https://cc.humumu.online；桌面 ws://127.0.0.1:port/ws →
      // http://127.0.0.1:port，替代 location 推导——桌面形态 location 是 tauri.localhost 必断链）。
      // 推导不出（file://、未配置）回落 location.origin（浏览器形态两者本就一致）
      window.__ccDeck005HttpOrigin = () => {
        try {
          const raw = String((typeof cloudUIOn !== "undefined" && cloudUIOn() ? cloudCtx.cfg.wsUrl : ctx.cfg.wsUrl) || "");
          const u = new URL(raw.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:"));
          if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
        } catch (_) {}
        // [W-NOTIFYDEAD]（1127 二现实锤「打开验收单」死钮）：cfg.wsUrl 空窗（桌面 shell 探测期/
        // 未走 connectLan 形态）时旧版直落 location.origin——桌面=tauri.localhost（WebView2 为
        // https 形态），协议检查通过+openExternal resolve「成功」→ 外部浏览器打开不可达页+零
        // toast=用户侧死钮。活连接兜底：通知数据在流（面板有内容）则主 WS 必在，其实址即真源。
        try {
          const wu = String((window.__ccDeck005MainWs && window.__ccDeck005MainWs.url) || "");
          if (/^wss?:\/\//i.test(wu)) {
            const u2 = new URL(wu.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:"));
            if (u2.protocol === "http:" || u2.protocol === "https:") return u2.origin;
          }
        } catch (_) {}
        return location.origin;
      };

      function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
      }

      // #B3-8 地基列表（B2 接管前的引导期渲染）同步 dayLabel 同族时间口径
      function fmtListTimeBase(ts) {
        if (!ts) return "";
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const t = new Date(ts);
        const p = (n) => String(n).padStart(2, "0");
        if (ts >= startOfToday) return p(t.getHours()) + ":" + p(t.getMinutes());
        if (ts >= startOfToday - 86400e3) return "昨天";
        const md = t.getMonth() + 1 + "月" + t.getDate() + "日";
        return t.getFullYear() === now.getFullYear() ? md : t.getFullYear() + "年" + md;
      }
      function sessionItem(session) {
        const status = ({ WORKING: "working", WAITING: "waiting", ERROR: "error", DONE: "done" })[session.status] || "done";
        const engineKey = session.engine || "claude";
        const engine = ({ claude: ["Claude", "claude"], codex: ["Codex", "codex"], trae: ["Trae", "trae"], "qwen-code": ["Qwen Code", "qwen"], codebuddy: ["CodeBuddy", "codebuddy"], zcode: ["ZCode", "zcode"] })[engineKey] || [engineKey, ""];
        const activityTime = Number(session.updated_at || session.started_at || 0);
        const turnStart = Number(session.turn_started_at || session.started_at || Date.now());
        return {
          id: escapeHtml(session.session_id),
          title: escapeHtml(session.title || session.initial_prompt || session.session_id),
          summary: escapeHtml(session.action_summary || session.last_error || window.__ccDeck005PathUi.displayPath(session.cwd) || "暂无活动摘要"),
          status,
          tag: ({ working: "运行中", waiting: "待处理", error: "错误", done: "完成" })[status],
          tagClass: ({ working: "done", waiting: "action", error: "danger", done: "done" })[status], /* CTA 判定专用（sessionCtaMarkup 锚 action/danger）——与 B2 session-domain :1321 同映射（原 working:"info" 为渲染/判定混用时代值） */
          chipClass: ({ working: "st-working", waiting: "st-waiting", error: "st-error", done: "st-done" })[status], /* DEV-40 T4 审查A P2-1：首屏占位状态词形走 .tag.st-* 族（词表 §三；修前 info 蓝=info 相违律①——冷启动首帧可见，B2 接管后由 renderMyList 重渲） */
          engine: escapeHtml(engine[0]),
          engineClass: engine[1],
          source: escapeHtml(window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(session.relay_source || ctx.relayName) : (session.relay_source || ctx.relayName)), // W-UIPOLISH ⑧ + W-WINPAIR-R6：源名读 per-session 源标识（聚合两源各显其名），回落本机
          time: activityTime ? fmtListTimeBase(activityTime) : "",
          selected: session.session_id === ctx.selectedSessionId,
          pinned: session.pinned === true,
          workSecs: Math.max(0, Math.floor((Date.now() - turnStart) / 1000)),
        };
      }

      function renderSessionList() {
        // #143 盲评A-1 止血：B2 已接管会话列表（打 b2Owned 标）后地基让位——不再用陈旧快照
        // 覆盖 B2 的新鲜渲染（地基只吃 SNAPSHOT、增量全忽略，重连窗口内必陈旧）。dataset 同步归 B2。
        if (sessionList.dataset.b2Owned === "1") return;
        const v = viewSource();
        const c = v === "cloud" ? cloudCtx : ctx; // W-WINPAIR-R2：数据源跟视角（cloud=云上下文；local/aggregate 以本机为主视图）
        // W-WINPAIR-R2 聚合：全部已连接源的会话合并展示（本机 + 已激活云链；test.19 回归②真聚合）
        const aggOn = v === "aggregate";
        const aggList = aggOn ? [...ctx.sessions.values(), ...(shellCloud ? [...cloudCtx.sessions.values()] : [])] : null;
        const aggSnap = aggOn ? (ctx.hasSnapshot || (shellCloud && cloudCtx.hasSnapshot)) : false;
        sessionList.dataset.relayState = (aggOn ? aggSnap : c.hasSnapshot) ? "snapshot" : c.status;
        sessionList.dataset.connection = c.status;
        sessionList.dataset.sessionCount = String(aggOn ? aggList.length : c.sessions.size);
        if ((aggOn ? !aggSnap || !aggList.length : !c.hasSnapshot || !c.sessions.size)) {
          const label = c.cfg && c.cfg.kind === "cloud" ? "云桥" : "relay"; // 云链占位文案走云桥前缀（配对中/未配对等态直达用户）
          // W-NOVAFIX B2：桌面壳（shellProbe 在场）token 未就绪一律「正在连接本机 relay…」——
          // 冷启动/探测落空窗口不给「?token=」浏览器口径文案（桌面无 URL query 可用）
          const shellForm = !!(shellProbe || (window.__ccDeck005DesktopForm && window.__ccDeck005DesktopForm()));
          const message = !c.cfg.wsUrl ? (label === "云桥" ? "云桥未配置" : shellForm ? "正在连接本机 relay…" : "请通过 relay 同源 HTTP 页面连接") : !c.cfg.token ? (c.probing || shellForm ? "正在连接本机 relay…" : "请通过带 ?token= 的 relay 链接连接") : !c.hasSnapshot ? (c.status === "online" ? "等待同步首批数据…" : label + " " + c.statusText) : (shellForm && !cloudUIOn() ? "暂无会话 · 点顶部菜单「＋ 添加」接入别的电脑" : "暂无会话 · 数据已同步");
          const placeholder = document.createElement("div");
          placeholder.className = "readonly-banner";
          placeholder.dataset.sessionEmpty = "true";
          placeholder.setAttribute("role", "status");
          placeholder.textContent = message;
          sessionList.replaceChildren(placeholder);
          return;
        }
        const sessions = (aggOn ? aggList : [...c.sessions.values()]).sort((first, second) => Number(second.pinned === true) - Number(first.pinned === true) || Number(second.updated_at || 0) - Number(first.updated_at || 0));
        // B18 口径同步（地基首屏占位；接管后由 B2 renderMyList 重渲）：
        // UIPOLISH2 件五：置顶全局最顶两段式（pinned 抽池平铺最顶不带分组头）
        // 追加（2026-10-12 用户拍板）：「进行中」状态分组取消（与 B2 主列表同步，防首帧闪
        // 组头）——其余会话合流平铺（recency 序），状态过滤交给筛选档
        const pinnedPool = sessions.filter((session) => session.pinned === true);
        const unpinned = sessions.filter((session) => session.pinned !== true);
        const template = document.createElement("template");
        template.innerHTML = pinnedPool.map((session) => renderSessionCard(sessionItem(session), "desktop")).join("")
          + unpinned.map((session) => renderSessionCard(sessionItem(session), "desktop")).join("");
        template.content.querySelectorAll(".srow-cta").forEach((button) => {
          button.dataset.stub = "B2";
          button.setAttribute("aria-label", "处理会话 · 待 B2 迁移");
        });
        sessionList.replaceChildren(template.content);
      }

      function setConn(context, status, text, failKind = "none") {
        context.status = status;
        // offlineui（t-0b360983 刀1）：源断连起点记账——转 offline/connecting 记时刻（connecting
        // 也算断：握手未成即无数据），online 清零；已有起点保持（offline→connecting→offline 不重置表）
        context._downAt = status === "online" ? 0 : (context._downAt || Date.now());
        context.statusText = text;
        context.failKind = failKind;
        const className = status === "online" ? "status-connected" : status === "connecting" ? "status-reconnecting" : "status-disconnected";
        connectionChips.forEach((chip) => {
          chip.classList.remove("status-connected", "status-reconnecting", "status-disconnected");
          chip.classList.add(className);
          chip.setAttribute("aria-label", "连接状态 · " + text);
          const textNode = [...chip.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
          if (textNode) textNode.nodeValue = (context.cfg && context.cfg.kind === "cloud" ? "云桥 " : "relay ") + text; // 云链徽标「本机 · 云桥」（旧壳 renderGpStatus 4399 口径）
        });
        document.querySelectorAll("[data-source-dot]").forEach((dot) => {
          dot.classList.remove("status-connected", "status-reconnecting", "status-disconnected");
          dot.classList.add(className);
        });
        // W-UIFB ①：trigger 连接图标同步四态（此链路无 unconfigured 概念，非连非通即红=失败）
        const connCls = status === "online" ? "conn-on" : status === "connecting" ? "conn-wait" : "conn-fail";
        document.querySelectorAll("[data-source-conn]").forEach((el) => { el.className = "source-conn " + connCls; });
        renderSessionList();
      }

      function scheduleReconnect(context) {
        if (context.stopped) return;
        clearTimeout(context.reconnectTimer);
        const jitter = context.reconnectDelay * (0.8 + Math.random() * 0.4); // #143 盲评A-3：±20% 抖动防多端同步重连风暴
        // [W-LOCALTOKEN]（1103 双机 P0）：重连前探针先行——token 失配自愈闭环真化。基线的
        // 6s 周期自愈（healTimer，#158-批3）真实存在但三重自限（桌面壳限定/15 次≈90s 停表/
        // online 或 connecting 即自清）——长驻会话越过 heal 窗后 token 漂移，重连链仍零探针：
        // connectLan 拿陈旧 cfg.token 无限重试=401 循环（embedded-relay.log 十一次 reject
        // ~6s 退避曲线实证）。本修把探针放进无封顶的重连链：每轮重连都探，命中即刷
        // cfg.wsUrl/token+localStorage（applyLocalProbe）再连，401 循环当轮自愈（healTimer
        // 仍在场，双轨并存无冲突）；探针失败照旧连（transport 类故障与 token 无关，不因
        // 探针失败弃连）。探针 1.5s 超时叠加退避抖动可接受（30s 档抖动上限实为 36s）。
        context.reconnectTimer = setTimeout(async () => {
          if (context.stopped) return;
          try {
            const probed = await probeLocalRelay();
            if (probed && context === ctx) applyLocalProbe(probed); // 仅本机 ctx（云 ctx 不经本函数——防御性判同）
          } catch { /* 探针失败不弃连 */ }
          if (context.stopped) return; // R2-P1-1（A/B 双审同锤）：await 探针窗（≤1.5s）内停连（pagehide 唯一写点）不复活连接——healTimer await 后复查同款范式（:4541）
          connectLan(context);
        }, jitter);
        context.reconnectDelay = Math.min(context.reconnectDelay * 2, 15000); /* [W-LINKQUALITY] 提速②web 侧：封顶 30→15s（对齐 cloud-client） */
      }

      // ==================== 云桥链（B批移植，specs DV6g 备案） ====================
      // 适用形态：https 公网页面（/app2 经 CF Worker 出面，loopback ws:// 被混合内容策略掐死，
      // 云桥=公网形态唯一通路）。http LAN / tauri 桌面形态不走本链（bootstrapConnection 分流，
      // 现有探测链不动）。链路：浏览器 → 桥（wss /cloud；公司代理掐 WS 时降级 /cloud-poll 长轮询）
      // → 电脑端 relay，帧全部 tweetnacl box 密封（桥只见密文）。命令上行经 cloudCmdShim 借道
      // __ccDeck005MainWs（B2/B4/Team 命令面零改动），下行解密封后进帧总线（ACK 按 command_id
      // 结算，不锚具体 socket，防串台）。
      const cloudMode = location.protocol === "https:" && !shellProbe; // 缝合点 a：形态判定（https 非桌面壳）
      const CLOUD_RETRY_BASE_MS = 3000, CLOUD_RETRY_MAX_MS = 30000; // 旧壳云链节奏（地基 LAN 1s/30s，两链独立）
      const ACTIVE_CLOUD_KEY = "cc-deck-005-active-cloud"; // 005 自有偏好键：活动云源 id（不与旧壳 ccd_active 纠缠）
      // W-WINPAIR：壳内云源通路——桌面壳默认连本机内嵌 relay（cloudMode=false 把云链整体门控），
      // 用户「＋ 添加服务器」显式切到云桥后置 shellCloud 并持久化；重启时 bootstrapConnection
      // 凭标记+共享库已配对云源自动回云。cloudUIOn() 是云 UI/事件链的统一门（cloudMode 或壳内激活）
      const SHELL_CLOUD_KEY = "cc-deck-005-shell-cloud"; // W-CONNV4B 批B 语义定稿：「曾启用云」能力位——一旦置 1 永不清（deleteCloudServer 删空也不清=同语义），与视角（SOURCE_VIEW_KEY）/连接态（fg 指针+ctx 池）三者解耦；存量 localStorage 值兼容（"1"=已曾启用，零迁移）
      let shellCloud = false;
      function cloudUIOn() { return cloudMode || shellCloud; }
      const CLOUD_LASTSEQ_KEY = "cc-deck-005-lastseq";     // last_seq 持久化（hello 补发语义仍按旧壳：内存无会话即 0 走全量）
      const SERVERS_KEY = "ccd_servers"; // 与旧壳同源共享（read-shared：读共享库免配对直连；写仅在配对成功后）
      // relay 换 data/cloud-keypair.json 后需同步更新烘焙值并重新部署（与旧壳同源同值）
      const BAKED_RELAY = { rd: "rl-3a9a68c9104f5b44", rk: "OppoyRBPW0QTDZNuDoNnucqgIuPFaAG9YXuVMadJARw=" };
      const BAKED_BRIDGE_TOKEN = "ccdeck-public-9f3k2m7v";
      const BAKED_BRIDGE_URL = "wss://cc.humumu.online/cloud";
      function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
      function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }
      // 件B：设置页「已隐藏的远程会话卡」渲染（数据=window.__ccDeck005RemoteHidden，session-domain 挂）
      // rebase 作用域修：原分支此处调 liveSetHtml（:1400 嵌套域内定义，dev W-SETTINGS3 重构后
      // 不可见=运行期 ReferenceError 炸设置域）——本列表纯只读行无输入控件，直写语义等价
      // （liveSetHtml 的「输入中跳过重写」保护在此无对象）；.el 空守卫同款保留
      window.__ccDeck005RenderHiddenRemote = (live) => {
        const list = window.__ccDeck005RemoteHidden ? window.__ccDeck005RemoteHidden.list() : [];
        const writeRows = (el, html) => { if (el) el.innerHTML = html; };
        writeRows(live, list.length
          ? list.map((x) => `<div class="v8-swrow"><div class="v8-swtxt">${esc(x.title || x.sid)}<div class="v8-swd">${esc(x.relay || "远程源")} · 隐藏于 ${new Date(x.ts || Date.now()).toLocaleString()}</div></div><button class="row-share" data-hidden-restore="${esc(x.sid)}" type="button" title="恢复本机显示">恢复</button></div>`).join("")
          : '<div class="v8-escape">无隐藏记录。</div>');
      };
      function cloudUuid() { return (crypto.randomUUID && crypto.randomUUID()) || ("c" + Date.now() + "-" + Math.random().toString(16).slice(2)); }
      function defaultCloudUrl() {
        // 005 云链仅在 https 形态激活，页面域名即桥域名；防御分支对齐旧壳（tauri/非 http 回落公共桥）
        if (window.__TAURI__ || /tauri\.localhost/i.test(location.host)) return BAKED_BRIDGE_URL;
        return location.protocol.startsWith("http")
          ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/cloud"
          : BAKED_BRIDGE_URL;
      }
      function hostOf(u) { try { return new URL(String(u).replace(/^ws/i, "http")).host; } catch { return u || ""; } }
      function serverBridgeToken(cfg) { return cfg.token || BAKED_BRIDGE_TOKEN; }

      // ---------- 云桥 E2E 密封层（与 relay/src/e2e.ts 同构；nacl 由 /nacl.js 提供；test-005-cloud 按标记抽取直跑） ----------
      const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      function toB64(b) {
        let s = "";
        for (let i = 0; i < b.length; i += 3) {
          const b1 = b[i], b2 = i + 1 < b.length ? b[i + 1] : null, b3 = i + 2 < b.length ? b[i + 2] : null;
          s += B64[b1 >> 2] + B64[((b1 & 3) << 4) | (b2 === null ? 0 : b2 >> 4)];
          s += b2 === null ? "=" : B64[((b2 & 15) << 2) | (b3 === null ? 0 : b3 >> 6)];
          s += b3 === null ? "=" : B64[b3 & 63];
        }
        return s;
      }
      function fromB64(st) {
        const out = []; let bits = 0, acc = 0;
        for (const ch of st.replace(/=+$/, "")) {
          const v = B64.indexOf(ch);
          if (v < 0) throw new Error("bad base64");
          acc = (acc << 6) | v; bits += 6;
          if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
        }
        return new Uint8Array(out);
      }
      function genKp() {
        const kp = nacl.box.keyPair();
        return { publicKey: toB64(kp.publicKey), secretKey: toB64(kp.secretKey) };
      }
      function devId(pk, prefix) {
        return prefix + "-" + [...fromB64(pk).slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
      }
      function seal(obj, theirPk, mySk) {
        const nonce = nacl.randomBytes(nacl.box.nonceLength);
        const c = nacl.box(new TextEncoder().encode(JSON.stringify(obj)), nonce, fromB64(theirPk), fromB64(mySk));
        return { n: toB64(nonce), c: toB64(c) };
      }
      function unseal(box, theirPk, mySk) {
        const opened = nacl.box.open(fromB64(box.c), fromB64(box.n), fromB64(theirPk), fromB64(mySk));
        return opened ? JSON.parse(new TextDecoder().decode(opened)) : null;
      }
      // ---------- 云桥 E2E 密封层结束 ----------

      let ckp = null; // 本浏览器固定 box 密钥对（跨壳共用 ccr_cloud_kp：旧壳已配对 → 同一设备身份）
      // ---------- #259 身份持久化加固（Windows 桌面壳配对身份丢失专项）----------
      // 旧实现只查「键在不在」不验内容：存储层半损（WebView2 硬退出丢尾巴/分区坏）时，
      // 残存的坏 base64 会被当有效身份采信，devId/seal 抛异常 → 通道启动层静默死；且
      // 全部写入 try{}catch{} 静默——存储写不进也无人知晓，重启即丢身份重配对。三层加固：
      // ① 读校验（base64+32 字节长度，坏库弃用）② 壳层影子补种（__CCDECK_SHADOW 单键恢复）
      // ③ 写后读回验证，失败即直写壳层影子（storage_shadow_write）+ 响亮报错。
      function cloudKpLooksValid(kp) {
        if (!kp || typeof kp.publicKey !== "string" || typeof kp.secretKey !== "string") return false;
        try { return fromB64(kp.publicKey).length === 32 && fromB64(kp.secretKey).length === 32; } catch { return false; }
      }
      function readStoredCloudKp() {
        const parse = (get) => { try { return JSON.parse(get() || "null"); } catch { return null; } };
        const fromLs = parse(() => localStorage.getItem("ccr_cloud_kp"));
        if (cloudKpLooksValid(fromLs)) return fromLs;
        const fromSs = parse(() => sessionStorage.getItem("ccr_cloud_kp"));
        if (cloudKpLooksValid(fromSs)) return fromSs;
        return null;
      }
      // 壳层影子种子单键读取（INIT_SCRIPT 注入的 __CCDECK_SHADOW；值与 localStorage 同为字符串）
      function shadowSeedGet(key) {
        try {
          const raw = window.__CCDECK_SHADOW && window.__CCDECK_SHADOW[key];
          if (typeof raw !== "string" || !raw) return null;
          return JSON.parse(raw);
        } catch { return null; }
      }
      let cloudStoreErrReported = false; // 存储异常每会话只响一次（避免重连循环刷屏）
      function persistCloudIdentity() {
        const payload = JSON.stringify(ckp);
        try { sessionStorage.setItem("ccr_cloud_kp", payload); } catch {}
        lsSet("ccr_cloud_kp", payload);
        let echoed = null;
        try { echoed = localStorage.getItem("ccr_cloud_kp"); } catch {}
        if (echoed === payload) return; // 写入生效，正常路径
        // 写未生效（隐私模式/WebView2 存储分区异常）：把身份并入壳层影子备份直写落盘——
        // 全量 dump 巡拍（INIT_SCRIPT）对缺失键保留（dumpLS 合并 __CCDECK_SHADOW），下次
        // 启动影子种子/单键补种都能带回来；浏览器形态无 __TAURI__ 时仅报错留痕
        try {
          const seed = (window.__CCDECK_SHADOW && typeof window.__CCDECK_SHADOW === "object") ? Object.assign({}, window.__CCDECK_SHADOW) : {};
          seed["ccr_cloud_kp"] = payload;
          window.__CCDECK_SHADOW = seed;
          if (window.__TAURI__ && window.__TAURI__.core) window.__TAURI__.core.invoke("storage_shadow_write", { payload: JSON.stringify(seed) }).catch(() => {});
        } catch {}
        if (!cloudStoreErrReported) {
          cloudStoreErrReported = true;
          console.error("[cloud] localStorage 写入未生效（隐私模式/WebView2 存储异常？）：设备身份已兜底写入壳层影子备份；若重启后仍要求重新配对，请截图此日志反馈");
        }
      }
      function loadCloudIdentity() {
        const hadStored = (() => { try { return !!(localStorage.getItem("ccr_cloud_kp") || sessionStorage.getItem("ccr_cloud_kp")); } catch { return false; } })();
        ckp = readStoredCloudKp();
        if (!ckp) ckp = shadowSeedGet("ccr_cloud_kp"); // 影子补种：localStorage 丢键但壳备份还在
        if (!cloudKpLooksValid(ckp)) {
          if (hadStored && !cloudStoreErrReported) {
            cloudStoreErrReported = true;
            console.warn("[cloud] 存储的设备密钥无法解析（损坏/写坏），已重新生成设备身份——原配对将失效需重新配对一次");
          }
          ckp = genKp();
        }
        persistCloudIdentity();
      }

      // ---------- 共享身份 read-shared（决策 1：读 ccd_servers/ccr_cloud_kp 与旧壳互通；写仅配对成功后） ----------
      // 返回：数组（正常/无记录）或 null（有内容但损坏——宁可不写，绝不覆盖旧壳数据）
      function readSharedServersRaw() {
        const parse = (s) => { if (!s) return undefined; try { const v = JSON.parse(s); return Array.isArray(v) ? v : null; } catch { return null; } };
        let ls = undefined;
        try { ls = parse(localStorage.getItem(SERVERS_KEY)); } catch {}
        if (Array.isArray(ls)) return ls;
        let ss = undefined;
        try { ss = parse(sessionStorage.getItem(SERVERS_KEY)); } catch {}
        if (Array.isArray(ss)) return ss; // 硬刷新兜底：localStorage 被清时 sessionStorage 同源冗余恢复（旧壳同口径）
        try { if (localStorage.getItem(SERVERS_KEY)) return null; } catch {}
        return [];
      }
      function writeSharedServers(list) {
        try { localStorage.setItem(SERVERS_KEY, JSON.stringify(list)); } catch {}
        try { sessionStorage.setItem(SERVERS_KEY, JSON.stringify(list)); } catch {}
      }
      let cloudStoreWarned = false;
      // 配对成功落库：只 append/更新自己的云源条目（按 id+kind 匹配），绝不删条目、绝不碰 lan 源
      function cloudPersistPaired(cfg) {
        if (!cfg || cfg.kind !== "cloud" || !cfg.cloud || !cfg.cloud.paired) return;
        lsSet(ACTIVE_CLOUD_KEY, cfg.id);
        const list = readSharedServersRaw();
        if (list === null) {
          if (!cloudStoreWarned) { cloudStoreWarned = true; console.warn("[cloud] 共享源列表损坏，跳过写入（保护既有数据）"); }
          return;
        }
        const entry = { id: cfg.id, name: cfg.name || "云桥", kind: "cloud", wsUrl: cfg.wsUrl,
          token: cfg.token || BAKED_BRIDGE_TOKEN,
          cloud: { url: cfg.wsUrl, token: cfg.token || BAKED_BRIDGE_TOKEN, rd: cfg.cloud.rd, rk: cfg.cloud.rk, paired: true } };
        const i = list.findIndex((s) => s && s.id === entry.id && s.kind === "cloud");
        if (i >= 0) list[i] = entry; else list.push(entry);
        writeSharedServers(list);
      }
      function cloudSharedCloudServers() { return (readSharedServersRaw() || []).filter((s) => s && s.id && s.kind === "cloud"); }

      // ---------- W-SDEL 服务器条目管理（用户 1013 反馈：删掉失效服务器条目重连——旧壳 deleteServer 移植） ----------
      // cloudPersistPaired 只管配对落写（绝不删条目）；删除/编辑/激活切换在此补全——读写同库同键，
      // 损坏保护同口径（readSharedServersRaw 返回 null 绝不写）。纯逻辑内核拆 sdel* 无 DOM 函数（test-005-servers 直跑锚）。
      function sdelRemoveFromList(list, id) { return (list || []).filter((s) => !(s && s.id === id && s.kind === "cloud")); }
      function sdelPatchEntry(cur, patch) {
        const wsUrl = String(patch.wsUrl || cur.wsUrl || "").trim().replace(/\/+$/, "");
        const name = String(patch.name || "").trim() || cur.name || "云桥";
        const token = String(patch.token || "").trim();
        const addrChanged = !!wsUrl && !!cur.wsUrl && wsUrl !== cur.wsUrl;
        const cloud = cur.cloud && typeof cur.cloud === "object" ? Object.assign({}, cur.cloud) : null;
        if (cloud) {
          if (wsUrl) cloud.url = wsUrl;
          if (token) cloud.token = token;
          // 地址变更=换桥：配对身份重置（旧壳 saveSrvBtn 编辑分支同语义——保 rd/rk 仅限同地址）
          if (addrChanged) { cloud.rd = BAKED_RELAY.rd; cloud.rk = BAKED_RELAY.rk; cloud.paired = false; }
        }
        return { entry: { id: cur.id, name, kind: "cloud", wsUrl: wsUrl || cur.wsUrl || "", token: token || cur.token || "", cloud }, addrChanged };
      }
      function sharedCloudEntryOf(id) { return cloudSharedCloudServers().find((s) => s.id === id) || null; }
      // 删除语义=忘掉该源：共享库条目移除（凭据一并清）+ 配对挂起清 + 当前连接源断链防拉回。
      // 返回 true=已删；false=库损坏保护跳过。二次确认门在 UI 层（deleteCloudServerUI）。
      function removeSharedCloudServer(id) {
        const list = readSharedServersRaw();
        if (list === null) return null; // 共享源列表损坏：宁可不写（cloudPersistPaired 同口径）
        const next = sdelRemoveFromList(list, id);
        if (next.length === list.length) return next; // 无此条目：幂等
        writeSharedServers(next);
        return next;
      }
      function updateSharedCloudServer(id, patch) {
        const list = readSharedServersRaw();
        if (list === null) return null;
        const i = list.findIndex((s) => s && s.id === id && s.kind === "cloud");
        if (i < 0) return { list, entry: null, addrChanged: false };
        const r = sdelPatchEntry(list[i], patch || {});
        list[i] = r.entry;
        writeSharedServers(list);
        return { list, entry: r.entry, addrChanged: r.addrChanged };
      }
      // 删除的运行时收口：删的是当前连接源时——断链（cloudDisconnect 掐 pollGen/pairTimer/ping/
      // reconnect/hs/disc 全套定时器）+ 内存 cfg 重置/回退（防 cloudManualRetry 与 visibilitychange
      // 把已删地址拉回重连——拉活链第②④条的内存锚就在 cloudCtx.cfg）。
      function deleteCloudServer(id) {
        const relayName = String(cloudCtx.relayName || "");
        const wasOnline = cloudCtx.cfg && cloudCtx.cfg.id === id && cloudCtx.status === "online";
        const next = removeSharedCloudServer(id);
        if (next === null) { showToast("源列表数据损坏，已跳过写入（保护既有数据）"); return false; }
        setPendingPair(id, null); // 配对挂起一并清（旧壳 deleteServer 同口径）
        // 改名 override 清理：override 键=原始 relay_name，仅在线源可映射；离线死条目无映射，留档无害（显示层 map miss 不生效）
        if (wasOnline && relayName && !/^(tauri\.localhost|localhost|127\.0\.0\.1)(:|$)/.test(relayName)) setSourceNameOverride(relayName, "");
        if (cloudCtx.cfg && cloudCtx.cfg.id === id) {
          cloudDisconnect(); // 服务器源恒在本位（fg 指针此处必=homeCtx——acct 源不进本位 cfg 域）
          cloudCtx.sessions.clear(); cloudCtx.hasSnapshot = false; cloudCtx.lastSeq = 0;
          const rest = (next || []).filter((s) => s && s.cloud && s.cloud.paired && s.cloud.rd && s.cloud.rk);
          if (rest.length) {
            // 回退下一条已配对源并自动重连（旧壳 deleteServer 回退 servers[0] 同语义）
            const hit = rest.find((s) => s.id === lsGet(ACTIVE_CLOUD_KEY)) || rest[0];
            lsSet(ACTIVE_CLOUD_KEY, hit.id);
            cloudCtx.cfg = { id: hit.id, name: hit.name || "云桥", kind: "cloud", wsUrl: hit.wsUrl || "", token: hit.token || BAKED_BRIDGE_TOKEN, cloud: Object.assign({}, hit.cloud) };
            if (cloudMode || shellCloud) bootstrapCloud(); // boot 内部按 ACTIVE 重选（=刚设的 hit，双保险同结果）并重连
          } else {
            // 删空：视角回本机；cfg 落空模板（源菜单回「＋ 添加服务器」兜底态；boot 回连条件
            //「共享库尚有 paired 云源」随删空自然失效，SHELL_CLOUD_KEY 不必强清）
            try { localStorage.removeItem(ACTIVE_CLOUD_KEY); } catch {}
            cloudCtx.cfg = { id: cloudUuid(), name: "云桥", kind: "cloud", wsUrl: "", token: "", cloud: null };
            if (!cloudMode && typeof setSourceView === "function") setSourceView("local");
          }
        }
        replaySnapshots(); renderSessionList(); renderCloudUI(); refreshSourceSwitchers();
        try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
        return true;
      }
      // 切换连接：选中哪条源就连哪台（旧壳点行设活动源语义）。ACTIVE_CLOUD_KEY 先行，再断当前
      // 云链换 cfg 重连——switchToCloudSource 仅首启 bootstrap，已激活态需显式换 cfg（见上删除链同款）。
      // W-ACCOUNT 件三：同账号电脑点连——临时 cfg（不写 ACTIVE_CLOUD_KEY、不落共享库）。
      // 配对走免码流：pendingPair.acct 标记 → sendPairReq 携 pubkey 单播目标 relay →
      // 桥信封 sa:1 → relay 免码 addPeer + 密封 ack（E2E 不省）。视角 ephemeral：回本机走
      // 源切换器；刷新后回本机视角（不持久化=换号/登出零残留）。bootstrapCloud 不走——
      // 它按共享库/ACTIVE 重建 cfg 会覆盖本临时源（深链分支同款思路：cfg 先行直连）。
      function activateAcctRelay(dev) {
        const hit = acctAcctRelays().find((r) => r && r.dev === dev);
        if (!hit || !hit.rk) { showToast("对方电脑刚下线——它上线后会自动出现在这里"); return; }
        const id = "acct:" + dev;
        // W-CONNV4B 批B（连接池最小版）：fg 前台指针切换——不再断旧连（旧 acct 源交预热位维护、
        // 本位不动）；ctx 池取/建（每 acct 源一 ctx，sessions/诊断/看门狗/重连定时器独立）；
        // 已在线短路（预热台热切 ≤1s：SNAPSHOT replay 直出不冷连——replaySnapshots 尾步）。
        const prevId = cloudCtx.cfg && cloudCtx.cfg.acct ? cloudCtx.cfg.id : null;
        let c = ctxPool.get(id);
        if (!c) { c = makeCloudCtx(); ctxPool.set(id, c); }
        cloudCtx = c; // fg 指针重绑（148 处既有引用零改动读恒前台）
        c.cfg = { id, name: hit.name || hit.dev, kind: "cloud", wsUrl: BAKED_BRIDGE_URL, token: BAKED_BRIDGE_TOKEN,
          cloud: { url: BAKED_BRIDGE_URL, token: BAKED_BRIDGE_TOKEN, rd: dev, rk: hit.rk, paired: false }, acct: true };
        c.pendingPair = c.pendingPair || { rd: dev, rk: hit.rk, pc: "", acct: true };
        setPendingPair(id, c.pendingPair); // 闪断自愈/看门狗重连期从 sessionStorage 复原（源隔离键）
        if (c.status !== "online") connectCloudFor(c, false); // 已在线短路（activateCloudServer 同款守卫）
        maintainWarm(prevId); // 旧前台 acct 源成为新预热位（连接保持；旧预热超位销毁）
        if (c.hasSnapshot && c.lastSnapshotPayload) replaySnapshots(); // 预热台热切：快照直出（视角已切）
        if (!cloudMode) {
          if (!shellCloud) { shellCloud = true; try { localStorage.setItem(SHELL_CLOUD_KEY, "1"); } catch {} }
          setSourceView("cloud"); // 视角切云（命令面随视角接管——setSourceView 内处理）
        }
        renderCloudUI(); refreshSourceSwitchers();
        try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
        showToast("正在连接 " + (hit.name || "同账号电脑") + "（免配对码）");
      }

      function activateCloudServer(id) {
        const hit = sharedCloudEntryOf(id);
        if (!hit) return;
        lsSet(ACTIVE_CLOUD_KEY, id);
        // W-CONNV4B 批B：服务器源恒本位——fg 在 acct 源上时先归位（下方 bootstrap/connect 写
        // cloudCtx.cfg 不得落在 acct ctx 上；切走的 acct 源交预热位）
        if (cloudCtx !== homeCtx) { const prevId = cloudCtx.cfg && cloudCtx.cfg.acct ? cloudCtx.cfg.id : null; cloudCtx = homeCtx; if (prevId) maintainWarm(prevId); }
        if (!(cloudCtx.cfg && cloudCtx.cfg.id === id && cloudCtx.status === "online")) {
          cloudDisconnect();
          cloudCtx.sessions.clear(); cloudCtx.hasSnapshot = false; cloudCtx.lastSeq = 0;
          cloudCtx.cfg = { id: hit.id, name: hit.name || "云桥", kind: "cloud", wsUrl: hit.wsUrl || "", token: hit.token || BAKED_BRIDGE_TOKEN, cloud: Object.assign({}, hit.cloud || {}) };
          if (cloudMode) connectCloudFor(cloudCtx, false);
          else if (shellCloud) bootstrapCloud();
          else { switchToCloudSource(false); } // 壳/LAN 形态首启云链（内部 bootstrap 按 ACTIVE 选中并切视角）
        }
        if (!cloudMode && typeof setSourceView === "function" && viewSource() !== "cloud") setSourceView("cloud");
        renderCloudUI(); refreshSourceSwitchers();
        try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
        showToast("已切换到 " + (hit.name || hostOf(hit.wsUrl) || "云桥"));
      }

      // ---------- 单活动云源运行时上下文（005 单源模型；字段口径=旧壳 ensureCtx 云链子集） ----------
      // ---------- W-CONNV4B（1118 批B）：连接池最小版——ctx 池 + fg 前台指针 + 单台预热 ----------
      // 评审 v2 收窄口径：前台视角单活 + 「最近使用的 1 台」同账号设备后台保连（切它 ≤1s
      // SNAPSHOT replay 直出）；其余同账号行=在线态（桥 register 在场性驱动，零连接成本）。
      // 架构：cloudCtx 变量=**前台指针**（let 重绑——148 处既有引用零改动读恒前台）；本位
      // ctx（本机云桥+共享库服务器源，现状单 ctx 语义原样）+ ctxPool（Map<cfg.id, ctx>，acct
      // 同账号源各一）；warmId=预热位（最近切走的 acct 源，仅 1 台连接保持）。
      function makeCloudCtx() {
        return {
          cfg: { id: "", name: "云桥", kind: "cloud", wsUrl: "", token: "", cloud: null },
          status: "offline", statusText: "未连接", failKind: "", retryAt: 0, retryNote: "",
          sessions: new Map(), lastSeq: 0, hasSnapshot: false, relayName: location.host,
          ws: null, reconnectDelay: CLOUD_RETRY_BASE_MS, reconnectTimer: 0,
          pendingPair: null, pairTimer: 0, pingTimer: null, lastPong: 0,
          pairNextAt: 0, pairBackoffMs: 0, // 配对退避：看门狗耗尽后指数退避（30s 起 15min 封顶），输码/成功即清零
          transport: "ws", pollGen: 0, pollSid: "", pollBase: "",
          wsFails: 0, postFails: 0, hsTimer: 0, discTried: false, discTimer: 0, _everOnline: false,
          helloTimer: 0, _lastFrameAt: 0, // #259 通道看门狗：hello 发出后的回包期限计时 + 最近有效帧时刻
          diagLastNote: "", diagLastError: null, // #268 通道诊断：最近一条迁移记录（去重用）+ 最后错误 {ts, text}
        };
      }
      const homeCtx = makeCloudCtx(); // 本位（本机云桥/共享库服务器——现状单 ctx 语义位）
      let cloudCtx = homeCtx; // 前台指针（CONNV4B：let 重绑——既有引用零改动）
      const ctxPool = new Map(); // acct 同账号源池（key="acct:"+dev）——每 ctx 独立 sessions/诊断/看门狗/重连定时器
      let warmId = null; // 预热位：最近切走的 acct 源 cfg.id（仅 1 台后台保连；切换时超位销毁）
      function destroyCtx(c) { // 池销毁链：断开（定时器全清）+移出池——内存护栏断言面（probe-connv4b ⑨）
        if (!c) return;
        cloudDisconnect(c);
        if (c.cfg && c.cfg.id) { try { setPendingPair(c.cfg.id, null); } catch (_) {} } // CONNV4B-fix1（R2 P2-2）：源隔离键随销毁清——防 session 级孤儿键+陈旧 pair 覆盖新鲜 hit.rk
        c.sessions.clear(); c.hasSnapshot = false; c.lastSeq = 0; c.lastSnapshotPayload = null; c.logBuffer = null;
        if (c.cfg && c.cfg.id) ctxPool.delete(c.cfg.id);
      }
      function maintainWarm(prevId) { // 预热位维护：prevId=刚切走的 acct 源——成为新 warm；旧 warm 超位销毁
        if (prevId && ctxPool.has(prevId)) {
          if (warmId && warmId !== prevId && ctxPool.has(warmId)) destroyCtx(ctxPool.get(warmId)); // 单台上限
          warmId = prevId;
        }
      }
      window.__ccDeck005ConnPool = () => ({ fg: cloudCtx.cfg && cloudCtx.cfg.id || "", fgStatus: String(cloudCtx.status || ""), warm: warmId || "", warmStatus: warmId ? String((ctxPool.get(warmId) || {}).status || "") : "" , pool: [...ctxPool.keys()] }); // W-CONNV4B：池只读快照（probe-connv4b 断言面——fg 指针/池键/预热位）；fix1 扩 fgStatus/warmStatus——独立状态机观测面（串台形态两值恒等=同对象，fix1 前探针红）
      // ---------- #268 通道诊断账本：状态机每次迁移留痕（console 显形 + 设置页面板直读） ----------
      // 动机：1026 CF tail 实锤桌面壳 wss Canceled 后零流量零定时器——「连接中」黑洞正是
      // 状态机内部迁移不可见所致。ring 20 条防刷屏；连续相同迁移去重（轮询失败 4s 一拍不灌水）。
      const cloudDiagLog = [];
      function cloudDiagNote(kind, detail, isError) {
        const line = kind + "｜" + String(detail || "");
        if (line === cloudCtx.diagLastNote) return; // 连续同迁移去重
        cloudCtx.diagLastNote = line;
        const rec = { ts: Date.now(), kind, detail: String(detail || ""), err: isError === true };
        cloudDiagLog.push(rec);
        if (cloudDiagLog.length > 20) cloudDiagLog.shift();
        if (isError) cloudCtx.diagLastError = { ts: rec.ts, text: rec.detail };
        console.log((isError ? "[cloud:diag⚠] " : "[cloud:diag] ") + kind + " → " + rec.detail);
      }
      // 诊断快照（面板/测试直读）：通道/失败计数/三看门狗武装态/最后错误/重试计划
      function cloudDiag() {
        const c = cloudCtx;
        return {
          transport: c.transport, status: c.status, statusText: c.statusText, failKind: c.failKind,
          wsState: c.ws ? c.ws.readyState : -1, // -1=无 ws（poll/已收尸）
          wsFails: c.wsFails, postFails: c.postFails,
          watchdog: {
            handshake: c.hsTimer ? "armed" : "idle",   // #258 8s 握手看门狗
            channel: c.helloTimer ? "armed" : "idle",  // #259 13s 通道看门狗
            pair: c.pairTimer ? "armed" : "idle",      // 配对重发看门狗
            ping: c.pingTimer ? "armed" : "idle",      // 20s 心跳 / 45s 无 pong 判死
          },
          lastFrameAt: c._lastFrameAt, lastError: c.diagLastError,
          retryAt: c.retryAt, log: cloudDiagLog.slice(),
        };
      }
      window.__ccDeck005CloudDiag = cloudDiag; // 域脚本/测试挂钩（只读快照）
      function cloudPeerOf(cfg) {
        const c = cfg.cloud;
        return c && c.paired && c.rd && c.rk ? { relay_dev: c.rd, relay_pubkey: c.rk } : null;
      }
      // 配对中的一次性凭据（配对链接/输码落下的），按源隔离存 sessionStorage（键与旧壳同构）
      function pendingPairOf(id) { try { return JSON.parse(sessionStorage.getItem("ccd_pair_" + id) || "null"); } catch { return null; } }
      function setPendingPair(id, pair) {
        try {
          if (pair) sessionStorage.setItem("ccd_pair_" + id, JSON.stringify(pair));
          else sessionStorage.removeItem("ccd_pair_" + id);
        } catch {}
      }
      // 配对态被否定（nack/换代）：清记忆身份，rd/rk 回落烘焙值——005 仅改内存不回写共享库
      //（写纪律：共享库只在配对成功时落写；换代否定由下次成功配对覆盖，旧壳条目至多滞留旧身份）
      function resetCloudPairing(cfg) {
        cfg.cloud = { url: cfg.wsUrl, token: serverBridgeToken(cfg), rd: BAKED_RELAY.rd, rk: BAKED_RELAY.rk, paired: false };
      }

      // 云形态命令面 shim：伪装地基主连接的窄接口（readyState/send/close）。B2 sendCmd、B4
      // bridge.sendCommand、Team sendCommand 都按 __ccDeck005MainWs / ctx.ws 的 readyState===1
      // 判可用——shim 在云在线时动态回 1，send 走 sendCloud 密封上行；ACK 不锚本 socket，
      // 从帧总线按 command_id 回各表结算（缝合点 c：按源路由 + 防串台）
      const cloudCmdShim = {
        get readyState() { return cloudCtx.status === "online" ? 1 : 0; },
        onopen: null, onclose: null, onmessage: null, onerror: null,
        send(str) {
          let obj = null;
          try { obj = JSON.parse(str); } catch { return; }
          if (!obj || typeof obj !== "object") return;
          sendCloud(cloudCtx, obj);
        },
        close() {},
      };

      // 每源状态落点（旧壳 setConn 云链版）：状态/归因 + B3 通道开关 + 总线 ws 事件 + 地基徽标 + 云 UI
      function cloudSetConn(status, text, kind, c) { // CONNV4B：可选第 4 参 ctx（缺省前台——存量调用零改；预热台路径传自身，诊断留痕仅前台）
        c = c || cloudCtx;
        const fg = c === cloudCtx; // CONNV4B-fix1（R2 P0 刀二）：七处全局写套前台门——warm ctx 状态迁移只写自身（status/failKind/retryAt/_everOnline），不触全局面（诊断留痕/总线 emit/地基徽标/云 UI/团队绑定）
        if (fg && (c.status !== status || c.statusText !== text)) cloudDiagNote("状态 " + status, text);
        c.status = status;
        c._downAt = status === "online" ? 0 : (c._downAt || Date.now()); // offlineui（刀1）：断连起点记账（与 setConn 同规则——本处覆盖 warm ctx 直写路径，setConn 覆盖 fg 经地基徽标路径）
        c.statusText = text;
        // 失败归因（仅 offline 携带）：transport（自动+手动重试，绝不引导输码）/ unpaired（真未配对，
        // 引导输码）/ pair（配对受挫，换码）/ bridge（桥不可达，诊断文案保留为重试前缀）/ none
        c.failKind = status === "offline" ? (kind || classifyCloudFail(text)) : "";
        if (status !== "connecting") { c.retryAt = 0; c.retryNote = ""; } // fix1：参数化——warm 自身重试计也归零（原写死前台=串台位之一）
        if (status === "online") {
          c._everOnline = true; // fix1：每源自证在线（原写死前台——warm status 永不更新=「已在线短路假在线」根位）
          if (fg) syncTeamBind(); // 云在线：B3 命令通道按视角统一绑定（W-WINPAIR-R2：云视角才真正放行）——仅前台
        } else if (status === "offline") {
          if (fg) syncTeamBind(); // 离线三态完备（对齐 connectLan onclose 口径）；W-WINPAIR-R2 统一按视角源——仅前台
        }
        if (fg) window.__ccDeck005Frames.emit({ kind: "ws", state: status === "online" ? "open" : status === "connecting" ? "connecting" : "close", source: "cloud" }); // 缝合点 b；W-WINPAIR-R2 带源标记——仅前台（总线事件=前台视角语义）
        if (fg) setConn(c, status, text, c.failKind); // 地基三态徽标/chip/会话列表占位——仅前台
        if (fg) renderCloudUI();
      }

      // #259 通道启动层静默死根修：connectCloudFor 全包裹。ws 构造/devId/seal 等同步异常
      // 原先直接穿透调用方（bootstrapCloud/重连定时器均无 catch）——状态恒卡「连接中」
      // 且无任何看门狗兜底（hsTimer 尚未挂上），UI 与 relay 侧双静默。包裹后显形为
      // offline+transport 归因并按退避重试；ws 传输构造失败时下次重试换 poll 通道顶上。
      function connectCloudFor(ctx, manual) { // ctx 恒为 cloudCtx（005 单源；参数保留旧壳签名）
        try {
          connectCloudForInner(ctx, manual);
        } catch (e) {
          console.error("[cloud:" + ((ctx.cfg && ctx.cfg.name) || "云桥") + "] 通道启动异常（已转离线重试）:", e);
          if (ctx.transport === "ws") ctx.transport = "poll"; // WS 构造面挂了：下次重试走 HTTP 轮询通道
          cloudDiagNote("通道启动异常", (e && e.message) || String(e), true);
          cloudSetConn("offline", "通道启动失败：" + ((e && e.message) || String(e)), "transport", ctx);
          scheduleCloudReconnect(ctx);
        }
      }
      // #268 僵尸 ws 收尸口：WebView2「Canceled」形态下 close() 后 onclose 可能永不触发——
      // 所有判死/换路路径一律经此口：先摘 ctx.ws（晚到的 onopen/onclose 因 ctx.ws!==w 直接
      // 哑火，不误伤新连接）、摘四事件处理器（僵尸事件零回调面）、best-effort close。
      // 恢复动作（排重连/切 poll）由调用方直接执行，绝不押在 onclose 身上。
      function killWsTransport(ctx) {
        const w = ctx.ws;
        ctx.ws = null;
        if (!w) return;
        try { w.onopen = null; w.onclose = null; w.onerror = null; w.onmessage = null; } catch {}
        try { w.close(); } catch {}
      }
      function connectCloudForInner(ctx, manual) {
        const cfg = ctx.cfg;
        const base = cfg.wsUrl;
        if (!base) { ctx.status = "offline"; ctx._downAt = ctx._downAt || Date.now(); ctx.statusText = "未配置"; ctx.failKind = "none"; renderCloudUI(); return; } // offlineui（刀1）：直写路径补断连记账（审查 P2-2——漏记则 downFor 恒 0、云侧失联横幅永不出现）
        loadCloudIdentity();
        const peer = cloudPeerOf(cfg);
        const pair = ctx.pendingPair || pendingPairOf(cfg.id);
        ctx.pendingPair = pair;
        if (!peer && !pair) {
          // 明确无身份（新装/被清）：未配对态出配对 UI（手动触发时引导输码）
          cloudSetConn("offline", "未配对", "unpaired", ctx);
          if (manual) { showToast("请输入配对码配对（电脑端 CC Deck 设置 → relay 页领取）"); openCloudPairUI(); }
          return;
        }
        const dev = devId(ckp.publicKey, "wb");
        ctx.pollGen++;                 // 掐掉旧轮询循环（若有）
        clearInterval(ctx.pairTimer);
        ctx.discTried = false;         // 发现帧预算按连接重置
        clearTimeout(ctx.discTimer); ctx.discTimer = 0;
        clearTimeout(ctx.reconnectTimer); ctx.reconnectTimer = 0;
        stopChannelWatchdog(ctx);      // #259：新一轮连接重挂（hello 发出点重新武装）
        killWsTransport(ctx);          // #268：旧 ws 统一收尸（摘引用+摘处理器，晚到事件全哑火）
        cloudSetConn("connecting", peer && !pair ? "连接中" : "配对中", ctx);
        if (ctx.transport === "poll") { startPollTransport(ctx, base, serverBridgeToken(cfg), dev, pair); return; }
        // 手填 https://…/cloud 也能连：统一归一到 ws/wss scheme（https 页面恒 wss——混合内容硬约束）
        const wsBase = base.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
        const url = wsBase + (wsBase.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(serverBridgeToken(cfg)) +
          "&dev=" + encodeURIComponent(dev) + acctQuery(); // W-ACCOUNT：wb- 桥连带 acct（桥升级口验证→我们的帧获 sa:1 信封→对端 relay 免码）
        let opened = false;
        const w = new WebSocket(url);
        ctx.ws = w;
        // 握手看门狗：公司代理可能把升级请求挂起不答（onopen/onclose 都不来），8s 强制降级长轮询
        let switched = false;
        const switchToPoll = (why) => {
          if (switched) return;
          if (ctx !== cloudCtx) return;
          switched = true;
          ctx.transport = "poll";
          console.log("[cloud:" + cfg.name + "] 切换 HTTP 轮询传输:", why);
          cloudDiagNote("降级轮询", why, true);
          showToast("WebSocket 被网络拦截，已切换 HTTP 轮询");
          connectCloudFor(ctx, manual);
        };
        clearTimeout(ctx.hsTimer);
        ctx.hsTimer = setTimeout(() => {
          ctx.hsTimer = 0;
          if (!opened) {
            killWsTransport(ctx); // #268：悬死 socket 收尸（不等 onclose，晚到事件已哑火）
            switchToPoll("握手 8s 无响应");
          }
        }, 8000);
        w.onopen = () => {
          if (ctx.ws !== w) return;
          opened = true;
          clearTimeout(ctx.hsTimer); ctx.hsTimer = 0;
          ctx.reconnectDelay = CLOUD_RETRY_BASE_MS; // 连上即归零退避
          linkQ.onOpen("cloud"); // [W-LINKQUALITY] 段①记账（云 ws 生命周期——早退分支前：配对中也是连接事件）
          if (!peer || pair) {
            if (pair && !pair.rd && !ctx.discTried) { ctx.discTried = true; discoverRelay(ctx); } // 无锚广播态预取发现帧（扫码空码信标路径保留 + R2-B2 输码广播需 RELAYS 补 cands 供 ack 试解）
            // R2：未配对且无 pendingPair（中毒存量 boot/静默未配对源）——原路 sendPairReq
            // 读 pair.pc 空引用炸断 onopen（判定链全灭）。改发现在帧交 RELAYS 判定
            //（B1 suspect-lead/裸态采信/换代守卫——同 index.html R2 同构修）
            if (!pair) {
              if (!ctx.discTried) { ctx.discTried = true; discoverRelay(ctx); cloudSetConn("connecting", "定位 relay…", ctx); }
              return;
            }
            // #258 自愈铁律：配对态每次连接建立必补发一查——pair_req 幂等（relay 对已配对
            // 设备直补 pair_ack，cloud-client.ts「幂等补发 ack」），30s 级配对退避不再拦开门首查。
            // 旧版窗内跳过发送且不起看门狗，而看门狗耗尽后的快速重连（3s）恰在退避窗内打开
            // → 无看门狗/无重连定时器/无心跳，三无停摆永久卡「配对进行中」（1026 实锤根因）。
            // 防刷屏改由重连节奏承担：耗尽时退避时长并入 scheduleCloudReconnect 延迟。
            sendPairReq(ctx, pair, dev);
            startPairWatchdog(ctx);
            return;
          }
          cloudSetConn("online", ctx.transport === "poll" ? "已连接（轮询）" : "已连接", ctx);
          // 刷新后内存无会话：last_seq=0 走全量 SNAPSHOT 重建（持久化旧 seq 只会造成空列表；
          // SNAPSHOT 单帧携带预算内日志，1MiB 帧限由 relay 侧有界化，页面不自建拉全量逻辑）
          sendCloudHello(ctx);
          startCloudPing(ctx);
        };
        w.onclose = (ev) => {
          if (ctx.ws !== w) return;
          clearTimeout(ctx.hsTimer); ctx.hsTimer = 0;
          console.log("[cloud:" + cfg.name + "] ws 断开 code=" + ev.code);
          linkQ.onDrop("cloud", "close-" + ev.code, ev && ev.code); // [W-LINKQUALITY] 段①记账+attempts（switched/poll 降级形态也计——断连事实与传输无关）
          if (switched) return;
          if (!opened) { switchToPoll("握手被拒 code=" + ev.code); return; }
          ctx.wsFails++; // 连上又断且一帧未收 → 疑似代理放行握手后掐连接
          if (ctx.wsFails >= 2) { switchToPoll("ws 反复闪断 x" + ctx.wsFails); return; }
          cloudSetConn("offline", "已断开", "transport", ctx); // 传输层失败，不引导配对码
          scheduleCloudReconnect(ctx);
        };
        w.onerror = () => {};
        w.onmessage = (ev) => onCloudText(ctx, ev.data);
      }

      // pair_req 明文帧（relay 校验 code 后回密封 pair_ack；已配对设备发错码也幂等补 ack）。
      // #29（C-P0-1）现行口径：带码帧携 pubkey（码即信任锚，relay 凭码采信随帧公钥密封 ack），
      // 空码信标绝不携带 pubkey。#42 web 侧自报 UA 摘要（relay 存信任清单，管理卡可辨）
      // W-PAIRLOOP（1110 用户实锤「添加对端源加回自己」）：自环防呆——本机 relay 云身份
      // 三源兜底（B4 桥快照 relay_dev；老快照无此键=空串 fail-open 不拦，防误伤老 relay/
      // 离线形态正常配对）。ack.relay_dev 命中本机=码是本机领的（自配自）——拦截建源。
      function localRelayDevOf() {
        try {
          const b = window.__ccDeck005B4;
          const s = b && b.snapshot;
          return s && typeof s.relay_dev === "string" ? s.relay_dev : "";
        } catch (_) { return ""; }
      }
      function isSelfPairAck(ackDev, localDev) {
        return !!(ackDev && localDev && ackDev === localDev);
      }
      function isSelfPairCodeHint() { return !!localRelayDevOf(); } // 本机 relay 云身份在场（提示面非拦截面）
      function sendPairReq(ctx, pair, dev) {
        const body = { t: "pair_req", code: pair.pc, name: "web-" + dev.slice(3, 11) };
        if (pair.pc || pair.acct) body.pubkey = ckp.publicKey; // W-ACCOUNT：免码 pair（acct 标记）也携公钥——relay 侧 dev=devId(pubkey) 自洽门 + addPeer 需要；空码+无标记=纯在场信标仍不带（#29 口径不破）
        try {
          const ua = navigator.userAgent;
          const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "浏览器";
          const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
          const m = (br + " " + (ua.match(/(?:Edg|Chrome|Firefox)\/(\d+)/)?.[1] || "")).trim() + "·" + os;
          body.meta = { platform: m.slice(0, 120), ua: ua.slice(0, 120) };
        } catch {}
        sendCloudRaw(ctx, JSON.stringify({ to: pair.rd || "*", data: pair.rd ? body : Object.assign({ bc: true }, body) }));
      }
      // 发现帧：桥回 {type:"RELAYS", relays:[{dev,rk}]}（在线 relay 列表；relay 换 keypair 后自愈用）
      function discoverRelay(ctx) { sendCloudRaw(ctx, JSON.stringify({ to: "*", data: { t: "disc" } })); }
      // pair_ack 可能随桥连接闪断一起丢失（relay 侧已幂等补 ack）：8s 无应答重发。
      // 已配对身份存在不等于配对成功——可能是换代前的旧配对残留，必须对比 dev 号变化
      function startPairWatchdog(ctx) {
        clearInterval(ctx.pairTimer);
        let tries = 0;
        const peerBefore = cloudPeerOf(ctx.cfg)?.relay_dev || "";
        ctx.pairTimer = setInterval(() => {
          const peer = cloudPeerOf(ctx.cfg);
          if ((peer && peer.relay_dev !== peerBefore) || ++tries > 3) {
            clearInterval(ctx.pairTimer); ctx.pairTimer = 0;
            if (peer && peer.relay_dev !== peerBefore) {
              // 配对成功（新身份到手）：清配对退避——下次配对满速开始
              ctx.pairNextAt = 0; ctx.pairBackoffMs = 0;
              return;
            }
            // 配对退避推进：耗尽一轮指数退避一轮，封顶 15 分钟。#258：退避时长并入重连延迟
            // （scheduleCloudReconnect 第二参）——重连打开时窗口已过，onopen 恒补查即刻续跑，
            // 整个自愈循环（补查→看门狗→退避→重连→补查）无需任何用户动作即可转起来。
            ctx.pairBackoffMs = Math.min(ctx.pairBackoffMs ? ctx.pairBackoffMs * 2 : 30_000, 900_000);
            ctx.pairNextAt = Date.now() + ctx.pairBackoffMs;
            // 耗尽无新身份：offline + 退避重连，不能静默 return——否则状态永久卡「配对中」
            const bcMiss = ctx.pendingPair && !ctx.pendingPair.rd; // 广播态：码没找到持码者
            cloudSetConn("offline", bcMiss ? "未找到持码服务器" : "配对无应答", "pair", ctx);
            scheduleCloudReconnect(ctx, ctx.pairBackoffMs);
            showToast("配对请求没有回音：请确认双方网络畅通后重试 请求，截图备查");
            console.log("[cloud:" + ctx.cfg.name + "] 配对看门狗耗尽：pair_req 已重发 3 次无 pair_ack，" + Math.round(ctx.pairBackoffMs / 1000) + "s 后自动重试");
            // W-PAIRLOOP：本机码形态永远等不到 ack（本机不持对端码语义）——文案指路防困惑
            if (isSelfPairCodeHint()) showToast("一直配不上？请确认码是在另一台电脑领取的（本机的码在本机输入=加回自己）");
            return;
          }
          const pair = ctx.pendingPair || pendingPairOf(ctx.cfg.id);
          if (!pair) { clearInterval(ctx.pairTimer); return; }
          if (pair.pc && Date.now() >= (ctx.pairNextAt || 0)) sendPairReq(ctx, pair, devId(ckp.publicKey, "wb"));
        }, 8000);
      }

      // HTTP 长轮询传输（公司代理掐 WS 的降级路）：POST /cloud-poll 上行，GET &wait=20 挂着收下行
      function startPollTransport(ctx, base, token, dev, pair) {
        clearTimeout(ctx.reconnectTimer); ctx.reconnectTimer = 0; // 挂起的重连定时器会二次 connect 踢掉新连接
        const httpBase = base.replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://").replace(/\/cloud\/?$/, "");
        ctx.pollSid = cloudUuid();
        ctx.pollBase = httpBase + "/cloud-poll?token=" + encodeURIComponent(token) +
          "&dev=" + encodeURIComponent(dev) + "&sid=" + ctx.pollSid + acctQuery(); // W-ACCOUNT：轮询降级传输同带 acct
        ctx.reconnectDelay = CLOUD_RETRY_BASE_MS; // 连上即归零退避
        const peer = cloudPeerOf(ctx.cfg);
        if (!peer || pair) {
          cloudSetConn("connecting", "配对中（轮询）", ctx);
          if (pair && !pair.rd && !ctx.discTried) { ctx.discTried = true; discoverRelay(ctx); } // R2-B2：无锚广播态（含输码广播）预取发现帧补 cands
          // R2：!pair 空引用守卫（同 ws onopen——发现在帧交 RELAYS 判定，两传输同构）
          if (!pair) {
            if (!ctx.discTried) { ctx.discTried = true; discoverRelay(ctx); cloudSetConn("connecting", "定位 relay…", ctx); }
            return;
          }
          // #258 同 onopen 口径：轮询传输建连即补发一查（幂等），退避窗不拦——防同型停摆
          sendPairReq(ctx, pair, dev);
          startPairWatchdog(ctx);
        } else {
          cloudSetConn("online", "已连接（轮询）", ctx);
          sendCloudHello(ctx); // #259：hello 发送收口 + 通道看门狗（poll POST 被吞时 13s 兜底）
          startCloudPing(ctx);
        }
        pollLoop(ctx); // 收包循环必须一直在跑：配对 ack / hello 回包都从它进
      }

      async function pollLoop(ctx) {
        const gen = ctx.pollGen;
        let netFails = 0;
        while (gen === ctx.pollGen) {
          let r;
          try { r = await fetch(ctx.pollBase + "&wait=20", { signal: AbortSignal.timeout?.(30000) }); }
          catch (e) {
            if (gen !== ctx.pollGen) return;
            if (++netFails >= 3) { cloudSetConn("connecting", "网络不通，重试中", ctx); console.log("[cloud:" + ctx.cfg.name + "] 轮询 GET 失败 x" + netFails + ":", e && e.message); }
            await new Promise((res) => setTimeout(res, 4000));
            continue;
          }
          if (gen !== ctx.pollGen) return;
          if (!r.ok) {
            console.log("[cloud:" + ctx.cfg.name + "] 轮询 GET HTTP " + r.status);
            cloudDiagNote("轮询 GET 失败", "HTTP " + r.status, true);
            // 401 自愈一次：自定义桥 token 失效丢弃后回退烘焙值重建；烘焙值也被拒才是真换代
            if (r.status === 401) {
              if (ctx.cfg.token && ctx.cfg.token !== BAKED_BRIDGE_TOKEN) {
                console.log("[cloud:" + ctx.cfg.name + "] 401：丢弃本地桥 token，回退烘焙值重试");
                cloudDiagNote("轮询 401 自愈", "丢弃本地桥 token 回退烘焙值重建");
                ctx.cfg.token = BAKED_BRIDGE_TOKEN;
                if (ctx.cfg.cloud) ctx.cfg.cloud.token = BAKED_BRIDGE_TOKEN;
                ctx.pollGen++;
                ctx.transport = "ws"; // 重走 WS 优先（之前可能因坏 token 降级过轮询）
                connectCloudFor(ctx, false);
                return;
              }
              cloudSetConn("offline", "云桥拒绝", "bridge", ctx); showToast("云桥凭证失效：云桥已换代，请从源电脑重新打开本页");
            }
            break; // 其余 401/400：回到重连流程重建会话
          }
          let out;
          try { out = await r.json(); } catch { break; }
          if (gen !== ctx.pollGen) return;
          netFails = 0;
          if (out.frames && out.frames.length) console.log("[cloud:" + ctx.cfg.name + "] 轮询收到", out.frames.length, "帧");
          for (const f of out.frames || []) onCloudText(ctx, f);
          if (out.closed) { console.log("[cloud:" + ctx.cfg.name + "] 轮询会话被关闭（顶替/超时），重建"); break; }
        }
        // 诊断态不覆写成通用断开文案：failKind=bridge 的重试带诊断前缀（病因+自愈节奏同屏）
        if (gen === ctx.pollGen) {
          if (ctx.status !== "offline" || ctx.failKind !== "bridge") cloudSetConn("offline", "已断开", "transport", ctx);
          scheduleCloudReconnect(ctx);
        }
      }

      // 下行帧统一入口（ws onmessage 与轮询 GET 共用）。帧级异常隔离：任一帧抛异常不杀死
      // pollLoop（async while 循环体抛出无人 catch 会拉取停止而状态仍显已连接）——跳过毒帧留日志
      function onCloudText(ctx, text) {
        try { onCloudTextRaw(ctx, text); }
        catch (e) { console.error("[cloud:" + ctx.cfg.name + "] 帧处理异常（已跳过该帧）:", e, String(text).slice(0, 300)); }
      }

      function onCloudTextRaw(ctx, text) {
        let f;
        try { f = JSON.parse(text); } catch { return; }
        ctx._lastFrameAt = Date.now(); // #259 通道看门狗锚：任何可解析帧 = 通道活着
        stopChannelWatchdog(ctx);      // 回包已到（SNAPSHOT/resume/pong/控制帧皆算），看门狗退役，业务态自行推进
        const cfg = ctx.cfg;
        if (f.type === "ROUTE_MISS") {
          // 配对期 ROUTE_MISS：待配对 rd 不在线——本源记忆的 relay 身份失效（relay 换过密钥对）时
          // 清掉，换烘焙 rd/rk 携同一配对码重试（一次性自愈）。广播态（rd 空串）不适用
          const pair = ctx.pendingPair || pendingPairOf(cfg.id);
          if (pair && pair.pc === "") return; // 空码信标态对 ROUTE_MISS 一律静默
          if (pair && pair.rd && BAKED_RELAY.rd && BAKED_RELAY.rd !== pair.rd) {
            resetCloudPairing(cfg);
            ctx.pendingPair = { rd: BAKED_RELAY.rd, rk: BAKED_RELAY.rk, pc: pair.pc };
            setPendingPair(cfg.id, ctx.pendingPair);
            console.log("[cloud:" + cfg.name + "] 配对 ROUTE_MISS，改用烘焙 relay 身份重试");
            if (ctx.pendingPair.pc && Date.now() >= (ctx.pairNextAt || 0)) {
              sendPairReq(ctx, ctx.pendingPair, devId(ckp.publicKey, "wb"));
              startPairWatchdog(ctx); // 重置看门狗：换 rd 重试不与旧 rd 共享 3 次预算
            }
            return;
          }
          // 烘焙值也失配（relay 换 keypair 后 rd 全部过期）：发发现帧向桥要在线 relay 列表自愈
          if (!ctx.discTried) {
            ctx.discTried = true;
            cloudSetConn("connecting", "定位 relay…", ctx);
            console.log("[cloud:" + cfg.name + "] ROUTE_MISS，发送发现帧定位在线 relay");
            discoverRelay(ctx);
            clearTimeout(ctx.discTimer);
            ctx.discTimer = setTimeout(() => {
              ctx.discTimer = 0;
              if (ctx.status !== "connecting") return;
              clearInterval(ctx.pairTimer);
              cloudSetConn("offline", "电脑端 relay 离线", "bridge", ctx); // 桥可达但 relay 不在：诊断态
              scheduleCloudReconnect(ctx);
            }, 6000);
            return;
          }
          clearInterval(ctx.pairTimer);
          cloudSetConn("offline", "电脑端 relay 离线", "bridge", ctx);
          scheduleCloudReconnect(ctx);
          return;
        }
        if (f.type === "RELAYS") {
          // 发现帧回包。公共桥上 rl- 注册无鉴权——假 relay 可混入列表截获 pair_req 里的明文码，
          // 只自动采用：① 可信命中（dev=记忆/烘焙/配对目标）② 列表唯一（无锚点的新配对）。
          // 上报 rk 的条目必须自洽（dev === devId(rk,"rl")，公钥前 8 字节派生）——顶替者冒真 dev
          // 上报假 rk 会在源头剔除；无 rk 条目=旧版 relay，rk 回落记忆真值
          clearTimeout(ctx.discTimer); ctx.discTimer = 0;
          const all = (Array.isArray(f.relays) ? f.relays : [])
            .filter((x) => x && typeof x.dev === "string" && x.dev.startsWith("rl-"))
            .filter((x) => !x.rk || (typeof x.rk === "string" && devId(x.rk, "rl") === x.dev));
          const pair = ctx.pendingPair || pendingPairOf(cfg.id);
          const peer = cloudPeerOf(cfg);
          // R2-P1-B1（B 审攻点1）：中毒存量残留形状——paired=false ∧ rd 非空 ∧ rd≠BAKED ∧
          // 无单播配对锚（pair.rd 置位=用户/发现帧明确锚定该 rd，广播态 rd 空串不算）。合法写点
          // 不落此形状（建源/nack 回退=BAKED；配对成功=paired:true）。旧版「唯一陌生者被采信→覆写 rd=陌生者」的中毒客户端
          //（paired=false+rd=陌生者，1103 用户实锤群体）升级即命中（广播态输码经 RELAYS 走 bc-pair
          // 时 cloud.rd 同样被排除——否则唯一陌生者命中 hit 走 pair-resend 单播，劫持复活）——该 rd 不再进可信列表、
          // 禁用唯一采信（防列表里陌生者反复自采信覆写）；输码走广播定位（B2）凭码找到家
          // relay 即自愈，无需手工删源
          const suspect = !!(cfg.cloud && !cfg.cloud.paired && cfg.cloud.rd && cfg.cloud.rd !== BAKED_RELAY.rd && !(pair && pair.rd));
          const known = [pair && pair.rd, peer && peer.relay_dev, !suspect && cfg.cloud && cfg.cloud.rd, BAKED_RELAY.rd]
            .filter((x) => x && typeof x === "string");
          const hit = all.find((x) => known.includes(x.dev));
          // 「列表唯一=换代新身份」只服务无锚点的新配对；流程携带 rd 锚（配对链接/输码携记忆身份）
          // 时禁止被唯一在线者覆盖——假 relay 注册成唯一在线即被当「换代」采信
          // W-PAIRFIX：已配对运行中同权为锚（防桥上陌生 relay 唯一在线被采信顶替——
          // 用户 1103 公司电脑实锤；同 index.html 发现分支同构修）
          const pairedAnchor = !!(peer && peer.relay_dev && cfg.cloud && cfg.cloud.paired);
          const anchored = !!(pair && pair.rd) || pairedAnchor;
          const pick = hit || (!anchored && !suspect && all.length === 1 ? all[0] : null);
          if (!pick) {
            // 输码态 + 在线者均非可信锚点：配对码即定位凭据——改广播 pair_req，候选公钥逐个试解
            // R2-P1-B2（B 审攻点2）：门槛 all>1 → all>0——手动输码=用户意图压过锚：锚定
            // rd 不在线而唯一在线者恰是持码者（真换代 Shape B）时，原门槛把码锁死在死锚上
            if (pair && pair.pc && all.length > 0) {
              ctx.pendingPair = { rd: "", rk: "", pc: pair.pc, bc: true, cands: all.filter((x) => x.rk) };
              setPendingPair(cfg.id, ctx.pendingPair);
              console.log("[cloud:" + cfg.name + "] " + (all.length > 1 ? "多 relay 无锚点" : "锚定 relay 不在线") + "，转配对码广播定位（候选 " + all.length + " 台）");
              cloudSetConn("connecting", "定位持码服务器…", ctx);
              if (Date.now() >= (ctx.pairNextAt || 0)) {
                sendPairReq(ctx, ctx.pendingPair, devId(ckp.publicKey, "wb"));
                startPairWatchdog(ctx);
              }
              return;
            }
            clearInterval(ctx.pairTimer);
            if (pairedAnchor) {
              // R2-P1-A（A 审 P1-1）：列表非空=有新身份证据（真换代/换机的新 relay 在线、旧
              // rd 永不再现）——同置观察钟，窗内「观察中」、持续超窗走同一降级（未配对已
              // 换代+可重配）；列表空=无新身份证据=纯离线（2 分钟掉线窗 << 10min 钟）不置
              // 钟纯重试（同 index.html R2 同构修）
              if (all.length > 0) {
                ctx.genesisSeenAt = ctx.genesisSeenAt || Date.now();
                const graceMs = Number(window.__CCD_GENESIS_GRACE_MS) > 0 ? Number(window.__CCD_GENESIS_GRACE_MS) : 10 * 60_000;
                if (Date.now() - ctx.genesisSeenAt >= graceMs) {
                  // R3-P1-F3（B 审攻点 3，降级不覆写锚）：超窗降级不再覆写 cfg.cloud——出差关机
                  // >10min+桥上唯一陌生者在场的假换代组合曾把家身份（唯一副本）换成陌生者并落盘
                  //（idx saveServers），回家后 hello-resume 门槛（peer 匹配记忆 rd）永假、恢复全要
                  // 人工领码=零伤害承诺破。改后锚原样保留（paired/rd/rk 不动）：回家 hit 命中自动
                  // 续上；真换代经输码广播定位（B2）+pair_ack 落库（inner.relay_dev 覆写+paired:true）
                  // 自然换新 rd，旧 rd 无残留。sole 唯一采信随覆写退役。
                  ctx.genesisSeenAt = 0; // 降级即出观察态（P2-2：防陈钟跨态残留）
                  cloudSetConn("offline", "relay 可能已换代·请输码重新配对", "unpaired", ctx);
                  return;
                }
                cloudSetConn("offline", "relay 身份观察中·持续 " + Math.max(1, Math.round(graceMs / 60_000)) + " 分钟不变将提示重配" + (all.length > 1 ? "（忽略 " + all.length + " 个桥上陌生服务器）" : ""), "bridge", ctx);
              } else {
                ctx.genesisSeenAt = 0; // P2-2（A 审）：观察中列表变空=新身份证据消失，钟清零（累计→持续语义）
                cloudSetConn("offline", "已配对 relay 离线·重试中", "bridge", ctx);
              }
              ctx.awayFails = Math.min((ctx.awayFails || 0) + 1, 6); // R2-B3：桥活 relay 缺席退避梯（onopen 归零 reconnectDelay 不影响本梯；风暴 ~1200 轮/h → ≤30 轮/h）
              scheduleCloudReconnect(ctx, Math.min(6_000 * 2 ** (ctx.awayFails - 1), 120_000));
              return;
            }
            if (suspect) {
              // R2-P1-B1：中毒残留已识别——不再采信列表里的陌生者，直接引导重配（输码即
              // 广播定位到家 relay，配对成功覆写合法身份=自愈闭环，无需手工删源）
              cloudSetConn("offline", "检测到未完成配对·建议输码重连", "pair", ctx); // R3-P2①：中性措辞（同 index.html 同构）
              ctx.awayFails = Math.min((ctx.awayFails || 0) + 1, 6);
              scheduleCloudReconnect(ctx, Math.min(6_000 * 2 ** (ctx.awayFails - 1), 120_000));
              return;
            }
            cloudSetConn("offline", all.length > 1 ? "发现多个 relay，请重新领码" : "电脑端 relay 离线", all.length > 1 ? "pair" : "bridge", ctx);
            scheduleCloudReconnect(ctx);
            return;
          }
          if (pair) {
            // 配对期：rk 空回落记忆值（旧 relay），dev/rk 有变即换代——换身份携同码重发
            const rk = pick.rk || pair.rk;
            if (pick.dev !== pair.rd || rk !== pair.rk) {
              ctx.pendingPair = { rd: pick.dev, rk, pc: pair.pc, fresh: true };
              setPendingPair(cfg.id, ctx.pendingPair);
              console.log("[cloud:" + cfg.name + "] 发现 relay 身份 " + pick.dev + "，重发配对请求");
            } else {
              console.log("[cloud:" + cfg.name + "] relay " + pick.dev + " 已回在线，重发配对请求");
            }
            cloudSetConn("connecting", "配对中", ctx);
            ctx.pairNextAt = 0; ctx.pairBackoffMs = 0; // relay 确认回在线：清退避满速重试
            if (ctx.pendingPair.pc) sendPairReq(ctx, ctx.pendingPair, devId(ckp.publicKey, "wb"));
            startPairWatchdog(ctx);
            return;
          }
          if (peer && peer.relay_dev === pick.dev) {
            ctx.genesisSeenAt = 0; // W-PAIRFIX：记忆身份回列表——换代观察钟清零
            ctx.awayFails = 0; // R2-B3：缺席退避梯同刻复位（家回线即恢复敏捷重试）
            cloudSetConn("online", ctx.transport === "poll" ? "已连接（轮询）" : "已连接", ctx);
            sendCloudHello(ctx); // #259 hello 收口（四号发出点）
            startCloudPing(ctx);
            return;
          }
          // W-PAIRFIX：已配对态持续超观察窗才降级换代（窗内锚不动离线重试；同 index.html）
          if (pairedAnchor) {
            ctx.genesisSeenAt = ctx.genesisSeenAt || Date.now();
            const graceMs = Number(window.__CCD_GENESIS_GRACE_MS) > 0 ? Number(window.__CCD_GENESIS_GRACE_MS) : 10 * 60_000;
            if (Date.now() - ctx.genesisSeenAt < graceMs) {
              cloudSetConn("offline", "relay 身份观察中·持续 " + Math.max(1, Math.round(graceMs / 60_000)) + " 分钟不变将提示重配", "bridge", ctx);
              ctx.awayFails = Math.min((ctx.awayFails || 0) + 1, 6); // R2-B3：观察态同吃退避梯
              scheduleCloudReconnect(ctx, Math.min(6_000 * 2 ** (ctx.awayFails - 1), 120_000));
              return;
            }
          } else ctx.genesisSeenAt = 0;
          // 超窗/裸态：R3-P1-F3 分叉（同 index.html 同构）——已配对超窗=假换代高危，
          // 不覆写锚只提示输码重配（真换代经输码广播+pair_ack 落库自然换新）；裸态
          // （新客户端）pick 采信=记忆身份建立合法写点，保留。
          if (pairedAnchor) {
            clearInterval(ctx.pairTimer);
            cloudSetConn("offline", "relay 可能已换代·请输码重新配对", "unpaired", ctx);
            return;
          }
          cfg.cloud = { url: cfg.wsUrl, token: serverBridgeToken(cfg), rd: pick.dev, rk: pick.rk || BAKED_RELAY.rk, paired: false };
          clearInterval(ctx.pairTimer);
          cloudSetConn("offline", "未配对（relay 已换代）", "unpaired", ctx);
          return;
        }
        if (f.type === "ERROR") return;
        // 明文帧：relay 发现本设备未配对/密钥失效时回的 pair_nack（它不知道我方公钥、无法加密）
        if (f.data && !f.data.n) {
          if (f.data.t === "pair_nack") {
            clearInterval(ctx.pairTimer); ctx.pairTimer = 0;
            stopCloudPing(ctx);
            setPendingPair(cfg.id, null);
            ctx.pendingPair = null;
            resetCloudPairing(cfg);
            cloudSetConn("offline", "未配对", "unpaired", ctx); // relay 明确否认身份：引导输码
            showToast("请输入配对码重新配对（电脑端 CC Deck 设置 → relay 页领取）");
            console.log("[cloud:" + cfg.name + "] relay 判定未配对:", f.data.error);
            discoverRelay(ctx); // relay 在线才回得出 nack：顺手刷新真实身份，输码直达省一轮往返
            openCloudPairUI();
          }
          return;
        }
        if (!f.data) return;
        // 配对期优先 pendingPair.rk：已配对身份可能是换代前旧公钥。广播态 rk 未知：拿发现候选逐个试解
        const target = ctx.pendingPair || pendingPairOf(cfg.id);
        const senderPk = target ? target.rk : (cloudPeerOf(cfg)?.relay_pubkey || "");
        let inner = null;
        if (senderPk) inner = unseal(f.data, senderPk, ckp.secretKey);
        if (!inner) {
          // 兜底试解：主锚解不开时依次尝试已配对身份与发现候选（回传由对端源 relay 密封，未必与出码锚一致）
          const alt = cloudPeerOf(cfg)?.relay_pubkey;
          if (alt && alt !== senderPk) inner = unseal(f.data, alt, ckp.secretKey);
          if (!inner && target && target.cands) {
            for (const cand of target.cands) {
              if (cand.rk === senderPk || cand.rk === alt) continue;
              inner = unseal(f.data, cand.rk, ckp.secretKey);
              if (inner) break;
            }
          }
        }
        if (!inner) return;
        ctx.wsFails = 0; // 收到有效密封帧 = 传输链路健康
        if (inner.t === "pair_ack") {
          clearInterval(ctx.pairTimer);
          // ack 身份必须对应当次请求目标（零裁剪安全校验）：公共桥上假 relay 可自演自唱（自有密钥
          // 解得开），采信错位身份会把后续 seal 永久指向攻击者公钥。输码态必比对 rd；广播态
          //（rd 空串）比对发现候选列表——候选外 ack=身份未锚定，丢弃
          if (target && target.rd && inner.relay_dev !== target.rd) {
            console.log("[cloud:" + cfg.name + "] pair_ack 身份错位（" + inner.relay_dev + " ≠ " + target.rd + "），丢弃");
            return;
          }
          if (target && !target.rd && target.cands && !target.cands.some((c) => c.dev === inner.relay_dev)) {
            console.log("[cloud:" + cfg.name + "] pair_ack 来自发现列表之外的 relay（" + inner.relay_dev + "），丢弃");
            return;
          }
          // W-PAIRLOOP 刀 A（自环拦截）：ack 方=本机 relay（码是本机领的）——建此源=加回自己
          //（1110 实锤：远程源显示本机名+会话全本机）。拒绝建源+清配对态+文案指路对端领码。
          if (isSelfPairAck(inner.relay_dev, localRelayDevOf())) {
            clearInterval(ctx.pairTimer);
            setPendingPair(cfg.id, null);
            ctx.pendingPair = null;
            resetCloudPairing(cfg);
            cloudSetConn("offline", "已拦截：配对码属于本机——请在对端电脑领取", "pair", ctx);
            showToast("已拦截自配：这个码是本机领的（连回来还是本机）。请到另一台电脑的 CC Deck 设置页领取配对码，再在这里输入");
            console.log("[cloud:" + cfg.name + "] pair_ack 自环拦截（ack=" + inner.relay_dev + " == 本机 relay）——拒建源");
            return;
          }
          cfg.cloud = { url: cfg.wsUrl, token: serverBridgeToken(cfg), rd: inner.relay_dev, rk: inner.relay_pubkey, paired: true };
          if (cfg.acct) setPendingPair(cfg.id, null); // W-ACCOUNT：同账号临时源不落共享库（换号残留/双行重复双雷）——会话内有效，回本机走源切换器
          else cloudPersistPaired(cfg); // 决策 1：配对成功才落写共享库（旧壳 /app 免配对直连的锚点）
          setPendingPair(cfg.id, null);
          ctx.pendingPair = null;
          ctx.pairNextAt = 0; ctx.pairBackoffMs = 0; // #258 成功即清：配对退避归零，下次配对满速（看门狗 tick 路径之外补齐——ack 到达即清 timer，tick 不再跑）
          ctx.genesisSeenAt = 0; ctx.awayFails = 0; // R2-P2-2（A 审）：配对成功清观察钟+缺席梯——防陈钟在首个 RELAYS 秒降级打掉新配对
          cloudSetConn("online", ctx.transport === "poll" ? "已连接（轮询）" : "已连接", ctx);
          showToast("配对成功");
          sendCloudHello(ctx); // #259：配对完成即 hello + 看门狗——ack 到 hello 之间通道死/POST 被吞不再静默
          startCloudPing(ctx);
          return;
        }
        if (inner.t === "pair_nack") {
          // 广播态的 nack 是噪音：码不归这台 relay 管 ≠ 错码，只有持码者/单播目标才作数
          if (target && !target.rd) return;
          clearInterval(ctx.pairTimer);
          // 码一次性：失败即作废，清掉避免刷新后拿废码反复重试
          setPendingPair(cfg.id, null);
          ctx.pendingPair = null;
          resetCloudPairing(cfg);
          cloudSetConn("offline", "未配对", "unpaired", ctx);
          showToast("配对失败：" + (inner.error || "码无效") + "，请重新领码输入");
          openCloudPairUI();
          return;
        }
        if (inner.t === "pong") { ctx.lastPong = Date.now(); return; }
        if (inner.type === "COMMAND_ACK") {
          if (ctx === cloudCtx) Team.onAck(inner); // B3 团队域 ACK 结算（不订阅总线，与 connectLan 同口喂给——W-CONNV4B：仅前台）
          if (ctx === cloudCtx) window.__ccDeck005Frames.emit({ kind: "frame", frame: inner, source: "cloud" }); // B2/B4 从总线按 command_id 结算（W-CONNV4B：仅前台）；W-WINPAIR-R2 带源标记
          return;
        }
        if (inner.seq !== undefined) {
          ctx.lastSeq = Math.max(ctx.lastSeq, inner.seq);
          lsSet(CLOUD_LASTSEQ_KEY, String(ctx.lastSeq)); // 决策 3：last_seq 写自有键（hello 语义仍按旧壳）
        }
        onEvent(ctx, inner); // 地基会话聚合（ctx 级缓存恒跑——预热台快照/日志积累在此）+ Team.onFrame（视角门控在 onEvent 内）
        if (ctx === cloudCtx) window.__ccDeck005Frames.emit({ kind: "frame", frame: inner, source: "cloud" }); // 缝合点 b：仅前台帧进总线（W-CONNV4B——预热台帧只养自己 ctx，不污染前台桥）；W-WINPAIR-R2 带源标记
      }

      // 传输无关的上行：ws 模式直接发；轮询模式 POST（应答/事件走 GET 长轮询回来）
      function sendCloudRaw(ctx, str) {
        if (ctx.transport === "poll") {
          fetch(ctx.pollBase, { method: "POST", body: str, signal: AbortSignal.timeout?.(10000) })
            .then((r) => {
              if (r.ok) { ctx.postFails = 0; return; }
              ctx.postFails++;
              console.log("[cloud:" + ctx.cfg.name + "] 轮询 POST HTTP " + r.status);
              if (r.status === 401) {
                // 与 GET 路径同款自愈：丢弃自定义 token，回退烘焙值重建连接
                if (ctx.cfg.token && ctx.cfg.token !== BAKED_BRIDGE_TOKEN) {
                  console.log("[cloud:" + ctx.cfg.name + "] POST 401：丢弃本地桥 token，回退烘焙值重试");
                  cloudDiagNote("上行 401 自愈", "丢弃本地桥 token 回退烘焙值重建");
                  ctx.cfg.token = BAKED_BRIDGE_TOKEN;
                  if (ctx.cfg.cloud) ctx.cfg.cloud.token = BAKED_BRIDGE_TOKEN;
                  ctx.transport = "ws";
                  ctx.pollGen++;
                  connectCloudFor(ctx, false);
                  return;
                }
                cloudSetConn("offline", "云桥拒绝", "bridge", ctx); showToast("云桥凭证失效：云桥已换代，请从源电脑重新打开本页"); return;
              }
              if (ctx.postFails >= 3) { // #268：上行持续被拦=半死通道，直接重建（不再等 GET 侧兜底）
                cloudDiagNote("上行持续被拦", "POST HTTP " + r.status + " ×" + ctx.postFails, true);
                cloudSetConn("offline", "上行被拦 HTTP " + r.status, "transport", ctx);
                scheduleCloudReconnect(ctx);
              }
            })
            .catch((e) => {
              ctx.postFails++;
              console.log("[cloud:" + ctx.cfg.name + "] 轮询 POST 失败 x" + ctx.postFails + ":", e && e.message);
              if (ctx.postFails >= 3) { // #268：与 HTTP 拦截面同口径——持续失败直接重建
                cloudDiagNote("上行持续失败", "POST 网络错误 ×" + ctx.postFails, true);
                cloudSetConn("offline", "上行请求失败", "transport", ctx);
                scheduleCloudReconnect(ctx);
              }
            });
          return true;
        }
        if (!ctx.ws || ctx.ws.readyState !== 1) return false;
        try { ctx.ws.send(str); } catch (e) { // #259：INVALID_STATE_ERR（刚进入 CLOSING）等同步异常原先穿透调用方
          console.error("[cloud:" + ctx.cfg.name + "] ws.send 异常（通道已死）:", e && e.message);
          return false;
        }
        return true;
      }

      function sendCloud(ctx, obj) {
        const peer = cloudPeerOf(ctx.cfg);
        if (!peer) return false;
        return sendCloudRaw(ctx, JSON.stringify({ to: peer.relay_dev, data: seal(obj, peer.relay_pubkey, ckp.secretKey) }));
      }
      // #259 hello 发送收口：sendCloud 返回 false = ws 未就绪（半开/刚死），hello 根本没
      // 发出——原先静默吞掉，relay 侧永远等不到 hello（配对成功零通道活动的直接形态）。
      // 收口后武装通道看门狗（poll POST 丢包兜底），发送失败显形并立即重连。
      function sendCloudHello(ctx) {
        const ok = sendCloud(ctx, { t: "hello", last_seq: ctx.sessions.size > 0 ? ctx.lastSeq : 0 });
        startChannelWatchdog(ctx);
        if (ok === false) {
          console.error("[cloud:" + ctx.cfg.name + "] hello 发送失败（ws 未就绪/已死），强制重连");
          cloudDiagNote("hello 未发出", "ws 未就绪（半开/已死），强制重连", true);
          cloudSetConn("offline", "通道已死（hello 未发出），重连", "transport", ctx);
          killWsTransport(ctx); // #268：收尸不押 onclose（onclose 再排一次重连也幂等，但僵尸形态根本不来）
          scheduleCloudReconnect(ctx);
        }
        return ok;
      }

      // 应用层心跳：20s 密封 ping + 45s 无 pong 判死；兼作断线自愈（relay 侧 ping-resume 按 last_seq 补发）
      function startCloudPing(ctx) {
        stopCloudPing(ctx);
        ctx.lastPong = Date.now();
        ctx.pingTimer = setInterval(() => {
          if (ctx.status !== "online") return;
          if (Date.now() - ctx.lastPong > 45000) {
            // #268：判死=判决而非告别——ws 路径旧版只 close() 押 onclose（僵尸形态永不触发，
            // 停摆）。现收尸+记账+直排重连；二次判定降级 poll（与通道看门狗同口径）。
            if (ctx.transport === "poll") { ctx.pollGen++; cloudSetConn("offline", "已断开", "transport", ctx); scheduleCloudReconnect(ctx); }
            else {
              ctx.wsFails++;
              if (ctx.wsFails >= 2) ctx.transport = "poll";
              cloudDiagNote("心跳判死", "45s 无 pong，wsFails=" + ctx.wsFails + (ctx.transport === "poll" ? "，降级 HTTP 轮询" : "，重连 ws"), true);
              killWsTransport(ctx);
              cloudSetConn("offline", "心跳超时（45s 无响应），重连", "transport", ctx);
              scheduleCloudReconnect(ctx);
            }
            return;
          }
          sendCloud(ctx, { t: "ping", last_seq: ctx.lastSeq });
          // #268 复发 A' 根治（PM 批准 P1-a）：ping 发出点武装通道看门狗——稳态半开形态
          //（上行通下行死，公司 TLS 代理掐 ws 下行）原先只能等 45s 心跳判死，恢复窗 60s
          // >> UI ack 阈值 8s，窗内命令全报「未确认」但实际送达。现 ping 后 13s 无任何帧
          //（含 pong）即判死：pong 正常秒级回（13 倍余量，安静系统零误判——任何帧到即退役），
          // 恢复窗压至 13+3+13+3≈32s。45s 心跳兜底保留（看门狗漏网第二道闸）。
          startChannelWatchdog(ctx);
        }, 20000);
      }
      function stopCloudPing(ctx) { if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = null; } }

      // ---------- #259 通道看门狗：peer 就绪/配对完成 → hello 已发，N 秒无任何回包即判通道死 ----------
      // 病灶（Windows test.67 实锤）：relay 侧配对成功后零通道活动——hello 从未到达（ws 半开/
      // poll POST 被吞/ack 处理链异常吞掉后续动作），UI 恒「连接中」或假在线，无任何报错。
      // 看门狗在三个 hello 发出点武装（onopen peer 就绪 / poll peer 就绪 / pair_ack 后），
      // 期限内无任何帧到达（SNAPSHOT/resume/pong/任何 JSON 帧都算通道活着）→ console 显形
      // + UI 离线归因 + 重连（poll 掐代次，ws 走 close→onclose 链）。
      const CHANNEL_DEAD_MS = 13000;
      function startChannelWatchdog(ctx) {
        clearTimeout(ctx.helloTimer);
        ctx.helloTimer = setTimeout(() => {
          ctx.helloTimer = 0;
          if (ctx.status !== "online" && ctx.status !== "connecting") return; // 已离线重试中，不叠加
          if (ctx._lastFrameAt && Date.now() - ctx._lastFrameAt < CHANNEL_DEAD_MS) return; // 近期有帧：通道活着，业务态自行推进
          console.error("[cloud:" + ctx.cfg.name + "] 通道看门狗：hello 后 " + Math.round(CHANNEL_DEAD_MS / 1000)
            + "s 无任何回包（transport=" + ctx.transport + "，dev=" + (ckp ? devId(ckp.publicKey, "wb") : "?")
            + "）——hello 疑未达对端，判通道死并重连");
          // #268 僵尸死角根修：旧版 ws 路径只 close() 等 onclose 排重连——WebView2「Canceled」
          // 形态 onclose 永不触发 → 零定时器零流量永久停摆（1026 CF tail 实锤）。现一律收尸后
          // 直接排重连；僵尸判定并入 wsFails 记账（≥2 次降级 poll），任何死法 poll 必在界内接管。
          if (ctx.transport === "ws") {
            ctx.wsFails++;
            if (ctx.wsFails >= 2) ctx.transport = "poll";
            cloudDiagNote("通道看门狗判死", "hello 后 " + Math.round(CHANNEL_DEAD_MS / 1000)
              + "s 无回包，wsFails=" + ctx.wsFails + (ctx.transport === "poll" ? "，降级 HTTP 轮询" : "，重连 ws"), true);
            killWsTransport(ctx);
          } else {
            cloudDiagNote("通道看门狗判死", "轮询通道 " + Math.round(CHANNEL_DEAD_MS / 1000) + "s 无回包，重建轮询会话", true);
            ctx.pollGen++;
          }
          cloudSetConn("offline", "通道无响应（hello 未达），重连", "transport", ctx);
          showToast("云桥通道无响应，正在重连（F12 Console 有诊断日志）");
          scheduleCloudReconnect(ctx); // 直排重连：恢复不押在 onclose 身上
        }, CHANNEL_DEAD_MS);
      }
      function stopChannelWatchdog(ctx) { clearTimeout(ctx.helloTimer); ctx.helloTimer = 0; }

      // 回前台立即 resume：后台标签页定时器被节流甚至冻结，20s 心跳发不出去；visibilitychange
      // 不受节流影响——切回标签瞬间补一次 ping-resume（带 last_seq，relay 按需补发），顺带探测
      // 半开连接：8s 无回包即强制重连。断线退避中的源立即重连（退避计时早已失真）
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible" || !cloudUIOn()) return;
        if (cloudCtx.status === "offline") cloudManualRetry();
        if (cloudCtx.status !== "online") return;
        if (!cloudPeerOf(cloudCtx.cfg) || cloudCtx.pendingPair) return;
        const t0 = Date.now();
        sendCloud(cloudCtx, { t: "ping", last_seq: cloudCtx.sessions.size > 0 ? cloudCtx.lastSeq : 0 });
        setTimeout(() => {
          if (cloudCtx.status !== "online" || document.visibilityState !== "visible" || cloudCtx.lastPong >= t0) return;
          console.log("[cloud:" + cloudCtx.cfg.name + "] 回前台探测 8s 无回包，判定链路死，强制重连");
          if (cloudCtx.transport === "poll") { cloudCtx.pollGen++; cloudSetConn("offline", "已断开", "transport"); scheduleCloudReconnect(cloudCtx); }
          else { // #268：收尸+直排重连，不押 onclose
            killWsTransport(cloudCtx);
            cloudSetConn("offline", "回前台探测无响应，重连", "transport");
            scheduleCloudReconnect(cloudCtx);
          }
        }, 8000);
      });

      // 失败归因兜底：调用点漏传 kind 的离线态按文案关键词归类
      function classifyCloudFail(t) {
        const s = t || "";
        if (s.includes("未配置")) return "none";
        if (s.includes("配对") || s.includes("领码")) return "unpaired";
        if (s.includes("云桥") || s.includes("桥") || s.includes("relay")) return "bridge";
        return "transport";
      }
      // 自动重试：3s 起指数退避至 30s 封顶；真未配对不刷重试——5 分钟静默慢速重试（瞬时误判自愈，
      // nack 幂等限频无害），可见文案仍引导输码；桥不可达把诊断文案保留为前缀。
      // #258 minDelayMs：配对看门狗耗尽时传退避时长——等待整个退避窗后再重连，开门即补查
      // （否则 3s 快速重连落在退避窗内，旧版跳过发送又不起看门狗=三无停摆）
      function scheduleCloudReconnect(ctx, minDelayMs) {
        const cfg = ctx.cfg;
        if (!cfg.wsUrl) return;
        if (ctx.failKind === "unpaired") {
          if (!ctx.reconnectTimer) ctx.reconnectTimer = setTimeout(() => connectCloudFor(ctx, false), 300_000); // CONNV4B-fix1（R1 P1）：重连回调绑自身 ctx——warm 掉线后重连落自身而非前台（防预热台静默死+前台状态机被改写）
          return;
        }
        const delay = Math.max(ctx.reconnectDelay || CLOUD_RETRY_BASE_MS, minDelayMs || 0);
        ctx.reconnectDelay = Math.min((ctx.reconnectDelay || CLOUD_RETRY_BASE_MS) * 2, CLOUD_RETRY_MAX_MS);
        const note = ctx.failKind === "bridge" && ctx.statusText ? ctx.statusText + " · " : "";
        cloudSetConn("connecting", note + "重试中·下次 " + Math.round(delay / 1000) + "s", ctx);
        ctx.retryNote = note;
        ctx.retryAt = Date.now() + delay;
        clearTimeout(ctx.reconnectTimer);
        ctx.reconnectTimer = setTimeout(() => connectCloudFor(ctx, false), delay); // CONNV4B-fix1（R1 P1）
      }
      // 手动重试：跳过退避等待立即重连（传输层/桥失败终态与重试等待期可用；真未配对不显示重试钮）
      function cloudManualRetry() {
        cloudCtx.reconnectDelay = CLOUD_RETRY_BASE_MS;
        cloudCtx.retryAt = 0; cloudCtx.retryNote = "";
        connectCloudFor(cloudCtx, false);
      }
      function isCloudRetryable() {
        if (cloudCtx.status === "connecting") return !!cloudCtx.retryAt;
        if (cloudCtx.status !== "offline") return false;
        return cloudCtx.failKind === "transport" || cloudCtx.failKind === "bridge";
      }
      // 重试等待期倒计时（1Hz）：只改文字（chip 文本节点 + 云 UI），不整块重建面板。
      // #268 附带：诊断面板两行轻量刷新（看门狗武装态/最近帧/重试倒数都是活数据——
      // 只写 [data-cloud-diag] 内文本节点，不动 settings-slot 整块，输码框无感）
      setInterval(() => {
        if (!cloudUIOn()) return;
        const diagEls = document.querySelectorAll("[data-cloud-diag]");
        if (diagEls.length) {
          const d = cloudDiag();
          const wd = d.watchdog || {};
          const wdBits = [
            wd.handshake === "armed" ? "握手计时" : "",
            wd.channel === "armed" ? "通道待回包" : "",
            wd.pair === "armed" ? "配对重发" : "",
            wd.ping === "armed" ? "心跳在岗" : "",
          ].filter(Boolean).join(" · ") || "静置";
          const chan = d.transport === "poll" ? "HTTP 轮询" : d.wsState === 1 ? "WebSocket 已建" : d.wsState === 0 ? "WebSocket 握手中" : "WebSocket";
          const retry = d.retryAt && d.status === "connecting" ? " · 下次重试 " + Math.max(0, Math.ceil((d.retryAt - Date.now()) / 1000)) + "s" : "";
          const line1 = "通道 " + chan + " · 失败 ws×" + (d.wsFails || 0) + " · 上行×" + (d.postFails || 0) + " · 看门狗 " + wdBits + retry;
          const err = d.lastError ? "最后错误 " + new Date(d.lastError.ts).toLocaleTimeString() + " " + d.lastError.text
            : d.lastFrameAt ? "最近帧 " + Math.round((Date.now() - d.lastFrameAt) / 1000) + "s 前"
            : "最后错误：—";
          diagEls.forEach((el) => {
            const lines = el.querySelectorAll(".cloud-diag-line");
            if (lines[0] && lines[0].textContent !== line1) lines[0].textContent = line1;
            if (lines[1] && lines[1].textContent !== err) lines[1].textContent = err;
          });
        }
        if (cloudCtx.status !== "connecting" || !cloudCtx.retryAt) return;
        const left = Math.ceil((cloudCtx.retryAt - Date.now()) / 1000);
        if (left <= 0) return; // 归零：重连定时器即将触发，等 connect 翻状态
        const text = (cloudCtx.retryNote || "") + "重试中·下次 " + left + "s";
        if (text === cloudCtx.statusText) return;
        cloudCtx.statusText = text;
        connectionChips.forEach((chip) => {
          const textNode = [...chip.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
          if (textNode) textNode.nodeValue = "云桥 " + text;
        });
        renderCloudUI();
      }, 1000);

      // ---------- 配对入口：8 位码手输 + 配对链接深链 ----------
      function submitPairCode() {
        const input = document.querySelector("[data-cloud-pair-input]");
        const code = String((input && input.value) || "").trim();
        if (input) input.value = "";
        submitPairCodeWith(code, input);
      }
      // W-WINPAIR 拆出带参内核：设置面板输码框与「添加服务器」弹窗同链（弹窗码作实参传入，
      // 不再依赖全局 querySelector——两输入框并存时读错第一个的坑）
      function submitPairCodeWith(code, input) {
        code = String(code || "").trim();
        // 2026-09-09 起签发 8 位码；6 位仍放行（管理员自定义 6 位码过渡兼容）
        if (!/^\d{6,8}$/.test(code)) { showToast("请输入 6-8 位数字配对码"); if (input) input.focus(); return; }
        if (!window.nacl) { showToast("加密组件未加载，请刷新页面重试"); return; }
        loadCloudIdentity();
        const cfg = cloudCtx.cfg;
        const c = cfg.cloud || (cfg.cloud = { url: cfg.wsUrl, token: serverBridgeToken(cfg), rd: BAKED_RELAY.rd, rk: BAKED_RELAY.rk, paired: false });
        // rd/rk 只要有就优先（发现帧刷新的新鲜身份 paired=false 也要用），烘焙值仅兜底
        // R2-P1-B2（B 审攻点2）：持码者优先——中毒残留（paired=false ∧ rd≠BAKED）时锚指向
        // 的是陌生者，单播 pair_req 只会发给它（用户实锤「relay 全程 0 请求」）；改广播态
        // （rd 空串）凭码找持码者，onopen 预取发现帧补 cands 供 ack 试解
        const suspectSubmit = !!(c && !c.paired && c.rd && c.rd !== BAKED_RELAY.rd);
        const src = !suspectSubmit && c.rd && c.rk ? { rd: c.rd, rk: c.rk } : (suspectSubmit ? { rd: "", rk: "" } : BAKED_RELAY);
        if (!suspectSubmit && (!src.rd || !src.rk)) { showToast("缺少 relay 信息，请使用配对链接"); return; }
        const pair = suspectSubmit ? { rd: "", rk: "", pc: code, bc: true } : { rd: src.rd, rk: src.rk, pc: code };
        setPendingPair(cfg.id, pair);
        cloudCtx.pendingPair = pair;
        cloudCtx.pairNextAt = 0; cloudCtx.pairBackoffMs = 0; // 手动输码=用户意图：清配对退避满速
        if (input) input.value = "";
        connectCloudFor(cloudCtx, true);
      }

      // ---------- 云形态引导（缝合点 a：bootstrapConnection 分流入口） ----------
      function bootstrapCloud() {
        cloudCtx.cfg.wsUrl = cloudCtx.cfg.wsUrl || defaultCloudUrl();
        // nacl.js 加载失败降级（不白屏）：云链停在本态，其余 UI 照常
        if (!window.nacl) {
          cloudSetConn("offline", "加密组件未加载（/nacl.js 被网络拦截），请检查网络后刷新", "transport");
          return;
        }
        loadCloudIdentity();
        cloudCtx.lastSeq = Number(lsGet(CLOUD_LASTSEQ_KEY)) || 0;
        // 配对链接深链：#bt=<桥token>&rd=<relay dev>&rk=<relay 公钥>&pc=<一次性配对码>。参数走
        // fragment（不落服务器日志/Referer），捕获后立即抹掉；目标源仅在配对成功后落写共享库
        const h = new URLSearchParams(location.hash.slice(1));
        if (h.get("pc") && h.get("rd") && h.get("rk")) {
          const url = defaultCloudUrl();
          const bt = h.get("bt") || "";
          const hit = cloudSharedCloudServers().find((s) => !url || s.wsUrl === url);
          if (hit) {
            cloudCtx.cfg = { id: hit.id, name: hit.name || "云桥", kind: "cloud", wsUrl: hit.wsUrl || url,
              token: bt || hit.token || BAKED_BRIDGE_TOKEN,
              cloud: hit.cloud && typeof hit.cloud === "object" ? Object.assign({}, hit.cloud) : null };
          } else {
            cloudCtx.cfg = { id: cloudUuid(), name: "云桥", kind: "cloud", wsUrl: url, token: bt || BAKED_BRIDGE_TOKEN,
              cloud: { url, token: bt || BAKED_BRIDGE_TOKEN, rd: BAKED_RELAY.rd, rk: BAKED_RELAY.rk, paired: false } };
          }
          setPendingPair(cloudCtx.cfg.id, { rd: h.get("rd"), rk: h.get("rk"), pc: h.get("pc") });
          history.replaceState(null, "", location.pathname);
        } else {
          // 共享库找已配对云源（本批最大验收亮点：旧壳 /app 已配对 → /app2 免配对直连）
          const shared = cloudSharedCloudServers().filter((s) => s.cloud && s.cloud.paired && s.cloud.rd && s.cloud.rk);
          const savedId = lsGet(ACTIVE_CLOUD_KEY) || "";
          const hit = shared.find((s) => s.id === savedId) || shared.find((s) => s.wsUrl === defaultCloudUrl()) || shared[0];
          if (hit) {
            cloudCtx.cfg = { id: hit.id, name: hit.name || "云桥", kind: "cloud", wsUrl: hit.wsUrl || defaultCloudUrl(),
              token: hit.token || BAKED_BRIDGE_TOKEN, cloud: Object.assign({}, hit.cloud) };
          } else {
            cloudCtx.cfg = { id: cloudUuid(), name: "云桥", kind: "cloud", wsUrl: defaultCloudUrl(), token: BAKED_BRIDGE_TOKEN,
              cloud: { url: defaultCloudUrl(), token: BAKED_BRIDGE_TOKEN, rd: BAKED_RELAY.rd, rk: BAKED_RELAY.rk, paired: false } };
          }
        }
        ctx.probing = false;
        // 云形态命令面接管：B2/B4/Team 都读 __ccDeck005MainWs——指向云 shim。
        // W-WINPAIR-R2：壳内并行形态不在此接管（ctx.ws 恒为 LAN socket，帧守卫才成立）——
        // 命令面归 setSourceView 按视角切换
        if (cloudMode || viewSource() === "cloud") window.__ccDeck005MainWs = cloudCmdShim;
        connectCloudFor(cloudCtx, false);
      }
      // ---------- W-WINPAIR-R2：并行多源 + 视角切换（test.19 回归①②修正） ----------
      // 语义重定：连接一经建立持续保活（本机 LAN 与云桥并行，谁都不因切换断链）；「切换」只是
      // 换展示视角（local/cloud/aggregate），命令通道（__ccDeck005MainWs）随视角走。帧总线 emit
      // 带 source 标记，桥/B2 按视角门控，聚合视角 SNAPSHOT 走 merge（不清另一源的会话）。
      const SOURCE_VIEW_KEY = "cc-deck-005-source-view";
      let sourceView = "local"; // local | cloud | aggregate（cloudMode 形态恒 cloud 视角）
      function viewSource() { return cloudMode ? "cloud" : sourceView; }
      window.__ccDeck005SourceView = viewSource; // 域脚本（桥/B2 订阅门控）借道
      function setSourceView(next) {
        if (cloudMode) return; // 云形态单一云视角，无切换
        const v = next === "cloud" || next === "aggregate" ? next : "local";
        sourceView = v;
        // W-CONNV4B 批B：fg 前台指针随视角——回本机视角=指针归本位（池内 acct 连接保持=预热；
        // 诊断栏/命令通道/relayNameRow 等读 cloudCtx 的面随之回本机语义）。切云视角的指针由
        // activateAcctRelay/activateCloudServer 设定（本函数不猜是哪台）。
        if (v === "local" && cloudCtx !== homeCtx) {
          const prevId = cloudCtx.cfg && cloudCtx.cfg.acct ? cloudCtx.cfg.id : null;
          cloudCtx = homeCtx;
          if (prevId) maintainWarm(prevId); // 切走的 acct 源成预热位
          if (typeof replaySnapshots === "function") replaySnapshots(); // 本机快照回放（视角数据面归位）
        }
        // 持久化：SOURCE_VIEW_KEY 只记单源偏好（local/cloud，aggregate 走 source-mode 键）——
        // 从聚合切回单源时能回到上次的那个源
        try {
          if (v === "aggregate") localStorage.setItem("cc-deck-005-source-mode", "aggregate");
          else { localStorage.setItem(SOURCE_VIEW_KEY, v); localStorage.setItem("cc-deck-005-source-mode", "single"); }
        } catch {}
        document.body.dataset.sourceMode = v === "aggregate" ? "aggregate" : "single";
        document.querySelectorAll(".source-switcher [data-source-mode]").forEach((el) => el.classList.toggle("active", el.dataset.sourceMode === (v === "aggregate" ? "aggregate" : "single"))); // 五壳模式按钮归位
        // 命令通道随视角（Team.sendCommand/B2 sendCmd 都读 __ccDeck005MainWs；本机视角=LAN socket）
        window.__ccDeck005MainWs = v === "cloud" ? cloudCmdShim : ctx.ws;
        syncTeamBind();
        // W-WINPAIR-R3：目标源 SNAPSHOT 补喂 Team（视角错位期间到达的团队字段不丢——
        // 团队域不订阅总线，onEvent 门控跳过的帧在此按缓存 payload 重建）
        const teamSrc = v === "cloud" ? cloudCtx : ctx;
        if (teamSrc.hasSnapshot && teamSrc.lastSnapshotPayload) {
          // #283（审查 A-P2-1）：切聚合视角的补喂改走合成快照（mergedTeamPayload 逐条带
          // 真源标=分区合并的分区键基线）。原样补喂单源裸 payload=无戳基线：他源条目不属
          // 任何分区，跨源删除走 kept 分支滞留幽灵到下次快照；且首帧 delta 盖标失真。
          // 单源视角（local/cloud）补喂维持原行为不变
          try {
            if (v === "aggregate") {
              const merged = mergedTeamPayload();
              if (merged) Team.onFrame({ relayName: "聚合 · 全部源" }, { type: "SNAPSHOT", payload: merged });
            } else {
              Team.onFrame(teamSrc, { type: "SNAPSHOT", payload: teamSrc.lastSnapshotPayload });
            }
          } catch {}
        }
        replaySnapshots();
        renderSessionList();
        renderCloudUI();
        refreshSourceSwitchers();
      }
      window.__ccDeck005SetSourceView = setSourceView; // 走查/域脚本借道
      // 帧门控：视角源放行；aggregate 放行全部（SNAPSHOT 由桥 merge 承接）；无标记（兼容）视作 lan
      function frameAllowed(ev) {
        const src = ev && ev.source ? ev.source : "lan";
        const v = viewSource();
        return v === "aggregate" ? true : v === "cloud" ? src === "cloud" : src === "lan";
      }
      window.__ccDeck005FrameAllowed = frameAllowed;
      // 切视角时桥/B2 快照重建：从各链 context 缓存的完整 payload 合成 SNAPSHOT 帧重放总线
      // （W-WINPAIR-R3：全字段重放——projects/org_confirms/acceptances 等不随切换清空；test.20 ①修复）
      function replaySnapshots() {
        const mk = (c, src) => {
          if (!c || !c.hasSnapshot) return;
          const p = c.lastSnapshotPayload;
          // W-PILL4 ④：logs 融合——快照基线 + 视角切走期间的地基增量缓存（切回消息全量）
          const logsMerged = { ...((p && typeof p === "object" && p.logs) || {}) };
          if (c.logBuffer) for (const [sid, arr] of c.logBuffer) {
            const base = Array.isArray(logsMerged[sid]) ? logsMerged[sid] : [];
            const merged = [...base, ...arr].slice(-300);
            if (merged.length) logsMerged[sid] = merged;
          }
          const payload = (p && typeof p === "object")
            ? { ...p, sessions: [...c.sessions.values()], logs: logsMerged } // 缓存 payload 全字段 + 最新会话态 + 增量日志融合
            : { relay_name: c.relayName, schema_version: 1, sessions: [...c.sessions.values()], logs: logsMerged };
          window.__ccDeck005Frames.emit({ kind: "frame", source: src, frame: { type: "SNAPSHOT", payload } });
        };
        const v = viewSource();
        if (v === "local") mk(ctx, "lan");
        else if (v === "cloud") mk(cloudCtx, "cloud");
        else { mk(ctx, "lan"); mk(cloudCtx, "cloud"); } // aggregate：两源各一帧，桥按 merge upsert
      }
      // Team 通道绑定跟视角源在线性（并行后各链状态变化都可能 bind，最终以视角源为准）
      function syncTeamBind() {
        const v = viewSource();
        const on = v === "cloud" ? cloudCtx.status === "online" : ctx.status === "online";
        Team.bind(on);
        if (!on) Team.failFlights();
      }
      function switchToCloudSource(manual) {
        if (cloudMode) return; // 云形态本来就在云链上（设置面板输码即可）
        if (!shellCloud) {
          // 首次激活：起云链（本机 LAN 不停——并行保活，test.19 回归①修正）
          shellCloud = true;
          try { localStorage.setItem(SHELL_CLOUD_KEY, "1"); } catch {}
          bootstrapCloud();
        } else if (manual && cloudCtx.status !== "online") {
          cloudManualRetry();
        }
        setSourceView("cloud");
      }
      function switchToLocalSource() {
        if (cloudMode) return;
        setSourceView("local"); // 云链保持连接保活；仅切视角与命令通道（不再 cloudDisconnect）
      }
      // ---------- W-WINPAIR-R7②：源改名（多远程区分——键=原始 relay_name，全链经 sourceDisplayName 跟随） ----------
      function openRenameSourceUI(rawName) {
        closeTransientOverlays();
        if (document.querySelector("[data-rename-pop]")) return;
        const back = document.createElement("div");
        back.className = "pair-pop-backdrop";
        back.dataset.renameBack = "";
        const pop = document.createElement("div");
        pop.className = "create-pop";
        pop.dataset.renamePop = "";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-modal", "true");
        pop.setAttribute("aria-label", "重命名源");
        pop.innerHTML = '<div class="create-head"><h3>重命名源</h3><button type="button" class="create-x" data-rename-close aria-label="关闭" title="关闭">✕</button></div>'
          + '<p class="create-sub">给这台远程起个好认的名字 · 顶栏/源列表/会话徽章同步更新</p>'
          + '<div class="create-label">显示名</div>'
          + '<input class="create-field" data-rename-input type="text" maxlength="40" placeholder="' + String(sourceDisplayName(rawName)).replace(/"/g, "&quot;") + '" aria-label="源显示名">'
          + '<div class="pair-foot"><span class="add-hint">留空恢复默认名</span><span style="display:flex;gap:8px"><button class="secondary-btn" type="button" data-rename-close>取消</button><button class="primary-btn" type="button" data-rename-save>保存</button></span></div>';
        const close = () => { pop.remove(); back.remove(); };
        const save = () => {
          const val = String((pop.querySelector("[data-rename-input]") || {}).value || "").trim();
          setSourceNameOverride(rawName, val);
          close();
          showToast(val ? "已重命名 · " + val : "已恢复默认名");
          replaySnapshots();          // B2/桥重放快照 → 会话卡徽章按新名重渲
          renderSessionList();
          refreshSourceSwitchers();
        };
        back.addEventListener("click", close);
        pop.addEventListener("click", (e) => {
          if (e.target.closest("[data-rename-close]")) { close(); return; }
          if (e.target.closest("[data-rename-save]")) { save(); return; }
        });
        pop.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
          if (e.target.closest && e.target.closest("[data-rename-input]")) { e.preventDefault(); save(); }
        });
        document.body.appendChild(back);
        document.body.appendChild(pop);
        setTimeout(() => { const el = pop.querySelector("[data-rename-input]"); if (el) { try { el.focus(); el.select(); } catch {} } }, 60);
      }
      // 带改名入口的云桥源行小钮（菜单行/设置行共用标记 data-source-rename，dataset.relayName 带原始名）
      document.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-source-rename]");
        if (!btn) return;
        const raw = String(btn.dataset.relayName || "");
        if (raw) openRenameSourceUI(raw);
      });
      // W-WINPAIR 只读诊断锚（排障/走查共用）：源切换态一目了然（视角/云源/云态/LAN 连接态）
      window.__ccDeck005SourceState = () => ({ view: viewSource(), shellCloud: !!shellCloud, cloudMode: !!cloudMode,
        cloudWsUrl: String(cloudCtx.cfg.wsUrl || ""), cloudStatus: cloudCtx.status, cloudRelayName: String(cloudCtx.relayName || ""),
        cloudPaired: !!(cloudCtx.cfg.cloud && cloudCtx.cfg.cloud.paired), cloudSessions: cloudCtx.sessions.size,
        // W-ENGINESOURCE（1105 用户实锤）：云源 engine_catalog 只读口——「创建到」选远程时
        // 新建弹引擎下拉按源取数（本机视角下不能再沿用本机探测结果串台）。数据面=
        // #236 B 双槽 lastSnapshotPayload（云 SNAPSHOT 完整 payload，各 relay 探测自己
        // 宿主机的目录在此）；cloudHasSnapshot 供端上区分「获取中/旧 relay 无目录」占位态
        cloudEngineCatalog: (() => { const caps = cloudCtx.lastSnapshotPayload && cloudCtx.lastSnapshotPayload.source_capabilities; return caps && Array.isArray(caps.engine_catalog) ? caps.engine_catalog : null; })(),
        cloudHasSnapshot: !!cloudCtx.hasSnapshot,
        lanStatus: String(ctx.status || ""), lanSessions: ctx.sessions.size,
        lanRelayName: String(ctx.relayName || ""), // #110：B2 域建卡打源标读点（跨 script 块不可直引 ctx；S.relayName 会被后到云快照覆写，LAN 名必须取链上真值）
        lanWsReady: !!(ctx.ws && ctx.ws.readyState === 1), lanWsUrl: String(ctx.cfg.wsUrl || "") });
      // W-WINPAIR-R3：快照注入钩子（排障/走查共用）——帧喂进对应链 context（onEvent 全字段缓存）
      // + 总线 emit，等同真实链路到达。页面内 window 级调用者本具全权，不新增信任面
      window.__ccDeck005IngestSnapshot = (source, payload) => {
        const c = source === "cloud" ? cloudCtx : ctx;
        onEvent(c, { type: "SNAPSHOT", payload: payload && typeof payload === "object" ? payload : { sessions: [] } });
        window.__ccDeck005Frames.emit({ kind: "frame", source, frame: { type: "SNAPSHOT", payload } });
      };
      // halfconn R1（P1-① 探针配套·IngestSnapshot 同族注入口）：增量帧直进地基 onEvent——
      // 不走 SNAPSHOT 分支的 refresh 旁路（双审定罪探针③原证据窄化正是该旁路掩盖死码），
      // 探针③据此注入 SESSION_LOG 等增量帧型实证「帧驱动徽标重渲」接线。仅测试/探针消费。
      window.__ccDeck005IngestFrame = (source, message) => {
        const c = source === "cloud" ? cloudCtx : ctx;
        onEvent(c, message && typeof message === "object" ? message : { type: "SESSION_LOG", payload: [] });
      };
      // W-WINPAIR-R7①：聚合发送按会话源路由（test.21 核心闭环）——命令 payload 带会话 id 时查
      // 所属源定通道：云源会话走云 shim 密封上行（本机 relay 查无此会话=「会话不存在」根修），
      // 本机会话走 LAN socket；不带会话的命令维持视角通道。ACK 按 command_id 从总线结算不锚 socket
      //
      // 【halfconn 源集合更新路径账本（1104 用户实锤「收得到发不出」）——新增写路径必须挂同步】
      // 路由查的三张表及其全部写口（读点即下方 RouteWs / detectSourceOfSid）：
      // ① SNAPSHOT 整替：地基 onEvent（ctx/cloudCtx.sessions 重建）+ B4 applySnapshot 整替
      // ② SESSION_CREATED 建卡：B4 handleFrame + B2 onSessionCreated（relay 运行期新建会话；
      //    relay 重启收养会话只广播 SESSION_UPDATED（relay/src/index.ts 收养循环），不走此路）
      // ③ SESSIONS_RECONCILE 清卡：B2 onReconcile——只清不建（清多余死卡方向）
      // ④ 显式 clear：删源（deleteCloudServer）/ 切源（activateCloudServer）/ 换址（submitAddServer）
      // ⑤ resume 快路径不重建：relay 侧 last_seq 在缓冲内只补发增量+RECONCILE 不发 SNAPSHOT
      //    （ws-server.ts 快路径 / cloud-client.ts resumePhone）——源表停在重连前集合
      // 半连接组合：⑤的旧集合 + ②缺失（收养广播 SESSION_UPDATED 对未持卡三处静默丢——
      // B4 SESSION_MERGE_TYPES miss 不建卡 / B2 onSessionUpdated `if (!s) return`）+ 下行
      // SESSION_LOG 不查卡（pushLog 对未知 sid 也建 timeline）=「收得到发不出」。
      // 自愈单点：__ccDeck005ResyncSource（紧邻下方）——发送路由 miss 时强制全量重建①。
      window.__ccDeck005RouteWs = (payload) => {
        // halfconn R1（P2③·双审）：本次路由的源标记（lan|cloud|null=拒发/未路由）——
        // failB2Flights 按源收割的判据（B2 sendCmd 返回后同步读取）。入口置 null，
        // 命中分支返回前赋值；拒发路径保持 null=「未发出」不被断链收割。
        window.__ccDeck005LastRouteSource = null;
        const sid = payload && typeof payload === "object" ? String(payload.session_id || payload.sid || "") : "";
        if (!sid) { window.__ccDeck005LastRouteSource = "lan"; return window.__ccDeck005MainWs || ctx.ws; }
        if (cloudCtx.sessions.has(sid)) {
          // halfconn R1（P2③）：null 返回不清源标记（入口已置 null）——failB2Flights 据此
          // 只收割「真发出过且源已知」的飞行，拒发/未就绪不被断链收割
          if (cloudCtx.status !== "online") return null;
          window.__ccDeck005LastRouteSource = "cloud";
          return cloudCmdShim;
        }
        if (ctx.sessions.has(sid)) {
          if (!ctx.ws || ctx.ws.readyState !== 1) return null;
          window.__ccDeck005LastRouteSource = "lan";
          return ctx.ws;
        }
        // T10 根修：聚合视图桥兜底泛化——地基链 onEvent 只锚 SNAPSHOT（增量帧不进 ctx.sessions），
        // SNAPSHOT 之后新建的会话只有 B4 桥实时持有；旧版桥 SESSION_CREATED 建卡无源标 → 本分支
        // miss → 盲投视角通道（云视角=云 shim）→ 云 relay 查无此会话报「会话不存在: <完整id>」
        //（1015 用户实锤链：codebuddy 会话创建成功、发消息错投云报不存在，id 全长在窄 toast 被
        // 目视截断成「残缺 id」假象）。会话卡现带 relay_channel（实时帧建卡）或 relay_source
        //（SNAPSHOT 打的源名），按真实归属路由：
        const bs = window.__ccDeck005B4 && window.__ccDeck005B4.sessions.get(sid);
        // W-P2FIX P2-2：通道字段优先——relay_channel 在场即信它（内核级帧通道事实），名字比对只在
        // 无通道字段的卡上兜底。原 OR 结构下同名双源（LAN 名=云名）时 relay_source 比对会碾过
        // relay_channel（channel="lan" 的卡仍 bsCloud=true）——SNAPSHOT merge 的 relay_source 打标
        // 就地污染 payload 对象（onEvent 先于总线 emit），桥浅拷贝常态带入，同名即误投云 shim。
        const bsCloud = !!(bs && (bs.relay_channel ? bs.relay_channel === "cloud" : (bs.relay_source && cloudCtx.hasSnapshot && String(cloudCtx.relayName || "") === String(bs.relay_source))));
        if (bsCloud) {
          if (cloudCtx.status !== "online") return null;
          window.__ccDeck005LastRouteSource = "cloud";
          return cloudCmdShim;
        }
        if (bs && (bs.relay_channel === "lan" || bs.relay_source)) {
          if (!ctx.ws || ctx.ws.readyState !== 1) return null;
          window.__ccDeck005LastRouteSource = "lan";
          return ctx.ws;
        }
        // 两源表 + 桥都查不到：拒发——会话可能已删/所属源离线，盲投视角通道只会产出误导性的
        // 「会话不存在: <id>」（错投报错带完整 id，排查被带偏），明确拒发让端上给可操作提示
        return null;
      };
      // halfconn（#38 族四现·1104 用户实锤）：sid→源判定（resyncSource 的目标选择）——
      // 与 RouteWs 同序同据（源表→桥→通道字段→名字比对），只读不写
      function detectSourceOfSid(sid) {
        if (cloudCtx.sessions.has(sid)) return "cloud";
        if (ctx.sessions.has(sid)) return "lan";
        const bs = window.__ccDeck005B4 && window.__ccDeck005B4.sessions.get(sid);
        if (bs) {
          if (bs.relay_channel === "cloud") return "cloud";
          if (bs.relay_channel === "lan") return "lan";
          if (bs.relay_source && cloudCtx.hasSnapshot && String(cloudCtx.relayName || "") === String(bs.relay_source)) return "cloud";
          if (bs.relay_source) return "lan";
        }
        return null; // 三表全 miss：源不可判定，调用方双源齐试（幂等无害）
      }
      // halfconn 源重同步单点——发送路由失配（①查无 sid/②源通道 not ready）时的自愈动作：
      // 云链 = ping last_seq=0（relay resumePhone(0) 语义 = 无视缓冲直接全量 SNAPSHOT，源表
      //   整替重建；云桥在线即生效，离线时自动重连链已有、本调用自然空转）
      // LAN = 临时 ws 不带 last_seq 拉一帧 SNAPSHOT 喂地基（1013 件9 先例：relay 判新客户端
      //   推全量；主连接零扰动——不断在途 ACK）。
      // 幂等去重：单源 5s 窗（源级节流，多命令同时失配不风暴）。B2 sendCmd / sidMiss toast
      // 动作钮双消费（自动重试路径 + 用户手动点击）。
      let _lanResyncAt = 0, _lanResyncBusy = false, _cloudResyncAt = 0;
      function lanResyncOnce() {
        if (_lanResyncBusy || Date.now() - _lanResyncAt < 5000) return;
        const url = ctx.cfg && ctx.cfg.wsUrl;
        if (!url || !ctx.cfg.token) return; // 未配置态无从重同步
        _lanResyncBusy = true; _lanResyncAt = Date.now();
        const done = () => { _lanResyncBusy = false; };
        try {
          const w = new WebSocket(url + "?token=" + encodeURIComponent(ctx.cfg.token)); // 同 connectLan 鉴权同构；不带 last_seq = relay 判新客户端推全量
          const kill = setTimeout(() => { try { w.close(); } catch {} done(); }, 4000);
          w.onmessage = (ev) => {
            let msg = null;
            try { msg = JSON.parse(ev.data); } catch { return; }
            if (!msg || msg.type !== "SNAPSHOT") return;
            clearTimeout(kill);
            try { w.close(); } catch {}
            done();
            onEvent(ctx, msg); // 源表整替（账本①写口）
            window.__ccDeck005Frames.emit({ kind: "frame", frame: msg, source: "lan" }); // 总线 fan-out：B4/B2/团队域全量重渲（与 refreshAllData 同套路）
          };
          w.onerror = () => { clearTimeout(kill); done(); };
          w.onclose = () => { clearTimeout(kill); done(); };
        } catch { done(); }
      }
      function cloudResyncOnce() {
        if (Date.now() - _cloudResyncAt < 5000) return;
        _cloudResyncAt = Date.now();
        if (cloudCtx.status !== "online") return; // 离线窗口：自动重连链在职，ping 无处可去
        try { sendCloud(cloudCtx, { t: "ping", last_seq: 0 }); } catch {} // resumePhone(0)=强制全量 SNAPSHOT
      }
      window.__ccDeck005ResyncSource = (payload) => {
        const sid = payload && typeof payload === "object" ? String(payload.session_id || payload.sid || "") : "";
        const src = sid ? detectSourceOfSid(sid) : null;
        if (src === "lan" || src === null) lanResyncOnce();
        if (src === "cloud" || src === null) cloudResyncOnce();
        return src;
      };
      // offlineui（t-0b360983）：源健康只读观测口——B2 会话列表失联投影（刀1）/发送终态分流
      // （刀2）/诊断文案分流（刀3）/恢复自动补发的统一判据。downFor=已失联毫秒数
      //（online 恒 0）。两侧独立读数互不覆盖——「云桥重连中≠本机源死」的分流锚；S.status
      // 被任意源 ws 事件覆写的老杂音面就此退出消费（list[data-connection] 同款混叠不再新增引用）。
      window.__ccDeck005SourceHealth = () => {
        const one = (c) => (!c || c.status === "online")
          ? { online: true, status: c ? c.status : "", downFor: 0 }
          : { online: false, status: c.status, downFor: Math.max(0, Date.now() - (c._downAt || Date.now())) };
        return { lan: one(ctx), cloud: cloudUIOn() ? one(cloudCtx) : null };
      };
      // W-PORT-A R-2：目标源显式通道（新建弹窗「创建到」行消费）——cloud=云 shim（在线才有），
      // local=LAN socket。与 RouteWs（按会话归属路由）互补：CREATE 类无 session_id 的命令按显式选择走。
      window.__ccDeck005WsFor = (source) => {
        if (source === "cloud") return cloudCtx.status === "online" ? cloudCmdShim : null;
        return ctx.ws && ctx.ws.readyState === 1 ? ctx.ws : null;
      };
      // #288③ 目标源宿主系统（SNAPSHOT.platform 全字段缓存读）：darwin→"darwin" 类 unix 提示、
      // win32→Windows 盘符提示；无快照/无字段=未知（提示回落通用文案，不猜）。建团锚点 hint 按
      // 所选源切换消费（team-domain syncTeamCreateSource）
      window.__ccDeck005PlatformFor = (source) => {
        const c = source === "cloud" ? cloudCtx : ctx;
        const plat = c && c.lastSnapshotPayload && c.lastSnapshotPayload.platform;
        return typeof plat === "string" && plat ? plat : null;
      };
      // ---------- W-WINPAIR：「＋ 添加服务器」弹窗（client 侧连远程源，对齐手机 SetupScreen 语义） ----------
      // 8 位配对码为主路径（云桥默认地址），高级折叠可改地址/桥令牌。提交=激活云链（壳/LAN 形态
      // 先 switchToCloudSource）+ 覆盖 cfg + 走 submitPairCodeWith 配对链（pair_ack 后落共享库）。
      function openAddServerUI() {
        closeTransientOverlays();
        if (document.querySelector("[data-add-pop]")) return;
        const back = document.createElement("div");
        back.className = "pair-pop-backdrop";
        back.dataset.addBack = "";
        const pop = document.createElement("div");
        pop.className = "create-pop add-server-pop";
        pop.dataset.addPop = "";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-modal", "true");
        pop.setAttribute("aria-label", "用配对码添加");
        pop.innerHTML = '<div class="create-head"><h3>用配对码添加</h3><button type="button" class="create-x" data-add-close aria-label="关闭" title="关闭">✕</button></div>'
          + '<p class="create-sub">填对方电脑出示的 8 位配对码（同账号设备免码，自动发现 · 点击连接）</p>'
          + '<div class="create-label">对方的配对码</div>'
          + '<div class="pair-link-row"><input class="create-field" data-cloud-pair-input type="text" inputmode="numeric" maxlength="8" placeholder="对方的 8 位配对码" aria-label="对方的 8 位配对码"><button class="primary-btn" type="button" data-add-submit>连接</button></div>'
          + '<details class="add-adv"><summary>高级 · 服务器地址与令牌</summary>'
          + '<div class="create-label">服务器地址</div>'
          + '<input class="create-field" data-add-url type="text" placeholder="cc.humumu.online/cloud（默认云桥）" aria-label="服务器地址">'
          + '<div class="create-label">桥令牌</div>'
          + '<input class="create-field" data-add-token type="text" placeholder="留空用公共桥" aria-label="桥令牌">'
          + '</details>'
          + '<div class="pair-foot"><span class="add-hint">公司网络自动降级 HTTP 轮询</span><button class="secondary-btn" type="button" data-add-close>取消</button></div>';
        const closeAddServerUI = () => { pop.remove(); back.remove(); };
        back.addEventListener("click", closeAddServerUI);
        pop.addEventListener("click", (event) => {
          if (event.target.closest("[data-add-close]")) { closeAddServerUI(); return; }
          if (event.target.closest("[data-add-submit]")) { submitAddServer(); return; }
        });
        pop.addEventListener("keydown", (event) => {
          if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return; // IME 守卫
          if (event.target.closest && event.target.closest("[data-cloud-pair-input], [data-add-url], [data-add-token]")) { event.preventDefault(); submitAddServer(); }
        });
        document.body.appendChild(back);
        document.body.appendChild(pop);
        setTimeout(() => { const el = pop.querySelector("[data-cloud-pair-input]"); if (el) { try { el.focus(); } catch {} } }, 60);
      }
      function submitAddServer() {
        const pop = document.querySelector("[data-add-pop]");
        if (!pop) return;
        const codeEl = pop.querySelector("[data-cloud-pair-input]");
        const code = String((codeEl && codeEl.value) || "").trim();
        if (!/^\d{6,8}$/.test(code)) { showToast("请输入 6-8 位数字配对码"); if (codeEl) codeEl.focus(); return; }
        let wsUrl = String((pop.querySelector("[data-add-url]") || {}).value || "").trim().replace(/\/+$/, "");
        if (wsUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(wsUrl)) wsUrl = "wss://" + wsUrl; // 云桥语义：裸域名按 wss 补全
        const token = String((pop.querySelector("[data-add-token]") || {}).value || "").trim();
        if (!window.nacl) { showToast("加密组件未加载，请检查网络后刷新"); return; }
        // 激活云链（壳/LAN 形态先切源——bootstrapCloud 从共享库/默认建 cfg 并接管命令面）
        if (!cloudMode && !shellCloud) switchToCloudSource(false);
        // 用户显式地址 = 新源身份（id 换新，配对成功以新条目落共享库）；仅令牌则沿用当前源
        if (wsUrl && wsUrl !== cloudCtx.cfg.wsUrl) {
          cloudCtx.cfg = { id: cloudUuid(), name: hostOf(wsUrl) || "云桥", kind: "cloud", wsUrl,
            token: token || BAKED_BRIDGE_TOKEN, cloud: { url: wsUrl, token: token || BAKED_BRIDGE_TOKEN, rd: BAKED_RELAY.rd, rk: BAKED_RELAY.rk, paired: false } };
          cloudCtx.sessions.clear(); cloudCtx.hasSnapshot = false; cloudCtx.lastSeq = 0;
        } else if (token) {
          cloudCtx.cfg.token = token;
        }
        pop.remove();
        document.querySelector("[data-add-back]")?.remove();
        showToast("正在配对云桥…");
        submitPairCodeWith(code);
      }
      // W-SDEL 删除确认门：正在连接的源（在线/连接中）删除需二次确认（明示断连影响）；
      // 离线/未连接的死条目直接删——正是「删掉失效条目重新添加」的用户主路径，不设卡
      function deleteCloudServerUI(entry) {
        if (!entry || !entry.id) return;
        const isCur = cloudCtx.cfg && cloudCtx.cfg.id === entry.id;
        const live = isCur && (cloudCtx.status === "online" || cloudCtx.status === "connecting");
        const label = sdelDisplayName(entry, isCur);
        // Nova 壳页内确认（1028 ACL 雷）：Tauri 2 dialog:default 不含 confirm——原生
        // confirm() 被桥到 plugin:dialog|confirm 遭默认拒绝（用户诊断版实锤）。改页内
        // 双钮小条：壳/浏览器同路径零分叉，不再依赖 Tauri 权限面（07f05867 已补
        // dialog:allow-confirm 双保险，本改使旧壳立即恢复）。
        if (live) {
          const host = document.getElementById("sdel-confirm-bar");
          if (host) host.remove(); // 已有确认条=先撤（重复点击不叠条）
          const bar = document.createElement("div");
          bar.id = "sdel-confirm-bar";
          bar.style.cssText = "display:flex;gap:8px;align-items:center;margin:6px 0;padding:8px 10px;border:1px solid #d88;border-radius:8px;background:#fff5f5;font-size:var(--fs-E);";
          const msg = document.createElement("span");
          msg.textContent = "正在连接「" + label + "」，删除将断开连接。";
          msg.style.flex = "1";
          const yes = document.createElement("button");
          yes.textContent = "删除";
          const no = document.createElement("button");
          no.textContent = "取消";
          yes.onclick = () => { bar.remove(); if (deleteCloudServer(entry.id)) showToast("已删除服务器「" + label + "」"); };
          no.onclick = () => bar.remove();
          bar.append(msg, no, yes);
          (document.getElementById("cloud-servers-list") || document.body).append(bar);
          return;
        }
        if (deleteCloudServer(entry.id)) showToast("已删除服务器「" + label + "」");
      }
      // W-SDEL 编辑弹窗（名称 / 服务器地址 / 桥令牌——旧壳 saveSrvBtn 编辑分支语义移植）：
      // 地址未变=保配对身份；地址变更=换桥，配对身份重置需重新输码（保存后明示）。
      // 编辑当前连接源且字段变更 → 断开重连（旧壳「改动连接相关字段即重连该源」）。
      function openEditServerUI(entry) {
        if (!entry || !entry.id) return;
        closeTransientOverlays();
        if (document.querySelector("[data-edit-pop]")) return;
        const back = document.createElement("div");
        back.className = "pair-pop-backdrop";
        back.dataset.editBack = "";
        const pop = document.createElement("div");
        pop.className = "create-pop add-server-pop";
        pop.dataset.editPop = "";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-modal", "true");
        pop.setAttribute("aria-label", "编辑服务器");
        pop.innerHTML = '<div class="create-head"><h3>编辑服务器</h3><button type="button" class="create-x" data-edit-close aria-label="关闭" title="关闭">✕</button></div>'
          + '<p class="create-sub">改动地址将重置配对（换桥需重新输码）· 改动连接字段即重连此源</p>'
          + '<div class="create-label">名称</div>'
          + '<input class="create-field" data-edit-name type="text" maxlength="40" placeholder="如：家里 Mac" aria-label="服务器名称" value="' + escapeHtml(String(entry.name || "")) + '">'
          + '<div class="create-label">服务器地址</div>'
          + '<input class="create-field" data-edit-url type="text" placeholder="cc.humumu.online/cloud" aria-label="服务器地址" value="' + escapeHtml(String(entry.wsUrl || "")) + '">'
          + '<div class="create-label">桥令牌</div>'
          + '<input class="create-field" data-edit-token type="text" placeholder="留空沿用当前令牌" aria-label="桥令牌" value="">'
          + '<div class="pair-foot"><span class="add-hint">删除源走列表行 ✕ 钮</span><span style="display:flex;gap:8px"><button class="secondary-btn" type="button" data-edit-close>取消</button><button class="primary-btn" type="button" data-edit-save>保存</button></span></div>';
        const close = () => { pop.remove(); back.remove(); };
        const save = () => {
          const rawUrl = String((pop.querySelector("[data-edit-url]") || {}).value || "").trim().replace(/\/+$/, "");
          let wsUrl = rawUrl;
          if (wsUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(wsUrl)) wsUrl = "wss://" + wsUrl; // 云桥语义：裸域名按 wss 补全（submitAddServer 同口径）
          const name = String((pop.querySelector("[data-edit-name]") || {}).value || "").trim();
          const token = String((pop.querySelector("[data-edit-token]") || {}).value || "").trim();
          const wasCur = cloudCtx.cfg && cloudCtx.cfg.id === entry.id;
          const relayName = String(cloudCtx.relayName || "");
          const r = updateSharedCloudServer(entry.id, { name, wsUrl, token });
          if (r === null) { showToast("源列表数据损坏，已跳过写入（保护既有数据）"); close(); return; }
          if (!r.entry) { showToast("该服务器已不存在"); close(); renderCloudUI(); return; }
          // 在线源改名同步 override（顶栏/会话徽章经 sourceDisplayName 跟随，与源菜单 ✎ 同效）
          if (wasCur && cloudCtx.status === "online" && relayName && !/^(tauri\.localhost|localhost|127\.0\.0\.1)(:|$)/.test(relayName)) setSourceNameOverride(relayName, name);
          if (wasCur) {
            // 当前连接源字段变更 → 断开重连（地址变了会重置配对，重连后走输码）
            const changed = r.addrChanged || !!token;
            cloudDisconnect();
            cloudCtx.cfg = { id: r.entry.id, name: r.entry.name, kind: "cloud", wsUrl: r.entry.wsUrl || "", token: r.entry.token || BAKED_BRIDGE_TOKEN, cloud: Object.assign({}, r.entry.cloud || null) };
            if (cloudMode || shellCloud) bootstrapCloud();
            showToast(r.addrChanged ? "地址已变更 · 需重新输码配对" : changed ? "已保存 · 正在重连" : "已保存");
          } else {
            showToast(r.addrChanged ? "已保存 · 地址变更，连接时需重新配对" : "已保存");
          }
          close();
          renderCloudUI(); refreshSourceSwitchers();
          try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
        };
        back.addEventListener("click", close);
        pop.addEventListener("click", (e) => {
          if (e.target.closest("[data-edit-close]")) { close(); return; }
          if (e.target.closest("[data-edit-save]")) { save(); return; }
        });
        pop.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return; // IME 守卫（005 既有军规）
          if (e.target.closest && e.target.closest("[data-edit-name], [data-edit-url], [data-edit-token]")) { e.preventDefault(); save(); }
        });
        document.body.appendChild(back);
        document.body.appendChild(pop);
        setTimeout(() => { const el = pop.querySelector("[data-edit-name]"); if (el) { try { el.focus(); el.select(); } catch {} } }, 60);
      }
      function cloudDisconnect(c) { // CONNV4B：参数化（默认前台——存量调用零改；destroyCtx 传池内 ctx）
        c = c || cloudCtx;
        c.pollGen++; // 掐掉轮询循环
        clearInterval(c.pairTimer); c.pairTimer = 0;
        stopCloudPing(c);
        clearTimeout(c.reconnectTimer); c.reconnectTimer = 0;
        clearTimeout(c.hsTimer); c.hsTimer = 0;
        clearTimeout(c.discTimer); c.discTimer = 0;
        stopChannelWatchdog(c); // #259 通道看门狗一并掐（断链即无 hello 待回包）
        killWsTransport(c); // #268：统一收尸口
        c.status = "offline";
        c._downAt = c._downAt || Date.now(); // offlineui（刀1）：cloudDisconnect 直写路径补断连记账（审查 P2-2 同款缺口）
        c.statusText = "已断开";
        c.failKind = ""; c.retryAt = 0; c.retryNote = "";
      }

      // ---------- 云桥 UI（缝合点 d：#d-settings 连接面板 + 移动端连接详情；复用 005 既有设计语言） ----------
      function cloudTagOf() {
        const s = cloudCtx.status;
        if (s === "online") return ["done", "已连接"];
        if (s === "connecting") return ["action", "连接中"];
        if (cloudCtx.failKind === "unpaired") return ["action", "未配对"];
        // CONNV3（三路审查 halfAlive 三件套）：半连接态升格进徽标——云链离线但下行帧仍在到
        //（RECONNECT_GRACE_MS 窗内自愈中，#halfconn/#268 语义）——此前只在 isCur 副行说实话、
        // 徽标恒「离线」红标吓人；升格后 tag 成单一状态事实源，副行才可纯 meta（见 sdelSubLine）
        if (cloudCtx._lastFrameAt && Date.now() - cloudCtx._lastFrameAt < RECONNECT_GRACE_MS) return ["action", "重连中"];
        return ["danger", "离线"];
      }
      function cloudHealthOf() { return cloudTagOf()[0] === "done" ? "ok" : (cloudTagOf()[0] === "danger" ? "err" : "warn"); } // CONNV3：诊断 bar 判定与 tag 同源（halfconn 窗=warn 不标红）
      function cloudFormActive() { return cloudUIOn(); } // W-WINPAIR：壳内切云同口径（域脚本借道判定云 UI 激活）
      function cloudStatusLabel() { return cloudTagOf()[1]; }
      function cloudFormLabel() {
        return cloudUIOn() ? "本机 · 云桥 · " + (cloudCtx.statusText || "未连接") : "端口 " + (location.port || "8787") + " · 事件流自动补发";
      }
      function cloudRetryBtn() { return isCloudRetryable() ? '<button class="connection-reconnect" data-cloud-retry type="button">重试</button>' : ""; }
      // ---------- #268 通道诊断面板：终结「连接中」黑洞——当前通道/失败计数/看门狗/最后错误一屏 ----------
      // 纯函数（快照入参，cloudDiag() 喂参）：桌面 settings-row 与移动 mobile-task 共用；
      // 行动出口对齐告警必带出口的口径——可重试态恒挂「重试」钮（data-cloud-retry 既有委托）。
      function cloudDiagRowHtml(d, mobile) {
        if (!d) return "";
        const wd = d.watchdog || {};
        const wdBits = [
          wd.handshake === "armed" ? "握手中" : "",
          wd.channel === "armed" ? "等回包" : "",
          wd.pair === "armed" ? "重发配对" : "",
          wd.ping === "armed" ? "心跳正常" : "",
        ].filter(Boolean).join(" · ") || "看门狗空闲"; /* 复审 P3：无待处理项的默认词去拟人（「心跳正常」与「在岗」同族病） */
        const chan = d.transport === "poll" ? "HTTP 轮询" : d.wsState === 1 ? "WebSocket" : d.wsState === 0 ? "WebSocket 握手中" : "WebSocket";
        const ok = d.status === "online" && !d.lastError; // CONNFIX：正常态一行摘要（用户拍板「收成一行+异常才展」）——失败计数/看门狗细节只在异常示人
        const ago = d.lastFrameAt ? Math.round((Date.now() - d.lastFrameAt) / 1000) + " 秒前" : "暂无数据";
        const err = d.lastError ? "最后错误 " + new Date(d.lastError.ts).toLocaleTimeString() + " " + escapeHtml(d.lastError.text) : "";
        const fails = "连接失败 " + (d.wsFails || 0) + " 次 · 上行失败 " + (d.postFails || 0) + " 次";
        const retry = d.retryAt && d.status === "connecting" ? " · " + Math.max(0, Math.ceil((d.retryAt - Date.now()) / 1000)) + " 秒后重试" : "";
        const line1 = ok ? "云通道正常 · 最近收到 " + ago : "通道异常（" + chan + "）· " + fails + " · " + wdBits + retry;
        if (mobile) {
          return '<div class="mobile-task" data-cloud-diag><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
            + '<strong style="font-size:var(--fs-B)">通道诊断</strong>' + cloudRetryBtn() + '</div>'
            + '<p class="cloud-diag-line" style="margin:4px 0 0;color:var(--dim);font-size:var(--fs-A)">' + line1 + '</p>'
            + (err ? '<p class="cloud-diag-line" style="margin:2px 0 0;color:var(--dim);font-size:var(--fs-A)">' + err + '</p>' : "") + '</div>';
        }
        if (ok) return '<div class="settings-row" data-cloud-diag><span class="avatar" style="color:var(--done)">●</span>' // CONNFIX 正常态：绿点+一行（标题/计数/看门狗全隐——异常才展完整诊断）
          + '<div style="flex:1;min-width:0"><p class="cloud-diag-line" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dim)">' + line1 + '</p></div></div>';
        return '<div class="settings-row" data-cloud-diag><span class="avatar">◎</span>'
          + '<div style="flex:1;min-width:0"><strong>通道诊断</strong>'
          + '<p class="cloud-diag-line" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + line1 + '</p>'
          + (err ? '<p class="cloud-diag-line" style="color:var(--dim)">' + err + '</p>' : "") + '</div>'
          + cloudRetryBtn() + '</div>';
      }
      // 桌面 connections 面板 slot 内容（W-SDEL 重做：服务器条目列表管理——多条+连接+编辑+删除；
      // 「云桥」从唯一固定项降级为其中一条默认条目）。空列表=引导行；云形态追加本页设备行与
      // （未配对时）输码表单。非云形态同样列条目——死条目清理入口不依赖云链激活态。
      function sdelDisplayName(entry, isCurrent) {
        if (isCurrent && cloudCtx.hasSnapshot && cloudCtx.relayName && !/^(tauri\.localhost|localhost|127\.0\.0\.1)(:|$)/.test(String(cloudCtx.relayName))) return sourceDisplayName(String(cloudCtx.relayName));
        const n = String((entry && entry.name) || "");
        return n && n !== "云桥" ? n : (hostOf(entry && entry.wsUrl) || "云桥");
      }
      function sdelSubLine(s, isCur, paired, mobile) {
        if (isCur) {
          // CONNV3：状态词升格进 cloudTagOf（含半连接「重连中」分支）——副行纯 meta（host+轮询标记），
          // 一行一个状态位（三路视觉审查裁决：tag>副行，禁双写）
          return (cloudCtx.cfg && cloudCtx.cfg.wsUrl ? hostOf(cloudCtx.cfg.wsUrl) : "") + (cloudCtx.transport === "poll" ? " · HTTP 轮询" : "");
        }
        // datasrc-D：mobile 形态无 tag/tooltip 位（触摸设备 title 失效）——信任级与配对状态进可见副行
        //（词形与桌面 tag 同源：亲授短语/「待配对」）；桌面副行维持纯地址（信任级在 tag title，禁双写先例不动）
        if (mobile) {
          if (!s.wsUrl) return "未配置";
          return paired ? hostOf(s.wsUrl) + " · 配对码亲授" : "待配对 · " + hostOf(s.wsUrl);
        }
        return s.wsUrl ? hostOf(s.wsUrl) : "未配置"; // 视觉审查①：副行只留地址，配对状态统一交给右侧 tag（不做双份）
      }
      function sdelServerRows(mobile) {
        const entries = cloudSharedCloudServers();
        return entries.map((s) => {
          const f = srcServerFacts(s); // datasrc-B：逐条事实单源（idMatch/paired 与下拉 connv4fMenuSources 同源；isCur=idMatch 口径原样冻结）
          const isCur = f.idMatch;
          const paired = f.paired;
          const disp = sdelDisplayName(s, isCur);
          const sub = sdelSubLine(s, isCur, paired, mobile); // datasrc-D：mobile 参——信任级/配对状态进 mobile 可见副行
          if (mobile) {
            return '<div class="mobile-task"><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><strong style="font-size:var(--fs-B)">' + escapeHtml(disp) + '</strong>'
              + (isCur ? "" : '<button class="primary-btn" data-srv-connect="' + s.id + '" type="button" style="font-size:var(--fs-A)">连接</button>')
              + (isCur ? cloudRetryBtn() : "")
              + '<button class="row-edit" data-srv-edit="' + s.id + '" type="button" title="编辑此电脑（名称 / 地址 / 令牌）">✎</button>'
              + '<button class="row-del" data-srv-delete="' + s.id + '" type="button" title="删除此电脑">✕</button></div>'
              + '<p style="margin:4px 0 0;color:var(--dim)">' + escapeHtml(sub) + '</p></div>';
          }
          const [cls, label] = isCur ? cloudTagOf() : (paired ? ["info", "已保存"] : ["action", "待配对"]); // 视觉审查②：与既有行措辞统一（待配对）
          return '<div class="settings-row' + (isCur ? " cloud-cur" : "") + '"><span class="avatar"><svg class="icon-inline" aria-hidden="true"><use href="#icon-cloud"></use></svg></span><div><strong>' + escapeHtml(disp) + '</strong><p>' + escapeHtml(sub) + '</p></div>'
            + (isCur ? "" : '<button class="row-share" data-srv-connect="' + s.id + '" type="button" title="连接此电脑">连接</button>')
            + (isCur ? cloudRetryBtn() : "")
            + '<button class="row-edit" data-srv-edit="' + s.id + '" type="button" title="编辑此电脑（名称 / 地址 / 令牌）">✎</button>'
            + '<button class="row-del" data-srv-delete="' + s.id + '" type="button" title="删除此电脑">✕</button>'
            + '<span class="tag" title="来源：配对码添加 · ' + SRC_TRUST_TIP.pair + '">' + "配对" + '</span>'
            + '<span class="tag ' + cls + '">' + label + '</span></div>';
        }).join("");
      }
      // #272 本源名称编辑行：hostname 默认过长（如 huanglin）——relay-name 文件为唯一
      // 事实源，改名走命令通道 COMMAND_RELAY_NAME_SET（本机视角=LAN relay，云视角=已配对
      // 远端 relay——命令随 __ccDeck005MainWs 路由）。成功后 RELAY_NAME_UPDATED 广播即时
      // 刷新源 chip/切换器（对端云配对源同名跟随）。
      // #280-A v2（5.3Flash 审查逐条修）：①当前值独立行加重（现状≠规则分层）②规则压一句
      // 自然语言放输入框下（去「=」「回落」术语）③「≤12」只在计数器出现一次（去占位符重复）
      // ④保存钮紧邻输入框（主操作 primary 档）⑤加实时字数计数 n/12 ⑥左对齐三线合一
      // ---------- W-ACCOUNT 件三：账号卡（登录/注册+已登录态+acct_relays 行组） ----------
      // ccr_acct={user,account_token}（localStorage）；登录→/api/account-set 下发 relay→重连桥带 acct。
      // acct 行=纯 SNAPSHOT acct_relays 驱动（不落 ccd_servers——五处 kind==="cloud" 硬过滤断裂
      // +换号残留双雷根除）；点击=临时 cfg 走 activateAcctRelay 内部链（不写 ACTIVE_CLOUD_KEY）。
      // 作用域注记：本段所在域无外围 bridge 常量——按 conn 域惯例（:1916）就地取 window 挂口
      //（render/liveSetHtml 同款），localRelayInfo/render 亦走守卫口防跨域 ReferenceError（件三探针实锤）。
      const acctBridge = () => window.__ccDeck005B4;
      const acctAcctRelays = () => { const b = acctBridge(); const relays = b && b.snapshot && Array.isArray(b.snapshot.acct_relays) ? b.snapshot.acct_relays : []; return relays; };
      function acctCred() { try { return JSON.parse(localStorage.getItem("ccr_acct") || "null"); } catch { return null; } }
      function acctSet(token, user) { try { if (token) localStorage.setItem("ccr_acct", JSON.stringify({ user, account_token: token })); else localStorage.removeItem("ccr_acct"); } catch {} }
      // 审查修（review-account-ux P0-1/P1-2 + security P1-1②③）：①原 \$ 转义吞插值=URL 恒坏
      // ②token 源=B4 桥对象（无 token 字段）——改 __ccDeck005Token 全局（:1782 canonical）③base
      // 复用 :1867 模式——壳形态（tauri.localhost/file）回环+探测端口，浏览器形态 location.origin
      function acctApiBase() {
        if (/^https?:/.test(location.protocol) && !/tauri\.localhost/i.test(location.host)) return location.origin;
        return "http://127.0.0.1:" + ((typeof localRelayInfo !== "undefined" && localRelayInfo && localRelayInfo.port) || "8787");
      }
      function acctLanToken() { return String(window.__ccDeck005Token || ""); } // :1782 全局（壳探测命中后更新）
      function acctQuery() { const c = acctCred(); return c && c.account_token ? "&acct=" + encodeURIComponent(c.account_token) : ""; } // wb- 桥连带（E1 两口消费）
      // ---------- CONNV4 批D（connv4d）：LAN 邻居发现段（源列表段4——离线同账号之后、配对码源之前，1117 排序口径） ----------
      // datasrc-B（t-7595391d）：本缓存/拉取/发件三件（LAN_PEERS/fetchLanPeers/lanConnectSend）
      // 升格桌面+mobile 双壳单源（批E mobile 独立副本已退役——行数据装配见 srcLanRowData）。
      // relay browse 同网 _ccdeck._tcp（/api/lan-peers 快照+发起端状态缓存）；组播被拦
      //（mdns:false）/无邻居/无 LAN token 形态=段隐藏非报错。安全口径：行名=对端 mDNS
      // TXT 自报（不可信展示层——真身份键=公钥派生 dev）；「发起连接」走本机 relay 密封
      // 出站（sealed box 持钥证明+ts 防重放，构造全在 relay 侧）；同意≠身份信任——对端
      // 已同意但本端未配对/非同账号的行灰标「未验证」（评审 R5 红线，验收点6）。
      // datasrc-D 加固（③B P2-2）：retry=busy 短路记账（in-flight 期强制拉取被吞→释放后补拍，发起
      // 后状态不缺席）；ok=上次拉取成败（失败毒化窗 5s→1.5s——mobile lane 补拍不被长窗跳段缺席）。
      const LAN_PEERS = { data: null, at: 0, busy: false, retry: false, ok: false };
      async function fetchLanPeers(force) {
        if (LAN_PEERS.busy) { if (force) LAN_PEERS.retry = true; return; } // in-flight 强拉被短路→记账延迟补拍（非静默吞）
        if (!force && Date.now() - LAN_PEERS.at < (LAN_PEERS.ok ? 5000 : 1500)) return;
        const token = acctLanToken();
        if (!token) return; // 壳探测未命中/无 token：fetch 到不了本机 relay——段隐藏
        LAN_PEERS.busy = true;
        try {
          const r = await fetch(acctApiBase() + "/api/lan-peers?token=" + encodeURIComponent(token));
          if (!r.ok) { LAN_PEERS.at = Date.now(); LAN_PEERS.ok = false; return; }
          const d = await r.json();
          if (d && d.ok) {
            LAN_PEERS.data = d;
            LAN_PEERS.at = Date.now();
            LAN_PEERS.ok = true;
            try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch (_) {}
          }
        } catch (_) { LAN_PEERS.at = Date.now(); LAN_PEERS.ok = false; } // https 云形态等网络不可达：静默——段隐藏（非报错）
        finally {
          LAN_PEERS.busy = false;
          if (LAN_PEERS.retry) { LAN_PEERS.retry = false; void fetchLanPeers(true); } // busy 期被短路的强制拉取：释放即补拍
        }
      }
      function lanPeersRows() { // LAN 待连段桌面形态——行装配单源 srcLanRowData（datasrc-B），四态词形与锚留壳；副行单源 srcLanSubText＋tag 信任级（datasrc-D）
        return srcLanRowData().map((p) => {
          const name = esc(p.name);
          let right = "";
          const sub = srcLanSubText(p.conn); // datasrc-D：四态副行单源（pending 副行历史分岔随此统一）
          if (p.conn === "none") {
            right = '<button class="row-share" data-lan-connect="' + esc(p.dev) + '" type="button" title="向对方发起连接请求（对方确认后才建立）">发起连接</button>';
          } else if (p.conn === "pending") {
            right = '<span class="tag action">等待对方确认</span>';
          } else if (p.conn === "confirmed") {
            right = '<span class="tag done" title="对方已同意连接请求——传输层准入已开放；数据信任仍需配对码或同账号（同意≠身份信任）">已同意</span><span class="tag" title="身份信任未建立：会话数据读写与配对码/账号源同构，不因 LAN 加宽">未验证</span>';
          } else {
            right = '<span class="tag" title="对方已拒绝连接请求——对方在「连进来的设备」里解除忽略后可重新发起">对方已拒绝</span>';
          }
          return '<div class="v8-swrow lan-peer-row"><span class="v8-swico dev-ico desktop"><svg class="icon-inline" aria-hidden="true"><use href="#icon-desktop"></use></svg></span>'
            + '<div class="v8-swtxt">' + name + '<div class="v8-swd">' + sub + '</div></div>'
            + right + srcTagHtml("局域网", SRC_TRUST_TIP.lan) + '</div>';
        }).join("");
      }
      async function lanConnectSend(dev) { // datasrc-B：LAN 发起单发器（桌面/mobile 两委托同归——词形逐字同款，批E 独立 mobile 版已退役）
        try {
          const r = await fetch(acctApiBase() + "/api/lan-connect-send?token=" + encodeURIComponent(acctLanToken()), { method: "POST", body: JSON.stringify({ dev, op: "request" }) }); // 无 content-type=简单请求免预检（acctApiSet 同款）
          const d = await r.json().catch(() => null);
          if (r.ok && d && d.ok) {
            showToast(d.status === "pending" ? SRC_TOAST.lanSend.pending : d.status === "confirmed" ? SRC_TOAST.lanSend.confirmed : d.status === "rejected" ? SRC_TOAST.lanSend.rejected : SRC_TOAST.lanSend.fallback); /* datasrc-F：发件 toast 四态收编单源（pending 与副行同串——D 双审 P2-a 折入） */
          } else {
            showToast("发起失败：" + ((d && d.error) || "网络异常"));
          }
        } catch (_) { showToast("发起失败：无法到达本机 relay"); }
        LAN_PEERS.at = 0;
        void fetchLanPeers(true);
      }
      async function acctApiSet(token, user) {
        try {
          const r = await fetch(acctApiBase() + "/api/account-set?token=" + encodeURIComponent(acctLanToken()), { method: "POST", body: JSON.stringify({ token: token || "", user: user || "" }) }); // 无 content-type=简单请求免预检（pair-code 同款——tauri.localhost 跨源预检无 OPTIONS 处理必拦）
          return r.ok;
        } catch { return false; }
      }
      // 件三补·凭据再水化：SNAPSHOT.acct_bound=relay 已绑账号但本页无 ccr_acct（清存储/
      // 新浏览器/SSH 装机只写 relay 文件）→ LAN token 拉 {token,user} 重建——绑定是事实源，
      // localStorage 只是缓存。每页一次（flag），https 云形态 fetch 回环必败=静默一次无害
      let acctRehydrated = false;
      function acctMaybeRehydrate(snap) {
        if (acctRehydrated || acctCred() || !snap || !snap.acct_bound) return;
        acctRehydrated = true;
        void (async () => {
          try {
            const r = await fetch(acctApiBase() + "/api/account-set?token=" + encodeURIComponent(acctLanToken()));
            if (!r.ok) return;
            const d = await r.json();
            if (d && d.token && /^[a-f0-9]{64}$/.test(d.token)) {
              acctSet(d.token, d.user || "已登录");
              try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
            }
          } catch { /* https 云形态/relay 未起：静默，账号卡照常可手登 */ }
        })();
      }
      function acctRelayRows() { // CONNV4 批A：旧渲染退役——acct 行并入 sourceListRows 五段序（本函数保留为空壳防外泄调用——grep 全仓唯二消费已迁）
        return "";
      }
      // ---------- CONNV4 批A：源列表 UI 重组（零池化纯渲染层——PRD v2 批A 规格+评审汇总§三） ----------
      // 五段序写死：本机（恒置顶）→ 在线同账号（名字序）→ 离线同账号（灰显+上次在线）→
      // LAN 待连（批D 邻居发现前恒空段——排序位预留）→ 配对码源（sdelServerRows 条目）。
      // 去重：acct 类内 by-dev 唯一（bridge.acctRelaysCache 合并已收敛——fresh+prev union）；
      // 配对码类 by-id 唯一（sdel 读写同库）。跨类同机去重（同机既是同账号又配过码）现数据
      // 模型无绑定键（dev≠entry.id/wsUrl）——弱匹配错吞风险大于收益，批B/C 桥侧绑定关系落位
      // 后收口（裁量记录入回执）。
      // 来源标签三态 ≤3 字（账号/局域网/配对）——<span class="tag"> 无修饰类=中性灰档，
      // 不占强调色（色预算立约合规；「局域网」段批D 前不渲染行）。
      // 三态行：视角所在（「当前」tag）/已连（后台——按 online 出「连接」钮，切换链
      // activateAcctRelay 原样不动）/离线（行灰显+「上次在线 N 前」——ts 由 bridge 合并
      // 处刷新衔接）。本机行：名称=本机源显示名，点击=setSourceView("local")——胶囊切到
      // 任何远程源后首行仍是本机（治「行消失」表象的 UI 双保险）。
      function connLastSeenText(ts) {
        const t0 = Number(ts || 0);
        if (!(t0 > 0)) return "之前在线"; // CONNV4A 护栏：旧 cache 条目无 ts（升级窗口期）——不显两万天（纪元起算病），降级泛词
        const m = Math.max(1, Math.round((Date.now() - t0) / 60_000));
        if (m < 60) return m + " 分钟前在线";
        if (m < 1440) return Math.round(m / 60) + " 小时前在线";
        return Math.round(m / 1440) + " 天前在线";
      }
      function srcTagHtml(kind, tip) { // 来源小标签（中性灰）——datasrc-D：可选第二参=通道信任级短语（title 追加，不占视觉宽）
        return '<span class="tag" title="来源：' + kind + (tip ? " · " + tip : "") + '">' + kind + "</span>";
      }
      // ---------- datasrc-D（t-89066066）：三通道信任级短语单源（词形面补全 B 的三口归一） ----------
      // 信任级一句话不发明新语义：账号「免配对码」（A 批既有句族）/配对码「输码=亲授」（survey
      // P0-3「8 位码信任」）/LAN「同意≠身份信任」（:4719 双标签先例口径推广）。一处定义三口
      // 消费（tag title/副行），防批E 式词形分岔再发。
      const SRC_TRUST_TIP = {
        acct: "同账号即身份信任，免配对码",
        pair: "配对码亲手输入，输码即授权",
        lan: "同意≠身份信任，数据信任需配对码或同账号",
      };
      // ---------- datasrc-F（t-bb00bff8）：源切换/发件 toast 称谓族单源（survey P2-8 收官＋D 双审 P2-a 折入） ----------
      // 句式拍板（PM 口径）：切换族=「动作结果显式」——切换源/聚合行点击都以「已切换数据源 · X」
      // 开口（聚合括注「（全部源）」；trigger 行名「聚合」:782/:866 词形不动——三套称谓收敛一套）；
      // 同源点击=信息性保留（「当前源 · X（…）」结构对齐）。D 先例同构（SRC_TRUST_TIP 三口单源）
      // 防词形分岔再发：发件 pending 与 srcLanSubText 同串一处定义两处消费（P2-a）。行为零变更
      // ——切换逻辑/行集/行序/显隐/交互全冻结（对照表与不动项登记见回执 w-datasrc-f-uxcopy.md）。
      const SRC_TOAST = {
        aggregate: "已切换数据源 · 聚合（全部源）", // 聚合行点击（原「多源聚合」名词短语 toast 退役——W-PILL4 ② 简化遗留）
        switchTo: (name) => "已切换数据源 · " + name,
        sameSource: (name) => "当前源 · " + name + "（添加新源走下方 ＋ 入口）",
        lanSend: { pending: "已发起 · 等待对方确认", confirmed: "对方已同意 · 数据信任待建立", rejected: "对方此前已拒绝——对方解除忽略后可重新发起", fallback: "已发起" },
      };
      function srcAcctTrustSub() { // 账号通道 online 副行单源（桌面/mobile 同词形——信任级进副行）
        return "同账号 · 免配对码";
      }
      function srcLanSubText(conn) { // LAN 四态副行单源（桌面/mobile 同词形——D 批统一 pending 历史分岔：桌面旧词教用户点已不存在的按钮=过期文案，统一到 mobile 词形=与发件 toast 同源）
        if (conn === "pending") return SRC_TOAST.lanSend.pending; /* datasrc-F：与发件 toast 同串单源（D 双审 P2-a 折入——两处硬编码收敛一处） */
        if (conn === "confirmed") return "对方已同意 · 数据信任待建立（配对码 / 同账号）";
        if (conn === "rejected") return "对方已拒绝 · 对方解除忽略后可重新发起";
        return "同局域网设备 · 点「发起连接」，对方确认后建立";
      }
      // ---------- datasrc-B（t-7595391d）：源行共享装配层（三口归一·批E 双缓存债兑现） ----------
      // 三口=胶囊下拉 connv4fMenuSources / 桌面源列表卡 sourceListRows / mobile lane
      // mobileSourceLaneRows（rev-c ⑥ 结构件）。本层收编三口的行数据构造+排序+显隐判据与
      // LAN 缓存单源；DOM 形态与词形（sub/tag/按钮锚）归各口外壳——零用户可见行为变更
      // （行集/行序/词形/显隐四冻结，冻结比对表见回执 w-datasrc-b-unify.md）。
      function srcAcctRowData() { // acct 段行数据（三口同源）：[{relay,dev,name,offline,ts}] 在线名字序→离线灰显殿后
        if (!acctCred()) return [];
        const relays = acctAcctRelays().filter((r) => r && typeof r.dev === "string");
        const on = relays.filter((r) => r.online !== false).sort((a, b) => String(a.name || a.dev).localeCompare(String(b.name || b.dev), "zh-Hans"));
        const off = relays.filter((r) => r.online === false);
        return on.concat(off).map((r) => ({ relay: r, dev: String(r.dev), name: String(r.name || r.dev), offline: r.online === false, ts: r.ts }));
      }
      function srcServerFacts(entry) { // 配对码源逐条事实（下拉/列表两口同源）：idMatch=cfg.id 平配；isFg=本位前台（池化指针分岔保留在事实层防口径合并）
        const idMatch = !!(cloudCtx.cfg && cloudCtx.cfg.id === entry.id);
        return { id: String(entry.id), paired: !!(entry.cloud && entry.cloud.paired), idMatch, isFg: cloudCtx === homeCtx && idMatch };
      }
      function srcLanRowData() { // LAN 待连段行数据（桌面/mobile 同源；缓存=LAN_PEERS 单源——批E 双缓存债兑现）
        const d = LAN_PEERS.data;
        if (!d || d.mdns !== true || !Array.isArray(d.peers) || !d.peers.length) return [];
        const relays = acctAcctRelays(); // 同账号设备不双列（rk 免码链已就绪，LAN 同意流对它冗余——批D/E 同款过滤）
        return d.peers.filter((p) => p && typeof p.dev === "string" && !relays.some((r) => r && r.dev === p.dev))
          .map((p) => ({ dev: String(p.dev), name: String(p.name || p.dev), conn: p.conn === "pending" || p.conn === "confirmed" || p.conn === "rejected" ? p.conn : "none" }));
      }
      function srcLocalFacts() { // 本机行事实（桌面/mobile 同源）：显示名（转义后）+当前视角位；块级局部取桥（settings 域无全局 bridge 标识——裸引用 ReferenceError 实锤修）
        const b4 = window.__ccDeck005B4;
        const raw = String((b4 && b4.relayName) || "本机");
        return { name: esc(window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(raw) : raw), cur: viewSource() !== "cloud" };
      }
      function localSourceRowHtml() { // 段1 本机（恒置顶）——事实单源 srcLocalFacts，本函数只留桌面 DOM 形态
        const f = srcLocalFacts();
        return '<div class="v8-swrow src-local-row' + (f.cur ? "" : " src-backdrop") + '" data-src-goto-local role="button" tabindex="0" title="本机 · 点击切回本机视角"><span class="v8-swico dev-ico desktop"><svg class="icon-inline" aria-hidden="true"><use href="#icon-desktop"></use></svg></span>'
          + '<div class="v8-swtxt">' + f.name + '<div class="v8-swd">本机 · 会话与派单主源</div></div>'
          + (f.cur ? '<span class="tag done">当前</span>' : srcTagHtml("本机")) + '</div>';
      }
      function acctSourceRowsHtml() { // 段2+3 同账号（在线名字序 → 离线灰显+上次在线）——行装配单源 srcAcctRowData，本函数只留桌面词形与 DOM；online 副行单源 srcAcctTrustSub（datasrc-D：信任级进副行+消除旧 sub online 值死代码——offline/online 统一消费 sub）
        const row = (r) => {
          const sub = r.offline ? connLastSeenText(r.ts) : srcAcctTrustSub();
          return '<div class="v8-swrow acct-relay-row' + (r.offline ? " src-offline" : "") + '"><span class="v8-swico dev-ico ' + (r.offline ? "browser" : "desktop") + '"><svg class="icon-inline" aria-hidden="true"><use href="#icon-desktop"></use></svg></span>'
            + '<div class="v8-swtxt">' + esc(r.name) + '<div class="v8-swd">' + (r.offline ? sub + ' · <span class="conn-dev-id">' + esc(r.dev) + "</span>" : sub) + "</div></div>"
            + (r.offline ? '<span class="tag" title="' + esc(sub) + '">离线</span>' : '<button class="row-share" data-acct-relay-connect="' + esc(r.dev) + '" type="button" title="切换到这台电脑的视角">连接</button>')
            + srcTagHtml("账号", SRC_TRUST_TIP.acct) + "</div>";
        };
        return srcAcctRowData().map(row).join("");
      }
      function sourceListRows() { // 源列表卡唯一渲染口（两形态同源：cloudMode 与 LAN 桌面）
        const localHtml = localSourceRowHtml();
        const acctHtml = acctSourceRowsHtml();
        const lanHtml = lanPeersRows(); // CONNV4 批D：段4 LAN 待连（离线同账号之后、配对码源之前——1117 用户排序口径）
        const serversHtml = sdelServerRows(false); // 段5 配对码源（isCur 视角标记沿用 cloudTagOf）
        if (!acctHtml && !lanHtml && !serversHtml) { // 空态（登录态分叉——W-ACCOUNT 口径保持）
          return localHtml + (acctCred()
            ? '<div class="v8-swrow src-empty-row"><span class="v8-swico dev-ico browser"><svg class="icon-inline" aria-hidden="true"><use href="#icon-cloud"></use></svg></span><div class="v8-swtxt">还没有其他源上线<div class="v8-swd">同账号的电脑会自动出现在这里</div></div></div>'
            : '<div class="v8-swrow src-empty-row"><span class="v8-swico dev-ico browser"><svg class="icon-inline" aria-hidden="true"><use href="#icon-cloud"></use></svg></span><div class="v8-swtxt">还没有添加源<div class="v8-swd">输入对方电脑的 8 位配对码，把它加进来</div></div><button class="row-share" data-settings-add type="button" title="输入对方电脑的 8 位配对码，把它加进来">用配对码添加</button></div>'); /* DEV-30 P2-5：空态行归一 v8-swrow——旧 .settings-row 与源列表各行 padding/右钮锚位不一=横向错位（台账 P2-5 右半） */
        }
        return localHtml + acctHtml + lanHtml + serversHtml;
      }
      function accountSettingsRows() {
        const c = acctCred();
        if (!c) {
          return '<div class="settings-row"><span class="avatar"><svg class="icon-inline" aria-hidden="true"><use href="#icon-user"></use></svg></span><div><strong>登录 CC Deck</strong><p>同一账号的电脑自动发现 · 点击连接，不用配对码</p></div>'
            + '<button class="row-share" data-acct-login type="button">登录</button>'
            + '<button class="row-share" data-acct-register type="button" title="创建新账号">没有账号？注册</button></div>';
        }
        const relays = acctAcctRelays().filter((r) => r.online !== false); // 一致性路 P2-4 防御过滤
        return '<div class="settings-row"><span class="avatar"><svg class="icon-inline" aria-hidden="true"><use href="#icon-user"></use></svg></span><div><strong>' + esc(c.user || "已登录") + '</strong><p>' + (relays.length ? '已登录 · 另有 ' + relays.length + ' 台同账号设备在线' : '已登录 · 对方电脑上线后会自动出现在「源列表」') + '</p></div>'
          + '<button class="row-share" data-acct-logout type="button">退出登录</button></div>';
      }
      function openAcctAuthUI(register) {
        closeTransientOverlays();
        if (document.querySelector("[data-acct-pop]")) return;
        const back = document.createElement("div"); back.className = "pair-pop-backdrop"; back.dataset.acctBack = "";
        const pop = document.createElement("div"); pop.className = "create-pop add-server-pop"; pop.dataset.acctPop = "";
        pop.setAttribute("role", "dialog"); pop.setAttribute("aria-modal", "true"); pop.setAttribute("aria-label", register ? "创建账号" : "登录");
        pop.innerHTML = '<div class="create-head"><h3>' + (register ? "创建账号" : "登录") + '</h3><button type="button" class="create-x" data-acct-close aria-label="关闭" title="关闭">✕</button></div>'
          + '<p class="create-sub">' + (register ? "注册一次，所有设备用同一账号，自动发现 · 点击连接" : "同一账号的电脑自动发现 · 点击连接") + '</p>'
          + '<div class="create-label">用户名</div>'
          + '<div class="pair-link-row"><input class="create-field" data-acct-user type="text" maxlength="24" placeholder="3-24 位，字母 / 数字 / . _ -" aria-label="用户名" autocomplete="username"></div>'
          + '<div class="create-label">密码</div>'
          + '<div class="pair-link-row field-eye-row"><input class="create-field" data-acct-pass type="password" maxlength="64" placeholder="至少 8 位" aria-label="密码" autocomplete="new-password"><button class="field-eye" type="button" title="显示 / 隐藏密码" aria-label="显示或隐藏密码"><svg class="icon-inline" aria-hidden="true"><use href="#icon-eye"></use></svg></button></div>'
          + (register ? '<div class="create-label">确认密码</div>' + '<div class="pair-link-row field-eye-row"><input class="create-field" data-acct-pass2 type="password" maxlength="64" placeholder="再输一次密码" aria-label="确认密码" autocomplete="new-password"><button class="field-eye" type="button" title="显示 / 隐藏密码" aria-label="显示或隐藏密码"><svg class="icon-inline" aria-hidden="true"><use href="#icon-eye"></use></svg></button></div>' : '') // 视觉审查修（uxcopy P1-2）：注册无确认密码=敲错一位 409 占坑死账号（无找回路径），双字段前置拦截
          + '<div class="pair-foot"><span class="create-err-note" data-acct-err></span><span style="display:flex;gap:8px"><button class="secondary-btn" type="button" data-acct-close>取消</button><button class="primary-btn" type="button" data-acct-submit>' + (register ? "创建账号" : "登录") + '</button></span></div>'; // 审美 P1-1：按钮簇包裹（家族先例）+err 红警示
        const close = () => { pop.remove(); back.remove(); };
        back.addEventListener("click", close);
        pop.addEventListener("keydown", (kev) => { if (kev.key === "Escape") { kev.stopPropagation(); close(); } }); // 视觉审查 P2：Esc 关闭（家族先例）
        pop.addEventListener("click", async (ev) => {
          const eye = ev.target.closest(".field-eye"); // W-UIB1（用户点名）：白盒按钮退役——输入框内嵌幽灵图标钮（base.css .field-eye 绝对定位于 input 右内侧）
          if (eye) { const f = eye.parentElement && eye.parentElement.querySelector("input[data-acct-pass], input[data-acct-pass2]"); if (f) { f.type = f.type === "password" ? "text" : "password"; eye.classList.toggle("revealed", f.type === "text"); } return; }
          if (ev.target.closest("[data-acct-close]")) { close(); return; }
          if (!ev.target.closest("[data-acct-submit]")) return;
          const user = (pop.querySelector("[data-acct-user]") || {}).value || "";
          const pass = (pop.querySelector("[data-acct-pass]") || {}).value || "";
          const pass2El = pop.querySelector("[data-acct-pass2]");
          const err = pop.querySelector("[data-acct-err]");
          const markErr = (sel, msg) => { pop.querySelectorAll(".create-field").forEach((f) => f.classList.remove("create-err")); if (sel) { const f = pop.querySelector(sel); if (f) f.classList.add("create-err"); } if (err) err.textContent = msg; }; // 视觉审查 P2：错误=红框红字（create-err 家族体系）
          if (!/^[\w.\-]{3,24}$/.test(user)) { markErr("[data-acct-user]", "用户名需 3-24 位，可用字母、数字和 . _ -"); return; }
          if (pass.length < 8) { markErr("[data-acct-pass]", "密码至少 8 位"); return; }
          if (pass2El && pass2El.value !== pass) { markErr("[data-acct-pass2]", "两次输入的密码不一致"); return; }
          try {
            const post = (path) => fetch("https://cc.humumu.online/auth/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, pass }) });
            if (register) { // 注册成功即自动登录（少一步手动；限流同 IP 池——5/min 够用）
              const rr = await post("register");
              if (rr.status === 409) { markErr("[data-acct-user]", "该用户名已被注册（若忘了密码，请换个用户名重新注册）"); return; }
              if (rr.status === 429) { markErr(null, "尝试次数过多，请稍后再试"); return; }
              if (!rr.ok) { markErr(null, "网络异常，请重试"); return; }
            }
            const r = await post("login");
            if (r.status === 429) { markErr(null, "尝试次数过多，请稍后再试"); return; }
            if (!r.ok) { markErr(r.status === 401 ? "[data-acct-pass]" : null, r.status === 401 ? "用户名或密码不对" : "网络异常，请重试"); return; }
            const d = await r.json();
            acctSet(d.account_token, user);
            const bound = await acctApiSet(d.account_token, user);
            if (!bound) showToast("已登录，但绑定本机 relay 失败——请重试登录或检查本机 CC Deck 是否在运行");
            close(); showToast("已登录 · 同账号设备将自动出现在「源列表」");
            try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
          } catch { markErr(null, "网络异常，请重试"); }
        });
        document.body.appendChild(back); document.body.appendChild(pop);
        setTimeout(() => { const el = pop.querySelector("[data-acct-user]"); if (el) { try { el.focus(); } catch {} } }, 60);
      }
      // 四口点击委托（行内按钮随行组重渲——挂 document 级不走重挂）
      document.addEventListener("click", async (ev) => {
        const t = ev.target;
        if (!t || !t.closest) return;
        if (t.closest("[data-acct-login]")) { openAcctAuthUI(false); return; }
        if (t.closest("[data-acct-register]")) { openAcctAuthUI(true); return; }
        if (t.closest("[data-acct-logout]")) {
          acctSet(null);
          acctRehydrated = true; // 审查修（ux P2-6）：登出即烧再水化——解绑在途窗口内 GET 回旧 token 复活登录态的竞态封死
          // W-CONNV4B 批B：登出清洗链——池内保连全断+ctx 全销毁（定时器/ws/快照缓存全清）+fg 回本位
          // +视角回本机（若在云视角）。probe-account ⑤ 族扩展到池（probe-connv4b ⑥ 断言面）。
          for (const c of Array.from(ctxPool.values())) destroyCtx(c);
          warmId = null;
          if (cloudCtx !== homeCtx) { cloudCtx = homeCtx; if (viewSource() === "cloud") setSourceView("local"); else if (typeof replaySnapshots === "function") replaySnapshots(); }
          const ok = await acctApiSet("");
          showToast(ok ? "已退出登录" : "已退出登录（本机解绑未生效——请再点一次退出登录）");
          try { window.__ccDeck005RefreshSettingsLive && window.__ccDeck005RefreshSettingsLive(); } catch {}
          return;
        }
        if (t.closest("[data-src-goto-local]")) { setSourceView("local"); return; } // CONNV4 批A：源列表本机行点击=切回本机视角（胶囊切到任何远程源后此行仍在——首行恒本机）
        const con = t.closest("[data-acct-relay-connect]");
        if (con) { activateAcctRelay(con.getAttribute("data-acct-relay-connect") || ""); }
        const lanBtn = t.closest("[data-lan-connect]"); // CONNV4 批D：LAN 待连行发起连接（密封请求帧由本机 relay 构造出站）
        if (lanBtn) { void lanConnectSend(lanBtn.getAttribute("data-lan-connect") || ""); }
      });
      function relayNameRowHtml(mobile) {
        const srcCloud = cloudMode || viewSource() === "cloud";
        const srcCtx = srcCloud ? cloudCtx : ctx;
        const cur = String(srcCtx.relayName || "");
        const shown = cur && !/^(tauri\.localhost|localhost|127\.0\.0\.1)(:|$)/.test(cur) ? cur : "（未连接）";
        const label = srcCloud ? "云源名称" : "源名称";
        const body = '<div class="rname-block">'
          + '<div class="rname-head"><strong class="rname-label">' + label + '</strong><span class="rname-cur" title="当前源名">' + escapeHtml(shown) + '</span></div>'
          + '<div class="rname-row"><input class="composer-input rname-input" data-relay-name-input type="text" maxlength="12" placeholder="新名称" aria-label="源名称">'
          + '<span class="rname-count" data-relay-name-count aria-live="polite">0/12</span>'
          + '<button class="primary-btn rname-save" data-relay-name-save type="button">保存</button></div>'
          + '<p class="rname-hint">留空保存则恢复主机名默认 · 回车也可提交</p></div>';
        if (mobile) return '<div class="mobile-task">' + body + '</div>';
        return '<div class="settings-row rname-rowcard"><div style="flex:1;min-width:0">' + body + '</div></div>';
      }
      // #280-A 计数器：输入即时刷新（文档级 input 委托一次挂）
      document.addEventListener("input", (ev) => {
        const t = ev.target;
        if (!t || !t.matches || !t.matches("[data-relay-name-input]")) return;
        const card = t.closest(".rname-block");
        const c = card && card.querySelector("[data-relay-name-count]");
        if (c) c.textContent = String(t.value || "").length + "/12";
      });
      function cloudSelfRows(withName = true) { // CONNV3：云身份域行组（https 云形态 connLive 槽专用——本设备/输码/诊断/源名编辑；服务器行归「源列表」卡 remoteLive，防双份混排）
        let html = "";
        if (withName) html += relayNameRowHtml(false);
        const peer = cloudPeerOf(cloudCtx.cfg);
        html += '<div class="settings-row"><span class="avatar"><svg class="icon-inline" aria-hidden="true"><use href="#icon-desktop"></use></svg></span><div><strong>本设备</strong><div class="v8-swd conn-dev-id">' + (ckp ? "设备 " + escapeHtml(String(devId(ckp.publicKey, "wb")).slice(-6)) : "—") + '</div>' + (peer ? "" : '<p>' + (cloudCtx.pendingPair ? "配对进行中" : "尚未配对到对方电脑") + '</p>') + '</div><span class="tag ' + (peer ? "done" : "action") + '">' + (peer ? "已配对" : "待配对") + '</span></div>';
        html += cloudDiagRowHtml(cloudDiag(), false); // #268 锚：调用字面不动
        if (!peer) {
          html += '<div class="settings-row"><span class="avatar"><svg class="icon-inline" aria-hidden="true"><use href="#icon-link"></use></svg></span><div style="flex:1;min-width:0"><strong>输入对方的配对码</strong>'
            + '' /* W-DENSD 批三⑤：输码行内指路句删（placeholder 自释） */
            + '<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap;align-items:center">'
            + '<input class="composer-input" data-cloud-pair-input type="text" inputmode="numeric" placeholder="对方的 8 位配对码" aria-label="对方的 8 位配对码" style="border:1px solid var(--line);border-radius:6px;padding:6px 8px;width:9em">'
            + '<button class="primary-btn" data-cloud-pair-submit type="button">配对</button></div></div></div>';
        }
        return html;
      }
      // CONNV4 批A：cloudSettingsRows 退役（两调用点已迁 sourceListRows 五段序单口；
      // 云身份域=cloudSelfRows 独立在册——本函数 45 行含 withName/cloudUIOn 尾块随迁删，
      // 输码表单/本设备/诊断的卡内残余源彻底清零——「＋添加」弹窗唯一路径负向锚前提）。

      // ---------- CONNV4 批E（connv4e）：mobile 源列表 lane 五段序同步 ----------
      // 桌面 sourceListRows 同构（1117 全栈一致性心智）：本机（恒置顶）→ 同账号（在线名字
      // 序/离线灰显）→ LAN 待连（批D 同构条件渲染）→ 配对码源（sdelServerRows(true)）+「＋添加」。
      // datasrc-B（t-7595391d）：批E 遗留「双缓存并存」债兑现——MOBILE_LAN/fetchMobileLanPeers/
      // lanConnectSendMobile 三件退役，mobile 侧改吃批D 桌面单源（LAN_PEERS 缓存/fetchLanPeers
      // 拉取/lanConnectSend 发起：同端点同节流同词形，失效/刷新路径单源）。钮锚仍双轨
      // （data-lan-connect-m=mobile 形态）——DOM 锚属四冻结不并，两委托同归单发器。
      function lanPeersMobileRows() { // LAN 待连段 mobile 形态——行装配单源 srcLanRowData（datasrc-B），四态词形与 mobile 锚留壳；副行单源 srcLanSubText（datasrc-D：pending 副行与桌面统一——批E「有意分岔」注释随裁量收敛）
        return srcLanRowData().map((p) => {
          const name = esc(p.name);
          let right = "";
          const sub = srcLanSubText(p.conn); // datasrc-D：四态副行单源（与桌面同词形）
          if (p.conn === "none") right = '<button class="primary-btn" data-lan-connect-m="' + esc(p.dev) + '" type="button" style="font-size:var(--fs-A)">发起连接</button>';
          else if (p.conn === "pending") { right = '<span class="tag action">等待对方确认</span>'; }
          else if (p.conn === "confirmed") { right = '<span class="tag done" title="对方已同意连接请求——传输层准入已开放；数据信任仍需配对码或同账号（同意≠身份信任）">已同意</span><span class="tag" title="身份信任未建立：会话数据读写与配对码/账号源同构，不因 LAN 加宽">未验证</span>'; }
          else { right = '<span class="tag" title="对方已拒绝连接请求——对方在「连进来的设备」里解除忽略后可重新发起">对方已拒绝</span>'; }
          return '<div class="mobile-task"><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><strong style="font-size:var(--fs-B)">' + name + '</strong>' + srcTagHtml("局域网", SRC_TRUST_TIP.lan) + right + '</div><p style="margin:4px 0 0;color:var(--dim)">' + sub + '</p></div>';
        }).join("");
      }
      if (!window.__ccDeck005LanMobileWired) { // mobile 发起连接委托（一次挂载，渲染多拍不叠监听）——datasrc-B：同归桌面单发器 lanConnectSend（toast 词形逐字同款）；mobile lane 补拍由 laneSig 1.6s 链承接不变
        window.__ccDeck005LanMobileWired = true;
        document.addEventListener("click", (ev) => {
          const b = ev.target.closest("[data-lan-connect-m]");
          if (b) void lanConnectSend(b.getAttribute("data-lan-connect-m") || "");
        });
      }
      function localSourceRowMobileHtml() { // 段1 本机（恒置顶）——mobile-task 形态（sdelServerRows(true) 同族）；事实单源 srcLocalFacts（datasrc-B），data-src-goto-local 与桌面共用锚（文档级委托切回本机视角）
        const f = srcLocalFacts();
        return '<div class="mobile-task" data-src-goto-local role="button" tabindex="0" title="本机 · 点击切回本机视角"><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><strong style="font-size:var(--fs-B)">' + f.name + '</strong>' + (f.cur ? '<span class="tag done">当前</span>' : '<span class="tag">本机</span>') + '</div><p style="margin:4px 0 0;color:var(--dim)">本机 · 会话与派单主源 · 点击切回本机视角</p></div>';
      }
      function acctSourceRowsMobileHtml() { // 段2+3 同账号（在线名字序 → 离线灰显+上次在线）——行装配单源 srcAcctRowData（datasrc-B），锚/文案留 mobile 壳；online 副行单源 srcAcctTrustSub＋tag 信任级（datasrc-D——触摸设备 title 失效，行动说明保留在副行）
        const row = (r) => '<div class="mobile-task' + (r.offline ? " src-offline" : "") + '"><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><strong style="font-size:var(--fs-B)">' + esc(r.name) + '</strong>'
          + (r.offline ? '<span class="tag" title="' + esc(connLastSeenText(r.ts)) + '">离线</span>' : '<button class="primary-btn" data-acct-relay-connect="' + esc(r.dev) + '" type="button" style="font-size:var(--fs-A)">连接</button>') + srcTagHtml("账号", SRC_TRUST_TIP.acct) + '</div>'
          + '<p style="margin:4px 0 0;color:var(--dim)">' + (r.offline ? connLastSeenText(r.ts) + ' · ' + esc(r.dev) : srcAcctTrustSub() + " · 点击连接切到这台电脑的视角") + '</p></div>';
        return srcAcctRowData().map(row).join("");
      }
      function mobileSourceLaneRows() { // mobile 源列表 lane 内容唯一渲染口（cloudMobileLane 与 mobile.js 非 cloud 分支同源消费）
        void fetchLanPeers(); // LAN 段条件渲染数据源（datasrc-B：批D 桌面单源拉取——本拍吃缓存，到达后消费侧补拍重渲）
        const localHtml = localSourceRowMobileHtml();
        const acctHtml = acctSourceRowsMobileHtml();
        const lanHtml = lanPeersMobileRows();
        const serversHtml = sdelServerRows(true);
        if (!acctHtml && !lanHtml && !serversHtml) { // 空态（登录态分叉——桌面 sourceListRows 同口径）
          return localHtml + (acctCred()
            ? '<div class="mobile-task"><p style="margin:0;color:var(--dim)">还没有其他源上线 · 同账号的电脑会自动出现在这里</p></div>'
            : '<div class="mobile-task"><p style="margin:0;color:var(--dim)">还没有添加源 · 用对方配对码连接</p></div><div class="mobile-task"><button class="primary-btn" data-settings-add type="button" style="font-size:var(--fs-A)">用配对码添加</button></div>');
        }
        return localHtml + acctHtml + lanHtml + serversHtml + '<div class="mobile-task"><button class="primary-btn" data-settings-add type="button" style="font-size:var(--fs-A)">＋ 添加</button></div>';
      }
      // 移动端「连接与设备」详情的远程源 lane（W-SDEL 同步列表化；720px 视口下表单可输入可提交——
      // 输入框显式 14px 防 iOS 聚焦缩放）。与桌面 sdelServerRows 共用 data-* 锚（文档级委托同一套）
      function cloudMobileLaneInner() {
        let html = '<div class="mobile-lane-head"><span>源列表</span></div>'; // 批E：五段序（本机+acct+LAN 待连+配对码源——头计数退役，LAN 待连非「源」防误导）
        html += mobileSourceLaneRows();
        html += relayNameRowHtml(true); // #272 移动端同编辑行
        if (cloudUIOn()) {
          const peer = cloudPeerOf(cloudCtx.cfg);
          if (!peer) {
            html += '<div class="mobile-task"><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">'
              + '<input class="composer-input" data-cloud-pair-input type="text" inputmode="numeric" placeholder="8 位配对码" aria-label="8 位配对码" style="border:1px solid var(--line);border-radius:6px;padding:6px 8px;width:8em;font-size:var(--fs-A)">'
              + '<button class="primary-btn" data-cloud-pair-submit type="button">配对</button></div>'
              + '<p style="margin:6px 0 0;color:var(--dim)">在对方电脑的「这台电脑」卡点「出示配对码」领取</p></div>';
          }
          html += cloudDiagRowHtml(cloudDiag(), true); // #268 移动端同面板
        }
        return html;
      }
      function cloudMobileLane() { return '<div class="mobile-lane" data-cloud-mobile-slot>' + cloudMobileLaneInner() + '</div>'; }
      // 云态刷新：输入框聚焦中跳过重渲（防打字被 innerHTML 清掉），状态文字下一拍再追
      function renderCloudUI() {
        const active = document.activeElement;
        const typing = !!(active && active.matches && active.matches("[data-cloud-pair-input], [data-relay-name-input]"));
        if (typing) return;
        document.querySelectorAll("[data-cloud-settings-slot]").forEach((slot) => { slot.innerHTML = cloudSelfRows(); }); // CONNV3：槽=云身份域（本设备/输码/诊断+源名编辑）——服务器行走「源列表」卡 remoteLive（cloudMode 分支注入），防双份
        document.querySelectorAll("[data-cloud-mobile-slot]").forEach((lane) => { lane.innerHTML = cloudMobileLaneInner(); });
        // CONNV3 §3：面板级诊断 bar（conn-diagbar）——云形态时收折为摘要一行（正常绿/异常红/半连接
        // warn 不标红——cloudHealthOf 与 tag 同源），点击展开 cloudDiagRowHtml 详情（[data-cloud-diag]
        // 根+两条 .cloud-diag-line 顺序保留=1Hz 定时器 :3483 零改续喂）；LAN 形态 bar 整体 hidden
        //（桌面诊断走 relay-diag 原位，refreshRelayDiag 链不动——brief v2 矩阵）。展开态记账防重渲打回。
        document.querySelectorAll("[data-conn-section=diag]").forEach((bar) => {
          const h = cloudHealthOf();
          const open = bar.dataset.diagOpen === "1";
          bar.hidden = !cloudUIOn();
          if (bar.hidden) return;
          const dot = h === "ok" ? "ok" : h === "err" ? "err" : "warn";
          const label = h === "ok" ? "连接正常" : h === "err" ? "连接异常" : "重连中";
          bar.innerHTML = '<div class="conn-diag-line"><span class="conn-diag-dot ' + dot + '" data-diag="' + (h === "ok" ? "ok" : h === "err" ? "err" : "warn") + '"></span>' + label
            + '<button class="row-share" data-conn-diag-toggle type="button">' + (open ? "收起" : "查看诊断") + '</button>'
            + (h !== "ok" && isCloudRetryable() ? '<button class="row-share" data-cloud-retry type="button">重试</button>' : "") + '</div>'
            + (open ? '<div class="conn-diag-detail">' + cloudDiagRowHtml(cloudDiag(), false) + '</div>' : "");
        });
      }
      function openCloudPairUI() {
        if (document.querySelector("#stage-desktop.active")) {
          setDesktopDomain("settings");
          const tab = document.querySelector('#d-settings .workspace-head .segment-bar button');
          if (tab) tab.click(); // 连接子面板置前（云行/表单所在）
        } else {
          openMobileRoot("settings");
          const content = document.querySelector("#m-settings .mobile-content");
          if (content && typeof content._renderSettingsDetail === "function") content._renderSettingsDetail("连接与设备");
        }
        setTimeout(() => { const el = document.querySelector("[data-cloud-pair-input]"); if (el) { try { el.focus(); } catch {} } }, 140);
      }
      // #272 本源名称保存：命令通道 COMMAND_RELAY_NAME_SET（随视角路由本机 LAN/云配对
      // 远端），ACK 经帧总线按 command_id 结算（Team.sendCommand 同款）；成功后
      // RELAY_NAME_UPDATED 广播负责全部 UI 跟随（chip/切换器/会话源标签），此处只结算回执。
      function submitRelayNameSet() {
        const input = document.querySelector("[data-relay-name-input]");
        if (!input) return;
        const name = String(input.value || "").trim();
        const ws = window.__ccDeck005MainWs || ctx.ws;
        if (!ws || ws.readyState !== 1) { showToast("命令通道未连接，改名稍后再试"); return; }
        const commandId = "rname-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
        const off = window.__ccDeck005Frames.subscribe((ev) => {
          if (!ev || ev.kind !== "frame" || !ev.frame) return;
          const f = ev.frame;
          if (f.type !== "COMMAND_ACK" || f.command_id !== commandId) return;
          off(); clearTimeout(timer);
          if (f.ok === true) {
            showToast("源名称已更新：" + ((f.data && f.data.relay_name) || name || "（已回落主机名）"));
            input.value = "";
            // conn-page-v2 ③：行内改名保存成功即收起（轻交互一进一出）
            if (window.__ccDeck005ConnRenameOpen) { window.__ccDeck005ConnRenameOpen = false; if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive(); }
          } else showToast("改名失败：" + (f.error || "未知错误"));
        });
        const timer = setTimeout(() => { off(); showToast("改名无回执（通道超时或未连接）"); }, 9000);
        try { ws.send(JSON.stringify({ command_id: commandId, type: "COMMAND_RELAY_NAME_SET", payload: { name }, ts: Date.now() })); }
        catch (e) { off(); clearTimeout(timer); showToast("命令发送失败（通道已断）"); }
      }
      // #272 保存钮委托（不带 cloudUIOn 门：本机形态同样可改名）；回车同提交。
      // conn-page-v2 ③：编辑开闭（data-conn-rename-open/close）——常驻 3 行改名块退役，
      // 分享旁「编辑」点开行内单行，保存成功/取消即收
      document.addEventListener("click", (event) => {
        if (event.target.closest("[data-relay-name-save]")) { submitRelayNameSet(); return; }
        const open = event.target.closest("[data-conn-rename-open]");
        if (open) {
          window.__ccDeck005ConnRenameOpen = true;
          if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
          setTimeout(() => { const el = document.querySelector("#d-settings [data-relay-name-input]"); if (el) { try { el.focus(); } catch {} } }, 120);
          return;
        }
        const close = event.target.closest("[data-conn-rename-close]");
        if (close) {
          window.__ccDeck005ConnRenameOpen = false;
          if (typeof window.__ccDeck005RefreshSettingsLive === "function") window.__ccDeck005RefreshSettingsLive();
        }
      });
      // 配对表单/重试钮事件（文档级委托：桌面 #d-settings 与移动 #m-settings 同一套 data-* 锚）
      document.addEventListener("click", (event) => {
        if (!cloudUIOn()) return;
        if (event.target.closest("[data-cloud-pair-submit]")) { submitPairCode(); return; }
        if (event.target.closest("[data-cloud-retry]")) { cloudManualRetry(); showToast("正在重连云桥"); return; }
        // CONNV3 §3：诊断 bar 展开/收折（diagOpen 记账——renderCloudUI 重渲保态）
        const diagTgl = event.target.closest("[data-conn-diag-toggle]");
        if (diagTgl) { const bar = diagTgl.closest("[data-conn-section=diag]"); if (bar) { bar.dataset.diagOpen = bar.dataset.diagOpen === "1" ? "0" : "1"; renderCloudUI(); } return; }
      });
      // W-WINPAIR：设置连接页「＋ 添加服务器」入口（client 侧连远程源，与配对新设备 server 侧并列）
      document.addEventListener("click", (event) => {
        if (!event.target.closest("[data-settings-add]")) return;
        openAddServerUI();
      });
      // W-SDEL 服务器条目三锚委托（桌面设置页与移动 lane 共用；不带 cloudUIOn 门——
      // 非云形态也要能清理死条目/连接已保存源，云链激活由 activateCloudServer 内部接管）
      document.addEventListener("click", (event) => {
        const conn = event.target.closest("[data-srv-connect]");
        if (conn) { activateCloudServer(String(conn.dataset.srvConnect || "")); return; }
        const del = event.target.closest("[data-srv-delete]");
        if (del) { deleteCloudServerUI(sharedCloudEntryOf(String(del.dataset.srvDelete || ""))); return; }
        const edit = event.target.closest("[data-srv-edit]");
        if (edit) { openEditServerUI(sharedCloudEntryOf(String(edit.dataset.srvEdit || ""))); return; }
      });
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return; // IME 守卫（005 既有军规）
        const t = event.target;
        if (t && t.closest && t.closest("[data-cloud-pair-input]")) { event.preventDefault(); submitPairCode(); }
        if (t && t.closest && t.closest("[data-relay-name-input]")) { event.preventDefault(); submitRelayNameSet(); } // #272 回车提交改名
      });
      // 域脚本只读挂钩（B4 桥 waitingText / 移动端 B7 lane 与列表副文案借道取云态；帧路由零改动）
      // W-WINPAIR-R4：云桥技术状态不再外泄到会话/项目/详情列横幅（用户实测「本机云桥已连接」
      // 无信息量占位）——只保留 unpaired 输码引导（行动引导），其余云态返回 null 落回通用
      // 等待文案；连接状态详情归设置 → 连接与设备页。listSub 同口径（在线不喊输码）
      window.__ccDeck005CloudUI = {
        active: cloudFormActive,
        stateLabel: cloudStatusLabel,
        listSub: () => (cloudUIOn() && cloudCtx.failKind === "unpaired" ? "云桥未配对 · 详情可输码配对" : ""),
        mobileLane: cloudMobileLane,
        waitingText: () => {
          if (!cloudUIOn()) return null;
          if (cloudCtx.failKind === "unpaired") return "云桥未配对 · 设置 → 连接与设备 输入配对码";
          return null; // 云桥技术状态不进列横幅（快照等待走 B4 通用「等待 relay SNAPSHOT」文案）
        },
      };
      // CONNV4 批E 挂口（mobile.js 005-mobile IIFE 消费——作用域不通走 window 惯例）：
      // mobile 源列表 lane 完整壳（非 cloud 分支与 cloud 分支同源五段序——缺席=旧构建回落
      // mobile.js 既有写死空态；台账只读口在 DevAdminWired 块同作用域另挂）
      window.__ccDeck005MobileSourceLane = () => '<div class="mobile-lane">' + cloudMobileLaneInner() + '</div>';

      // ---------- #143 Leader 合流接线：团队域通道（B3-C1~C4，B3 报告遗留项 1/2 的接线侧）----------
      // B3 团队域只吃覆盖式全量帧 + bind({command, online})；delta 投影与锚定纪律（M13-2：
      // 未锚定收到 delta=丢弃——PROJECTS 域随 SNAPSHOT 自愈、BOARD 域由 COMMAND_PROJECT_DETAIL
      // 按需重拉，绝不空集起底 merge）由本层承接。命令走 ctx.ws 的 COMMAND/COMMAND_ACK
      //（#018-W1b 三态：ok===true 才算送达；断线/超时 resolve(null) 由 B3 verdict 判可重试）。
      const Team = {
        anchored: false, boardAnchored: new Set(), projects: [], boards: new Map(),
        ackWaiters: new Map(), cmdSeq: 0,
        api() { const api = window.ccDeckTeam; return api && typeof api.onEvent === "function" && typeof api.bind === "function" ? api : null; },
        ctxName(context) { return (context && context.relayName) || location.host; },
        bind(online) {
          const api = this.api(); if (!api) return;
          try { api.bind({ command: (type, payload, timeoutMs, wsOverride) => this.sendCommand(type, payload, timeoutMs, wsOverride), online: online === true }); } catch {}
        },
        sendCommand(type, payload, timeoutMs = 8000, wsOverride = null) {
          return new Promise((resolve) => {
            // #277 ②：wsOverride=建团「创建到」显式选源锁通道（与新建会话 R-2/T10 同语义：
            // 显式选择优先级最高不随视角漂移），未传时维持 RouteWs 视角通道
            const ws = wsOverride || (window.__ccDeck005RouteWs ? window.__ccDeck005RouteWs(payload) : (window.__ccDeck005MainWs || ctx.ws)); // W-WINPAIR-R2 视角通道 + R7① 会话源路由（聚合下远程会话走云链）
            if (!ws || ws.readyState !== WebSocket.OPEN) { resolve(null); return; }
            const commandId = "team-" + Date.now().toString(36) + "-" + String(++this.cmdSeq);
            const timer = setTimeout(() => { this.ackWaiters.delete(commandId); resolve(null); }, timeoutMs);
            this.ackWaiters.set(commandId, { resolve, timer });
            try { ws.send(JSON.stringify({ command_id: commandId, type, payload, ts: Date.now() })); }
            catch { clearTimeout(timer); this.ackWaiters.delete(commandId); resolve(null); }
          });
        },
        onAck(ack) {
          if (!ack || typeof ack.command_id !== "string") return;
          // 详情 ACK 顺带锚定本层板投影：后续该 gid 的 BOARD delta 才可应用（M13-2 锚定纪律）
          if (ack.ok === true && ack.data && ack.data.board && typeof ack.data.board.gid === "string" && Array.isArray(ack.data.board.entries)) {
            this.boardAnchored.add(ack.data.board.gid); this.boards.set(ack.data.board.gid, ack.data.board);
          }
          const waiter = this.ackWaiters.get(ack.command_id);
          if (!waiter) return;
          this.ackWaiters.delete(ack.command_id); clearTimeout(waiter.timer); waiter.resolve(ack);
        },
        failFlights() { for (const waiter of this.ackWaiters.values()) { clearTimeout(waiter.timer); waiter.resolve(null); } this.ackWaiters.clear(); },
        feed(api, context, type, payload) { try { api.onEvent(context, { type, payload }); } catch {} },
        onFrame(context, message) {
          if (!message || typeof message.type !== "string") return;
          if (message.type === "SNAPSHOT") {
            let p = message.payload || {};
            // W-WINPAIR-R4 聚合 org 合并：双槽缓存各源 payload，aggregate 视角喂给团队域的
            // 是两源合并帧（projects/org_confirms/boards/sessions 按 id 并集；其余字段 last-write）
            // ——团队域 snapshot 全量清场，合并必须在这一层做完（域脚本零改动）
            const agg = viewSource() === "aggregate";
            if (context === cloudCtx) this._aggCloud = p; else this._aggLan = p;
            if (agg) {
              const a = context === cloudCtx ? this._aggLan : this._aggCloud;
              if (a && a !== p) {
                const byId = (lists) => { const m = new Map(); for (const l of lists) for (const g of (Array.isArray(l) ? l : [])) if (g && typeof g.id === "string") m.set(g.id, g); return m; };
                p = {
                  ...p,
                  relay_name: "聚合 · 全部源",
                  projects: [...byId([a.projects, p.projects]).values()],
                  org_confirms: [...byId([a.org_confirms, p.org_confirms]).values()],
                  boards: [...(Array.isArray(a.boards) ? a.boards : []), ...(Array.isArray(p.boards) ? p.boards : [])].filter((b) => b && typeof b.gid === "string"),
                  sessions: [...(Array.isArray(a.sessions) ? a.sessions : []), ...(Array.isArray(p.sessions) ? p.sessions : [])],
                };
              } else if (a === p) { p = { ...p, relay_name: "聚合 · 全部源" }; }
            }
            // #143 盲评C-3：缺 projects = relay 不支持团队域（B3-C1），不锚定——后续 PROJECTS delta 丢弃，绝不空基线起底 merge
            this.anchored = Array.isArray(p.projects); this.boardAnchored = new Set();
            this.projects = this.anchored ? p.projects.slice() : [];
            this.boards = new Map((Array.isArray(p.boards) ? p.boards : []).filter((b) => b && typeof b.gid === "string").map((b) => [b.gid, b]));
            for (const gid of this.boards.keys()) this.boardAnchored.add(gid); // #143 盲评C-2：快照板登记锚定集，后续 BOARD delta 才可投影
            const api = this.api(); if (api) { try { api.snapshot(p, { relayName: agg ? "聚合 · 全部源" : this.ctxName(context) }); } catch {} }
            return;
          }
          if (message.type !== "PROJECTS_UPDATED" && message.type !== "BOARD_UPDATED" && message.type !== "ORG_CONFIRM_UPDATED" && message.type !== "EXPERIENCE_UPDATED" && message.type !== "RULES_UPDATED" && message.type !== "RETIRED_SESSIONS_UPDATED" && message.type !== "BOARDS_DIGEST") return; // 补审P1：离席帧放行（原漏致 team-domain 离席徽章 handler 死码+板卡离席态仅快照更新） // W-EXPP2/W-RULES2：经验域+规则域帧放行（帧双载恒带 entries 全量，走下方覆盖式透传，B3 吃全量） // boardfresh B-P1：BOARDS_DIGEST 放行（续传对账帧——原六型白名单早退致 team-domain 消费分支死码，离席帧同类第三犯；新帧类型双锚锁见 test-boardfresh E 组）
          const api = this.api(); if (!api) return;
          const p = message.payload || {};
          const teamContext = { relayName: this.ctxName(context) };
          if (message.type === "PROJECTS_UPDATED" && p.delta !== undefined) {
            if (!this.anchored) return; // 未锚定丢弃：随下一帧 SNAPSHOT 自愈
            const byId = new Map(this.projects.map((group) => [group.id, group]));
            for (const group of (Array.isArray(p.delta.upserts) ? p.delta.upserts : [])) if (group && typeof group.id === "string") byId.set(group.id, group);
            for (const id of (Array.isArray(p.delta.removes) ? p.delta.removes : [])) byId.delete(String(id));
            this.projects = [...byId.values()];
            // #283（审查 A/B-P1 同报回修）：喂帧源自己的全量清单（relay emitOrgState 稳态帧
            // 恒带 groups 全量+delta 并载），不喂本层并集投影——下游 mergePartition 的分区
            // 契约=「incoming=帧源分区」，并集投影会把全并集盖成单源分区（源标污染+跨源
            // 删除留幽灵）。本层 this.projects 并集照旧维护（其余消费面不变）。旧 relay 稳态
            // 帧缺 groups 的假想形态回落并集投影（下游保真源标语义可承接）
            this.feed(api, teamContext, "PROJECTS_UPDATED", { groups: Array.isArray(p.groups) ? p.groups : this.projects });
            return;
          }
          if (message.type === "BOARD_UPDATED" && p.delta !== undefined) {
            if (typeof p.gid !== "string" || !this.boardAnchored.has(p.gid) || !this.boards.has(p.gid)) return; // 未锚定丢弃：详情按需重拉
            const board = this.boards.get(p.gid);
            const entries = new Map((Array.isArray(board.entries) ? board.entries : []).map((entry) => [entry.id, entry]));
            const lessons = new Map((Array.isArray(board.lessons) ? board.lessons : []).map((lesson) => [lesson.id, lesson]));
            const entryDelta = p.delta.entries || {}, lessonDelta = p.delta.lessons || {};
            for (const entry of (Array.isArray(entryDelta.upserts) ? entryDelta.upserts : [])) if (entry && typeof entry.id === "string") entries.set(entry.id, entry);
            for (const id of (Array.isArray(entryDelta.removes) ? entryDelta.removes : [])) entries.delete(String(id));
            for (const lesson of (Array.isArray(lessonDelta.upserts) ? lessonDelta.upserts : [])) if (lesson && typeof lesson.id === "string") lessons.set(lesson.id, lesson);
            for (const id of (Array.isArray(lessonDelta.removes) ? lessonDelta.removes : [])) lessons.delete(String(id));
            const projected = Object.assign({}, board, p.delta.meta || {}, { entries: [...entries.values()], lessons: [...lessons.values()] });
            this.boards.set(p.gid, projected);
            this.feed(api, teamContext, "BOARD_UPDATED", { gid: p.gid, board: projected });
            return;
          }
          if (message.type === "BOARD_UPDATED" && p.delta === undefined && typeof p.gid === "string" && p.board && Array.isArray(p.board.entries)) {
            this.boardAnchored.add(p.gid); this.boards.set(p.gid, p.board); // 覆盖式=锚定帧
          }
          // ORG_CONFIRM_UPDATED 只有全量形态（types.ts OrgConfirmUpdatedPayload{pending}，无 delta 字段），透传原文即正确；
          // B3 侧对缺 pending 的帧返回 false 属防线而非缺陷（#143 盲评C-4 记档）
          // W-WINPAIR-R4：聚合视角下与另一源槽的 org_confirms 并集喂（全量形态会清另一源确认卡）
          if (message.type === "ORG_CONFIRM_UPDATED" && viewSource() === "aggregate") {
            const other = context === cloudCtx ? this._aggLan : this._aggCloud;
            if (other && Array.isArray(p.pending)) {
              const seen = new Set(p.pending.map((c) => c && c.id));
              const merged = p.pending.concat((Array.isArray(other.org_confirms) ? other.org_confirms : []).filter((c) => c && c.id !== undefined && !seen.has(c.id)));
              this.feed(api, teamContext, message.type, { pending: merged });
              return;
            }
          }
          this.feed(api, teamContext, message.type, p); // 覆盖式帧透传（B3 吃全量）
        },
      };

      function onEvent(context, message) {
        context._lastFrameAt = Date.now(); // halfconn（#38 族四现）：地基帧统一入口刷最近帧时刻（LAN onmessage / 云 onCloudText / IngestSnapshot 注入三路全覆盖——徽标诚实判定与云 #259 看门狗共用锚）
        scheduleConnBadgeRefresh(); // halfconn R1（P1-①·双审定罪死码）：帧驱动徽标重渲接线——增量帧窗（SESSION_LOG 等，恰是「显示未连接但消息还在到」用户实锤形态）不触发 SNAPSHOT/连接事件旁路，胶囊翻转只能靠这里；函数自带 2s 节流+rAF 零风暴
        // #143 Leader 接线：团队域帧（SNAPSHOT 团队字段/三事件）；W-WINPAIR-R2：并行多源下团队域跟
        // 视角源走（cloud 视角吃云帧的团队字段，local/aggregate 吃本机——两源 SNAPSHOT 不互相覆盖团队域）。
        // W-WINPAIR-R3 补：视角错位的 SNAPSHOT 不丢——每源自存完整 payload，setSourceView 切换时
        // 对目标源补喂 Team.onFrame 重建团队域（SNAPSHOT 一次性，错过视角窗口≠永久丢数据）
        // W-PILL4 ④（1016 用户实锤 P1）：切走视角期间本源的 SESSION_LOG 增量被 B2 门控丢弃，
        // 切回后 replay 只补 sessions 不补 logs → 会话最后几条消息丢失。地基层（LAN/云两路共用
        // 本 onEvent）环形缓存每会话日志增量，replaySnapshots 融合下发——切回即全量新。
        if (message.type === "SESSION_LOG" && message.session_id) {
          const buf = context.logBuffer || (context.logBuffer = new Map());
          const arr = buf.get(message.session_id) || [];
          const items = Array.isArray(message.payload) ? message.payload : [];
          for (const l of items) if (l && typeof l === "object") arr.push(l);
          if (arr.length > 300) arr.splice(0, arr.length - 300);
          buf.set(message.session_id, arr);
        }
        // #236 B（聚合团队域空·根修）：旧门控 aggregate 落 ctx=只喂本机——本机无团队
        // 数据时整域假空（「暂无项目组/暂无编制数据」，1023 用户截图实锤），另一源团队
        // 永不可见。聚合下不走单源喂（下方 SNAPSHOT 缓存更新后合成两源并集重喂）；单源
        // 视角门控原样
        // #241 B 件(teamvis 遗留 1 补齐):聚合下团队增量帧(ORG_CONFIRM/BOARD_UPDATED/
        // EXPERIENCE/RULES/PROJECTS)也路由喂——增量即时上屏(原「等下次任一源 SNAPSHOT
        // 到达才收敛」)。Team 内部 per-type 处理(ORG_CONFIRM W-WINPAIR-R4 两源并集/
        // BOARD 锚定投影/经验规则覆盖透传)与 #236 B 合成 SNAPSHOT 兜底共存:增量按帧源
        // 粒度更新混合态,跨源重叠低域的覆盖由合成重喂自愈(teamvis 已备案取舍)
        if ((viewSource() !== "aggregate" && context === (viewSource() === "cloud" ? cloudCtx : ctx)) || (viewSource() === "aggregate" && message.type !== "SNAPSHOT" && (context === cloudCtx || context === ctx))) Team.onFrame(context, message); // CONNV4B-fix1（R2 P2-1）：aggregate Team 门补前台两源白名单——warm ctx 的 BOARD/ORG 增量不混入聚合视图（无源标污染）
        // #272 源名称改名广播（LAN+cloud 全扇出）：本源 chip/切换器/存量会话源标签
        // 即时跟随——SNAPSHOT.relay_name 虽也现算新名，但等快照要等重连，此处免等
        if (message.type === "RELAY_NAME_UPDATED" && message.payload && typeof message.payload.relay_name === "string") {
          const next = message.payload.relay_name;
          const before = context.relayName;
          context.relayName = next;
          for (const s of context.sessions.values()) if (!s.relay_source || s.relay_source === before) s.relay_source = next;
          if (typeof refreshSourceSwitchers === "function") refreshSourceSwitchers();
          renderSessionList();
          renderCloudUI();
          return;
        }
        if (message.type !== "SNAPSHOT" || !Array.isArray(message.payload?.sessions)) return;
        context.lastSnapshotPayload = message.payload; // W-WINPAIR-R3：全字段缓存（projects/org_confirms/acceptances/notifications…）
        // W-WINPAIR-R6 件九：每条会话挂源标识（relay_name）——聚合合并后徽章/色块按源渲染的锚
        const srcTag = message.payload.relay_name || context.relayName || "";
        context.sessions = new Map(message.payload.sessions.filter((session) => session && typeof session.session_id === "string").map((session) => [session.session_id, Object.assign(session, { relay_source: session.relay_source || srcTag })]));
        context.hasSnapshot = true;
        context.relayName = message.payload.relay_name || location.host;
        // W-PILL4 ① 加固：快照到达即刷源胶囊（云快照常滞后于视角切换——setSourceView 瞬间
        // cloudCtx.hasSnapshot 还是 false 显「云桥」，快照几秒后到不刷则胶囊恒停旧名）
        if (typeof refreshSourceSwitchers === "function") refreshSourceSwitchers();
        if (!context.sessions.has(context.selectedSessionId)) context.selectedSessionId = null;
        renderSessionList();
        // #236 B：聚合=两源团队数据合成一张 SNAPSHOT 喂 Team（此时本源 lastSnapshotPayload
        // 已更新，并集恒最新）。快照级字段覆盖团队域全部渲染面（组列表/成员卡/板/回执流/
        // 经验铁律）。增量帧（PROJECTS/ORG_CONFIRM/BOARD）聚合下**也直喂团队域**（下方
        // wrapper onFrame 各分支重合成/投影后 feed；#283 起 team-domain 分区合并保并集、
        // wrapper delta 分支喂帧源裸全量——「聚合下不重喂」的旧取舍已被 #283 收窄为
        // 「不重复合成快照」）。requestDetail 命令通道仍走视角源（__ccDeck005MainWs=ctx）：
        // 远端组详情刷新会失败降级 toast，快照级数据可渲染不受阻——跨源命令路由属增强面留拍板。
        if (message.type === "SNAPSHOT") {
          const merged = mergedTeamPayload();
          if (merged) Team.onFrame({ relayName: "聚合 · 全部源" }, { type: "SNAPSHOT", payload: merged });
        }
      }

      // #236 B：两源 lastSnapshotPayload 合成聚合团队载荷——projects 按 id 并集（先到先
      // 占防同 id 互覆）、sessions 按 sid 并集、receipts/org_confirms 并集、boards 按 gid
      // 并集、experience/rules 取先到有值侧（知识域跨源重叠低，逐条合并属增强面）。
      // 单源在线时并集=该源自身，行为与旧单喂等价。
      function mergedTeamPayload() {
        const parts = [ctx, cloudCtx].filter((c) => c && c.hasSnapshot && c.lastSnapshotPayload);
        if (!parts.length) return null;
        const projectsById = new Map();
        const sessionsById = new Map();
        const boardsByGid = new Map();
        const out = { projects: [], sessions: [], receipts: [], org_confirms: [], boards: [], relay_name: "聚合 · 全部源" };
        for (const c of parts) {
          const p = c.lastSnapshotPayload || {};
          // #277 ⑤：project 打源标 __relay_source（该团来自哪个源的真值）——团队卡
          // src-cap 在成员会话已收摊/不在册时的确定性兜底（浅拷贝不改单源快照原对象）
          for (const g of (Array.isArray(p.projects) ? p.projects : [])) if (g && g.id !== undefined && !projectsById.has(g.id)) { projectsById.set(g.id, g); out.projects.push(Object.assign({}, g, { __relay_source: String(c.relayName || "") })); }
          for (const s of (Array.isArray(p.sessions) ? p.sessions : [])) if (s && typeof s.session_id === "string" && !sessionsById.has(s.session_id)) { sessionsById.set(s.session_id, s); out.sessions.push(s); }
          // #283：boards/org_confirms 同打 __relay_source 源标（org_confirms 是 team-domain
          // 分区合并的分区键——确认卡并集在 per-source 增量帧到达时不再被整替清掉；boards
          // 本身走 gid 直写不进分区合并，源标为真值元数据供 src-cap 兜底/后续消费）
          for (const b of (Array.isArray(p.boards) ? p.boards : [])) if (b && b.gid !== undefined && !boardsByGid.has(b.gid)) { boardsByGid.set(b.gid, b); out.boards.push(Object.assign({}, b, { __relay_source: String(c.relayName || "") })); }
          for (const r of (Array.isArray(p.receipts) ? p.receipts : [])) out.receipts.push(r);
          for (const cf of (Array.isArray(p.org_confirms) ? p.org_confirms : [])) out.org_confirms.push(Object.assign({}, cf, { __relay_source: String(c.relayName || "") }));
          if (out.experience === undefined && p.experience !== undefined) out.experience = p.experience;
          if (out.experience_enabled === undefined && p.experience_enabled !== undefined) out.experience_enabled = p.experience_enabled;
          if (out.rules === undefined && p.rules !== undefined) out.rules = p.rules;
          if (out.rules_enabled === undefined && p.rules_enabled !== undefined) out.rules_enabled = p.rules_enabled;
        }
        return out;
      }

      // 1013 件9（用户反馈：看板清了但页面没变化、找不到刷新入口）：顶栏页内刷新钮。
      // 临时 ws 不带 last_seq 重连一次 → relay 判新客户端推全量 SNAPSHOT → onEvent 幂等
      // 覆盖 + 帧总线 fan-out，各域自动重渲；DOM 不换页，tab/滚动天然保留。主连接
      // 零扰动（2026-09-16 手机下拉刷新教训：断开重连会干断在线源、清在途 ACK 追踪）。
      // 板不随快照走（COMMAND_PROJECT_DETAIL 按需拉）——ccdeck-005-refresh 事件让团队域
      // 对已锚定板 force 重拉；云视角全量重建必须断链重连，不值当——降级 ping-resume
      // 增量补发 + 板重拉。
      let refreshAllInFlight = false;
      // 滚动保持：SNAPSHOT 重走会 replaceChildren 重渲各域列表（session-list 的
      // scrollTop 会归零跳顶）——刷新前记各滚动口，落帧重渲后两拍恢复
      const REFRESH_SCROLL_SEL = [".session-list", "#d-team .workspace-body", "#d-team .team-chat", "#d-project .workspace-body", "#d-notify .notifpanel", "#d-settings .settings-body"]; /* #119：通知改弹窗，滚动位=面板本体 */
      function scrollMark() {
        return REFRESH_SCROLL_SEL.map((sel) => { const el = document.querySelector(sel); return el ? { el, top: el.scrollTop } : null; }).filter(Boolean);
      }
      function scrollRestore(marks) {
        for (const m of marks) { try { if (m.el.isConnected) m.el.scrollTop = m.top; } catch {} }
      }
      function refreshAllData() {
        if (refreshAllInFlight) return;
        const btn = document.querySelector("[data-refresh-all]");
        refreshAllInFlight = true;
        if (btn) btn.classList.add("busy");
        const marks = scrollMark();
        const done = (ok) => {
          requestAnimationFrame(() => requestAnimationFrame(() => scrollRestore(marks))); // 重渲落帧后恢复（rAF 两拍等 replaceChildren 后布局）
          refreshAllInFlight = false;
          if (btn) btn.classList.remove("busy");
          showToast(ok ? "数据已刷新" : "刷新未成功 · 请检查连接后重试");
        };
        const refreshBoards = () => document.dispatchEvent(new CustomEvent("ccdeck-005-refresh")); // 团队域当前组板 force 重拉
        if (viewSource() === "cloud") {
          try { sendCloud(cloudCtx, { t: "ping", last_seq: cloudCtx.sessions.size > 0 ? cloudCtx.lastSeq : 0 }); refreshBoards(); done(true); } catch { done(false); }
          return;
        }
        if (!ctx.cfg || !ctx.cfg.wsUrl || !ctx.cfg.token) { done(false); return; }
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; try { w.close(); } catch {} done(false); } }, 5000);
        let w;
        try {
          w = new WebSocket(ctx.cfg.wsUrl + "?token=" + encodeURIComponent(ctx.cfg.token));
          w.onmessage = (ev) => {
            if (settled) return;
            let msg; try { msg = JSON.parse(ev.data); } catch { return; }
            if (msg.type !== "SNAPSHOT") return;
            settled = true; clearTimeout(timer);
            if (msg.seq !== undefined) ctx.lastSeq = Math.max(ctx.lastSeq, msg.seq);
            // 滚动快照：SNAPSHOT 重渲会瞬间清空列表内容，容器 scrollTop 被 clamp 归零——
            // 重建完成后同步还原（单据要求：保留当前 tab/滚动位置）
            const scrollKeep = [...document.querySelectorAll(".session-list, .desktop-screen.active .workspace-body, .desktop-screen.active .queue")]
              .map((el) => [el, el.scrollTop]).filter(([, top]) => top > 0);
            onEvent(ctx, msg);
            window.__ccDeck005Frames.emit({ kind: "frame", frame: msg, source: "lan" });
            for (const [el, top] of scrollKeep) el.scrollTop = top;
            try { w.close(); } catch {}
            refreshBoards(); // SNAPSHOT 落地后（Team.snapshot 已清板/loads）再触发板重拉
            done(true);
          };
          w.onerror = () => { if (!settled) { settled = true; clearTimeout(timer); done(false); } };
        } catch { clearTimeout(timer); done(false); }
      }
      document.addEventListener("click", (event) => {
        // W-WBARSLIM（1109 三路裁决案②）：断连态连接点=重连 affordance——点胶囊上的连接图标
        // 直接触发重拉（就近修它），不再开菜单；stopImmediatePropagation 防冒泡到同节点后注册的
        // source-menu 监听把菜单顶开。conn-wait 不拦（自动重连中，人为重启=噪音）。
        const connDot = event.target.closest("[data-source-conn]");
        if (connDot && connDot.classList.contains("conn-fail")) {
          event.stopImmediatePropagation();
          refreshAllData();
          return;
        }
        // W-STATUSBAR-OVERHAUL B4→W-WBARSLIM：刷新宿主自顶栏常驻钮迁源菜单「重新连接」项
        //（点击 300ms 单圈反馈；busy 态长转不受影响）
        const refreshBtn = event.target.closest("[data-refresh-all]");
        if (refreshBtn) {
          const ico = refreshBtn.querySelector(".icon-inline");
          if (ico && !refreshBtn.classList.contains("busy")) {
            ico.classList.remove("spin-once"); void ico.offsetWidth; ico.classList.add("spin-once");
          }
          refreshAllData();
        }
      });

      document.addEventListener("click", (event) => {
        const target = event.target;
        // W-NOVAFIX B3b：source-menu 开合/选项/模式/管理入口接线；点浮层外一律收起
        const switcher = target.closest(".source-switcher");
        if (!switcher) {
          document.querySelectorAll(".source-menu.open").forEach((menu) => {
            menu.classList.remove("open");
            menu.closest(".source-switcher")?.querySelector("[data-source-trigger]")?.setAttribute("aria-expanded", "false");
          });
        } else {
          const trigger = target.closest("[data-source-trigger]");
          if (trigger) {
            const menu = switcher.querySelector("[data-source-menu]");
            if (menu) {
              const open = menu.classList.toggle("open");
              if (open) placeSourceMenu(menu); // W-WBARSLIM 遗产：.queue 内宿主 fixed 防裁（现宿主=windowbar，恒早退兜底）
              trigger.setAttribute("aria-expanded", String(open));
            }
            return;
          }
          const option = target.closest(".source-option[data-source-choice]");
          if (option) {
            const choice = String(option.dataset.sourceChoice || "");
            // W-WINPAIR-R2：真切换且幂等——local=本机视角。连接保活不断链；active 态由
            // refreshSourceSwitchers 按 viewSource 驱动。
            // CONNV4 批F：单数 cloud 分支随老 cloudRow 退役——acct/server 多源行走各自
            // 切换链（activateAcctRelay 池化秒切+activateCloudServer 本位链，toast 均自带）
            if (choice === "acct") {
              closeSourceMenu(switcher);
              activateAcctRelay(String(option.dataset.srcDev || ""));
              return;
            }
            if (choice === "server") {
              closeSourceMenu(switcher);
              activateCloudServer(String(option.dataset.srcId || ""));
              return;
            }
            if (choice === "local") {
              closeSourceMenu(switcher);
              switchToLocalSource();
              showToast("视角：本机 relay · 连接保持");
              return;
            }
            if (choice === "aggregate") { // W-WINPAIR-R3：聚合特殊源行（平级平权，与其他源行同语言）
              closeSourceMenu(switcher);
              setSourceView("aggregate");
              showToast(SRC_TOAST.aggregate); /* datasrc-F：显式动作结果句式（survey P2-8——「多源聚合」名词短语 toast 退役；与切换态同「已切换数据源」开口） */
              return;
            }
            const wasActive = option.classList.contains("active");
            switcher.querySelectorAll(".source-option").forEach((el) => el.classList.toggle("active", el === option));
            const name = option.querySelector("strong")?.textContent || "当前源";
            switcher.querySelectorAll("[data-current-source]").forEach((el) => { el.textContent = name; });
            closeSourceMenu(switcher);
            showToast(wasActive ? SRC_TOAST.sameSource(name) : SRC_TOAST.switchTo(name)); /* datasrc-F：同源/切换两态称谓单源（词形逐字保持——survey P2-8 收官） */
            return;
          }
          // W-WINPAIR：「＋ 添加服务器」恒显入口（client 侧连远程源——壳内云桥/浏览器任意形态）
          const addBtn = target.closest("[data-source-add]");
          if (addBtn) {
            closeSourceMenu(switcher);
            openAddServerUI();
            return;
          }
          // W-NOVAUI ①真因注释留档：source-mode 两钮区已随 W-WINPAIR-R3 退役（聚合入源列表行）；
          // 下方 modeBtn 分支保留作 data-source-mode 残留元素的兼容兜底（正常路径不再触达）
          const modeBtn = target.closest(".source-mode [data-source-mode]");
          if (modeBtn) {
            const nextMode = modeBtn.dataset.sourceMode === "aggregate" ? "aggregate" : "single";
            // W-WINPAIR-R2：模式按钮接真视角（test.19 回归②）——aggregate=全部源会话合并展示，
            // single=回上次单源视角；setSourceView 统一做 dataset/键/按钮五壳归位+数据重放
            if (typeof setSourceView === "function") {
              if (nextMode === "aggregate") setSourceView("aggregate");
              else { const prev = (() => { try { return localStorage.getItem("cc-deck-005-source-view"); } catch { return null; } })(); setSourceView(prev === "cloud" ? "cloud" : "local"); }
            } else {
              document.body.dataset.sourceMode = nextMode;
              try { localStorage.setItem("cc-deck-005-source-mode", nextMode); } catch (_) {} // FB1：模式记忆（setSourceView 不可用时的旧路径兜底）
              document.querySelectorAll(".source-switcher [data-source-mode]").forEach((el) => el.classList.toggle("active", el.dataset.sourceMode === nextMode));
            }
            showToast(nextMode === "aggregate" ? "多源聚合 · 全部源会话合并展示" : "单源视图");
            closeSourceMenu(switcher); // W-WINPAIR-R2：模式切换后收菜单（与源行点击同口径）
            return;
          }
          const manage = target.closest("[data-source-settings]");
          if (manage) {
            // W-NOVAUI ①：直落连接子面板（setDesktopDomain 只切域不置 tab，nova 实测点了没反应感）
            event.preventDefault();
            closeSourceMenu(switcher);
            openCloudPairUI();
            return;
          }
        }
        // W-NOVAUI ②：自绘三钮接 tauri v2 窗口 API（withGlobalTauri 已开；#365 权限已授权）
        const winBtn = target.closest("[data-w]");
        if (winBtn) {
          const tauriWin = window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.getCurrentWindow ? window.__TAURI__.window.getCurrentWindow() : null;
          if (!tauriWin) return; // 浏览器态无壳 API：静默兜底
          if (winBtn.dataset.w === "min") void tauriWin.minimize();
          else if (winBtn.dataset.w === "max") void tauriWin.toggleMaximize();
          else if (winBtn.dataset.w === "close") void tauriWin.close();
          return;
        }
        const badge = target.closest(".source-badge");
        if (badge) { openSourceMenu(); return; }
        const railButton = target.closest(".rail-btn[data-domain]");
        if (railButton) {
          // #119 通知改 V3 弹窗形态：铃铛不再切域，开/关锚定浮层（Esc/遮罩/×/再点同关）
          if (railButton.dataset.domain === "notify") { window.__ccDeck005NotifyPanel?.toggle(); return; }
          setDesktopDomain(railButton.dataset.domain); return;
        }
        const themeToggle = target.closest("[data-theme-toggle]");
        if (themeToggle) { applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light", true); return; }
        const densityBtn = target.closest("[data-card-density-option]"); // FB9 补：密度档桌面侧曾无点击链（移动端借道点桌面钮也断在此）
        if (densityBtn) { applyCardDensity(densityBtn.dataset.cardDensityOption, true); return; }
        const mobileRoot = target.closest("[data-mobile-root]");
        if (mobileRoot) { openMobileRoot(mobileRoot.dataset.mobileRoot); return; }
        if (target.closest(".mobile-notify")) { openMobileRoot("notify"); return; }
        const inspectorToggle = target.closest("[data-inspector-toggle]");
        if (inspectorToggle) {
          // W-NOVAFIX B4：1279px 拦截退役——grid minmax(0,1fr) 自带弹性，窄窗直接展开/收起不限宽
          const screen = inspectorToggle.closest(".desktop-screen");
          const collapsed = screen.classList.contains("inspector-collapsed");
          const nextCollapsed = !collapsed;
          screen.dataset.inspectorManual = nextCollapsed ? "collapsed" : "expanded";
          try { localStorage.setItem(inspectorStateKey(screen), nextCollapsed ? "collapsed" : "expanded"); } catch (_) {} // FB6 恢复
          setInspectorCollapsed(screen, nextCollapsed);
          return;
        }
        const card = target.closest("#d-session [data-session-card]");
        if (card) {
          if (target.closest(".srow-cta")) { showToast("处理会话 · 待 B2 迁移"); return; }
          ctx.selectedSessionId = card.dataset.sessionCard;
          if (sessionList.dataset.b2Owned === "1") {
            // #143 盲评A-1 止血：B2 接管后地基不重渲列表，选中态由地基点改 class
            //（B2 的 MutationObserver 监听 class 变化同步工作区，renderMyList 同按 S.selected 打标，口径一致）
            sessionList.querySelectorAll(".queue-card.selected").forEach((el) => el.classList.remove("selected"));
            card.classList.add("selected");
            return;
          }
          renderSessionList();
          return;
        }
        const stubButton = target.closest("[data-stub] button, [data-stub] a");
        if (stubButton) {
          event.preventDefault();
          showToast("此功能即将开放");
        }
      });
      // ---------- W-ICON ⓪/②：快捷键统一键位系统（映射存储 + 平台归一匹配 + 捕获改键） ----------
      // 排查结论（新反馈⑭「5 个快捷键全失效」）：005 壳此前只接了 Ctrl+K（W-NOVAFIX B3c），
      // 设置面板展示的 Ctrl+N / Ctrl+↑↓ / Ctrl+←→ 三条键链从未落地（旧壳 #67 键链未移植，
      // 只有「让位全局键链」的让位侧）——「按了不生效」的真因是 handler 缺失，不是平台判断劈叉。
      // 本块补齐三条链，全部改走键位映射表，并为 ② 自定义捕获铺底。存储口径：
      //   cc-deck-005-keys   = {"search":"ctrl+k","new":"ctrl+n"}（单组合类；缺省读默认值）
      //   ccd_toggle_key     = 呼出/收起全局键（沿用旧壳 #8 键名；""=已注销、null=默认 Alt+D）
      //   cc-deck-005-kb-mod = 方向键修饰档（切会话/切源共用）：alt|ctrl，默认 ctrl
      // 组合串归一：修饰键 alt<ctrl<shift 升序 + 末位单键（字母/数字/F1-12/space）；
      // meta 录制即归一为 ctrl（Mac ⌘ 与 Win Ctrl 同一存储形），匹配时 ctrl 命中 ctrl||meta——
      // 双平台一套映射串。方向键档位不吃 meta（⌘±←→ 是 Mac 行首行尾，旧壳 kbModHit 同口径）
      const KEYMAP_STORE = "cc-deck-005-keys";
      const KBMOD_STORE = "cc-deck-005-kb-mod";
      const KEYMAP_DEFAULTS = { search: "ctrl+k", new: "ctrl+n" };
      const ACTION_NAMES = { search: "全局搜索", new: "新建会话", toggle: "呼出 / 收起面板" };
      function keymapLoad() {
        const out = {};
        let raw = null;
        try { raw = JSON.parse(localStorage.getItem(KEYMAP_STORE) || "{}"); } catch (_) { raw = {}; }
        for (const key of Object.keys(KEYMAP_DEFAULTS)) out[key] = raw && typeof raw[key] === "string" && raw[key] ? raw[key] : KEYMAP_DEFAULTS[key];
        return out;
      }
      function keymapSave(map) { try { localStorage.setItem(KEYMAP_STORE, JSON.stringify(map)); } catch (_) {} }
      function kbMod() {
        try { return localStorage.getItem(KBMOD_STORE) === "alt" ? "alt" : "ctrl"; } catch (_) { return "ctrl"; }
      }
      // 事件 → 归一组合串（含修饰键才收，防吞普通输入）；meta 计入 ctrl（Mac ⌘ 录制同形）
      function comboFromEvent(ev) {
        const mods = [];
        if (ev.altKey) mods.push("alt");
        if (ev.ctrlKey || ev.metaKey) mods.push("ctrl");
        if (ev.shiftKey) mods.push("shift");
        if (!mods.length) return null;
        if (["Alt", "Control", "Shift", "Meta"].includes(ev.key)) return null;
        let key = null;
        if (/^F([1-9]|1[0-2])$/.test(ev.key)) key = ev.key.toLowerCase();
        else if (ev.key === " ") key = "space";
        else if (ev.key.length === 1) key = ev.key.toLowerCase();
        if (!key) return null;
        return [...mods, key].join("+");
      }
      // 组合串命中：ctrl 档命中 ctrl||meta（Mac ⌘K 与 Win Ctrl+K 同串），其余修饰严格相等
      function comboHit(ev, combo) {
        if (!combo) return false;
        const parts = combo.split("+");
        const key = parts[parts.length - 1];
        if ((parts.includes("alt")) !== ev.altKey) return false;
        if ((parts.includes("shift")) !== ev.shiftKey) return false;
        if (parts.includes("ctrl") ? !(ev.ctrlKey || ev.metaKey) : (ev.ctrlKey || ev.metaKey)) return false;
        return ev.key.toLowerCase() === key || (key === "space" && ev.code === "Space");
      }
      // 展示形：Mac ⌘/⌥ 符号、Win Ctrl+/Alt+ 前缀；ctrl 存储串在 Mac 显示 ⌘（主修饰惯例）
      function comboDisplay(combo) {
        if (!combo) return "未设置";
        const parts = combo.split("+");
        const key = parts[parts.length - 1] === "space" ? "Space" : parts[parts.length - 1].toUpperCase();
        const modText = IS_MAC ? { alt: "⌥", ctrl: "⌘", shift: "⇧" } : { alt: "Alt+", ctrl: "Ctrl+", shift: "Shift+" };
        return parts.slice(0, -1).map((m) => modText[m] || m + "+").join("") + key;
      }
      function keyDisplay(action) { return comboDisplay(keymapLoad()[action]); }
      function kbmodDisplay(dirs) { return (kbMod() === "alt" ? "Alt" : "Ctrl") + " + " + dirs; } // 方向键档不吃 meta，双平台都直显 Ctrl/Alt
      // 捕获态（②）：capture 阶段拦键，Esc 取消、点外取消、Backspace 清空（呼出键=注销）
      let keyCapture = null;
      function refreshKeyChips() {
        const map = keymapLoad();
        document.querySelectorAll("[data-keymap-chip]").forEach((chip) => {
          if (chip.classList.contains("capturing")) return;
          const action = chip.dataset.keymapChip;
          chip.textContent = action === "toggle" ? toggleHotkeyDisplay() : comboDisplay(map[action]);
        });
        document.querySelectorAll("[data-kbmod-chip]").forEach((chip) => {
          chip.textContent = kbmodDisplay(chip.dataset.kbmodChip === "session" ? "↑↓" : "←→");
        });
      }
      function startKeyCapture(action, chip) {
        if (keyCapture) keyCapture.cleanup();
        chip.classList.add("capturing");
        chip.textContent = "按下新组合…";
        const cancelByPointer = (ev) => { if (ev.target.closest && ev.target.closest(".kbd-chip.capturing")) return; cleanup(); };
        const onKey = (ev) => {
          ev.preventDefault(); ev.stopImmediatePropagation();
          if (ev.key === "Escape") { cleanup(); return; }
          if (ev.key === "Backspace") {
            cleanup();
            if (action === "toggle") applyToggleKey("");
            else showToast("页面快捷键不可清空 · 已保留原键位");
            return;
          }
          const combo = comboFromEvent(ev);
          if (!combo) { chip.textContent = "需含修饰键（Alt/Ctrl/Shift + 字母/数字/F1-12）"; return; }
          cleanup();
          if (action === "toggle") { applyToggleKey(combo); return; }
          const map = keymapLoad();
          for (const other of Object.keys(KEYMAP_DEFAULTS)) {
            if (other !== action && map[other] === combo) { showToast("与「" + ACTION_NAMES[other] + "」键位冲突 · 未修改"); refreshKeyChips(); return; }
          }
          map[action] = combo;
          keymapSave(map);
          refreshKeyChips();
          showToast(ACTION_NAMES[action] + " 键位已改为 " + comboDisplay(combo));
        };
        const cleanup = () => {
          chip.classList.remove("capturing");
          if (keyCapture && keyCapture.chip === chip) keyCapture = null;
          document.removeEventListener("keydown", onKey, true);
          document.removeEventListener("pointerdown", cancelByPointer, true);
          refreshKeyChips();
        };
        keyCapture = { action, chip, cleanup };
        document.addEventListener("keydown", onKey, true);
        document.addEventListener("pointerdown", cancelByPointer, true);
      }
      // 呼出/收起全局键改绑（旧壳 #8 通道）：桌面壳经 set_toggle_shortcut 重注册（先注销旧键）；
      // 注册失败（键位被占）不落库；浏览器无壳不可改
      function applyToggleKey(combo) {
        const core = window.__TAURI__ && window.__TAURI__.core;
        if (!(core && typeof core.invoke === "function")) { showToast("浏览器形态不支持全局快捷键"); refreshKeyChips(); return; }
        core.invoke("set_toggle_shortcut", { combo }).then(() => {
          try { localStorage.setItem("ccd_toggle_key", combo); } catch (_) {}
          refreshKeyChips();
          showToast(combo ? "呼出键已改为 " + comboDisplay(combo) : "已注销呼出快捷键");
        }, (e) => {
          showToast(String((e && e.message) || e || "注册失败（可能被其他应用占用）"), 5000);
          refreshKeyChips();
        });
      }
      function resetKeymap() {
        keymapSave({});
        try { localStorage.removeItem(KBMOD_STORE); } catch (_) {}
        const core = window.__TAURI__ && window.__TAURI__.core;
        if (core && typeof core.invoke === "function") {
          void core.invoke("set_toggle_shortcut", { combo: "alt+d" }).then(() => {
            try { localStorage.removeItem("ccd_toggle_key"); } catch (_) {} // null=默认值，展示层读默认
            refreshKeyChips();
          }, () => { refreshKeyChips(); });
        } else {
          try { localStorage.removeItem("ccd_toggle_key"); } catch (_) {}
          refreshKeyChips();
        }
        showToast("已恢复默认键位");
      }
      // 启动纠正（旧壳范式）：壳侧 setup 注册的默认键按 localStorage 记忆覆盖（含 ""=注销）
      if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === "function") {
        let savedToggle = null;
        try { savedToggle = localStorage.getItem("ccd_toggle_key"); } catch (_) {}
        if (savedToggle !== null) void window.__TAURI__.core.invoke("set_toggle_shortcut", { combo: savedToggle }).catch(() => {});
      }
      // 键链动作（⓪ 补缺）：新建会话=跳会话域点「+」（B2 弹窗开合钮）；↑↓ 步进选中卡
      //（与点击选中同路径：B2 接管期只改 class 同步工作区，地基期全量重渲）；←→ 步进源选项
      function newSessionShortcut() {
        if (!document.querySelector("#stage-desktop.active")) return;
        if (!document.querySelector("#d-session.active")) setDesktopDomain("session");
        const plus = document.querySelector("#d-session .queue-head button.icon-btn");
        if (plus) plus.click();
      }
      function stepSession(dir) {
        const cards = [...sessionList.querySelectorAll(".queue-card[data-session-card]")].filter((c) => c.offsetParent !== null);
        if (!cards.length) return;
        const i = cards.findIndex((c) => c.classList.contains("selected"));
        const next = i < 0 ? (dir > 0 ? 0 : cards.length - 1) : (i + dir + cards.length) % cards.length;
        const card = cards[next];
        ctx.selectedSessionId = card.dataset.sessionCard;
        if (sessionList.dataset.b2Owned === "1") { // #143 盲评A-1 同口径：B2 接管期地基只改 class
          sessionList.querySelectorAll(".queue-card.selected").forEach((el) => el.classList.remove("selected"));
          card.classList.add("selected");
        } else renderSessionList();
        card.scrollIntoView({ block: "nearest" });
      }
      function stepSource(dir) {
        const options = [...(activeSourceSwitcher()?.querySelectorAll(".source-option[data-source-choice]") || [])];
        if (options.length < 2) return; // 单源无可切（静默，同旧壳 chips.length<2 口径）
        const i = options.findIndex((o) => o.classList.contains("active"));
        options[((i < 0 ? 0 : i + dir) + options.length) % options.length].click();
      }
      function typingInField(event) {
        const t = event.target;
        if (!(t && t.closest && t.closest("input, textarea, [contenteditable]"))) return false;
        return !t.closest('[data-composer="session"]'); // 消息输入框豁免（旧壳 #68：切完键链焦点就在输入框）
      }
      function transientOverlayOpen() {
        return !!document.querySelector(".source-menu.open, #b2-create-pop, #row-menu.open, [data-filter-pop], [data-pair-pop], .artifact-menu.open, .artifact-sheet-backdrop.open, #update-confirm-backdrop"); // UIPOLISH2 件七：更新对话框在场时全局键让位
      }
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") closeTransientOverlays();
        if (keyCapture) return; // 捕获态已在上游 capture 阶段拦截，此为双保险
        if (event.isComposing) return;
        const map = keymapLoad();
        if (comboHit(event, map.search)) { event.preventDefault(); openSourceMenu(); return; } // W-NOVAFIX B3c 语义入表
        if (comboHit(event, map.new)) { event.preventDefault(); newSessionShortcut(); return; }
        // 方向键族：Alt/Ctrl 档（不吃 meta 与 shift），输入控件不抢、浮层开着不抢
        if (!event.shiftKey && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
          const mod = kbMod();
          const modOk = mod === "alt" ? (event.altKey && !event.ctrlKey && !event.metaKey) : (event.ctrlKey && !event.altKey && !event.metaKey);
          if (modOk && !typingInField(event) && !transientOverlayOpen() && document.querySelector("#stage-desktop.active")) {
            if ((event.key === "ArrowUp" || event.key === "ArrowDown")) {
              if (document.querySelector("#d-session.active")) { event.preventDefault(); stepSession(event.key === "ArrowDown" ? 1 : -1); }
              return;
            }
            event.preventDefault();
            stepSource(event.key === "ArrowRight" ? 1 : -1);
          }
        }
      });
      window.addEventListener("pagehide", () => {
        if (cloudMode) cloudDisconnect(); // 云链卸载：掐轮询循环/看门狗/心跳/重连定时器，桥侧会话自然超时回收
        ctx.stopped = true;
        Team.bind(false); Team.failFlights(); // #143 盲评C-5：离线三态完备（onclose/pagehide 双口都告知 B3）
        clearTimeout(ctx.reconnectTimer);
        clearTimeout(ctx.lanHsTimer);
        if (ctx.ws) {
          ctx.ws.onclose = null;
          ctx.ws.close();
        }
      });
      // #B3-1/#B3-2 旧壳偏好一次性迁移：新键从未写过才读旧键（旧壳 ccr_theme 存 dark/light；
      // ccd_list_compact 存 1/0——紧凑映射 compact、其余 standard，005 三档无 cozy 档，偏差见回执）。
      // 新键已存在（本壳写过或迁移过）则原值不动。
      let savedTheme = "dark";
      try {
        savedTheme = localStorage.getItem("cc-deck-theme");
        if (savedTheme === null) {
          const legacyTheme = localStorage.getItem("ccr_theme");
          if (legacyTheme === "dark" || legacyTheme === "light") { savedTheme = legacyTheme; localStorage.setItem("cc-deck-theme", legacyTheme); }
          else savedTheme = "dark";
        }
      } catch (_) {}
      let savedCardDensity = "standard";
      try {
        savedCardDensity = localStorage.getItem("cc-deck-card-density");
        if (savedCardDensity === null) {
          const legacyCompact = localStorage.getItem("ccd_list_compact");
          if (legacyCompact !== null) { savedCardDensity = legacyCompact === "1" ? "compact" : "standard"; localStorage.setItem("cc-deck-card-density", savedCardDensity); }
          else savedCardDensity = "standard";
        }
      } catch (_) {}
      ensureThemeSymbols();
      setupSettingsDomain(); // ⑥c-1：先建六面板（含连接三子 tab），setupStubTabs 对 settings 域让位
      fillRenderProbe(); // win-font-aa：探针行填充（DOM 建成后——init 期元素未生，早跑落空）
      // W-NOVAUI ④：rail 项目入口恒显（FB20 显隐链全退役，无首帧即位调用）
      setupStubTabs();
      wireCardDensityControls();
      applyTheme(savedTheme);
      applyCardDensity(savedCardDensity);
      applyUiScale((() => { try { return localStorage.getItem("cc-deck-005-ui-scale") || "100"; } catch (_) { return "100"; } })()); // FB10：字号档恢复
      // P0 视觉接线：原型手动视口切换工具条退役——按视口宽度自动切桌面/手机形态（720px 分界，
      // 随窗口变化动态切；老 Safari 无 addEventListener 时退 addListener）
      const viewportQuery = window.matchMedia("(max-width: 720px)");
      // W-MSGLAYOUT 刀一（1114 用户实锤「消息居中」病灶溯源收口）：桌面壳（Tauri/Nova）
      // 恒 desktop 形态——窄窗拖到 ≤720 不得切手机舞台（用户 784px 视口实拍=桌面 App 窄窗
      // 被当手机切 #m-detail 旧渲染形态）。浏览器/真手机无壳标记照切不受影响。
      const shellDesktop = () => !!(window.__ccDeck005DesktopForm && window.__ccDeck005DesktopForm()) || !!(window.__TAURI__ || window.ccDeck);
      const applyViewportMode = () => setMode(!shellDesktop() && viewportQuery.matches ? "mobile" : "desktop");
      applyViewportMode();
      if (typeof viewportQuery.addEventListener === "function") viewportQuery.addEventListener("change", applyViewportMode);
      else if (typeof viewportQuery.addListener === "function") viewportQuery.addListener(applyViewportMode);
      if (window.__ccDeck005B4) window.__ccDeck005B4.jumpMode = setMode; // 手机脚本 jumpDesktop 借道
      initInspectors();
      initQueueResizers(); // W-TOPBAR ⑤ 第二列拖宽
      initSettingsLiveData();
      initSourceModeState(); // FB1：源显示模式恢复（body 态 + 五壳按钮）
      refreshSourceSwitchers(); // FB1：占位文案即刻退役
      window.__ccDeck005B4?.subscribe(() => refreshSourceSwitchers()); // 连接态/快照到达即同步全部壳
      renderSessionList();
      bootstrapConnection();
      // #158-批3 桌面壳周期自愈（旧壳 12400-12410 的 90s/6s 窗口，升级为真重连）：连接
      // offline/unconfigured 且桌面形态时每 6s 重探本机 relay——Defender 冷扫描让 relay 晚起、
      // 或 token 轮换后旧 token 401 永不自愈（#21），重探命中即刷 token 重走连接链。
      // online/connecting 不动作（ws 层自带退避重连）；15 次未果（约 90s）停表
      if (shellProbe) {
        let healTries = 0;
        const healTimer = setInterval(async () => {
          if (ctx.stopped) { clearInterval(healTimer); return; }
          const conn = ctx.status; // W-WINPAIR-R2：并行多源下 healTimer 只看本机链自身状态（桥 connection 会随视角在云态，不再当本机健康判据）
          if (conn === "online" || conn === "connecting") { clearInterval(healTimer); return; }
          if (++healTries > 15) { clearInterval(healTimer); return; }
          const again = await probeLocalRelay();
          if (ctx.stopped) { clearInterval(healTimer); return; } // W-WINPAIR：probe 等待期间切到云源——本机重连作废
          if (again) {
            applyLocalProbe(again);
            ctx.probing = false;
            connectLan(ctx);
            clearInterval(healTimer); // 连接链接管后续重试
          }
        }, 6000);
      }
      // #158-批3 桌面壳启动检查更新（旧壳 8643-8653 范式）→ UIPOLISH2 件七（2026-10-11 用户拍板）
      // 改提醒制：5s 后台查一次，命中新版**不再静默 downloadAndInstall**（自动覆盖用户安装位——
      // test.15 被降级覆盖同族风险），改弹提醒对话框（版本号+notes+立即更新/忽略此版本）；
      // 「忽略此版本」按版本号记 localStorage，同版本不再自动弹（手动检查仍弹）；门控保持
      setTimeout(() => {
        try {
          if (!UPDATER_BLOCKED && window.__TAURI__ && window.__TAURI__.updater) {
            shellCheckUpdate().then((r) => {
              if (r && r.available && r.version !== updateIgnoredVersion()) openUpdateDialog(r);
            }).catch(() => {});
          }
        } catch (_) {}
      }, 5000);
      setInterval(() => {
        // halfconn R1（A审 P1-① 补）：45s 窗尽/窗内跨越的徽标反向翻转（重连中→未连接
        // 或对侧）无帧可依——秒针拍检测 sourceDownstreamAlive 态位变化，变即刷
        //（scheduleConnBadgeRefresh 自带 2s 节流；常态零态变=零重渲）
        try {
          const alive = sourceDownstreamAlive();
          if (alive !== _halfconnAliveSeen) { _halfconnAliveSeen = alive; scheduleConnBadgeRefresh(); }
        } catch {}
        if (sessionList.dataset.b2Owned === "1") return; // #143 盲评A-2：B2 自有走秒定时器，双写互覆盖让位
        sessionList.querySelectorAll(".queue-card").forEach((card) => {
          const session = ctx.sessions.get(card.dataset.sessionCard);
          const elapsed = card.querySelector(".srow-sec");
          if (elapsed && session) elapsed.textContent = sessionItem(session).workSecs + "s";
        });
      }, 1000);
    })();
  