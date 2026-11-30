package expo.modules.relaynotify

import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

/**
 * DEV-78（S2-A3·②）15min 周期心跳探测（WorkManager 周期任务的最小周期即 15min）。
 *
 * 为什么是 WorkManager 而不是 JS 定时器：进程被杀/被冻时 JS 定时器全灭，恰恰是
 * 要治的 R2 场景——JobScheduler 持久化调度，进程死了也会为跑 worker 把进程拉起。
 *
 * 探测门（卡面「仅当全源 offline/unpaired 时才发起——避免耗电争议」）分两层：
 *   - JS 报位（reportLinkState 落盘）：JS 存活且健康时报 all_dead=false＋新鲜时间
 *     戳 → worker 直接空转，零动作零耗电；
 *   - 静默兜底：报位超 16min 未刷新＝JS 被杀/被冻（活着就会 5min 刷一次）→
 *     按「全死」放行——真·需要外力唤的场景。
 *
 * 放行后两路唤醒：
 *   ① JS 存活（进程在缓存态被 worker 唤醒，cgroup 随进程活跃解冻）→ onHeartbeatWake
 *      事件直达 store 分诊重连（selfheal.ts 的 wakePlanFor）；
 *   ② 进程全灭（JS 不随进程自起——Expo JS 随 Activity 起跑，DEV-78 回执卡点披露）→
 *      尽力重建 FGS：进程+常驻通知回来（下次开 App 冷启即自动连）。31+ 后台起 FGS
 *      受系统限制，电池豁免（doze 白名单）在豁免名单内可成——正是 A3-③ 引导的
 *      一次性设置；不豁免则抛异常被吞，worker 空转等下一拍。
 */
class RelayHeartbeatWorker(appContext: Context, params: WorkerParameters) :
  CoroutineWorker(appContext, params) {

  override suspend fun doWork(): Result {
    val sp = applicationContext.getSharedPreferences("relay_selfheal", Context.MODE_PRIVATE)
    if (!sp.getBoolean("fgs_ever_started", false)) return Result.success()
    val reportedAt = sp.getLong("reported_at", 0L)
    val allDead = sp.getBoolean("all_dead", true)
    val stale = System.currentTimeMillis() - reportedAt > RelayNotifyModule.REPORT_STALE_MS
    if (!(allDead || stale)) return Result.success()

    SelfHealState.lastWorkerWakeAt = System.currentTimeMillis()
    // ① JS 存活路径：事件直达
    RelayNotifyModule.instance?.sendEvent(
      "onHeartbeatWake",
      mapOf("at" to SelfHealState.lastWorkerWakeAt),
    )
    // ② 进程全灭路径：尽力重建 FGS（服务活着就不重复起——startForegroundService
    //    幂等但 31+ 后台受限，能省一次是一次）
    if (!SelfHealState.serviceAlive) {
      try {
        val intent = Intent(applicationContext, RelayForegroundService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          applicationContext.startForegroundService(intent)
        } else {
          applicationContext.startService(intent)
        }
      } catch (_: Exception) {
        // ForegroundServiceStartNotAllowedException（31+ 未豁免）等——静默，等下一拍
      }
    }
    return Result.success()
  }
}
