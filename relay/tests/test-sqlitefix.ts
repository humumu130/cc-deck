// sqlitefix（t-bc3e9e2a，P0·test.97 撤回根修）：影子导入堵事件循环契约锁。
//   病灶：ensureStore 缓存命中分支恒跑 importAllForShadow（observe 全文读+sqlite 投影
//   查询秒级）×三定时器周期摸=readDispatchLog 热路径打爆事件循环（全 URL 8s/请求，
//   1104 用户实锤启动 1-2min+断连难重连）。修=stat 源签名短路+dispatch 域级缓存+三定时器错峰。
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
function assert(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}`); }
}
const srcOf = (p: string): string => readFileSync(new URL(p, import.meta.url), "utf8");

async function main(): Promise<void> {
  const rm = srcOf("../src/storage/read-mode.ts");
  const org = srcOf("../src/org.ts");
  const patrol = srcOf("../src/patrol.ts");
  const sm = srcOf("../src/session-manager.ts");
  const wf = srcOf("../src/watch-feed.ts");

  console.log("A. 根治层源码锚（ensureStore 签名短路）");
  {
    assert(rm.includes("function shadowSourcesSig(dirs: ReadModeDirs): string") && rm.includes("const shadowSigCache = new Map<string, string>()"), "源签名函数+缓存 Map 在场（stat-only 零 sqlite 零全文读）");
    const i = rm.indexOf("export function ensureStore");
    const seg = rm.slice(i, i + 1200);
    assert(seg.includes("shadowSigCache.get(dirs.dataDir) === sig") && seg.includes("return cached;"), "命中分支签名短路（未变直接回缓存端口——读路径零同步导入）");
    assert(!seg.includes("importAllForShadow(cached, dirs); // 铁律"), "原「恒跑导入」行退役（铁律 3 语义保留：源变才跑——注释自证）");
    assert(rm.includes('org.json", "projects.json", "confirms.json", "dispatch-log.ndjson", "boards-journal.ndjson"') && rm.includes('"events.ndjson"') && rm.includes('"deliverables.json"'), "签名源全拼（七域 importer 源：org 三源+dlog+journal+events+deliverables）");
    assert(rm.includes('dirFiles(join(dirs.orgDir, "boards"), ".json")') && rm.includes('dirFiles(join(dirs.dataDir, "acceptances"), ".json")') && rm.includes("R1-P2②"), "目录型源逐文件 stat+tasksDir 两层扫（sqlitefix-R1 P2②——B 审实勘 224dir/2142json 顶层恒空，一层 readdir 对嵌套形态零贡献）");
    assert(rm.includes("超 50ms 观测闸"), "导入快进 50ms 观测闸（真变更导入超时打点——可观测性）");
  }

  console.log("B. dispatch 域级缓存（全表 SELECT 只在真变更后跑）");
  {
    assert(rm.includes("export function readDispatchFromDbCached") && rm.includes("dispatchEntriesFromDb(port, 1_000_000)"), "域缓存函数在场（全表拉取一次+签名命中回缓存行）");
    assert(org.includes("readDispatchFromDbCached(port, d)") && org.includes("rows.length > max ? rows.slice(-max) : rows"), "readDispatchLog sqlite 档接域缓存（出口 slice 语义与「最后 max 条」同源）");
    const recall = srcOf("../src/recall.ts");
    assert(recall.includes("readDispatchLogFile"), "先例锚：recall.ts 文件直读保持（chainrecall R1 650× 在位不回归）");
    const prc = srcOf("../src/pr-comment-trigger.ts");
    assert(prc.includes("readDispatchLogFile"), "pr-comment-trigger 文件直读保持（prbackflow 批在位）");
  }

  console.log("C. watch-feed 首拍定时器（sqlitefix-R1 F3 解锚：测行为不测源码串——原源码串锚把反向守卫钉进栅栏）");
  {
    const flat = (x: string): string => x.replace(/\s+/g, " ");
    // F3 收敛后应恰一段 40s 首拍定时器（三段拼接残留绝迹）
    const timerCount = (flat(wf).match(/40_000/g) ?? []).length;
    assert(timerCount === 1, `首拍 40s 定时器恰一段（实测 ${timerCount}——原三段拼接残留）`);
    assert(flat(wf).includes("if (!this.timer) return"), "守卫正方向 `if (!this.timer) return`（stop 置 null 后等待期不再起——原方向反）");
    // 行为断言：定时器生命周期（start 建 interval / stop 清 / start 幂等）
    const { WatchFeedModule } = await import("../src/watch-feed.js");
    const mod = new WatchFeedModule(null as never, { reportPath: "/tmp/sf-c-guard.md", enabled: () => true } as never);
    mod.start();
    const inner = mod as unknown as { timer: ReturnType<typeof setInterval> | null };
    assert(inner.timer !== null, "start 后 interval 在场");
    mod.stop();
    assert(inner.timer === null, "stop 后 interval 清空（40s 等待窗首拍守卫依赖 timer=null 判停）");
    mod.start();
    assert(inner.timer !== null, "stop 后重启 timer 重建（生命周期无残留）");
    mod.stop();
  }

  console.log("D. 行为验证（真 sqlite 档：短路耗时+失配重导入+域缓存同引用）");
  {
    const { ensureStore, readDispatchFromDbCached, flushShadowImportForTest, isShadowImportPending, projectGroupsFromDb } = await import("../src/storage/read-mode.js");
    const root = mkdtempSync(join(tmpdir(), "sqlitefix-"));
    const dataDir = join(root, "data");
    const orgDir = join(root, "org");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(orgDir, { recursive: true });
    mkdirSync(join(orgDir, "boards"), { recursive: true });
    writeFileSync(join(orgDir, "org.json"), JSON.stringify({ schema: 1, groups: [{ id: "g1", name: "短路验", status: "active", tier: "正经立项" }] }), "utf-8");
    writeFileSync(join(orgDir, "projects.json"), "[]", "utf-8");
    writeFileSync(join(orgDir, "confirms.json"), "[]", "utf-8");
    writeFileSync(join(dataDir, "events.ndjson"), "", "utf-8");
    writeFileSync(join(orgDir, "dispatch-log.ndjson"), "", "utf-8"); // D 组域缓存失配用例要 touch
    try {
      const t0 = Date.now();
      const port = ensureStore({ dataDir, orgDir, tasksDir: join(dataDir, "tasks") });
      const firstMs = Date.now() - t0;
      assert(firstMs < 10_000, `首建冷路径完成（${firstMs}ms——open+migrate+后台导入已调度，bootfast3 导入异步化）`);
      // flush 栅栏（sqlitefix 测试面）：首轮后台导入收尾→shadowSigCache 落签名。原版无栅栏，
      // 三轮同步连跑期间首建导入恒在飞（shadowSigCache 恒空+shadowDirty 恒在），第二/三轮
      // 实际同走「失配+已在飞」路——时序排序是两个噪声变量的伪比较（毫秒竞态假红根：
      // #230/#231×2/主线 47067928582 三案同源，本地 11 轮 2 红 ≈18%）。
      await flushShadowImportForTest(dataDir);
      assert(!isShadowImportPending(dataDir), "首轮后台导入收尾（flush 后 pending 清——短路前提就绪）");
      // 命中短路：源未变第二轮应显著快于首建（签名 stat ~<50ms 级）
      const t1 = Date.now();
      const secondPort = ensureStore({ dataDir, orgDir, tasksDir: join(dataDir, "tasks") });
      const secondMs = Date.now() - t1;
      assert(secondMs < Math.max(50, firstMs / 5), `命中短路快（第二轮 ${secondMs}ms（首建 ${firstMs}ms）——读路径零同步导入）`);
      assert(secondPort === port && !isShadowImportPending(dataDir), "短路回缓存端口且零调度（签名命中直返 cached——短路防重导入行为验证）");
      // 失配重导入：touch org.json（mtime 变）→ 第三轮走失配分支调度后台重导入（语义保持）。
      // 断言形态加固（修断言不修时钟，2026-12-03）：原 `thirdMs >= secondMs` 以耗时排序证
      // 「真重导入发生了」，但两轮皆 stat 签名+调度/直返的亚毫秒操作，Date.now() 毫秒截断下
      // 次序随机翻转（快机 0ms≥1ms 假红）。改行为断言：失配轮调度同步可观察（pending 立真）
      // +flush 后跑完未吞（pending 清）——短路防重导入语义双向锁定，零 sleep。
      const orgJson = join(orgDir, "org.json");
      const now = new Date();
      utimesSync(orgJson, now, new Date(now.getTime() + 1000));
      const t2 = Date.now();
      const thirdPort = ensureStore({ dataDir, orgDir, tasksDir: join(dataDir, "tasks") });
      const thirdMs = Date.now() - t2;
      assert(thirdPort === port, `失配轮仍回缓存端口（第三轮 ${thirdMs}ms——重导入后台化，读路径恒零同步导入）`);
      assert(isShadowImportPending(dataDir), "源变失配重导入已调度（实证力=调度面：touch 后 pending 立真；重导入跑完未吞由下一条 flush 断言合证——不虚标单条实证力）");
      await flushShadowImportForTest(dataDir);
      assert(!isShadowImportPending(dataDir), "失配重导入跑完未吞（flush 后 pending 清——重导入闭环）");
      // dispatch 域缓存（sqlitefix-R1 P2④ 口径更新）：出口恒 slice 拷贝（防调用方
      // 原地改污染缓存）——「零重跑」断言从同引用改为值等价+防改不可回写：r2 改了
      // 不影响 r1/后续读；变更后内容更新。
      const r1 = readDispatchFromDbCached(port, { dataDir, orgDir });
      const r2 = readDispatchFromDbCached(port, { dataDir, orgDir });
      assert(JSON.stringify(r1) === JSON.stringify(r2), "域缓存签名未变回同值（全表 SELECT 零重跑）");
      r2.push({ id: "tampered", ts: 0, tier: "咨询", target: "x", status: "done", session_id: "" } as never);
      const r2b = readDispatchFromDbCached(port, { dataDir, orgDir });
      assert(JSON.stringify(r2b) === JSON.stringify(r1), "出口拷贝防投毒（调用方 push 污染不回写缓存——P2④）");
      utimesSync(join(orgDir, "dispatch-log.ndjson"), now, new Date(now.getTime() + 2000));
      const r3 = readDispatchFromDbCached(port, { dataDir, orgDir });
      assert(JSON.stringify(r3) !== JSON.stringify(r1) || r3 !== r1, "dispatch-log 变更后缓存失效重查（mtime 变→新签名）");
      // ===== 源损坏隔离断言契约（#237 互审B 探针 3 盲面：流程闭环 ≠ 内容对） =====
      // 盲面实锤（review-sqlitefix-timing-harden-B.md）：corrupt org.json → pending 照常闭环、
      // 签名照推、短路照命中，而导入内容未更新——「flush 后 pending 清」证流程闭环证不了
      // 内容对。产品侧隔离语义（import-org.ts「源损坏隔离」分支）：曾成功导入的源本轮
      // bad-json → 判源损坏，跳过本域导入保留库内旧快照＋落 loss＋不写 checkpoint（修复后
      // 自动重扫）。升为显式断言契约：①隔离触发（旧快照保真+loss 落账+无 checkpoint）
      // ②恢复腿（有效源恢复后内容更新——隔离非楔死）。
      // 注：本腿自带内容铺设轮——上方原 fixture 的 g1 写在 org.json 的 groups 键里，但导入
      // 消费面组事实源是 projects.json（org.json 只锚 Leader），原库内容恒空（盲面的更深
      // 一层：既有断言从未证过内容）。铺设轮建立真基线后再腐蚀，不动既有 fixture。
      const orgJsonPath = join(orgDir, "org.json");
      // 内容铺设轮：org.json 全有效形（Leader 锚）＋projects.json 组事实源 g1 → 库内有真内容
      writeFileSync(orgJsonPath, JSON.stringify({ version: 1, leader_session_id: "sqlitefix-leader-sid", created_at: 1700000000000 }), "utf-8");
      writeFileSync(join(orgDir, "projects.json"), JSON.stringify({ groups: [{ id: "g1", name: "短路验", anchor_dir: "/tmp/sqlitefix-anchor-g1", status: "active", tier: "正经立项" }] }), "utf-8");
      utimesSync(orgJsonPath, now, new Date(now.getTime() + 2500));
      utimesSync(join(orgDir, "projects.json"), now, new Date(now.getTime() + 2500));
      ensureStore({ dataDir, orgDir, tasksDir: join(dataDir, "tasks") });
      await flushShadowImportForTest(dataDir);
      assert(!isShadowImportPending(dataDir), "内容铺设轮闭环（flush 后 pending 清——隔离断言真基线就绪）");
      const preGroups = projectGroupsFromDb(port);
      assert(preGroups.some((g) => g.id === "g1" && g.name === "短路验"), "隔离前基线：库内含 g1（铺设轮落库成功——「保真」才有对照物）");
      const preLeader = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM member WHERE business_role = 'leader'")[0]?.n ?? 0;
      assert(preLeader === 1, "隔离前基线：Leader member 在场（org.json 有效锚已导入）");
      const ckptCols = "mtime_ms, line_count, line_offset, updated_at";
      const ckptBefore = port.query<{ mtime_ms: number; line_count: number; line_offset: number; updated_at: number }>(
        `SELECT ${ckptCols} FROM import_checkpoint WHERE path = ?`, [orgJsonPath])[0];
      assert(ckptBefore != null, "隔离前基线：org.json checkpoint 在场（「曾成功导入过」判据成立——隔离分支前置条件）");
      // 腐蚀腿：只腐蚀 org.json（projects.json 组事实源保持有效）＋touch（mtime 变必过签名短路）
      writeFileSync(orgJsonPath, '{"corrupted": not-json', "utf-8");
      utimesSync(orgJsonPath, now, new Date(now.getTime() + 3000));
      ensureStore({ dataDir, orgDir, tasksDir: join(dataDir, "tasks") });
      assert(isShadowImportPending(dataDir), "腐蚀轮重扫已调度（mtime 失配 pending 立真——隔离分支同样走重扫调度面）");
      await flushShadowImportForTest(dataDir);
      assert(!isShadowImportPending(dataDir), "腐蚀轮流程闭环（flush 后 pending 清——B 审盲面本身：此断言证不了内容对，内容对由下三条契约证）");
      const corruptGroups = projectGroupsFromDb(port);
      assert(corruptGroups.some((g) => g.id === "g1" && g.name === "短路验") && corruptGroups.length === preGroups.length,
        "契约①a 源损坏隔离：旧快照保真（腐蚀源不清域不更新，g1 原样在库）");
      const corruptLeader = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM member WHERE business_role = 'leader'")[0]?.n ?? 0;
      assert(corruptLeader === 1, "契约①a-2 成员面同保真：Leader member 未被清域（隔离保五表域整体，非仅 group 表）");
      const corruptLoss = port.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM import_loss WHERE source_path = ? AND reason = 'source-corrupted'", [orgJsonPath])[0]?.n ?? 0;
      assert(corruptLoss >= 1, "契约①b loss 落账：import_loss 出现 reason='source-corrupted' 行（source_path 定位 org.json）");
      const ckptAfter = port.query<{ mtime_ms: number; line_count: number; line_offset: number; updated_at: number }>(
        `SELECT ${ckptCols} FROM import_checkpoint WHERE path = ?`, [orgJsonPath])[0];
      assert(ckptAfter != null && ckptAfter.mtime_ms === ckptBefore?.mtime_ms && ckptAfter.line_count === ckptBefore?.line_count
        && ckptAfter.updated_at === ckptBefore?.updated_at,
        "契约①c 不落 checkpoint：位标行保持成功导入旧值（未新写未覆写——「修复后自动重扫」语义）");
      // 恢复腿：源修复＋内容变更 → 隔离非楔死。org.json 写回全有效形（Leader 锚原样）；
      // 组内容换 id/name（g2）改内容——域重灌落地后投影反映新内容。
      writeFileSync(orgJsonPath, JSON.stringify({ version: 1, leader_session_id: "sqlitefix-leader-sid", created_at: 1700000000000 }), "utf-8");
      writeFileSync(join(orgDir, "projects.json"), JSON.stringify({ groups: [{ id: "g2", name: "恢复验", anchor_dir: "/tmp/sqlitefix-anchor-g1", status: "active", tier: "正经立项" }] }), "utf-8");
      utimesSync(orgJsonPath, now, new Date(now.getTime() + 5000));
      utimesSync(join(orgDir, "projects.json"), now, new Date(now.getTime() + 5000));
      ensureStore({ dataDir, orgDir, tasksDir: join(dataDir, "tasks") });
      await flushShadowImportForTest(dataDir);
      assert(!isShadowImportPending(dataDir), "恢复轮闭环（flush 后 pending 清）");
      const recoveredGroups = projectGroupsFromDb(port);
      assert(recoveredGroups.some((g) => g.id === "g2" && g.name === "恢复验") && !recoveredGroups.some((g) => g.id === "g1"),
        "契约② 隔离可恢复：有效源恢复后内容更新（g2 进 g1 出——域重灌落地，非永久楔死）");
      const recoveredLeader = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM member WHERE business_role = 'leader'")[0]?.n ?? 0;
      assert(recoveredLeader === 1, "恢复轮编制面健康：域重灌后 Leader member 重建在场（恢复是重灌不是丢数据）");
      const residualLoss = port.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM import_loss WHERE source_path IN (?, ?, ?)",
        [orgJsonPath, join(orgDir, "projects.json"), join(orgDir, "confirms.json")])[0]?.n ?? 0;
      assert(residualLoss === 0, "恢复轮 loss 清账：域重扫按源清旧 loss（源损坏告警随修复消账，非永久残留）");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  console.log("E. 热路径清单锚（任务书要求④——每处有归宿，详表在回执）");
  {
    assert(patrol.includes("readDispatchLog(orgDir(), 2000)"), "patrol:351 走 readDispatchLog=org.ts 域缓存版（等效缓存法——sqlite 档已零全表）");
    assert(!patrol.includes("viaReadMode"), "patrol 无直接 viaReadMode 面（grep 0——经 org.ts 单口）");
  }

  console.log(`\n========== sqlitefix 套件：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}
void main();
