// orgckpt-P2（DEV-277）：commit→重灌崩溃窗探针＋持久 intent 标记行为锁。
//
//   病面（night-reviewer DEV-268 审查 P2）：org 写口 in-tx 路径 ck 随事务 commit 落库后、
//   消费口（resyncOrgDomainsAfterCommit）同步重灌前，进程被硬杀（SIGKILL/断电——同一
//   JS turn 两条同步语句之间的毫秒级窗）→ ck 已匹配＋行未落库 → P0 形态残留，直到下一次
//   任意 org 写口成功（强自愈）或源变更。修=in-tx 持久 intent 标记（org_resync_pending
//   表，与 ck 同事务原子落库）＋boot 冷路径（importAllForShadow org 步）见标即
//   forceRescan 补刀。
//
//   §A 源码锚：标记写/清/消费三线接线在场（漏一个=修一半）
//   §B 进程内仿真：in-tx 推 ck+commit 后丢弃进程态（resetReadModeForTest=死亡等价）→
//      残留态断言（ck 匹配+行缺+标在场）→ ensureStore 冷路径 boot → 自愈+清标；
//      裸写面（无事务）标先于 ck+重灌后清标；json 档零参与；失败留标重试（EISDIR 注入）
//   §C 真硬杀双进程探针：child 注入 killing driver（prepare 见 import_checkpoint INSERT
//      打标＋exec("COMMIT") 真提交后 SIGKILL 自杀——撞点=「commit 落 ck 后、重灌前」的
//      精确窗首），重启面（新进程=新模块态）断言文件有新卡+ck 匹配+库无新卡 → boot 导入
//      管线 → 新卡落库（无需等下一次 org 写）
//
// 直跑：cd relay && env -u CCR_ORG_DIR -u CCR_DATA_DIR -u CCR_PORT npx tsx tests/test-orgckpt-p2.ts
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, rmSync as rmF, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
function assert(cond: boolean, name: string): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}`); }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = join(HERE, "..");
const TSX_CLI = join(RELAY_DIR, "node_modules", "tsx", "dist", "cli.mjs");
const PROBE_TITLE = "crash-window-probe-dev277";
const SIM_TITLE = "sim-crash-card-dev277";
const BARE_TITLE = "bare-write-card-dev277";

/** org_resync_pending 行数（修前无表 → -1，红面可读不炸）。 */
function markerCount(sqlite: { query: <T>(sql: string, params?: unknown[]) => T[] }): number {
  try {
    return sqlite.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_resync_pending")[0]?.n ?? -1;
  } catch {
    return -1;
  }
}

// ---------- 子进程模式（argv[2] 分发） ----------
if (process.argv[2]?.startsWith("--child-")) {
  void childMain(process.argv[2].slice("--child-".length));
} else {
  void main();
}

async function childMain(mode: string): Promise<void> {
  const orgDir = process.env.CCR_ORG_DIR as string;
  const dataDir = process.env.CCR_DATA_DIR as string;

  if (mode === "setup") {
    // 初轮导入：建面（org.json 空 leader + projects/confirms 空账）→ ck 落库
    const { ensureStore, resolveDirs, flushShadowImportForTest } = await import("../src/storage/read-mode.js");
    const port = ensureStore(resolveDirs({ dataDir, orgDir }));
    await flushShadowImportForTest(dataDir);
    const n = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm")[0]?.n ?? -1;
    console.log(`SETUP_OK org_confirm=${n}`);
    return;
  }

  if (mode === "crash") {
    // 注入 killing driver：携 ck 的事务 COMMIT 真提交后 SIGKILL 自杀（窗首撞点）
    const { resetSqliteDriverForTest } = await import("../src/storage/sqlite.js");
    const requireCjs = createRequire(import.meta.url);
    const Real = requireCjs("better-sqlite3") as new (path: string, opts?: unknown) => unknown & {
      prepare: (sql: string) => unknown; exec: (sql: string) => unknown;
    };
    const wrapDb = (db: {
      prepare: (sql: string) => unknown; exec: (sql: string) => unknown;
      [k: string]: unknown;
    }): unknown => {
      let txSawCk = false;
      const get = (target: typeof db, prop: string): unknown => {
        if (prop === "prepare") {
          return (sql: string): unknown => {
            if (/INSERT\s+INTO\s+import_checkpoint/i.test(sql)) txSawCk = true;
            return target.prepare(sql);
          };
        }
        if (prop === "exec") {
          return (sql: string): unknown => {
            if (/^\s*BEGIN/i.test(sql)) txSawCk = false;
            const r = target.exec(sql);
            if (/^\s*COMMIT/i.test(sql) && txSawCk) {
              console.error("[probe] 撞点命中：携 ck 的事务已 COMMIT（重灌前）→ SIGKILL 自杀");
              process.kill(process.pid, "SIGKILL");
            }
            return r;
          };
        }
        const v = (target as Record<string, unknown>)[prop];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      };
      return new Proxy(db, { get: (t, p) => get(t, String(p)) });
    };
    const killingCtor = function (this: unknown, path: string, opts?: unknown): unknown {
      return wrapDb(new Real(path, opts) as never);
    };
    resetSqliteDriverForTest({ ok: true, ctor: killingCtor as never, error: null, code: null });
    // 真写面：addConfirm → withOrgWriteTx → fn 内 advanceOrgSourceCheckpoint（in-tx 推 ck）
    // → commit → [SIGKILL 撞点] → resyncOrgDomainsAfterCommit 永不执行
    const projects = await import("../src/projects.js");
    projects.addConfirm({ kind: "archive", title: PROBE_TITLE, reason: "DEV-277 崩溃窗探针" }, orgDir);
    console.error("[probe] ✗ 不应到达：写口正常返回=撞点未命中（探针失效）");
    process.exit(3);
  }

  if (mode === "verify") {
    // 重启面（新进程=新模块态）：①残留态断言 ②boot 导入管线自愈断言 ③结果上抛父进程
    const { ensureStore, resolveDirs, flushShadowImportForTest } = await import("../src/storage/read-mode.js");
    const { createSqlitePort } = await import("../src/storage/sqlite.js");
    const { runMigrations } = await import("../src/storage/migrator.js");
    const { migrations } = await import("../src/storage/schema.js");
    const { readCheckpoint } = await import("../src/storage/checkpoint.js");
    const { statThenRead } = await import("../src/storage/import-util.js");
    const confirmsFile = join(orgDir, "confirms.json");
    // ① 文件侧：崩溃前写口已落盘（文件=真相源，先于 ck）
    const fileHasCard = (JSON.parse(readFileSync(confirmsFile, "utf8")) as { confirms: { title: string }[] })
      .confirms.some((c) => c.title === PROBE_TITLE);
    // ② 残留态：ck 匹配（fast-path 恒命中=病根）+ 新卡不在五表 + intent 标在场
    const quiet = createSqlitePort({ dataDir });
    quiet.open();
    runMigrations(quiet, migrations);
    const obs = statThenRead(confirmsFile);
    const lines = obs.text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const ckMatch = readCheckpoint(quiet, confirmsFile, { mtimeMs: obs.mtimeMs, mtimeNs: obs.mtimeNs, lineCount: lines.length, schemaVersion: 1 }) !== null;
    const residueMissing = quiet.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm WHERE title = ?", [PROBE_TITLE])[0]?.n === 0;
    const markerBefore = markerCount(quiet);
    quiet.close?.();
    // ③ boot：ensureStore 冷路径（后台导入管线）——不发任何新 org 写
    const port = ensureStore(resolveDirs({ dataDir, orgDir }));
    await flushShadowImportForTest(dataDir);
    const healed = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm WHERE title = ?", [PROBE_TITLE])[0]?.n === 1;
    const markerAfter = markerCount(port);
    console.log(`PROBE_RESULT ${JSON.stringify({ fileHasCard, ckMatch, residueMissing, markerBefore, healed, markerAfter })}`);
    return;
  }

  console.error(`[probe] 未知子模式: ${mode}`);
  process.exit(4);
}

async function main(): Promise<void> {
  console.log("A. 源码锚：intent 标记三线接线在场（写/清/消费——漏一个=修一半）");
  {
    const rd = (p: string): string => readFileSync(join(HERE, p), "utf8");
    const schema = rd("../src/storage/schema.ts");
    const rm = rd("../src/storage/read-mode.ts");
    assert(schema.includes("org_resync_pending") && schema.includes("version: 14"), "schema v14 建 org_resync_pending 表（intent 持久载体）");
    assert(rm.includes("markOrgResyncPending(port, dirs.orgDir)"), "写面接线：advanceOrgSourceCheckpoint 推 ck 前落标（in-tx 与 ck 同事务原子）");
    assert(rm.indexOf("markOrgResyncPending(port, dirs.orgDir)") < rm.indexOf("writeCheckpoint(port, {"), "落标先于推 ck（裸路径 autocommit 顺序=标先 ck 后，反向则窗不死）");
    assert(rm.includes("clearOrgResyncPending(port, dirs.orgDir)"), "清标接线：resyncOrgDomainNow 重灌成功即清（幂等崩溃=boot 再补一刀）");
    assert(rm.includes("orgResyncIntentMarked(port, dirs.orgDir)"), "消费接线：importAllForShadow org 步见标即 forceRescan 补刀（boot 冷路径）");
  }

  console.log("B. 进程内仿真：in-tx 推 ck+commit → 丢弃进程态（死亡等价）→ boot 自愈");
  {
    const root = mkdtempSync(join(tmpdir(), "orgckpt-p2-"));
    const orgDir = join(root, "org");
    const dataDir = join(root, "data");
    const tasksDir = join(root, "tasks-none");
    mkdirSync(orgDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(tasksDir, { recursive: true });
    process.env.CCR_DATA_DIR = dataDir;
    process.env.CCR_ORG_DIR = orgDir;
    process.env.CCR_TASKS_DIR = tasksDir;
    delete process.env.CCR_STORAGE_READ_MODE; // sqlite 缺省档
    writeFileSync(join(orgDir, "org.json"), JSON.stringify({ leader: "s-p2", created_at: 1700000000000, collab: "leader" }, null, 2) + "\n");
    writeFileSync(join(orgDir, "projects.json"), JSON.stringify({ groups: [], trust_light: false }, null, 2) + "\n");
    writeFileSync(join(orgDir, "confirms.json"), JSON.stringify({ confirms: [] }, null, 2) + "\n");
    const confirmsFile = join(orgDir, "confirms.json");
    try {
      const { ensureStoreQuiet, ensureStore, resolveDirs, importAllForShadow, advanceOrgSourceCheckpoint, resetReadModeForTest, flushShadowImportForTest } = await import("../src/storage/read-mode.js");
      const { createSqlitePort } = await import("../src/storage/sqlite.js");
      type Port = Awaited<ReturnType<typeof ensureStore>>;
      const { runMigrations } = await import("../src/storage/migrator.js");
      const { migrations } = await import("../src/storage/schema.js");
      const { readCheckpoint } = await import("../src/storage/checkpoint.js");
      const { statThenRead } = await import("../src/storage/import-util.js");
      const dirs = resolveDirs({ dataDir, orgDir });
      const ckHit = (): boolean => {
        const obs = statThenRead(confirmsFile);
        const ls = obs.text.split("\n");
        if (ls.length > 0 && ls[ls.length - 1] === "") ls.pop();
        return readCheckpoint(direct, confirmsFile, { mtimeMs: obs.mtimeMs, mtimeNs: obs.mtimeNs, lineCount: ls.length, schemaVersion: 1 }) !== null;
      };
      const newDirect = (): Port => {
        const p = createSqlitePort({ dataDir });
        p.open();
        runMigrations(p, migrations);
        return p;
      };
      let direct = newDirect();
      await importAllForShadow(direct as never, dirs);
      const baseCount = direct.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm")[0]?.n ?? -1;
      assert(baseCount === 0, `初轮导入落定（org_confirm=${baseCount}——空账起点）`);

      // B1 崩溃态构造：缓存口 begin → 改文件+advance（in-tx：ck+标+内存 Set）→ commit →
      // resetReadModeForTest=进程死亡等价（内存 Set 清、缓存口关——持久态=库+文件原样留存）
      const cached = ensureStoreQuiet(dirs) as { begin: () => void; commit: () => void; inTransaction: boolean };
      cached.begin();
      const list = JSON.parse(readFileSync(confirmsFile, "utf8")) as { confirms: unknown[] };
      list.confirms.push({ id: "cf-simcrash1", kind: "archive", title: SIM_TITLE, reason: "sim", payload: {}, status: "pending", created_at: 1700000001000 });
      writeFileSync(confirmsFile, JSON.stringify(list, null, 2) + "\n");
      advanceOrgSourceCheckpoint(confirmsFile);
      cached.commit();
      resetReadModeForTest();
      direct = newDirect();
      const simMissing = direct.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm WHERE title = ?", [SIM_TITLE])[0]?.n === 0;
      assert(ckHit(), "崩溃窗残留态：ck 已匹配（fast-path 恒命中——这正是病根）");
      assert(simMissing, "崩溃窗残留态：新卡不在五表（P0 形态——commit 落 ck、重灌未跑）");
      assert(markerCount(direct) === 1, `intent 标随 ck 原子落库（marker=${markerCount(direct)}——重启后唯一自愈线索）`);

      // B2 boot 自愈：ensureStore 冷路径（后台导入管线）→ org 步见标补刀 → 新卡落库+清标
      const booted = ensureStore(dirs);
      await flushShadowImportForTest(dataDir);
      const simHealed = booted.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm WHERE title = ?", [SIM_TITLE])[0]?.n === 1;
      assert(simHealed, "**主断言：boot 冷路径见标 forceRescan 补刀——新卡落库（无需等下一次 org 写）**");
      assert(markerCount(booted) === 0, `自愈后清标（marker=${markerCount(booted)}——成功消费即清）`);
      assert(ckHit(), "自愈后 ck 仍匹配（快进口不被补刀覆写成异值——快进稳定）");

      // B3 裸写面（无事务）：标先于 ck 落（autocommit）→ 同步重灌 → 成功即清标
      const list2 = JSON.parse(readFileSync(confirmsFile, "utf8")) as typeof list;
      list2.confirms.push({ id: "cf-simbare1", kind: "archive", title: BARE_TITLE, reason: "sim", payload: {}, status: "pending", created_at: 1700000002000 });
      writeFileSync(confirmsFile, JSON.stringify(list2, null, 2) + "\n");
      advanceOrgSourceCheckpoint(confirmsFile); // 裸路径：标（autocommit）→ ck → resyncOrgDomainNow
      const bareVisible = booted.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm WHERE title = ?", [BARE_TITLE])[0]?.n === 1;
      assert(bareVisible, "裸写面：同步重灌后新卡即落库（DEV-268 语义不回归）");
      assert(markerCount(booted) === 0, `裸写面：重灌成功即清标（marker=${markerCount(booted)}——不留常驻标）`);

      // B4 失败留标重试：EISDIR 注入（org.json 换目录→importOrg 炸）→ 标留+ck 作废回落
      // 级联语义；恢复源后再跑导入管线 → 标消费+自愈
      rmF(join(orgDir, "org.json"));
      mkdirSync(join(orgDir, "org.json"));
      const list3 = JSON.parse(readFileSync(confirmsFile, "utf8")) as typeof list;
      list3.confirms.push({ id: "cf-simretry1", kind: "archive", title: "retry-card-dev277", reason: "sim", payload: {}, status: "pending", created_at: 1700000003000 });
      writeFileSync(confirmsFile, JSON.stringify(list3, null, 2) + "\n");
      advanceOrgSourceCheckpoint(confirmsFile); // 裸路径但 resync 必炸（org.json=EISDIR）
      assert(markerCount(booted) === 1, `失败留标（marker=${markerCount(booted)}——重灌炸=标不消，下轮导入管线重试）`);
      rmSync(join(orgDir, "org.json"), { recursive: true, force: true });
      writeFileSync(join(orgDir, "org.json"), JSON.stringify({ leader: "s-p2", created_at: 1700000000000, collab: "leader" }, null, 2) + "\n");
      await importAllForShadow(booted as never, dirs);
      const retryHealed = booted.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_confirm WHERE title = ?", ["retry-card-dev277"])[0]?.n === 1;
      assert(retryHealed && markerCount(booted) === 0, `恢复后导入管线消费标自愈（retry 卡落库=${retryHealed}，marker=${markerCount(booted)}）`);

      // B5 json 档零参与：写面推进口整体短路（不建口不推 ck 不落标）
      process.env.CCR_STORAGE_READ_MODE = "json";
      const list4 = JSON.parse(readFileSync(confirmsFile, "utf8")) as typeof list;
      list4.confirms.push({ id: "cf-simjson1", kind: "archive", title: "json-mode-card", reason: "sim", payload: {}, status: "pending", created_at: 1700000004000 });
      writeFileSync(confirmsFile, JSON.stringify(list4, null, 2) + "\n");
      advanceOrgSourceCheckpoint(confirmsFile);
      delete process.env.CCR_STORAGE_READ_MODE;
      assert(markerCount(direct) === 0, "json 档零 SQLite 参与（不落标——json 档铁律不回归）");
      direct.close?.();
      booted.close?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  console.log("C. 真硬杀双进程探针：killing driver 撞「COMMIT 落 ck 后、重灌前」→ 重启自愈");
  {
    const root = mkdtempSync(join(tmpdir(), "orgckpt-p2-kill-"));
    const orgDir = join(root, "org");
    const dataDir = join(root, "data");
    mkdirSync(orgDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(orgDir, "projects.json"), JSON.stringify({ groups: [], trust_light: false }, null, 2) + "\n");
    writeFileSync(join(orgDir, "confirms.json"), JSON.stringify({ confirms: [] }, null, 2) + "\n");
    const childEnv = { ...process.env } as Record<string, string>;
    delete childEnv.CCR_PARENT_PID;
    delete childEnv.CCR_RELAY_CHILD;
    delete childEnv.CC_DECK_PLUGIN;
    delete childEnv.CCR_STORAGE_READ_MODE;
    childEnv.CCR_DATA_DIR = dataDir;
    childEnv.CCR_ORG_DIR = orgDir;
    childEnv.CCR_TASKS_DIR = join(root, "tasks-none");
    const run = (mode: string) => spawnSync(process.execPath, [TSX_CLI, join(HERE, "test-orgckpt-p2.ts"), `--child-${mode}`], {
      cwd: RELAY_DIR, encoding: "utf8", timeout: 60_000, env: childEnv,
    });
    try {
      const setup = run("setup");
      assert(setup.status === 0 && setup.stdout.includes("SETUP_OK org_confirm=0"), `初轮导入子进程落定（status=${setup.status}）`);

      const crash = run("crash");
      // tsx wrapper 把子进程 SIGKILL 转写为 status=137（128+9）/signal=null；裸 node spawn
      // 才是 signal="SIGKILL"——两形态同义（killed-by-SIGKILL），硬杀事实以撞点日志+重启面
      // 持久态（ck 已提交+行未落库）双证。
      const killedBySigkill = crash.signal === "SIGKILL" || crash.status === 137;
      assert(killedBySigkill, `硬杀撞点命中（signal=${crash.signal} status=${crash.status}——携 ck 事务 COMMIT 后、重灌前自杀）`);
      assert(crash.stderr.includes("撞点命中"), "撞点日志在场（COMMIT 已真提交→SIGKILL）");

      const verify = run("verify");
      const line = verify.stdout.split("\n").find((l) => l.startsWith("PROBE_RESULT "));
      assert(verify.status === 0 && line !== undefined, `重启面子进程完成（status=${verify.status}）`);
      if (line) {
        const r = JSON.parse(line.slice("PROBE_RESULT ".length)) as { fileHasCard: boolean; ckMatch: boolean; residueMissing: boolean; markerBefore: number; healed: boolean; markerAfter: number };
        assert(r.fileHasCard, "重启面：文件侧新卡在场（文件=真相源先于 ck 落盘）");
        assert(r.ckMatch, "重启面：ck 匹配（残留态——fast-path 恒命中即病根）");
        assert(r.residueMissing, "重启面：boot 前新卡不在五表（P0 形态残留实锤）");
        assert(r.markerBefore === 1, `重启面：intent 标在场（marker=${r.markerBefore}——崩溃窗幸存者）`);
        assert(r.healed, "**主断言：真硬杀后 boot 投影自愈（新卡落库，无需等下一次 org 写）**");
        assert(r.markerAfter === 0, `自愈后清标（marker=${r.markerAfter}）`);
      }
      const dbStat = statSync(join(dataDir, "cc-deck.sqlite3"));
      assert(dbStat.size > 0, "探针全程真库真文件（非 mock）");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  console.log(`\n========== orgckpt-p2 套件：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}
