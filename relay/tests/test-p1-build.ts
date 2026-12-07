// #018-P1b build-plugin 三产物统一生成测试。
// 断言面：三产物存在且非空、Web 副本 byte-identical 同源、两份 relay.mjs SHA256 一致
// （018 :424/:654 DoD）、插件版本同步（plugin.json=marketplace.json）、Web 副本 </html>
// 收尾结构闸、构建幂等（测试内连跑两次构建，第二次前后产物快照零 diff——可重复执行
// 不漂移）。跑本测试会执行 build-plugin.mjs 刷新产物（产物本就是生成物，刷新即同步）。
// 直跑：env -u CCR_ORG_DIR node --import tsx/esm tests/test-p1-build.ts（npm 腿 test:p1-build
// ＝cc-bare.sh 同命令包装，DEV-259 注册）。
// DEV-259（matrix 注册前置）：静态面**先构建后断言**——DEV-44 产物出 git 后新检出零
// 产物，先断言必 ENOENT 红（新 worktree 实证 4/5）；首跑兼作自举，套件冷/热检出自包含，
// 断言语义不变（产物面=刚构建态）。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pluginBundle = join(root, "cc-plugins", "plugins", "cc-deck", "scripts", "relay.mjs");
const desktopBundle = join(root, "desktop-tauri", "src-tauri", "resources", "relay.mjs");
const webSrc = join(root, "web-console", "index.html");
const webCopy = join(root, "cc-plugins", "plugins", "cc-deck", "web-console", "index.html");
// M13-7 增量：单源复制清单的其余副本也锁一致性（copy 有、断言此前只锁 index.html 一件）
const pairedCopies: [string, string][] = [
  ["web-console/nacl.js", "web-console/nacl.js"],
  ["web-console/qr.js", "web-console/qr.js"],
  ["mobile/index.html", "mobile/index.html"],
].map(([from, to]) => [join(root, from), join(root, "cc-plugins", "plugins", "cc-deck", to)]);
const pluginJsonPath = join(root, "cc-plugins", "plugins", "cc-deck", ".claude-plugin", "plugin.json");
const mktPath = join(root, ".claude-plugin", "marketplace.json");

let pass = 0;
let fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
function sha256(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}
function snapshot(): Record<string, string> {
  return {
    pluginBundle: sha256(pluginBundle),
    desktopBundle: sha256(desktopBundle),
    webCopy: sha256(webCopy),
    mkt: sha256(mktPath),
  };
}
async function runBuild(): Promise<void> {
  await execFileP("node", ["scripts/build-plugin.mjs"], { cwd: join(root, "relay") });
}

// ---- 自举构建（DEV-259：见文件头注——新检出零产物先造出来） ----
console.log("#018-P1b build-plugin 三产物");
try {
  await runBuild();
} catch (e) {
  ok(false, "自举构建异常（ABI 闸/构建链）：" + (e as Error).message);
}

// ---- 静态面（在产物已生成态验证） ----
try {
  for (const [label, p] of [["插件 bundle", pluginBundle], ["desktop bundle", desktopBundle], ["Web 副本", webCopy]] as const) {
    ok(statSync(p).isFile() && statSync(p).size > 0, `${label}存在且非空（${(statSync(p).size / 1024 / 1024).toFixed(1)}MB）`);
  }
  ok(statSync(pluginBundle).size > 1024 * 1024 && statSync(desktopBundle).size > 1024 * 1024,
    "两份 relay.mjs 均为 MB 级真 bundle（防空拷/占位文件）");

  const src = readFileSync(webSrc);
  const copy = readFileSync(webCopy);
  ok(src.equals(copy), "Web 副本与 web-console/index.html byte-identical（单源复制）");
  ok(readFileSync(webCopy, "utf-8").trimEnd().endsWith("</html>"), "Web 副本 </html> 收尾（完整非截断）");
  // M13-7 增量：其余静态资源副本一致性（nacl/qr/mobile 壳——漂移=插件网页端 503 同坑 #150）
  for (const [from, to] of pairedCopies) {
    ok(readFileSync(from).equals(readFileSync(to)), `副本一致：${to.split("cc-plugins/")[1]} ≡ 源`);
  }

  ok(sha256(pluginBundle) === sha256(desktopBundle), "两份 relay.mjs SHA256 一致（018 :654 DoD）");
  // M13-7 增量：M13 面随 bundle 带入特征锁（防「新面落库忘重打」——实测抓到过 10-05 stale
  // 产物：同 hash 一致地旧，delta 投影发射面缺席。esbuild 无 minify，标识符/串字面量保留）
  const bundleText2 = readFileSync(pluginBundle, "utf-8");
  ok(bundleText2.includes("projection_v2") && bundleText2.includes("entity_refs"),
    "bundle 携 M13 delta 投影发射面（projection_v2 信号位+entity_refs 差分键）");

  const pluginVer = JSON.parse(readFileSync(pluginJsonPath, "utf-8")).version;
  const mkt = JSON.parse(readFileSync(mktPath, "utf-8"));
  const mktVer = (mkt.plugins as { name: string; version: string }[]).find((p) => p.name === "cc-deck")?.version;
  ok(pluginVer === mktVer, `插件版本同步（plugin.json ${pluginVer} = marketplace.json ${mktVer}）`);

  const bundleText = readFileSync(pluginBundle, "utf-8");
  ok(/schema_version:\s*1\b/.test(bundleText), "bundle 内联 SNAPSHOT_SCHEMA_VERSION=1（快照协议在）");
} catch (e) {
  ok(false, "静态面读取异常：" + (e as Error).message);
}

// ---- 幂等面（再跑一次构建，前后快照零 diff；首跑已作自举，见文件头注） ----
try {
  const before = snapshot();
  await runBuild(); // 第二跑：可重复执行验证
  const after = snapshot();
  for (const key of Object.keys(before)) {
    ok(before[key] === after[key], `幂等：第二跑前后 ${key} 零变化`);
  }
} catch (e) {
  ok(false, "构建执行异常：" + (e as Error).message);
}

const total = pass + fail;
console.log(`P1 build: ${pass}/${total}`);
process.exit(fail === 0 ? 0 : 1);
