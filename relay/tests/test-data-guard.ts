// DL-P1-9 测试隔离硬闸专项（2026-11-27 夜间缺陷台账）：1122 夜生产库
// ~/.cc-deck/data/cc-deck.sqlite3 被多进程轮流重灌（约 200 套件没钉读档、60+ 构造
// SessionManager/写 org 台账）——事故承诺的 fail-fast 硬闸本件落地并断言。
// 判定要素：①test-* 主入口 ②生产家 ~/.cc-deck 在场 ③解析值落生产家 ④未豁免。
// 本机（开发机，有生产安装）跑即真闸；CI（无生产安装）自动静默——断言用注入的
// 假 homedir 边界（guard 的 productionHome 只进 assert 的字符串比对，测试里直调
// 纯函数+临时 argv/豁免变量构造四条件，不真写生产）。
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { looksLikeTestRunner, productionHome, productionDataPresent, assertTestNotTouchingProd } from "../src/test-data-guard.js";
import { pinSandbox } from "./test-lib.js";

let pass = 0, fail = 0;
const assert = (c: unknown, name: string) => { if (c) { pass++; console.log("  ok - " + name); } else { fail++; console.log("FAIL: " + name); } };
const throws = (fn: () => void): boolean => { try { fn(); return false; } catch { return true; } };

const preArtEnv = process.env.CCR_ARTIFACTS_DIR; // ⑥ 条件钉语义断言基线（外层预设非生产钉时 pinSandbox 尊重不劫持）
const ROOT = pinSandbox("data-guard");

// ---------- ① 测试语境判定 ----------
{
  const realArgv1 = process.argv[1];
  assert(looksLikeTestRunner() === true, "① 本文件（test-data-guard.ts）自身匹配测试语境");
  process.argv[1] = "/x/y/src/index.ts";
  assert(looksLikeTestRunner() === false, "① 生产入口 src/index.ts 不匹配");
  process.argv[1] = "/x/y/scripts/bench-read-mode.ts";
  assert(looksLikeTestRunner() === false, "① bench-*/probe-* 诊断工具不匹配（读生产合法，无需豁免）");
  process.argv[1] = "/x/y/tests/test-foo.mjs";
  assert(looksLikeTestRunner() === true, "① mjs/js 形态同判");
  process.argv[1] = realArgv1;
}

// ---------- ② 沙盒路径零波及（钉档测试照常） ----------
{
  assert(!throws(() => assertTestNotTouchingProd("dataDir", join(ROOT, "data"))), "② 沙盒 dataDir 不拦（钉档测试零波及）");
  assert(!throws(() => assertTestNotTouchingProd("orgDir", "/private/tmp/anything-org")), "② 任意非生产家路径不拦");
}

// ---------- ③ 生产家路径拦截（本机有生产数据时真闸；CI 形态字符串面构造） ----------
{
  // ③a P1-1 返修根修判据直测：productionDataPresent(home 参数化)——空壳家（CI 被
  // 测代码自 mkdir 的形态）不算生产数据，真记账承载物才算
  {
    const fake = mkdtempSync(join(tmpdir(), "dg-fakehome-"));
    assert(productionDataPresent(fake) === false, "③a① 空壳家（连目录都没有）不算生产数据");
    mkdirSync(join(fake, "org"), { recursive: true });
    assert(productionDataPresent(fake) === false, "③a② 空org目录（ensureOrgDir 自 mkdir 形态）不算");
    writeFileSync(join(fake, "org", "CLAUDE.md"), "seed");
    assert(productionDataPresent(fake) === false, "③a③ CLAUDE.md 种子（ensureOrgClaudeMd 形态）不算——CI 误杀根因排除");
    writeFileSync(join(fake, "org", "dispatch-log.ndjson"), "{}");
    assert(productionDataPresent(fake) === true, "③a④ org 记账文件在（台账）算生产数据");
    rmSync(join(fake, "org", "dispatch-log.ndjson"));
    mkdirSync(join(fake, "data"), { recursive: true });
    assert(productionDataPresent(fake) === false, "③a⑤ 空data目录不算");
    writeFileSync(join(fake, "data", "cc-deck.sqlite3"), "");
    assert(productionDataPresent(fake) === true, "③a⑥ 生产 sqlite 库在算（1122 污染面）");
    // ③a⑦~⑪（DEV-217）artifacts 面 marker：真内容算、空壳/dotfile 不算、首判后写入
    // 不自武装（冻结语义——CI 恒绿机制）。冻结=verdict 在**首次判定时刻**按家冻结，
    // 故「内容算」用例必须在首判**前**备好内容（独立新家；本 fake 家首判已在 ③a①
    // 冻结，不能复用）。
    {
      const fakeArt = mkdtempSync(join(tmpdir(), "dg-fakehome-art-"));
      mkdirSync(join(fakeArt, "artifacts"), { recursive: true });
      writeFileSync(join(fakeArt, "artifacts", ".DS_Store"), "junk");
      writeFileSync(join(fakeArt, "artifacts", "dispatch-runs"), "junk");
      assert(productionDataPresent(fakeArt) === true, "③a⑨ artifacts 真内容算（DEV-217：deliver-only 生产家盲区闭口；dotfile 不算所以先备内容再首判）");
      rmSync(fakeArt, { recursive: true, force: true });
      const fakeEmpty = mkdtempSync(join(tmpdir(), "dg-fakehome-empty-"));
      mkdirSync(join(fakeEmpty, "artifacts"), { recursive: true });
      assert(productionDataPresent(fakeEmpty) === false, "③a⑦ 空artifacts目录不算（自 mkdir 壳——P1-1 口径同款）");
      writeFileSync(join(fakeEmpty, "artifacts", ".DS_Store"), "junk");
      assert(productionDataPresent(fakeEmpty) === false, "③a⑧ 纯dotfile（.DS_Store）不算");
      // 冻结语义锚：首判（空）后再写内容，本进程内恒 false——归档链自写的测试产物
      // 不当生产数据（dispatch-run-archive 单次归档内先写切片再写 stats 的自武装已由
      // dir 单次解析消掉，本锚锁「多次归档/跨段」面）
      writeFileSync(join(fakeEmpty, "artifacts", "w-anything.md"), "receipt");
      assert(productionDataPresent(fakeEmpty) === false, "③a⑪ 首判后写入不自武装（冻结——CI 空 HOME 恒绿机制；真生产机数据先于进程存在，不受影响）");
      rmSync(fakeEmpty, { recursive: true, force: true });
      // 纯 dotfile 活体断言（review P2）：内容备好再首判——dotfile 过滤独立于冻结口径验证
      const fakeDot = mkdtempSync(join(tmpdir(), "dg-fakehome-dot-"));
      mkdirSync(join(fakeDot, "artifacts"), { recursive: true });
      writeFileSync(join(fakeDot, "artifacts", ".DS_Store"), "junk");
      assert(productionDataPresent(fakeDot) === false, "③a⑫ 纯 dotfile（.DS_Store）家首判即 false（活体断言——非隐藏条目才算内容）");
      rmSync(fakeDot, { recursive: true, force: true });
    }
    rmSync(fake, { recursive: true, force: true });
  }
  const prodHasData = productionDataPresent();
  const prodData = join(productionHome(), "data");
  if (prodHasData) {
    assert(throws(() => assertTestNotTouchingProd("dataDir", prodData)), "③b 测试语境解析生产 dataDir → 抛错拒跑（本机生产数据在场的真闸）");
    assert(throws(() => assertTestNotTouchingProd("orgDir", join(productionHome(), "org"))), "③b 生产 orgDir 同拦（台账/板文件污染面）");
    const err = (() => { try { assertTestNotTouchingProd("dataDir", prodData); return null; } catch (e) { return e as Error; } })();
    assert(!!err && err.message.includes("1122") && err.message.includes("CCR_DATA_DIR"), "③b 报错带事故锚+整改指引（可排障不猜谜）");
  } else {
    // CI 形态：无真实生产数据——闸静默（未钉档套件维持现状，CI 不红）
    assert(!throws(() => assertTestNotTouchingProd("dataDir", prodData)), "③b 生产数据不在场（CI/空壳家）静默——不误伤");
  }
  assert(prodHasData === productionDataPresent(join(homedir(), ".cc-deck")), "③b 判定与真实 homedir 一致（无注入漂移）");
}

// ---------- ④ 豁免门 ----------
{
  const prodData = join(productionHome(), "data");
  process.env.CCR_TEST_PROD_DATA_OK = "1";
  const waived = !throws(() => assertTestNotTouchingProd("dataDir", prodData));
  delete process.env.CCR_TEST_PROD_DATA_OK;
  assert(waived, "④ CCR_TEST_PROD_DATA_OK=1 显式豁免（只读诊断声明门）");
}

// ---------- ⑤ 接线源码锚（解析单点两处挂闸） ----------
{
  const cfg = (await import("node:fs")).readFileSync(join(process.cwd(), "src", "config.ts"), "utf8");
  assert(cfg.includes('assertTestNotTouchingProd("dataDir", d)'), "⑤ resolveDataDir 挂闸（data 面）");
  const org = (await import("node:fs")).readFileSync(join(process.cwd(), "src", "org.ts"), "utf8");
  assert(org.includes('assertTestNotTouchingProd("orgDir", prod)'), "⑤ orgDir 缺省分支挂闸（org 面）");
  assert(org.includes('assertTestNotTouchingProd("orgDir", process.env.CCR_ORG_DIR)'), "⑤ 显式 CCR_ORG_DIR 指生产同样拦");
  // hygiene4（DEV-203 反方 P2/P3 转产）：org 家族末两个无闸旋钮收口——行为锚在
  // tests/test-org.ts DEV-207 节（替身生产家真判），此处锁接线（摘闸=红）。
  assert(org.includes('assertTestNotTouchingProd("orgDir", dir)'), "⑤ orgDir 隔离分支挂闸（hygiene4 件②——CCR_DATA_DIR 钉错位置形态）");
  assert(org.includes('assertTestNotTouchingProd("ensureOrgCli", target)'), "⑤ ensureOrgCli 显式/隔离分支挂闸（hygiene4 件①②）");
  // DEV-217：第四口（artifacts 面）两锚——artifactsDir 解析单点 + appendDispatch 咽喉
  // 前置（archiveDispatchTerminal 尽力而为语义会吞闸错，咽喉前置使 violations 穿出）。
  const art = (await import("node:fs")).readFileSync(join(process.cwd(), "src", "artifacts.ts"), "utf8");
  assert(art.includes('assertTestNotTouchingProd("artifactsDir", d)'), "⑤ artifactsDir 挂闸（第四口——DEV-214 F1 转产）");
  assert(org.includes("artifactsDir();"), "⑤ appendDispatch 终态钩子咽喉前置解析 artifactsDir()（闸错穿出吞错面）");
}

// ---------- ⑥ pinSandbox 标准入口 ----------
{
  assert(existsSync(join(ROOT, "data")) && existsSync(join(ROOT, "org")) && existsSync(join(ROOT, "tasks")), "⑥ pinSandbox 建 data/org/tasks 三沙盒目录");
  assert(process.env.CCR_DATA_DIR === join(ROOT, "data") && process.env.CCR_ORG_DIR === join(ROOT, "org") && process.env.CCR_TASKS_DIR === join(ROOT, "tasks"), "⑥ 三变量钉档到位（tasks 钉＝DEV-130 P2-3）");
  // 绝对路径形态硬闸（mech-wtlock-envms-guard 件3，w-exit-finally-hygiene 遗留#6 延伸）：
  // 钉档值必须绝对路径——字符串 "undefined"（P2-2 活证据：prevOrg=undefined 裸赋值穿
  // orgDir() 落 relay/undefined/dispatch-queue.json）与相对路径均非绝对，任一穿透在闸面
  // 即红，不等运行期错落数据才发现。
  assert(isAbsolute(process.env.CCR_DATA_DIR ?? ""), '⑥ CCR_DATA_DIR 钉档必须绝对路径（防 "undefined"/相对路径穿透——P2-2）');
  assert(isAbsolute(process.env.CCR_ORG_DIR ?? ""), '⑥ CCR_ORG_DIR 钉档必须绝对路径（P2-2：prevOrg=undefined 裸赋值曾穿 orgDir() 落 relay/undefined/）');
  assert(isAbsolute(process.env.CCR_TASKS_DIR ?? ""), '⑥ CCR_TASKS_DIR 钉档必须绝对路径（防 "undefined"/相对路径穿透——P2-2）');
  // 无条件覆盖（DEV-130 P2-3）：外层残留的生产指向值必须被沙盒重钉，而非「显式优先」放行
  const savedData = process.env.CCR_DATA_DIR, savedOrg = process.env.CCR_ORG_DIR, savedTasks = process.env.CCR_TASKS_DIR;
  process.env.CCR_DATA_DIR = "/nonexistent/prod-data";
  process.env.CCR_ORG_DIR = "/nonexistent/prod-org";
  process.env.CCR_TASKS_DIR = "/nonexistent/prod-tasks";
  const ROOT2 = pinSandbox("data-guard-override");
  assert(process.env.CCR_DATA_DIR === join(ROOT2, "data") && process.env.CCR_ORG_DIR === join(ROOT2, "org") && process.env.CCR_TASKS_DIR === join(ROOT2, "tasks"), "⑥ 无条件覆盖：残留生产指向 env 被沙盒重钉（P2-3）");
  rmSync(ROOT2, { recursive: true, force: true });
  process.env.CCR_DATA_DIR = savedData; process.env.CCR_ORG_DIR = savedOrg; process.env.CCR_TASKS_DIR = savedTasks;
  // 第四钉（DEV-217）：条件覆盖语义三态——未设→钉；指生产家→强制重钉（P2-3 口径
  // 保留）；已钉非生产绝对路径→尊重不劫持（套件自建夹具先设形态，覆盖会搬走断言根）。
  const savedArt = process.env.CCR_ARTIFACTS_DIR;
  assert(process.env.CCR_ARTIFACTS_DIR === join(ROOT, "artifacts") || (preArtEnv !== undefined && process.env.CCR_ARTIFACTS_DIR === preArtEnv && isAbsolute(preArtEnv)), "⑥ 第四钉：CCR_ARTIFACTS_DIR 随 pinSandbox 钉到沙盒（DEV-217；外层预设非生产绝对钉时按条件覆盖语义尊重——不假红）");
  process.env.CCR_ARTIFACTS_DIR = "/nonexistent/suite-owned-art";
  const ROOT3 = pinSandbox("data-guard-art-respect");
  assert(process.env.CCR_ARTIFACTS_DIR === "/nonexistent/suite-owned-art", "⑥ 既有非生产钉尊重不劫持（套件自建 mkdtemp 夹具先设形态）");
  rmSync(ROOT3, { recursive: true, force: true });
  process.env.CCR_ARTIFACTS_DIR = join(homedir(), ".cc-deck", "artifacts");
  const ROOT4 = pinSandbox("data-guard-art-repin");
  assert(process.env.CCR_ARTIFACTS_DIR === join(ROOT4, "artifacts"), "⑥ 残留生产指向值强制重钉（P2-3 口径在 artifacts 面保留）");
  rmSync(ROOT4, { recursive: true, force: true });
  if (savedArt === undefined) delete process.env.CCR_ARTIFACTS_DIR; else process.env.CCR_ARTIFACTS_DIR = savedArt;
}

// ---------- ⑦ read-mode 存储入口闸（DEV-127 审查 P2-1 补位，DEV-136） ----------
{
  const rm = (await import("node:fs")).readFileSync(join(process.cwd(), "src", "storage", "read-mode.ts"), "utf8");
  assert(rm.includes('assertTestNotTouchingProd("dataDir", dirs.dataDir)'), "⑦ ensureStore 家族入口挂闸（第三个解析消费面——read-mode 导入通道）");
  const prodHasData2 = productionDataPresent();
  if (prodHasData2) {
    // 本机真闸面：直调 ensureStore 带生产 orgDir → 抛错拒跑（闸在 open 建库之前，无落库副作用）
    const { ensureStore, ensureStoreQuiet } = await import("../src/storage/read-mode.js");
    assert(throws(() => ensureStore({ dataDir: join(ROOT, "data"), orgDir: join(productionHome(), "org"), tasksDir: join(ROOT, "tasks") })), "⑦ 测试进程 ensureStore 解析生产 orgDir → 抛错拒跑（导入通道封口）");
    assert(throws(() => ensureStoreQuiet({ dataDir: join(productionHome(), "data"), orgDir: join(ROOT, "org"), tasksDir: join(ROOT, "tasks") })), "⑦ ensureStoreQuiet 生产 dataDir 同拦（1122 污染面）");
    // 沙盒 dirs 直调零波及（钉档存储测试照常——test-c4/test-storage 族形态）
    assert(!throws(() => ensureStoreQuiet({ dataDir: join(ROOT, "data"), orgDir: join(ROOT, "org"), tasksDir: join(ROOT, "tasks") })), "⑦ 沙盒 dirs 三值全隔离 → 闸静默（存储测试零波及）");
  } else {
    console.log("  ok - ⑦ CI 形态（无生产数据）闸静默——沙盒面由 ②/⑥ 覆盖");
  }
}

// ---------- ⑧ artifactsDir 第四口闸真机/CI 双形态（DEV-217，DEV-214 F1 转产） ----------
{
  const { artifactsDir } = await import("../src/artifacts.js");
  const savedArt = process.env.CCR_ARTIFACTS_DIR;
  delete process.env.CCR_ARTIFACTS_DIR;
  if (productionDataPresent()) {
    // 本机真闸面：缺省解析=~/.cc-deck/artifacts（生产家内）→ 抛错拒跑
    assert(throws(() => artifactsDir()), "⑧ 测试语境缺省 artifactsDir → 抛错拒跑（第四口：本机生产数据在场真闸——test-org d1 污染通道封死）");
    process.env.CCR_ARTIFACTS_DIR = join(productionHome(), "artifacts", "sub");
    assert(throws(() => artifactsDir()), "⑧ 显式 CCR_ARTIFACTS_DIR 指生产家同拦（org.ts:124 同款镜像）");
    const err = (() => { try { delete process.env.CCR_ARTIFACTS_DIR; artifactsDir(); return null; } catch (e) { return e as Error; } })();
    assert(!!err && err.message.includes("CCR_ARTIFACTS_DIR"), "⑧ 报错整改指引含 CCR_ARTIFACTS_DIR（可排障不猜谜）");
  } else {
    // CI 形态：无生产数据——闸静默，缺省解析照常返回（artifactsDir 纯解析无 mkdir 副作用）
    assert(!throws(() => artifactsDir()) && artifactsDir() === join(productionHome(), "artifacts"), "⑧ CI 形态（无生产数据）缺省解析静默返回——不误伤");
  }
  if (savedArt === undefined) delete process.env.CCR_ARTIFACTS_DIR; else process.env.CCR_ARTIFACTS_DIR = savedArt;
}

rmSync(ROOT, { recursive: true, force: true });
console.log(`\n== test-data-guard 汇总：${pass} ok / ${fail} FAIL ==`);
if (fail > 0) process.exit(1);
void fileURLToPath; // 保留 import 占位（路径工具一致性）
