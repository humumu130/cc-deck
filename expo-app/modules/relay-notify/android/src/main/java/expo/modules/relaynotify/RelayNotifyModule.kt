package expo.modules.relaynotify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// DEV-78（S2-A3）自愈状态面：Service/Worker 与 JS 三方共见的进程内单例。
// @Volatile：worker 走后台线程、onStartCommand 走主线程、JS Function 桥随时读
object SelfHealState {
  @Volatile var serviceAlive: Boolean = false // FGS 本体生死（onCreate/onDestroy 维护）
  @Volatile var lastStartAt: Long = 0 // 最近一次 onStartCommand（含 JS 主动 start）
  @Volatile var restarts: Int = 0 // 重启路径计数（START_STICKY 系统拉起，null intent）
  @Volatile var lastRestartAt: Long = 0
  @Volatile var lastWorkerWakeAt: Long = 0 // 心跳 worker 最近一次放行探测
}

const val FG_CHANNEL_ID = "relay_fg"
// #349：渠道重要性在创建时锁定（同 id 重建改不动）——早期版本若以低级别建过
// relay_alert，heads-up 永远不弹。换新 id 并删旧渠道；IMPORTANCE_HIGH 才有横幅直弹
const val ALERT_CHANNEL_ID = "relay_alert_hu"
const val LEGACY_ALERT_CHANNEL_ID = "relay_alert"
const val FG_NOTIFICATION_ID = 1
const val ALERT_NOTIFICATION_ID = 2
const val FG_TITLE = "CC Deck" // #301 品牌统一（原 "Cloud Code Relay"）

// 常驻前台服务：保活 WS 连接（用户也能从通知知晓后台运行）
class RelayForegroundService : Service() {
  private var wakeLock: android.os.PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    SelfHealState.serviceAlive = true
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    SelfHealState.lastStartAt = System.currentTimeMillis()
    // DEV-78（S2-A3·①）重启即连：START_STICKY 的系统拉起路径 intent 为 null
    //（进程被杀后系统重建服务；非重启的每次 start 都带非空 intent）。此时向 JS
    // 广播 onFgsRestart——JS 存活（服务被单独杀、进程未死）即 store 分诊全源
    // 重连；JS 不在（进程同灭）事件自然丢弃，JS 随 Activity 冷启时本就自动连
    SelfHealState.serviceAlive = true
    if (intent == null) {
      SelfHealState.restarts += 1
      SelfHealState.lastRestartAt = System.currentTimeMillis()
      RelayNotifyModule.instance?.sendEvent(
        "onFgsRestart",
        mapOf("restarts" to SelfHealState.restarts, "at" to SelfHealState.lastRestartAt),
      )
    }
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    ensureChannel(nm, FG_CHANNEL_ID, "后台连接", NotificationManager.IMPORTANCE_MIN)
    val pi = launchIntent(this, 0)
    val notif = buildNotification(this, FG_CHANNEL_ID, FG_TITLE, "保持与 PC 的连接中", pi, ongoing = true)
    // #85（2026-09-21）FGS type：35+ 的 dataSync 有 6h 硬性时限（onTimeout 不停即
    // crash），且部分 ROM 对 dataSync 型冻结策略激进——换 specialUse（自有分发，
    // 无 Play 政策审查；PROPERTY_SPECIAL_USE_FGS_SUBTYPE 在 manifest 里声明用途）。
    // 34 以下不认识 specialUse：29-33 沿用 dataSync（无时限问题），更老不传 type
    when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE ->
        startForeground(FG_NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
        startForeground(FG_NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      else -> startForeground(FG_NOTIFICATION_ID, notif)
    }
    // #85 PARTIAL_WAKE_LOCK：息屏后保 CPU 不睡——JS 心跳（15s/拍）在深睡下定时器
    // 全停，WS 因无流量被 NAT/服务端掐断（用户实测后台几分钟即断）。与 FGS 互补：
    // FGS 防进程被杀，WakeLock 防 CPU 休眠；厂商层 freezer 冻结仍需电池豁免
    //（App 设置抽屉「后台保活」引导）。持有代价是耗电，属保活诉求的必要成本
    val pm = getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
    if (wakeLock?.isHeld != true) {
      wakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "ccdeck:relay_fg").apply {
        setReferenceCounted(false)
        acquire()
      }
    }
    return START_STICKY
  }

  override fun onDestroy() {
    SelfHealState.serviceAlive = false
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    super.onDestroy()
  }
}

// 渠道创建幂等（已存在同名同重要性的渠道为 no-op）
private fun ensureChannel(nm: NotificationManager, id: String, name: String, importance: Int) {
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    nm.createNotificationChannel(NotificationChannel(id, name, importance))
  }
}

// 回到 App 的点击意图（requestCode 区分前台/提醒两处 PendingIntent）
private fun launchIntent(ctx: Context, requestCode: Int): PendingIntent? {
  return PendingIntent.getActivity(
    ctx, requestCode,
    ctx.packageManager.getLaunchIntentForPackage(ctx.packageName),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  )
}

private fun buildNotification(ctx: Context, channelId: String, title: String, body: CharSequence, pi: PendingIntent?, ongoing: Boolean): Notification {
  val icon = ctx.applicationInfo.icon
  return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    Notification.Builder(ctx, channelId)
      .setContentTitle(title).setContentText(body).setSmallIcon(icon)
      .setContentIntent(pi).setOngoing(ongoing).setAutoCancel(!ongoing)
      .build()
  } else {
    @Suppress("DEPRECATION")
    Notification.Builder(ctx)
      .setContentTitle(title).setContentText(body).setSmallIcon(icon)
      .setContentIntent(pi).setOngoing(ongoing).setAutoCancel(!ongoing)
      // #349 pre-O：heads-up 走 notification priority（O+ 由渠道重要性决定）
      .setPriority(if (ongoing) Notification.PRIORITY_MIN else Notification.PRIORITY_HIGH)
      .build()
  }
}

class RelayNotifyModule : Module() {
  companion object {
    // DEV-78：Service/Worker → JS 的事件出口（sendEvent 只在模块实例上）。expo 模块
    // 实例由模块注册表持有，这里只留指针不接管生命周期；@Volatile 跨线程可见
    @Volatile internal var instance: RelayNotifyModule? = null
    const val HEARTBEAT_WORK_NAME = "relay_heartbeat"
    // worker 探测门的「JS 静默」窗：报位超此毫秒未刷新＝JS 被杀/被冻，兜底放行探测。
    // 16min＝一个 15min 周期＋1min 松量（JS 侧 5min 定期刷新，健康时永不触此窗）
    const val REPORT_STALE_MS = 16L * 60_000
  }

  override fun definition() = ModuleDefinition {
    Name("RelayNotify")
    Events("onFgsRestart", "onHeartbeatWake")

    OnCreate {
      // 注意 this 标签：lambda 处在 ModuleDefinition builder 作用域，裸 this 是
      // builder 不是模块——必须显式取外层模块实例
      instance = this@RelayNotifyModule
    }

    OnDestroy {
      if (instance === this@RelayNotifyModule) instance = null
    }

    Function("start") {
      val ctx = appContext.reactContext ?: return@Function false
      // DEV-78：首启播种报位——JS 起连接周期即随 60s 拍报真值，但「从未报过」
      //（reported_at=0）会被 worker 的静默窗误读成「JS 全死」；播种 all_dead=false
      //＋新鲜时间戳给出 16min 空窗。fgs_ever_started：从未启用保活的安装（零配置
      // 新机）worker 不做 FGS 复活，防幽灵常驻通知
      ctx.getSharedPreferences("relay_selfheal", Context.MODE_PRIVATE)
        .edit()
        .putBoolean("fgs_ever_started", true)
        .putLong("reported_at", System.currentTimeMillis())
        .putBoolean("all_dead", false)
        .apply()
      val intent = Intent(ctx, RelayForegroundService::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        ctx.startForegroundService(intent)
      } else {
        ctx.startService(intent)
      }
      true
    }

    Function("stop") {
      val ctx = appContext.reactContext ?: return@Function false
      ctx.stopService(Intent(ctx, RelayForegroundService::class.java))
      true
    }

    // DEV-78 自愈三函数——fgsInfo：FGS 生死＋重启账（JS 侧保活去抖的权威校验源：
    // notify.ts 的 fgRunning 单布尔在「ROM 只杀服务不杀进程」时陈旧为 true，靠
    // 这里的 serviceAlive 纠偏；restarts/lastRestartAt 供诊断与测试断言）
    Function("fgsInfo") {
      mapOf(
        "running" to SelfHealState.serviceAlive,
        "lastStartAt" to SelfHealState.lastStartAt,
        "restarts" to SelfHealState.restarts,
        "lastRestartAt" to SelfHealState.lastRestartAt,
        "lastWorkerWakeAt" to SelfHealState.lastWorkerWakeAt,
      )
    }

    // DEV-78 reportLinkState：JS 周期落盘「全源死活」——WorkManager worker 无法读
    // JS 内存，探测门（RelayHeartbeatWorker）只认这份持久化报位。返 Boolean 回执
    //（裸 return@Function 是 Unit，与 .apply() 的 Editor 返回推断冲突——同款
    // 约束见 scheduleHeartbeat/cancelHeartbeat）
    Function("reportLinkState") { allDead: Boolean ->
      val ctx = appContext.reactContext ?: return@Function false
      ctx.getSharedPreferences("relay_selfheal", Context.MODE_PRIVATE)
        .edit()
        .putBoolean("all_dead", allDead)
        .putLong("reported_at", System.currentTimeMillis())
        .apply()
      true
    }

    // DEV-78 scheduleHeartbeat：15min 周期自愈探测（WorkManager，KEEP 防重复链）。
    // 挂在 FGS start 后（notify.ts startForegroundService 内联调用）——保活诉求在，
    // 自愈随行；stop（源删光/手动断开）时 cancelHeartbeat 对称收掉
    Function("scheduleHeartbeat") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      val req = androidx.work.PeriodicWorkRequestBuilder<RelayHeartbeatWorker>(
        15, java.util.concurrent.TimeUnit.MINUTES,
      )
        .setConstraints(
          androidx.work.Constraints.Builder()
            .setRequiredNetworkType(androidx.work.NetworkType.CONNECTED)
            .build(),
        )
        .build()
      androidx.work.WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(
        HEARTBEAT_WORK_NAME,
        androidx.work.ExistingPeriodicWorkPolicy.KEEP,
        req,
      )
      true
    }

    Function("cancelHeartbeat") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      androidx.work.WorkManager.getInstance(ctx).cancelUniqueWork(HEARTBEAT_WORK_NAME)
      true
    }

    // 高优先级提醒（WAITING 等确认/任务完成）；无通知权限时静默跳过
    Function("notify") { title: String, body: String ->
      val ctx = appContext.reactContext ?: return@Function
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (!nm.areNotificationsEnabled()) return@Function
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        nm.deleteNotificationChannel(LEGACY_ALERT_CHANNEL_ID) // #349 清掉低级别旧渠道
      }
      ensureChannel(nm, ALERT_CHANNEL_ID, "会话提醒", NotificationManager.IMPORTANCE_HIGH)
      val notif = buildNotification(ctx, ALERT_CHANNEL_ID, title, body, launchIntent(ctx, 1), ongoing = false)
      try {
        nm.notify(ALERT_NOTIFICATION_ID, notif)
      } catch (_: SecurityException) {}
    }

    // #301/#355 更新前台服务通知正文（App 侧按会话/连接态刷新）：同 channel/id 重建
    // Notification 覆盖常驻通知。#355 stats 版用彩色灯点+数字（working 琥珀/waiting 红/
    // error 橙/done 绿，同列表 statChips 语言）——SpannableString 着色，纯文本通知做不到
    Function("update") { text: String ->
      val ctx = appContext.reactContext ?: return@Function
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      ensureChannel(nm, FG_CHANNEL_ID, "后台连接", NotificationManager.IMPORTANCE_MIN)
      val notif = buildNotification(ctx, FG_CHANNEL_ID, FG_TITLE, text, launchIntent(ctx, 0), ongoing = true)
      try {
        nm.notify(FG_NOTIFICATION_ID, notif)
      } catch (_: SecurityException) {}
    }

    // #364 真机彩点全灰：FGS 渠道 IMPORTANCE_MIN 下系统按单色模式渲染通知，
    // ForegroundColorSpan 被剥离——改用自带颜色的 emoji 圆点（🟡working/🔴waiting/
    // 🟠error/🟢done），零计数档不显示，同列表 statChips 语义
    // #370 title 由 App 侧传状态概览（展开态系统头部已显 App 名，自设 CC Deck 会双标题）
    Function("updateStats") { working: Int, waiting: Int, error: Int, done: Int, title: String ->
      val ctx = appContext.reactContext ?: return@Function
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      ensureChannel(nm, FG_CHANNEL_ID, "后台连接", NotificationManager.IMPORTANCE_MIN)
      val parts = listOf(
        "🟡" to working,
        "🔴" to waiting,
        "🟠" to error,
        "🟢" to done,
      ).filter { it.second > 0 }
      // 尾部不再重复"共 N 会话"（title 第一行已含总数），只留彩点+数量
      val body = buildString {
        for ((dot, n) in parts) append(dot).append(n).append(" ")
      }.trimEnd()
      val notif = buildNotification(ctx, FG_CHANNEL_ID, title.ifBlank { FG_TITLE }, body, launchIntent(ctx, 0), ongoing = true)
      try {
        nm.notify(FG_NOTIFICATION_ID, notif)
      } catch (_: SecurityException) {}
    }

    // #60/#59 后台保活豁免查询：ColorOS 等国产 ROM 在 FGS 运行下仍以 cgroup freezer
    // 冻结进程（2026-09-19 实测 /proc/<pid>/cgroup: freezer:/frozen 而 FGS isForeground=true），
    // WS 静默死、本地通知发不出。加入电池优化豁免（doze 白名单）后实测保持 thaw + 连接不断。
    // isIgnoringBatteryOptimizations 即该豁免状态的权威查询（adb dumpsys deviceidle whitelist 同源）
    Function("batteryExempt") {
      val ctx = appContext.reactContext ?: return@Function false
      val pm = ctx.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
      pm.isIgnoringBatteryOptimizations(ctx.packageName)
    }

    // #85 拉起电池豁免入口，三级兜底（2026-09-21 用户实测 ColorOS 点「去优化」无反应：
    // 主对话框 activity 缺失/被吞，旧实现静默失败 → 豁免从未授上 → freezer 冻结无解）。
    // 返回实际打开的页面：dialog=确认对话框 / list=电池优化列表页 / details=应用详情页
    // / none=全失败——JS 侧据此给手动路径引导（expo Function DSL 用尾表达式返回值）
    Function("requestBatteryExempt") {
      val ctx = appContext.reactContext
      if (ctx == null) {
        "none"
      } else {
        val pkg = android.net.Uri.parse("package:" + ctx.packageName)
        fun tryStart(intent: Intent): Boolean {
          intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          return try { ctx.startActivity(intent); true } catch (_: Exception) { false }
        }
        // 主路径：AOSP 标准确认对话框（一键允许/拒绝）→ 列表页（所有 ROM 都有，
        // 用户找到 App 设「不允许优化」）→ 应用详情页（至少能到达本 App 设置）
        when {
          tryStart(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkg)) -> "dialog"
          tryStart(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) -> "list"
          tryStart(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg)) -> "details"
          else -> "none"
        }
      }
    }

    // #399/#237 保存到系统「下载/CC Deck/」（0.6.3 同号重发线 816b1b76 语义重放，
    // 2026-12-10；原立意 2026-10-03 用户反馈「想下载都不行」：此前唯一出口是系统
    // 分享面板，其中「保存文件」入口在部分 ROM 上时隐时现）。API 29+ 走
    // MediaStore.Downloads（免存储权限，系统下载管理可索引）；API<29 直写公共
    // Download 目录（WRITE_EXTERNAL_STORAGE 已声明）。path 接受 file:// uri 或裸
    // 路径（均为 App 沙盒内缓存文件）；返回落点相对路径供 UI 提示
    Function("saveToDownloads") { path: String, mime: String, displayName: String ->
      val ctx = appContext.reactContext ?: throw CodedException("ERR_NO_CONTEXT", "应用上下文不可用，请重试", null)
      val src = java.io.File(android.net.Uri.parse(path).path ?: path)
      if (!src.exists()) throw CodedException("ERR_FILE", "文件不存在（缓存可能已清理，请重新拉取）", null)
      val safe = displayName.replace(Regex("[\\\\/:*?\"<>|]"), "_").takeLast(120).ifBlank { "artifact" }
      val dir = "CC Deck"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val values = android.content.ContentValues().apply {
          put(android.provider.MediaStore.Downloads.DISPLAY_NAME, safe)
          put(android.provider.MediaStore.Downloads.MIME_TYPE, if (mime.isBlank()) "application/octet-stream" else mime)
          put(android.provider.MediaStore.Downloads.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS + "/" + dir)
          put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = ctx.contentResolver
        val item = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
          ?: throw CodedException("ERR_INSERT", "创建下载记录失败", null)
        try {
          // IS_PENDING 流程：先占位再写流，失败删记录不留半截文件
          resolver.openOutputStream(item)?.use { out -> src.inputStream().use { it.copyTo(out) } }
            ?: throw CodedException("ERR_WRITE", "打开下载写入流失败", null)
          values.clear()
          values.put(android.provider.MediaStore.Downloads.IS_PENDING, 0)
          resolver.update(item, values, null, null)
        } catch (e: Exception) {
          resolver.delete(item, null, null)
          throw CodedException("ERR_WRITE", "写入下载失败：${e.message}", e)
        }
      } else {
        @Suppress("DEPRECATION")
        val sub = java.io.File(
          android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS),
          dir,
        )
        if (!sub.exists()) sub.mkdirs()
        src.copyTo(java.io.File(sub, safe), overwrite = true)
      }
      "${android.os.Environment.DIRECTORY_DOWNLOADS}/$dir/$safe"
    }
  }
}
