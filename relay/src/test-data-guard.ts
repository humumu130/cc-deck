// DL-P1-9（2026-11-27 夜间缺陷台账·测试隔离洞治根）：1122 夜生产库
// ~/.cc-deck/data/cc-deck.sqlite3 被多进程轮流「重灌」（INCIDENT-1122-prod-db-pollution：
// 约 200 个套件没钉读档、其中 60+ 会构造 SessionManager 或写 org 台账）。事故后承诺的
// 「fail-fast 硬闸」未落——本件就是那道闸。
//
// 判定（四条件同时成立即抛错拒跑）：
//   ① 测试语境（双通道，DEV-272＝DEV-269 审查转产）：
//      a) 文件名制：主入口脚本名匹配 test-*（relay/tests/test-*.ts 直跑、tsx/CI 同判）
//         ——生产 relay 入口是 src/index.ts，永不匹配；
//      b) 沙盒钉制：CCR_DATA_DIR/CCR_ORG_DIR/CCR_ARTIFACTS_DIR/CCR_TASKS_DIR 四键任一
//         值≠生产缺省（resolve 归一比较——isDataDirIsolated config.ts 同款约定）＝
//         进程声明了沙盒意图，即测试语境。动机（DEV-269 live 实证）：worker 取证探针
//         probe-dev269.ts（非 test-* 前缀）钉了 data/org 沙盒但漏钉 artifacts——
//         dispatch 归档链解析缺省 ~/.cc-deck/artifacts 直写生产，01:13-01:14 落了
//         9 个 dispatch-runs 目录（事后清理＋如实申报）。b 通道使这类「钉了部分沙盒
//         的非 test-* 脚本」的漏钉面在解析单点即拒跑，而非静默写生产。
//         刻意取「值≠缺省」而非「键在场」：生产内嵌 relay 显式 set
//         CCR_DATA_DIR=生产缺省同值（desktop relay_spawn_env/launchd plist 实形态，
//         config.ts:69 注释存证）——「键在场即武装」会武装生产进程＝生产事故；
//         「值等缺省＝无沙盒声明」与 isDataDirIsolated 的隔离判定完全同构。
//   ② 真实生产数据在场（P1-1 返修根修，2026-11-28）：生产家内存在**数据承载物**——
//      data/cc-deck.sqlite3、data/events.ndjson、org 记账文件（dispatch-log.ndjson/
//      org.json/projects.json/boards/等）。裸「目录存在」不行：CI runner 上被测代码会在
//      测试运行中把 ~/.cc-deck 自 mkdir 出来（ensureOrgDir org.ts 缺省创建点同族），
//      空壳家触发闸=误杀 test:boardv2（PR #162 CI 实锤）——空壳（空目录+CLAUDE.md 种子）
//      不是生产数据，不触发；
//      DEV-217（2026-12-07，DEV-214 F1 转产）第四口闸配套：artifacts 面纳入 marker——
//      ~/.cc-deck/artifacts 有真实内容（≥1 非隐藏条目）也算生产数据。盲区动机：只装
//      deliver 面、relay 数据未落的机器（artifacts-only 生产家）原先永不武装；且
//      test-org 曾经 appendDispatch 终态归档直写 ~/.cc-deck/artifacts/dispatch-runs/d1/*
//      （mtime 01:14:04→01:16:16 实锤）。空 artifacts 目录与纯 dotfile（.DS_Store）不算
//      （空壳教训同款）。marker 采用**按家冻结**口径（首判时刻定格，见下方冻结缓存
//      头注）：本进程自写的测试产物不当生产数据（CI 冷 HOME 恒静默）；跨进程残留的
//      产物（持久 HOME 上前次未钉套件所写）在后续进程首判时在场=武装；
//   ③ 解析结果落在生产家：dataDir/orgDir 解析值位于 ~/.cc-deck 之下（CCR_DATA_DIR
//      显式指向生产、或 orgDir 无隔离时的缺省 ~/.cc-deck/org、或插件 bundle 缺省）；
//   ④ 未显式豁免：CCR_TEST_PROD_DATA_OK=1（只读诊断/迁移工具的声明门——裸跑的
//      bench-*/probe-*（cc-bare.sh 剥 CCR_* 或本就无钉）不匹配 ① 任一通道，本就
//      不需要豁免；带非缺省钉却确需读生产的诊断走 ④ 豁免门声明）。
//
// 沙盒缺省（resolveDataDir 的 cwd/data、mkdtemp 夹具）不在 ~/.cc-deck 下——零波及：
// 既有钉档测试全部照常。设计取舍：闸放在解析单点（config.resolveDataDir/org.orgDir/
// artifacts.artifactsDir——DEV-217 第四口），不做测试文件逐个改造（296 个
// tests/test-*.ts 的机械翻新不减少任何风险面——单点闸一个不漏）。
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** 测试语境判定·通道 a（文件名制）：主入口脚本名形如 test-*.ts|tsx|mjs|cjs|js
 * （CI/本地直跑同判）。纯函数导出供测试直测。 */
export function looksLikeTestRunner(): boolean {
  const entry = process.argv[1] ?? "";
  const base = entry.replace(/\\/g, "/").split("/").pop() ?? "";
  return /^test-[^/]+\.(ts|tsx|mjs|cjs|js)$/i.test(base);
}

/** 沙盒钉面四键 → 生产缺省（与各解析单点缺省同源：config.resolveDataDir/org.orgDir/
 * artifacts.artifactsDir/read-mode resolveDirs）。 */
const SANDBOX_PIN_FACES: Array<{ key: string; def: () => string }> = [
  { key: "CCR_DATA_DIR", def: () => join(homedir(), ".cc-deck", "data") },
  { key: "CCR_ORG_DIR", def: () => join(homedir(), ".cc-deck", "org") },
  { key: "CCR_ARTIFACTS_DIR", def: () => join(homedir(), ".cc-deck", "artifacts") },
  { key: "CCR_TASKS_DIR", def: () => join(homedir(), ".claude", "tasks") },
];

/** 测试语境判定·通道 b（沙盒钉制，DEV-272）：四键任一**值≠生产缺省**（resolve 归一
 * 比较，isDataDirIsolated 同款约定）＝进程声明沙盒意图。部分钉同判（DEV-269 探针
 * 原形＝data+org 钉、artifacts 漏）；值等缺省不算（生产内嵌 relay 显式 set 同值形
 * 态不得武装）。纯函数导出供测试直测。 */
export function sandboxIntentDeclared(): boolean {
  for (const { key, def } of SANDBOX_PIN_FACES) {
    const v = process.env[key];
    if (v !== undefined && resolve(v) !== resolve(def())) return true;
  }
  return false;
}

/** 生产家边界：~/.cc-deck（数据面+org 面共用根）。 */
export function productionHome(): string {
  return join(homedir(), ".cc-deck");
}

/** org 面记账承载物清单：任一在场=真生产 org（台账/锚/项目表/板目录/值守/确认单）。
 * 刻意枚举而非「目录非空」——ensureOrgClaudeMd 的 CLAUDE.md 种子与被测代码 mkdir 的
 * 空壳不算生产数据（P1-1 返修：CI 自建家误杀根因）。 */
const ORG_DATA_MARKERS = [
  "dispatch-log.ndjson", // 派单台账（1122 污染面之一）
  "org.json",            // Leader 锚
  "projects.json",       // 项目/编制表
  "boards",              // 板文件目录
  "duty.json",           // 值守任命
  "confirms.json",       // 确认单
  "chain-audit.jsonl",   // 审计镜像
] as const;

/** 真实生产数据在场判定（P1-1 返修根修）：home 参数化供测试直测（缺省=真实生产家）。
 * 数据面 sqlite 库或 events 流在，或 org 面记账承载物任一在，或 artifacts 面有真实
 * 内容（DEV-217）→ true；空壳家（被测代码 CI 上自 mkdir 的空目录/CLAUDE.md 种子）
 * → false。 */
export function productionDataPresent(home: string = productionHome()): boolean {
  try {
    if (existsSync(join(home, "data", "cc-deck.sqlite3"))) return true;
    if (existsSync(join(home, "data", "events.ndjson"))) return true;
    for (const m of ORG_DATA_MARKERS) {
      if (existsSync(join(home, "org", m))) return true;
    }
    if (artifactsContentPresentFrozen(home)) return true;
  } catch {
    return false; // 判定失败保守放行（闸静默——不拦沙盒是底线）
  }
  return false;
}

/** artifacts 面承载物判定（DEV-217 第四口闸配套）：~/.cc-deck/artifacts 下有至少一个
 * 非隐藏条目=真生产产物在场（deliver 投递/dispatch 归档写的真东西——自由投递区，
 * 刻意不枚举文件名）。空目录与纯 dotfile（.DS_Store 等）不算——P1-1 空壳教训同款：
 * CI 上被测代码/系统杂物自建的壳不是生产数据。 */
function artifactsContentPresent(home: string): boolean {
  try {
    return readdirSync(join(home, "artifacts")).some((name) => !name.startsWith("."));
  } catch {
    return false; // 目录不存在（常态：无 artifacts 面的机器/CI 冷 HOME）
  }
}

/** artifacts marker 冻结缓存（DEV-217）：verdict 按家根在**首次判定时刻**冻结。
 * 动机：归档链自身会往 artifacts 写内容（dispatch-run-archive 每次归档解析两次
 * runDir、先写切片再写 stats）——活体判定会把「本进程刚写的测试产物」当生产数据，
 * 同一次归档内第二次解析即自武装（CI 空 HOME 恒绿破防）。冻结口径＝「进程首判前
 * 就在场的才算生产数据」：真生产机（数据先于测试存在）首判即真、全程武装；CI 冷
 * HOME 首判假、本进程内恒静默。data/org/sqlite marker 保持活体判定（DL-P1-9 既有
 * 语义零改动）——替身家测试段（HOME 覆写）各自首判各自冻结，互不串味。 */
const artifactsMarkerFrozen = new Map<string, boolean>();

function artifactsContentPresentFrozen(home: string): boolean {
  const key = resolve(home);
  let verdict = artifactsMarkerFrozen.get(key);
  if (verdict === undefined) {
    verdict = artifactsContentPresent(home);
    artifactsMarkerFrozen.set(key, verdict);
  }
  return verdict;
}

/** 闸错识别（DEV-217）：归档面「尽力而为」catch 需要区分 IO 降级与硬闸拒跑——后者
 * rethrow 保持 fail-fast（warn 后静默跳归档=漏钉无感、与咽喉前置口径矛盾）。 */
export function isTestProdGuardError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("[test-data-guard]");
}

function insideProduction(dir: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const home = norm(productionHome());
  return (norm(dir) + "/").startsWith(home + "/") || norm(dir) === home;
}

/** 硬闸本体：测试语境（①双通道） × 真实生产数据在场 × 路径落生产家 × 未豁免 → 抛错
 * （fail-fast，不带任何写动作）。what/resolved 仅用于报错定位（"dataDir"/"orgDir" + 解析值）。
 * 「真实生产数据在场」条件（productionDataPresent）：开发机有生产安装——闸生效，
 * 未钉档即拒跑；CI 自建空壳家——闸静默（P1-1 返修：原裸 existsSync 误杀 boardv2）。 */
export function assertTestNotTouchingProd(what: string, resolved: string): void {
  if (process.env.CCR_TEST_PROD_DATA_OK === "1") return;
  if (!looksLikeTestRunner() && !sandboxIntentDeclared()) return;
  if (!productionDataPresent()) return;
  if (!insideProduction(resolved)) return;
  throw new Error(
    `[test-data-guard] 测试进程解析${what}到生产数据面：${resolved}——1122 生产库污染事故的复发通道，拒跑。` +
      `触发通道：${looksLikeTestRunner() ? "test-* 文件名" : "非缺省沙盒钉（CCR_* 值≠生产缺省）"}。` +
      `测试请钉 CCR_DATA_DIR/CCR_ORG_DIR/CCR_ARTIFACTS_DIR/CCR_TASKS_DIR 四键到沙盒（mkdtemp 或 tests/test-lib.ts 的 pinSandbox）；确需读生产数据的诊断工具请 scripts/cc-bare.sh 裸跑（剥 CCR_*）或显式 CCR_TEST_PROD_DATA_OK=1。`,
  );
}

/** hygiene3（DEV-206＝DEV-201 反方路 P3-新①）：用户家配置面边界——~/.claude（Claude
 * Code 用户真实配置：settings.json/CLAUDE.md 等）。与生产家 ~/.cc-deck 分立的第二
 * 边界：agent-teams on 写口（session-manager orgAction）落点是用户家而非生产家，
 * insideProduction 够不着，需本边界镜像。 */
function insideUserClaude(dir: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = norm(join(homedir(), ".claude"));
  return (norm(dir) + "/").startsWith(root + "/") || norm(dir) === root;
}

/** 用户家配置面硬闸：assertTestNotTouchingProd 同款四条件语义镜像（①双通道测试语境
 * × ②生产数据在场 × ③落 ~/.claude × ④未豁免 → 抛）。②沿用 productionDataPresent
 *（~/.cc-deck 数据标记）：有真生产安装的机器=真用户在用 Claude Code（~/.claude 是
 * 真配置面）；CI 空壳家静默——P1-1 同款防误杀（agent-teams on 写口自身会在 CI 首跑
 * 物化 ~/.claude/settings.json，裸「文件存在」判定会二次跑误杀）。 */
export function assertTestNotTouchingUserClaude(what: string, resolved: string): void {
  if (process.env.CCR_TEST_PROD_DATA_OK === "1") return;
  if (!looksLikeTestRunner() && !sandboxIntentDeclared()) return;
  if (!productionDataPresent()) return;
  if (!insideUserClaude(resolved)) return;
  throw new Error(
    `[test-data-guard] 测试进程解析${what}到用户家配置面：${resolved}——测试语境写真用户 ~/.claude（agent-teams on 写口，DEV-201 P3-新①），拒写。` +
      `触发通道：${looksLikeTestRunner() ? "test-* 文件名" : "非缺省沙盒钉（CCR_* 值≠生产缺省）"}。` +
      `测试请钉 CCR_ORG_DIR 到沙盒（写口自动落 org 目录镜像）；确需写真用户家的诊断工具请 scripts/cc-bare.sh 裸跑（剥 CCR_*）或显式 CCR_TEST_PROD_DATA_OK=1。`,
  );
}
