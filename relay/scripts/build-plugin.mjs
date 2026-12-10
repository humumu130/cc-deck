#!/usr/bin/env node
// 打包 CC Deck 插件：bundle relay 成单文件 + 汇集静态资源到 cc-plugins/plugins/cc-deck/
// 用法：node scripts/build-plugin.mjs [版本号]（relay 目录下；版本缺省回落仓库根 VERSION——
//       2026-10-10 A1 收敛后 VERSION 是唯一事实源，显式传参仅应急覆盖用）
//
// 【R2①（DEV-44，2026-11-28）产物出 git】本脚本是 cc-plugins 产物副本的**唯一**落笔处：
// scripts/relay.mjs、scripts/hook.mjs、scripts/node_modules/、web-console/、mobile/、
// docs/system-design/、bin/inject.cs 七族产物已 .gitignore 出库（git 历史保留），新
// clone 的插件目录只有 tracked 源件（bin/CLI 族、commands/、guard 脚本、plugin.json、
// README）——本地开发/装插件先跑本脚本；消费面（desktop.yml/android.yml 出包 job、
// deploy-web.sh、release-test.sh）一律「先构建后引用」，CI 侧由 W-RELAYFRESHCI
// 重建步+check-embedded-freshness.mjs 硬闸兜底。
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { bundleOptions, relayRoot } from "./bundle-options.mjs";

const root = join(relayRoot, "..");
const out = join(root, "cc-plugins", "plugins", "cc-deck");
// tauritrust R1-P1-1（A 审）：ver 定义前移——原在下方 :26，顶层 bundle 调用先用后定义
// =TDZ 崩（deploy-web.sh:182 发版打包唯一写口必炸，A 审沙箱实证）。
const argVer = process.argv[2];
const ver = (argVer ?? readFileSync(join(root, "VERSION"), "utf-8")).trim();
if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(ver)) {
  console.error(`版本号不是三段 semver（可带 -test.N/-snap.N 预发段；四段号与 Tauri/npm 不兼容）：${ver}`);
  process.exit(1);
}

// 1. bundle relay：esm 单文件，ws 的可选原生依赖不打进（参数单源见 bundle-options.mjs）
await build(bundleOptions(join(out, "scripts", "relay.mjs"), ver));

// 2. 版本同步（唯一版本源，2026-10-10 A1 收敛，审查 P1-1）：仓库根 VERSION 为唯一
//    事实源，本脚本取值回写四线——plugin.json（原「第二事实源」降为纯落点）、
//    marketplace.json、desktop-tauri/package.json（App 壳版本，tauri.conf.json
//    version 引用它）、web-console 双壳 CONSOLE_VERSION。此前 plugin.json 为源
//    与 scripts/version.mjs（VERSION 为源）并存且互不回写对方落点，test.7 批
//    bump（63b92a7）漏刷 VERSION → 五处守卫全红 + 危险降级窗口。收敛后两机制
//    同读 VERSION，幂等互证；与 version.mjs 落点差异仅官网主页（预发豁免在此管）。
//    ⚠ 必须在静态资源拷贝之前跑：拷贝从 root/web-console 取源，晚于此步
//    产物会带上旧版本号（test.1 预发首跑实锤，git status 无 diff 即症状）
const pluginJsonPath = join(out, ".claude-plugin", "plugin.json");
const pluginJsonRaw = readFileSync(pluginJsonPath, "utf-8");
const pluginJson = JSON.parse(pluginJsonRaw);
pluginJson.version = ver;
// ABI 烙印（DEV-39 清单3 / arch R-7 根因面）：构建机 node 档位烙进产物 manifest——
// 不解 bundle 也能读出「这个包是哪个档位出的」。与 bundle define 三键
// （bundle-options.mjs CCR_BUILD_*）同源同值（构建机 process.versions），运行时
// src/build-info.ts 自比对的对照面。不带时间戳（同机重建值恒等，check-bundle-sync
// 同参重建闸不受扰）；写入用 JSON 全量回写（原正则只换 version 的手法扩不了对象键，
// 2 空格缩进+无尾换行与现存文件风格逐字对齐）。
pluginJson.build = {
  node: process.versions.node,
  abi: Number(process.versions.modules),
  platform: `${process.platform}-${process.arch}`,
};
writeFileSync(pluginJsonPath, JSON.stringify(pluginJson, null, 2));
const pluginName = pluginJson.name; // 名字/描述仍以 plugin.json 为权威（与版本无关）
const mktPath = join(root, ".claude-plugin", "marketplace.json");
const mkt = JSON.parse(readFileSync(mktPath, "utf-8"));
for (const p of mkt.plugins) {
  if (p.name === pluginName) p.version = ver;
}
writeFileSync(mktPath, JSON.stringify(mkt, null, 2) + "\n");
const pkgPath = join(root, "desktop-tauri", "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
pkg.version = ver;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
const wcPath = join(root, "web-console", "index.html");
writeFileSync(wcPath, readFileSync(wcPath, "utf-8").replace(/(CONSOLE_VERSION\s*=\s*)"[^"]*"/, `$1"${ver}"`));
// 双壳同刷（新旧壳共存，2026-10-07 用户拍板）：/app2 的 005 新壳也是在线服务面，
// 版本回写两处都做，防主/副壳版本号各说各话
const wc005Path = join(root, "web-console", "index-005.html");
// console-guardrails ④：005 常量唯一定义位=头部 window.__ccDeck005Version（旧正则
// CONSOLE_VERSION= 在 005 无定义命中=回写静默不命中，版本漂移三源之一）
writeFileSync(wc005Path, readFileSync(wc005Path, "utf-8").replace(/(__ccDeck005Version\s*=\s*)"[^"]*"/, `$1"${ver}"`));

// 3. 静态资源：网页控制台 + 移动端 PWA 壳 + APK + 注入器源码 + bridge hook（单源复制，防双份漂移）
// ⚠ 此清单与 desktop-tauri/src-tauri/tauri.conf.json 的 resources 映射需同步维护
//   （#150：桌面打包漏 web-console/mobile → relay 网页端 503；qr.js 此处未拷，桌面打包有）
const copy = (from, to) => {
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
};
copy(join(root, "web-console", "index.html"), join(out, "web-console", "index.html"));
// 005 新壳（新旧壳共存，2026-10-07 用户拍板）：relay /app2 对照入口的伺服文件——
// 白名单漏拷 = 插件包内 /app2 恒 503
copy(join(root, "web-console", "index-005.html"), join(out, "web-console", "index-005.html"));
copy(join(root, "web-console", "nacl.js"), join(out, "web-console", "nacl.js"));
// qr.js（扫码登录编码器）：#150 补——此前漏拷，插件部署的网页端点扫码按钮静默抛错（#325 同坑）
copy(join(root, "web-console", "qr.js"), join(out, "web-console", "qr.js"));
// W-SPLIT-S4a/S4b：CSS/JS 外置子目录（css/tokens.css css/base.css + js/ 七文件）
copy(join(root, "web-console", "css"), join(out, "web-console", "css"), { recursive: true });
copy(join(root, "web-console", "js"), join(out, "web-console", "js"), { recursive: true });
for (const f of ["manifest.json", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "maskable-512.png"]) {
  copy(join(root, "web-console", f), join(out, "web-console", f));
}
// preview/ A/B 双轨对比页（ws-server /preview/ 白名单路由伺服；目录整拷，缺目录跳过）
if (existsSync(join(root, "web-console", "preview"))) {
  copy(join(root, "web-console", "preview"), join(out, "web-console", "preview"));
}
// W-DESIGNHUB 系统设计图纸（docs/system-design/ 整目录递归）：漏拷 = 插件部署的
// /design/* 404 + SNAPSHOT.design_docs 空（端上入口隐藏——能力位自动降级，但桌面
// 插件形态就永远看不到图纸了，必须拷）
if (existsSync(join(root, "docs", "system-design"))) {
  copy(join(root, "docs", "system-design"), join(out, "docs", "system-design"));
}
for (const f of ["index.html", "manifest.webmanifest", "sw.js", "icon-192.png", "icon-512.png"]) {
  copy(join(root, "mobile", f), join(out, "mobile", f));
}
// cc-deck.apk 是未跟踪的本地构建产物（Windows 时代习惯），缺失时跳过而非炸掉整个打包
//（Mac 接管后常无此文件；插件里旧 APK 副本保留不动）
if (existsSync(join(root, "mobile", "cc-deck.apk"))) {
  copy(join(root, "mobile", "cc-deck.apk"), join(out, "mobile", "cc-deck.apk"));
}
copy(join(relayRoot, "bin", "inject.cs"), join(out, "bin", "inject.cs"));
copy(join(relayRoot, "hooks", "bridge-hook.mjs"), join(out, "scripts", "hook.mjs"));
// DEV-114 /cc-deck-doctor 自诊脚本随插件分发（commands/cc-deck-doctor.md 的执行体）：
// 源件=relay/scripts/doctor.mjs（tsx 无依赖纯 node 跑），产物副本与 relay.mjs 同族出 git
copy(join(relayRoot, "scripts", "doctor.mjs"), join(out, "scripts", "doctor.mjs"));
// desktop-tauri 内嵌 relay：与插件 bundle 同源复制（018 :424/:630——三产物统一由本
// 脚本生成、SHA 一致，禁手工 cp；历史上靠人工「桌面副本同步」曾漂移，P1a 上报后
// 2026-10-05 补此步）。产物同步清单与 tauri.conf.json resources 映射呼应（见 :32 ⚠）
copy(join(out, "scripts", "relay.mjs"), join(root, "desktop-tauri", "src-tauri", "resources", "relay.mjs"));

// 2b. native 闭包汇集（better-sqlite3 external 的发布面）：bundle 同目录须有
// node_modules/better-sqlite3（见 external 注释）。E1（2026-12-10，v13 N-API）：
// 只带运行时最小集（lib + package.json + prebuilds/<构建机平台>.node，约 2.1M；
// 全平台 8 件 17M 不进包——按目标裁剪控体积）。v11 时代的 bindings/
// file-uri-to-path 出闭包（v13 加载器 lib/binding.js 直解 prebuilds/，不再经
// bindings 包）；node-addon-api 仅编译期依赖（binding.gyp include dirs），
// 运行时零引用，同样不进闭包。两发布形态同源汇集：插件 scripts/node_modules +
// 桌面 resources/node_modules
//
// ⚠ 平台来源（#158，2026-10-08；E1 后语义更新）：prebuilds/<platform>-<arch>.node
// 拷自本机 relay/node_modules——v13 npm 包本体即携带全平台 prebuilt（安装＝纯
// 解包，无 install 脚本无网络步），闭包按构建机平台裁剪，【不跨平台】：mac 发布
// （dmg）恰好正确；Windows 发布由 CI（desktop.yml W-RELAYFRESHCI 重建步）在
// Windows runner 上现场重建闭包（win32-x64），下游 PE 形态闸兜底。v13 N-API
// 二进制跨 node 大版本通用（engines node>=22），#158 的 ABI 档位失配事故面
// 结构性根除；但平台（OS/arch）错配仍是 dlopen 失败面，下方魔数告示与 CI
// 形态闸保留。0.7.0-test.3 闭包携 Mach-O 进 Windows 包 dlopen 即炸的历史
// 形态仍可能重演于平台错配——勿省 CI 步。
const nmSrc = join(relayRoot, "node_modules");
const prebuildName = `${process.platform}-${process.arch}.node`;
const gatherClosure = (nmOut) => {
  rmSync(nmOut, { recursive: true, force: true });
  const bs = join(nmOut, "better-sqlite3");
  mkdirSync(join(bs, "prebuilds"), { recursive: true });
  copy(join(nmSrc, "better-sqlite3", "lib"), join(bs, "lib"));
  copy(join(nmSrc, "better-sqlite3", "prebuilds", prebuildName), join(bs, "prebuilds", prebuildName));
  copy(join(nmSrc, "better-sqlite3", "package.json"), join(bs, "package.json"));
};
gatherClosure(join(out, "scripts", "node_modules"));
gatherClosure(join(root, "desktop-tauri", "src-tauri", "resources", "node_modules"));

// 闭包内原生二进制实测告示（魔数判型：PE/Mach-O/ELF）——汇集即打，见上 ⚠ 平台来源
const nativeMagic = (file) => {
  const hex = readFileSync(file).subarray(0, 4).toString("hex");
  if (hex === "cffaedfe") return "Mach-O arm64 (darwin)";
  if (hex === "feedfacf") return "Mach-O x64 (darwin)";
  if (hex === "cafebabe") return "Mach-O fat (darwin)";
  if (hex.startsWith("4d5a")) return "PE (win32)";
  if (hex.startsWith("7f45")) return "ELF (linux)";
  return `unknown (${hex})`;
};
const nativeKind = nativeMagic(join(out, "scripts", "node_modules", "better-sqlite3", "prebuilds", prebuildName));
console.warn(`[native] 闭包 prebuilds/${prebuildName} = ${nativeKind}——v13 N-API 跨 node 档通用，但只保证 ${process.platform}-${process.arch} 可载（跨平台不通用）；Windows 发布由 CI desktop.yml 重建步在 win runner 现场汇集＋PE 形态闸兜底（#158）`);

// DL-P1-2（DEV-22 批 B·2026-11-28；E1 2026-12-10 语义翻新）：本地出包链 sqlite 闸
// ——CI 侧闸在 .github/workflows/desktop.yml，本地链（本脚本=deploy-web.sh/
// release-test.sh 唯一打包口）。三重（与 CI 同法）：
//   ① 当前构建 node 满足 better-sqlite3 v13 engines（node>=22）——原「ABI 档位
//     等值」（含 CC_DECK_EXPECT_ABI 覆盖口）随 v13 N-API 作废：二进制跨 node
//     大版本通用，dev 机 node 26 与 CI node 22 出的闭包同 binary 可用，档位差异
//     降级为环境漂移信号（build-info 烙印面仍记录）；低于 22 的 node 连 v13
//     安装支持面都不在，fail-fast。
//   ② 闭包二进制在当前 node 真实 dlopen+建表读写往返（:memory: 零残留）——语义
//     不变，仍是「本平台 prebuild 真可用」的最强实证（防坏件/错平台件进包）。
//     11-24 生产事故（闭包 ABI 115 vs 运行时 node 127 → ERR_DLOPEN_FAILED →
//     sqlite 恒降级 json 档）在 v13 下的对应形态=平台错配，仍由本闸拦截。
//   ③ 两发布形态闭包逐字节一致（插件 scripts/node_modules vs 桌面 resources/
//     node_modules）——防 gather 漂移（两份分别 rmSync 重建，理论上必一致，实证之）。
const nodeMajor = Number(process.versions.node.split(".")[0]);
if (!(nodeMajor >= 22)) {
  console.error(`ERR: [abi-gate] 当前构建 node ${process.versions.node} 不满足 better-sqlite3 v13 engines（node>=22）——切换 node（如 nvm use 22/26）后再打包（E1 语义：ABI 档位不再设闸，engines 为新地板）`);
  process.exit(1);
}
console.log(`[abi-gate] ① 构建节点 node ${process.versions.node} 满足 v13 engines>=22 ✓（ABI ${process.versions.modules} 仅烙印记录，N-API 下不设闸）`);
try {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const Database = req(join(out, "scripts", "node_modules", "better-sqlite3"));
  const db = new Database(":memory:");
  db.exec("create table abi_probe(x)");
  db.prepare("insert into abi_probe values (?)").run("ok");
  const back = db.prepare("select x from abi_probe").get();
  db.close();
  if (back?.x !== "ok") throw new Error(`读写往返值不符：${JSON.stringify(back)}`);
  console.log("[abi-gate] ② 闭包 dlopen+建表读写往返 ✓");
} catch (e) {
  console.error(`ERR: [abi-gate] 闭包 better-sqlite3 在当前 node 不可用（${e?.code || e?.message}）——prebuilds/${prebuildName} 坏件或平台失配（DL-P1-2/E1：npm ci 重装后再打包）`);
  process.exit(1);
}
const bsBin = (p) => readFileSync(join(p, "node_modules", "better-sqlite3", "prebuilds", prebuildName));
const cloPlug = bsBin(join(out, "scripts"));
const cloDesk = bsBin(join(root, "desktop-tauri", "src-tauri", "resources"));
if (!cloPlug.equals(cloDesk)) {
  console.error(`ERR: [abi-gate] 两发布形态闭包二进制不一致（gather 漂移——插件 scripts/ 与桌面 resources/ 的 prebuilds/${prebuildName} 逐字节比对失败）`);
  process.exit(1);
}
console.log(`[abi-gate] ③ 双闭包逐字节一致（prebuilds/${prebuildName}，${cloPlug.length} bytes）✓`);

console.log(`\n插件已打包到: ${out}`);
console.log("本地验证: claude plugin marketplace add <此目录绝对路径> && claude plugin install cc-deck@cc-deck-plugins");
