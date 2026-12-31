package com.aconnector.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat

// Фоновый сервис «на связи»: удерживает процесс, CPU и Wi-Fi,
// пока идёт хотя бы одно P2P-соединение.
class ConnectionService : Service() {

  companion object {
    const val CH_ID = "aconn_keepalive"
    const val NOTIF_ID = 42
    @Volatile var running = false
      private set

    fun start(ctx: Context) {
      val i = Intent(ctx, ConnectionService::class.java)
      if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
    }
    fun stop(ctx: Context) { ctx.stopService(Intent(ctx, ConnectionService::class.java)) }
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26) {
      nm.createNotificationChannel(
        NotificationChannel(CH_ID, "aConnector", NotificationManager.IMPORTANCE_LOW)
      )
    }
    val pi = PendingIntent.getActivity(
      this, 0,
      packageManager.getLaunchIntentForPackage(packageName),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val n: Notification = NotificationCompat.Builder(this, CH_ID)
      .setContentTitle("aConnector на связи")
      .setContentText("Приём подключений в фоне")
      .setSmallIcon(applicationInfo.icon)
      .setContentIntent(pi)
      .setOngoing(true)
      .build()
    startForeground(NOTIF_ID, n)
    running = true

    val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aconnector:keepalive")
      .apply { acquire() }
    val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    val mode = if (Build.VERSION.SDK_INT >= 29)
      WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
    wifiLock = wm.createWifiLock(mode, "aconnector:wifi").apply { acquire() }
  }

  override fun onDestroy() {
    try { wakeLock?.release() } catch (_: Exception) {}
    try { wifiLock?.release() } catch (_: Exception) {}
    wakeLock = null
    wifiLock = null
    running = false
    super.onDestroy()
  }
}
