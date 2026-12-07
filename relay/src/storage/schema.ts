// ---------- 基线 schema（M11-B1）：v1 = baseline-15-tables ----------
// DDL 逐字转录自冻结件 docs/v2-m10-freeze.md §2「DDL 定案（15 表）」——15 表 + 6 索引，
// FK/CHECK/唯一键/部分索引全按冻结件；表序即冻结件顺序（依赖拓扑有序，project/member 无外键先行）。
// 本文件零运行时逻辑：只导出 migrations（消费 A2 runMigrations）与表/索引名清单常量。
// 事务语义：v1 整段 DDL 在 runner 的单事务内执行，失败即回滚保留空库（user_version=0）可重跑。
// 冻结件随附语义注记（导入期翻译，不属于 DDL 执行）：
//   task 状态迁移：todo→backlog，doing→claimed，done→done；review_required=1 的 done 候选→submitted。
//   blocked 不入 status；gate_reason 非 NULL 即派生态 blocked。
//   dispatch 一行状态机：重投新建一行、attempt_no+1、parent_dispatch_id 指向父；旧终态行永不删除。
//   group_member 是关系表不替代 member/group 身份——command_role/task_participation 为组内角色覆盖，
//   可空=不覆盖时回落 member 行自身定义。
import type { Migration } from "./migrator.js";

/** 15 表名清单（sqlite_master 对账/导入器 loss list 对账用；"group" 是 SQL 关键字，SQL 里须带引号）。 */
export const STORAGE_TABLES = [
  "project",
  "member",
  "group",
  "group_member",
  "session",
  "task",
  "dispatch",
  "lesson",
  "org_confirm",
  "acceptance_sheet",
  "acceptance_item",
  "acceptance_result",
  "artifact",
  "notification",
  "notification_client_state",
] as const;

/** 6 索引名清单（idx_confirm_pending 为部分索引：WHERE status='pending'）。 */
export const STORAGE_INDEXES = [
  "idx_task_ready",
  "idx_dispatch_open",
  "idx_confirm_pending",
  "idx_artifact_attr",
  "idx_notification_action",
  "idx_acceptance_task",
] as const;

/** v2 导入台账表名清单（import_checkpoint + import_loss，M11-B2；非冻结件 15 表口径，单独列）。 */
export const IMPORT_LEDGER_TABLES = ["import_checkpoint", "import_loss"] as const;

/** v3 权限审计表名清单（permission_audit，P81-5；append-only 审计面，非冻结件 15 表口径，单独列）。 */
export const PERMISSION_AUDIT_TABLES = ["permission_audit"] as const;

/** v7 设备互信表名清单（device_trust，X1 多机编排 PRD §4.4/§4.5——「relay 侧 SQLite 仅
 * device_trust 一表」；pubkey 钉扎/租户域/首联确认/吊销四态，与 org 实体表族隔离单独列）。 */
export const DEVICE_TRUST_TABLES = ["device_trust", "device_admin_state"] as const; // CONNV4C1：+管理态表（冷却/忽略——与互信表同库同域清单）

/** v14 org 重灌 intent 台账表名清单（org_resync_pending，DEV-277 orgckpt-P2）：跨重启持久
 * intent 载体——写口推 ck 前同事务落标、boot 冷路径见标补刀后清标。非冻结件 15 表实体面，
 * intent 台账族，单独列（勿入 STORAGE_TABLES：v1 切片不建此表，15 表等值断言会红）。 */
export const ORG_RESYNC_TABLES = ["org_resync_pending"] as const;

// v1 基线 DDL——与冻结件 §2 逐字对齐（含引号写法 "group"）。
const BASELINE_15_TABLES_DDL = `
CREATE TABLE project (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, dir_fingerprint TEXT NOT NULL UNIQUE,
  anchor_dir TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0,
  is_hidden INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, ts INTEGER NOT NULL
);
CREATE TABLE member (
  id TEXT PRIMARY KEY, stable_identity TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL, business_role TEXT NOT NULL,
  command_role TEXT NOT NULL, task_participation TEXT NOT NULL,
  engine TEXT, provider TEXT, model TEXT, external_sid TEXT,
  joined_at INTEGER NOT NULL, retired_at INTEGER,
  last_heartbeat_at INTEGER, last_business_log_at INTEGER,
  status TEXT NOT NULL, archive_json TEXT NOT NULL DEFAULT '{}', ts INTEGER NOT NULL
);
CREATE TABLE "group" (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id),
  name TEXT NOT NULL, anchor_dir TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','active','parked','archived')),
  tier TEXT NOT NULL CHECK(tier IN ('轻立项','正经立项')), single_card INTEGER NOT NULL,
  headcount_json TEXT NOT NULL DEFAULT '[]', role_defaults_json TEXT NOT NULL DEFAULT '{}',
  hold_suggested_at INTEGER, archive_note TEXT,
  workflow_profile TEXT NOT NULL DEFAULT 'engineering', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE group_member (
  group_id TEXT NOT NULL REFERENCES "group"(id), member_id TEXT NOT NULL REFERENCES member(id),
  command_role TEXT, task_participation TEXT, joined_at INTEGER NOT NULL,
  retired_at INTEGER, archive_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(group_id, member_id)
);
CREATE TABLE session (
  id TEXT PRIMARY KEY, relay_session_id TEXT, group_id TEXT REFERENCES "group"(id),
  member_id TEXT REFERENCES member(id), external_sid TEXT, engine TEXT, provider TEXT, model TEXT,
  cwd TEXT NOT NULL, status TEXT NOT NULL, runtime_state_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE TABLE task (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES project(id), group_id TEXT REFERENCES "group"(id),
  session_id TEXT REFERENCES session(id), parent_task_id TEXT REFERENCES task(id),
  origin TEXT NOT NULL, external_sid TEXT, external_task_file_id TEXT,
  task_ref TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  scope_json TEXT NOT NULL DEFAULT '{}', handoff TEXT, assignee_id TEXT REFERENCES member(id),
  branch TEXT, artifact_id TEXT, depends_on_json TEXT NOT NULL DEFAULT '[]',
  gate_reason TEXT, gate_opened_at INTEGER, review_required INTEGER NOT NULL DEFAULT 0,
  review_status TEXT CHECK(review_status IN ('pending','passed','not_required')),
  workflow_profile TEXT, status TEXT NOT NULL CHECK(status IN ('backlog','claimed','submitted','ready_to_install','done')),
  deleted_at INTEGER, ts INTEGER NOT NULL
);
CREATE TABLE dispatch (
  id TEXT PRIMARY KEY, task_id TEXT REFERENCES task(id), group_id TEXT REFERENCES "group"(id),
  tier TEXT NOT NULL, target_member_id TEXT REFERENCES member(id),
  source_session_id TEXT REFERENCES session(id), actor TEXT NOT NULL, command_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('dispatched','running','done','failed')),
  receipt TEXT, attempt_no INTEGER NOT NULL DEFAULT 1,
  parent_dispatch_id TEXT REFERENCES dispatch(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE lesson (
  id TEXT PRIMARY KEY, group_id TEXT REFERENCES "group"(id), task_id TEXT REFERENCES task(id),
  text TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]',
  source_dispatch_id TEXT REFERENCES dispatch(id), created_at INTEGER NOT NULL
);
CREATE TABLE org_confirm (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, group_id TEXT REFERENCES "group"(id),
  title TEXT NOT NULL, reason TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
  created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT
);
CREATE TABLE acceptance_sheet (
  id TEXT PRIMARY KEY, task_id TEXT REFERENCES task(id), group_id TEXT REFERENCES "group"(id),
  title TEXT NOT NULL, created_at INTEGER NOT NULL, sheet_key TEXT
);
CREATE TABLE acceptance_item (
  id TEXT PRIMARY KEY, sheet_id TEXT NOT NULL REFERENCES acceptance_sheet(id),
  item_index INTEGER NOT NULL, task TEXT NOT NULL, item TEXT NOT NULL, criteria TEXT NOT NULL,
  UNIQUE(sheet_id,item_index)
);
CREATE TABLE acceptance_result (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES acceptance_item(id),
  verdict TEXT CHECK(verdict IN ('pass','fail') OR verdict IS NULL), note TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE artifact (
  source_id TEXT NOT NULL, normalized_path TEXT NOT NULL,
  project_id TEXT REFERENCES project(id), group_id TEXT REFERENCES "group"(id),
  session_id TEXT REFERENCES session(id), task_id TEXT REFERENCES task(id),
  delivery_group_key TEXT, size INTEGER, kind TEXT NOT NULL,
  existence_state TEXT NOT NULL CHECK(existence_state IN ('exists','missing','unknown')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(source_id, normalized_path)
);
CREATE TABLE notification (
  id TEXT PRIMARY KEY, project_id TEXT, group_id TEXT, session_id TEXT,
  level TEXT NOT NULL, category TEXT NOT NULL, payload_json TEXT NOT NULL,
  handled_at INTEGER, resolved_at INTEGER, condition_key TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE notification_client_state (
  notification_id TEXT NOT NULL REFERENCES notification(id), client_id TEXT NOT NULL,
  read_at INTEGER, dismissed_at INTEGER, PRIMARY KEY(notification_id, client_id)
);
CREATE INDEX idx_task_ready ON task(group_id,status,gate_reason);
CREATE INDEX idx_dispatch_open ON dispatch(group_id,status);
CREATE INDEX idx_confirm_pending ON org_confirm(status) WHERE status='pending';
CREATE INDEX idx_artifact_attr ON artifact(project_id,group_id,session_id,task_id);
CREATE INDEX idx_notification_action ON notification(level,resolved_at,handled_at);
CREATE INDEX idx_acceptance_task ON acceptance_sheet(task_id,group_id);
`;

// v7 设备互信（X1 多机编排，PRD §4.4「域内-首次确认」/§4.5「relay 侧 SQLite 仅 device_trust
// 一表（+pubkey 钉扎/revoked_at/confirmed_by/tenant 域字段）」）。行=一台对端设备（跨机 rl- 或
// 未来登录设备），生命周期：first_seen（pending）→ confirmed（确认卡 ✓ 落 confirmed_at/confirmed_by）
// → revoked（首联 ✗ 或事后吊销，同 dev 同钥重入仍拒——防换卡绕过）。pubkey 钉扎：已确认行换钥
// =冒名，写口拒绝（device-trust.ts upsertFirstSeen 校验），不覆盖。append 语义 + 少量 UPDATE
//（确认/吊销两拍），无 DELETE——信任历史可审计。
const DEVICE_TRUST_DDL = `
CREATE TABLE device_trust (
  dev TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  tenant TEXT,
  first_seen_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  confirmed_by TEXT,
  revoked_at INTEGER,
  first_msg_id TEXT,
  note TEXT
);
CREATE INDEX idx_device_trust_confirmed ON device_trust(confirmed_at);
`;

// v2 导入台账 DDL（M11-B2）——checkpoint 断点续跑表 + loss 台账表。
// 冻结件 §4 验收口径内（M1-1B：15 表 DDL、6 索引、FK/CHECK、schema_version、checkpoint 表）。
// checkpoint 五元组=path+mtime_ms+line_count+offset+schema_version；offset 存列名 line_offset
// （offset 是 SQL 关键字），行数语义：前 offset 行已处理，续跑从 offset+1 行起。
// loss 台账：缺归因/坏行/悬空引用追加记录，实体行归因列写 NULL，绝不造关联（冻结件 §1 口径）。
const IMPORT_LEDGER_DDL = `
CREATE TABLE import_checkpoint (
  path TEXT PRIMARY KEY,
  mtime_ms INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  line_offset INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE import_loss (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_path TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  reason TEXT NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`;

// v3 权限审计（P81-5）——两闸求值结果落库（成功与拒绝都落，081 §6.3「拒绝也写审计，
// 但不得创建一个声称已 bypass 的会话状态」）。十字段=策略核 PolicyResult 八字段
//（requested/normalized/effective/native/capability_state/engine/reason/policy_source）
//+environment/dir_scope 两维（§6.1 审计清单）；另附 tier/actor/session_id/command_id/
// created_at 运维列。append-only 审计语义（无 UPDATE/DELETE 路径）；写面=经 StoragePort
// 单写者（permission-audit.ts），不新建 JSON 账（D10 口径）。
const PERMISSION_AUDIT_DDL = `
CREATE TABLE permission_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requested_mode TEXT, normalized_mode TEXT,
  effective_mode TEXT NOT NULL, native_mode TEXT,
  capability_state TEXT, engine TEXT,
  reason TEXT NOT NULL, policy_source TEXT,
  environment TEXT, dir_scope TEXT,
  tier TEXT, actor TEXT, session_id TEXT, command_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_permission_audit_created ON permission_audit(created_at);
`;

/** 迁移列表：v1 一次性建全 15 表 + 6 索引；v2 导入台账（checkpoint+loss）；v3 权限审计（v4+ 逐版追加）。入口 runMigrations(port, migrations)。 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "baseline-15-tables",
    up: (p) => p.exec(BASELINE_15_TABLES_DDL),
  },
  {
    version: 2,
    name: "import-ledger",
    up: (p) => p.exec(IMPORT_LEDGER_DDL),
  },
  {
    version: 3,
    name: "permission-audit",
    up: (p) => p.exec(PERMISSION_AUDIT_DDL),
  },
  {
    // W-SMIMPL ②：dispatch 表补回执缺失标记列（done 无「结果：」行=worker 静默收工的
    // 观测标记）。v1 基线不动（迁移惯例），既有库/新库统一经 v4 增量；0/1 布尔，
    // null/0 读侧不带键（宽容口径与 DispatchEntry.receipt_missing?: boolean 对齐）。
    version: 4,
    name: "dispatch-receipt-missing",
    up: (p) => p.exec("ALTER TABLE dispatch ADD COLUMN receipt_missing INTEGER"),
  },
  {
    // #G3+#G5 板卡富模型+失败分类学：dispatch 表补三列（failure_reason 失败枚举/
    // retry_of 自动重试标记/priority 优先级透传）。v4 同款增量惯例；三列全可空
    //（旧行/未标注不带键，与 DispatchEntry 可选字段对齐——投影不再丢新字段）。
    version: 5,
    name: "dispatch-rich-model",
    up: (p) => {
      p.exec("ALTER TABLE dispatch ADD COLUMN failure_reason TEXT");
      p.exec("ALTER TABLE dispatch ADD COLUMN retry_of TEXT");
      p.exec("ALTER TABLE dispatch ADD COLUMN priority TEXT");
    },
  },

  {
    version: 6,
    name: "#292-B2 import_checkpoint.mtime_ns（B 路审查真根修：ms 取整在等长覆盖写形态下同毫秒碰撞=checkpoint 假有效=投影陈旧=写回抹写；org 三源先行接入，其余六域逐批补传参）",
    up: (p) => p.exec("ALTER TABLE import_checkpoint ADD COLUMN mtime_ns TEXT"),
  },
  {
    // S3 一致性三小改（relfix-s，multica mech2 P3/P7 范式）：dispatch 表补两列——
    // generation=dispatched 行世代戳（收口 CAS 比对：末行世代失配=单已被重投推进，
    // 旧引用跳过写，防 drain 残留覆盖新世代）；task_snapshot_json=认领既有板卡派单时
    // 的关键字段基线（收口对比「单在跑期间板被谁动过」，对账根治前置）。两列全可空
    //（旧行/新卡派单不带，宽容口径与 DispatchEntry 可选字段对齐）。
    version: 7,
    name: "relfix-s S3 dispatch generation + task_snapshot（世代 CAS + IssueSnapshot 基线）",
    up: (p) => {
      p.exec("ALTER TABLE dispatch ADD COLUMN generation INTEGER");
      p.exec("ALTER TABLE dispatch ADD COLUMN task_snapshot_json TEXT");
    },
  },
  {
    // M1 run 机器留档（multica 借①，2026-10-29 批）：dispatch 表补 run_ref 列（原 v7，收割合并时因 relfix-s S3 同号改 v8）——终态
    // 行由 appendDispatch 咽喉回填（<artifacts>/dispatch-runs/<id> 三件套机器档目录
    // 名）。v4/v5 同款增量惯例；可空（审计行/drill/queued-only 不归档不带键，与
    // DispatchEntry.run_ref?: string 宽容对齐）。
    version: 8,
    name: "dispatch-run-ref",
    up: (p) => p.exec("ALTER TABLE dispatch ADD COLUMN run_ref TEXT"),
  },
  {
    // X1 多机编排（PRD v0.3 §4.4/§4.5）：设备互信表——pubkey 钉扎 + 首联确认 + 吊销 + 租户域。
    // relay 侧 SQLite 本批唯一新表（PRD 明文「仅 device_trust 一表」，其余 xmsg 账本走文件域）。
    version: 9,
    name: "x1-device-trust（设备互信：首联确认卡消费方，pubkey 钉扎防换钥冒名；原 v7 收割合并时因 S3/run_ref 已占 v7/v8 改 v9）",
    up: (p) => p.exec(DEVICE_TRUST_DDL),
  },
  {
    // planlane 批（1104 用户想法）：task.status CHECK 扩 planned（规划中——不可认领，
    // 板卡域新增态，词表权威 org-schema BOARD_ENTRY_STATUSES）。SQLite CHECK 约束
    // 不可 ALTER，须重建表；连接级 foreign_keys=ON 且 PRAGMA foreign_keys 在事务内是
    // no-op（migrator 逐版包事务），可用的只有事务级 defer_foreign_keys——但**裸
    // 「CREATE 新表→搬行→DROP 旧→RENAME」在 defer 下 COMMIT 必炸**（better-sqlite3
    // 实测：DROP 的隐式 DELETE 记账旧表违例，COMMIT 复查不认 RENAME 复活的新表，
    // foreign_key_check 数据面干净仍失败）。实测可行序（M 序，含子表行场景验证）：
    // defer → TEMP 快照 → 建 v10 表 → **先 DELETE 旧表行**（违例记账，COMMIT 按现值
    // 复查可解）→ DROP 空表（零新违例）→ RENAME → 回灌 → 重建索引。列集与 v1 基线
    // 逐字同构（v4/v5/v7/v8 只动过 dispatch，task 列集未变过），仅 CHECK 词表加
    // 'planned'；idx_task_ready 随表俱灭须重建（索引 DDL 同 v1）。
    version: 10,
    name: "planlane（task.status CHECK 扩 planned 规划中——defer+TEMP 快照重建表改 CHECK+重建 idx_task_ready）",
    up: (p) => {
      p.exec("PRAGMA defer_foreign_keys = ON");
      p.exec("CREATE TEMP TABLE task_m10 AS SELECT * FROM task");
      p.exec(`
CREATE TABLE task_v10 (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES project(id), group_id TEXT REFERENCES "group"(id),
  session_id TEXT REFERENCES session(id), parent_task_id TEXT REFERENCES task(id),
  origin TEXT NOT NULL, external_sid TEXT, external_task_file_id TEXT,
  task_ref TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  scope_json TEXT NOT NULL DEFAULT '{}', handoff TEXT, assignee_id TEXT REFERENCES member(id),
  branch TEXT, artifact_id TEXT, depends_on_json TEXT NOT NULL DEFAULT '[]',
  gate_reason TEXT, gate_opened_at INTEGER, review_required INTEGER NOT NULL DEFAULT 0,
  review_status TEXT CHECK(review_status IN ('pending','passed','not_required')),
  workflow_profile TEXT, status TEXT NOT NULL CHECK(status IN ('planned','backlog','claimed','submitted','ready_to_install','done')),
  deleted_at INTEGER, ts INTEGER NOT NULL
)`);
      p.exec("DELETE FROM task");
      p.exec("DROP TABLE task");
      p.exec("ALTER TABLE task_v10 RENAME TO task");
      p.exec("INSERT INTO task SELECT * FROM task_m10");
      p.exec("DROP TABLE task_m10");
      p.exec("CREATE INDEX idx_task_ready ON task(group_id,status,gate_reason)");
    },
  },
  {
    // prchip（1104 用户问「pr 审查在泳道里有体现吗」）：dispatch 表补两列（pr_url PR
    // 地址 / pr_state PR 状态快照——orgAction pr-report 写入，词表 org-schema PR_STATES）。
    // v4/v5/v7/v8 同款增量惯例；两列全可空（旧行/无 PR 单不带键，与 DispatchEntry
    // 可选字段对齐——投影不再丢新字段）。板卡侧走 task.scope_json.board_entry 全字段
    // 快照（免加列），dispatch 台账审计面走本两列。
    version: 11,
    name: "prchip dispatch pr_url + pr_state（PR 徽章数据源·快照值不查 GitHub）",
    up: (p) => {
      p.exec("ALTER TABLE dispatch ADD COLUMN pr_url TEXT");
      p.exec("ALTER TABLE dispatch ADD COLUMN pr_state TEXT");
    },
  },
  {
    // CONNV4C1 批C-件一（1117 用户令模块三）：设备管理态表——kick 冷却（wb-/wt- 账号类
    // 24h 静默期）+ ignore 忽略清单（常驻拉黑）。与 device_trust 同库同域（互信=信任
    // 生命周期，管理态=运维静默层——两张表解耦：冷却不动 trust（期满自动回正常），
    // 忽略写 trust 吊销+本表留痕（unignore 双清）。幂等 upsert，无 DELETE（审计可查）。
    version: 12,
    name: "connv4c1-device-admin-state（踢冷却 24h/忽略常驻——与互信表同库）",
    up: (p) =>
      p.exec(`CREATE TABLE device_admin_state (
  dev TEXT PRIMARY KEY,
  cooldown_until INTEGER,
  ignored_at INTEGER,
  note TEXT
)`),
  },
  {
    // [v8-M2 E5] dispatch.status CHECK 扩 blocked/question（收口 outcome 四值——回执
    // 「结果：」行头前缀携带的两出口：「等外部」「要人」不再伪装 failed）。与
    // in_review/queued 的 loss 先例不同：两值是**终态**，sqlite 档丢行=收敛视图
    // （readDispatchFromDbCached）永停 running——锚锁/重投终态判据/对账全断，故
    // CHECK 必须重建扩值（importer 词表 import-dispatch-lesson.ts 同步）。SQLite
    // CHECK 不可 ALTER，v10 planlane 同款 M 序重建（defer → TEMP 快照 → 建新表 →
    // **先 DELETE 旧表行**（违例记账 COMMIT 按现值复查可解）→ DROP 空表 → RENAME →
    // 回灌 → 重建索引）。列集与 v1 基线+v4/v5/#G3/#G5/S3/run_ref/v11 累积列逐字同构
    // （ALTER ADD 列恒尾插，行内展开同序），仅 CHECK 词表 +blocked/question；
    // idx_dispatch_open 随表俱灭须重建（索引 DDL 同 v1）。
    version: 13,
    name: "v8-m2-e5 dispatch.status CHECK 扩 blocked/question（outcome 四值终态出口·defer+TEMP 快照重建表）",
    up: (p) => {
      p.exec("PRAGMA defer_foreign_keys = ON");
      p.exec("CREATE TEMP TABLE dispatch_m13 AS SELECT * FROM dispatch");
      p.exec(`
CREATE TABLE dispatch_v13 (
  id TEXT PRIMARY KEY, task_id TEXT REFERENCES task(id), group_id TEXT REFERENCES "group"(id),
  tier TEXT NOT NULL, target_member_id TEXT REFERENCES member(id),
  source_session_id TEXT REFERENCES session(id), actor TEXT NOT NULL, command_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('dispatched','running','done','failed','blocked','question')),
  receipt TEXT, attempt_no INTEGER NOT NULL DEFAULT 1,
  parent_dispatch_id TEXT REFERENCES dispatch(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  receipt_missing INTEGER, failure_reason TEXT, retry_of TEXT, priority TEXT,
  generation INTEGER, task_snapshot_json TEXT, run_ref TEXT, pr_url TEXT, pr_state TEXT
)`);
      p.exec("DELETE FROM dispatch");
      p.exec("DROP TABLE dispatch");
      p.exec("ALTER TABLE dispatch_v13 RENAME TO dispatch");
      p.exec("INSERT INTO dispatch SELECT * FROM dispatch_m13");
      p.exec("DROP TABLE dispatch_m13");
      p.exec("CREATE INDEX idx_dispatch_open ON dispatch(group_id,status)");
    },
  },
  {
    // orgckpt-P2（DEV-277，night-reviewer DEV-268 审查 P2）：org 写面崩溃窗持久 intent 表。
    // 病面：in-tx 路径 ck 随事务 commit 落库后、消费口（resyncOrgDomainsAfterCommit）同步
    // 重灌前，进程被硬杀（SIGKILL/断电——同一 JS turn 两条同步语句间的毫秒级窗）→
    // ck 已匹配＋行未落库 → P0 形态残留，重启不自愈（DB 内 ck 持久匹配，快进口恒命中），
    // 直到下一次任意 org 写口成功或源变更。修=写口推 ck 的同一事务内落本标（原子），
    // boot 冷路径（importAllForShadow org 步）见标即 forceRescan 补刀，成功清标。
    version: 14,
    name: "orgckpt-p2 org_resync_pending（commit→重灌崩溃窗持久 intent：见标即 forceRescan 补刀）",
    up: (p) => p.exec("CREATE TABLE IF NOT EXISTS org_resync_pending (org_dir TEXT PRIMARY KEY, marked_at INTEGER NOT NULL)"),
  },
];
