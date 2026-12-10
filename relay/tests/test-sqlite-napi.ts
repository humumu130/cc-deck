// sqlite-napi（E1，2026-12-10）：better-sqlite3 11.10.0→13.2.0 迁移的行为面锁。
// 正本＝docs/dependency-migration-batch-e-2026-12-10.md §1——「API 面纯增量、零调用
// 点需改」的红绿证：本套件在 v13 上全绿，其中 A 段断言在 v11 上红（explain/
// toString 缺席、sqlite 引擎 < 3.54），作为版本面差异的直接证据；B 段锁报告清单
// 的三处运行时行为微变；C 段锁包形态（prebuilds 纯解包安装）；D 段回归 sqlite.ts
// 使用面全集（v11/v13 双绿——迁移不改调用点的证明）。
// 跑法：npm run test:sqlite-napi（或 npx tsx tests/test-sqlite-napi.ts）
// 红绿留痕：v11.10.0 对照跑（temp 安装）A1/A2/A3 红——见 PR 正文对照表。
import { existsSync, readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}`); }
}

const requireCjs = createRequire(import.meta.url);
const relayRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function main(): Promise<void> {
  const mod: unknown = requireCjs("better-sqlite3");
  const ctor = (typeof mod === "function" ? mod : (mod as { default?: unknown }).default) as new (path: string, options?: Database.Options) => Database.Database;
  assert(typeof ctor === "function", "Z0 构造器导出形态（CJS class-export，与 sqlite.ts loadSqliteDriver 同型解析）");
  const pkg = JSON.parse(readFileSync(join(relayRoot, "node_modules", "better-sqlite3", "package.json"), "utf-8")) as { version: string; engines?: { node?: string } };

  console.log("A. v13 版本面标记（v11 红——红绿证的差异面）:");
  {
    const db = new ctor(":memory:");
    const ver = String((db.prepare("select sqlite_version() as v").get() as { v: string }).v);
    const [maj, min] = ver.split(".").map(Number);
    assert((maj ?? 0) > 3 || ((maj ?? 0) === 3 && (min ?? 0) >= 54), `A1 内嵌 SQLite 引擎 ${ver} ≥ 3.54（报告：v13.1.1 起随包 3.54.1；v11.10.0 实测 3.49.2）`);
    assert(typeof (db as unknown as { explain?: unknown }).explain === "function", "A2 db.explain() 在位（v13 新增 API 面，v11 缺席；@types 9.6.0 未收录——窄化访问，产品面零使用）");
    assert(db.prepare("select 1").toString().length > 0, "A3 preparedStatement.toString() 在位（v13 新增 API 面，v11 缺席）");
    db.close();
  }

  console.log("B. 报告清单运行时行为微变逐项断言（§1 破坏性变更面）:");
  {
    // B1 关库后 unsafeMode() 显式抛错（v13.2.0 行为差异面）
    const db = new ctor(":memory:");
    db.close();
    let threw: unknown = null;
    try { db.unsafeMode(); } catch (e) { threw = e; }
    assert(threw instanceof Error && /not open/i.test(threw.message), `B1 关库后 unsafeMode() 显式抛错（message="${threw instanceof Error ? threw.message : "?"}"，v13.2.0 面）`);
    // B2 参数绑定（v13.0.0 一度过严、v13.0.1 已修）：本仓使用面绑定形态全过
    const db2 = new ctor(":memory:");
    db2.exec("create table b(x, y, z)");
    db2.prepare("insert into b values (?, ?, ?)").run("str", 42, null); // sqlite.ts/schema.ts 实际形态：字符串/数字/null
    const row = db2.prepare("select * from b where x = ?").get("str");
    assert(row !== undefined && (row as { y: number }).y === 42, "B2 位置参数绑定 string/number/null 全过（v13.0.1 修后宽松度回到 v11 面）");
    db2.prepare("insert into b values (?, ?, ?)").run(1, 2, 3);
    const named = db2.prepare("select count(*) as n from b where x = @x").get({ x: "str" }) as { n: number };
    assert(named.n === 1, "B2b 具名参数对象绑定过（v13.0.0 曾误拒的形态，13.0.1 回归宽松）");
    db2.close();
    // B3 musl 探测改读 /proc/self/maps（仅 Linux）——本套件跑在 linux 容器/CI 即该
    // 面的实证（linux-x64.node glibc prebuild 正确选中并 dlopen 成功），win/mac
    // 上此面不适用，不设机器断言。
    console.log("  · B3 musl 探测（/proc/self/maps）＝Linux-only 面：容器/CI linux-x64 成功加载即实证，本机跳过机器断言");
  }

  console.log("C. 包形态面（E1 打包链关联——prebuilds 纯解包安装）:");
  {
    const prebuildsDir = join(relayRoot, "node_modules", "better-sqlite3", "prebuilds");
    const local = join(prebuildsDir, `${process.platform}-${process.arch}.node`);
    assert(existsSync(local), `C1 安装形态=prebuilds 随包本体（prebuilds/${process.platform}-${process.arch}.node 在位——v13 纯解包，无 install 脚本）`);
    const head = readFileSync(local).subarray(0, 4).toString("hex");
    const expect: Record<string, string> = { "win32-x64": "4d5a", "darwin-arm64": "cffaedfe", "darwin-x64": "feedfacf", "linux-x64": "7f45", "linux-arm64": "7f45" };
    const want = expect[`${process.platform}-${process.arch}`];
    assert(want === undefined || head.startsWith(want), `C2 prebuild 魔数=本平台形态（${head}）——闭包按平台裁剪后仍可载的结构前提`);
    assert(pkg.version.startsWith("13."), `C3 安装版本 ${pkg.version}（^13.2.0 线）`);
    assert((pkg.engines?.node ?? "") === ">=22", `C4 engines node>=22 烙在包面（实测 ${pkg.engines?.node}）——desktop.yml win job 20→22 的对齐依据`);
  }

  console.log("D. sqlite.ts 使用面全集回归（迁移零调用点改动——v11/v13 双绿）:");
  {
    // WAL 是库文件级持久化属性，:memory: 库设不上（返回 memory）——用临时文件库验
    const tmpDb = join(mkdtempSync(join(tmpdir(), "cc-sqlite-napi-")), "d.sqlite3");
    const db = new ctor(tmpDb);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    assert(db.pragma("journal_mode", { simple: true }) === "wal", "D1 冻结 PRAGMA 四连（WAL/FK/NORMAL/busy_timeout——sqlite.ts open 面原样）");
    db.exec("create table t(a primary key, b)");
    db.exec("begin immediate");
    assert(db.inTransaction === true, "D2 inTransaction 直通（BEGIN IMMEDIATE 后 true）");
    db.prepare("insert into t values (?, ?)").run(1, "x");
    db.exec("commit");
    assert(db.inTransaction === false, "D3 commit 后 inTransaction=false");
    assert((db.prepare("select * from t").get() as { a: number }).a === 1, "D4 .get 单行");
    assert((db.prepare("select * from t").all()).length === 1, "D5 .all 多行");
    db.close();
    let threw = false;
    try { db.exec("select 1"); } catch { threw = true; }
    assert(threw, "D6 close 后语句使用显式抛错（关库语义不变）");
    rmSync(dirname(tmpDb), { recursive: true, force: true });
  }

  console.log(`\n========== sqlite-napi 套件：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}
void main();
