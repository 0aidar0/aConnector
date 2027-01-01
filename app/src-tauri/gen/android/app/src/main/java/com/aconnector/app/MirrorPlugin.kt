package com.aconnector.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.provider.Settings
import android.util.Base64
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class MirrorStartArgs {
  var maxSize: Int = 1280
  var bitrate: Int = 4_000_000
  var fps: Int = 30
  var channel: Channel? = null
}

@InvokeArg
class CtlArmArgs {
  var on: Boolean = false
}

@InvokeArg
class MirrorQualityArgs {
  var bitrate: Int = 0
}

// Захват экрана (MirrorService) + команды управления телефоном (ControlService).
// Кадры уходят в JS по каналу: {k:'cfg'|'f'|'end', key, ts, w, h, codec, d:base64}.
@TauriPlugin
class MirrorPlugin(private val activity: Activity) : Plugin(activity) {

  private var frameChannel: Channel? = null

  init {
    MirrorService.onFrame = { kind, key, ts, data, w, h, codec ->
      onFrame(kind, key, ts, data, w, h, codec)
    }
  }

  private fun onFrame(kind: String, key: Boolean, ts: Long, data: ByteArray?, w: Int, h: Int, codec: String?) {
    val ch = frameChannel ?: return
    val o = JSObject()
    o.put("k", kind)
    if (kind == "cfg") {
      o.put("w", w); o.put("h", h); o.put("codec", codec)
      o.put("d", if (data != null) Base64.encodeToString(data, Base64.NO_WRAP) else "")
    } else if (kind == "f") {
      o.put("key", key); o.put("ts", ts)
      o.put("d", Base64.encodeToString(data!!, Base64.NO_WRAP))
    }
    try { ch.send(o) } catch (_: Exception) {}
  }

  @Command
  fun mirrorStart(invoke: Invoke) {
    val args = invoke.parseArgs(MirrorStartArgs::class.java)
    if (MirrorService.running) {
      val r = JSObject(); r.put("ok", true); r.put("already", true)
      invoke.resolve(r); return
    }
    frameChannel = args.channel
    pendingStart = args
    // системный диалог согласия на захват экрана
    val mpm = activity.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    try {
      startActivityForResult(invoke, mpm.createScreenCaptureIntent(), "mirrorConsentResult")
    } catch (e: Exception) {
      invoke.reject("screen capture intent failed: " + e.message)
    }
  }

  private var pendingStart: MirrorStartArgs? = null

  @ActivityCallback
  fun mirrorConsentResult(invoke: Invoke, result: ActivityResult) {
    val args = pendingStart
    pendingStart = null
    if (result.resultCode != Activity.RESULT_OK || result.data == null || args == null) {
      invoke.reject("захват экрана отклонён")
      return
    }
    MirrorService.start(
      activity, result.resultCode, result.data!!,
      args.maxSize.coerceIn(320, 2560), args.bitrate.coerceIn(200_000, 20_000_000),
      args.fps.coerceIn(5, 60)
    )
    val r = JSObject()
    r.put("ok", true)
    r.put("control", ControlService.instance != null)
    invoke.resolve(r)
  }

  @Command
  fun mirrorStop(invoke: Invoke) {
    MirrorService.stop(activity)
    frameChannel = null
    invoke.resolve(JSObject().put("ok", true))
  }

  @Command
  fun mirrorStatus(invoke: Invoke) {
    val r = JSObject()
    r.put("running", MirrorService.running)
    r.put("control", ControlService.instance != null)
    invoke.resolve(r)
  }

  @Command
  fun mirrorKey(invoke: Invoke) {
    MirrorService.requestKey()
    invoke.resolve()
  }

  @Command
  fun mirrorSetQuality(invoke: Invoke) {
    val args = invoke.parseArgs(MirrorQualityArgs::class.java)
    if (args.bitrate > 0) MirrorService.updateBitrate(args.bitrate)
    invoke.resolve()
  }

  // ---------- управление телефоном (ControlService) ----------

  @Command
  fun ctlStatus(invoke: Invoke) {
    val r = JSObject()
    r.put("enabled", ControlService.instance != null)
    r.put("armed", ControlService.armed)
    invoke.resolve(r)
  }

  @Command
  fun ctlOpenSettings(invoke: Invoke) {
    try {
      activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
    } catch (_: Exception) {}
    invoke.resolve()
  }

  @Command
  fun ctlArm(invoke: Invoke) {
    val args = invoke.parseArgs(CtlArmArgs::class.java)
    ControlService.armed = args.on
    val r = JSObject()
    r.put("ok", true)
    r.put("enabled", ControlService.instance != null)
    invoke.resolve(r)
  }

  @Command
  fun ctl(invoke: Invoke) {
    if (!ControlService.armed) { invoke.reject("управление не разрешено"); return }
    val svc = ControlService.instance
    if (svc == null) { invoke.reject("служба доступности не включена"); return }
    svc.exec(invoke.getArgs())
    invoke.resolve()
  }
}
