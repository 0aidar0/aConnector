package com.aconnector.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

class KeepaliveArgs {
  var on: Boolean = false
}

@TauriPlugin
class SystemPlugin(private val activity: Activity) : Plugin(activity) {

  @Command
  fun keepaliveSet(invoke: Invoke) {
    val args = invoke.parseArgs(KeepaliveArgs::class.java)
    if (args.on) ConnectionService.start(activity) else ConnectionService.stop(activity)
    invoke.resolve()
  }

  @Command
  fun keepaliveStatus(invoke: Invoke) {
    val ret = JSObject()
    ret.put("on", ConnectionService.running)
    invoke.resolve(ret)
  }

  @Command
  fun batteryStatus(invoke: Invoke) {
    val pm = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
    val ret = JSObject()
    ret.put("ignoring", pm.isIgnoringBatteryOptimizations(activity.packageName))
    invoke.resolve(ret)
  }

  @Command
  fun batteryRequest(invoke: Invoke) {
    try {
      activity.startActivity(
        Intent(
          Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
          Uri.parse("package:" + activity.packageName)
        )
      )
    } catch (_: Exception) {
      activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
    }
    invoke.resolve()
  }
}
