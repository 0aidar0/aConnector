package com.aconnector.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import androidx.core.app.NotificationCompat
import kotlin.math.max

// Захват экрана (MediaProjection) -> H.264 Annex-B кадры.
// Сервис запускается ДО getMediaProjection (требование Android 14).
// Кадры уходят через onFrame(kind,key,tsUs,data,w,h,codec):
//   kind="cfg" — новый конфиг (data = SPS||PPS, codec = avc1.XXXXXX из SPS)
//   kind="f"   — кадр (key=true — IDR, перед ним SPS+PPS в начале data)
//   kind="end" — стоп
class MirrorService : Service(), DisplayManager.DisplayListener {

  companion object {
    const val CH_ID = "aconn_mirror"
    const val NOTIF_ID = 43
    const val ACTION_STOP = "com.aconnector.app.MIRROR_STOP"

    @Volatile var running = false
      private set

    // sink для кадров — ставит MirrorPlugin; вызывается из потока кодера
    @Volatile var onFrame: ((kind: String, key: Boolean, tsUs: Long, data: ByteArray?, w: Int, h: Int, codec: String?) -> Unit)? = null

    var maxSize = 1280
    var bitrate = 4_000_000
    var fps = 30

    fun start(ctx: Context, code: Int, data: Intent, maxSz: Int, br: Int, f: Int) {
      maxSize = maxSz; bitrate = br; fps = f
      val i = Intent(ctx, MirrorService::class.java)
        .putExtra("code", code).putExtra("data", data)
      ctx.startForegroundService(i)
    }
    fun stop(ctx: Context) { ctx.stopService(Intent(ctx, MirrorService::class.java)) }
    fun requestKey() { instance?.requestSyncFrame() }
    fun updateBitrate(bps: Int) { instance?.applyBitrate(bps) }
    private var instance: MirrorService? = null
  }

  private var mp: MediaProjection? = null
  private var vd: VirtualDisplay? = null
  private var codec: MediaCodec? = null
  private var inputSurface: Surface? = null
  @Volatile private var wantSync = false
  @Volatile private var curBitrate = 0
  private var encThread: Thread? = null
  @Volatile private var stopping = false
  private var sps: ByteArray? = null
  private var pps: ByteArray? = null
  private var curW = 0; private var curH = 0

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26) {
      nm.createNotificationChannel(
        NotificationChannel(CH_ID, "aConnector — показ экрана", NotificationManager.IMPORTANCE_LOW)
      )
    }
    val pi = PendingIntent.getActivity(
      this, 0, packageManager.getLaunchIntentForPackage(packageName),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val stopPi = PendingIntent.getService(
      this, 1, Intent(this, MirrorService::class.java).setAction(ACTION_STOP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val n: Notification = NotificationCompat.Builder(this, CH_ID)
      .setContentTitle("Экран телефона показывается на ПК")
      .setContentText("Идёт трансляция экрана")
      .setSmallIcon(applicationInfo.icon)
      .setContentIntent(pi)
      .addAction(0, "Стоп", stopPi)
      .setOngoing(true)
      .build()
    startForeground(NOTIF_ID, n)
    running = true
    instance = this
    (getSystemService(Context.DISPLAY_SERVICE) as DisplayManager)
      .registerDisplayListener(this, null)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) { stopSelf(); return START_NOT_STICKY }
    if (mp != null || intent == null) return START_STICKY
    val code = intent.getIntExtra("code", 0)
    val data: Intent? = if (Build.VERSION.SDK_INT >= 33)
      intent.getParcelableExtra("data", Intent::class.java) else intent.getParcelableExtra("data")
    if (data == null) { stopSelf(); return START_NOT_STICKY }

    val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    mp = mpm.getMediaProjection(code, data)
    if (mp == null) { stopSelf(); return START_NOT_STICKY }
    mp?.registerCallback(object : MediaProjection.Callback() {
      override fun onStop() { stopSelf() }
    }, null)
    stopping = false
    openEncoder()
    return START_STICKY
  }

  // ---------- энкодер ----------
  private fun metrics(): Pair<Int, Int> {
    val m = resources.displayMetrics
    val w = m.widthPixels; val h = m.heightPixels
    val scale = if (max(w, h) > maxSize) maxSize.toDouble() / max(w, h) else 1.0
    var ew = ((w * scale).toInt() / 16) * 16
    var eh = ((h * scale).toInt() / 16) * 16
    if (ew <= 0) ew = 16; if (eh <= 0) eh = 16
    return ew to eh
  }

  private fun openEncoder() {
    closeEncoder()
    val (w, h) = metrics()
    curW = w; curH = h
    val fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h).apply {
      setInteger(MediaFormat.KEY_COLOR_FORMAT,
        MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
      setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
      setInteger(MediaFormat.KEY_FRAME_RATE, fps)
      setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
      setInteger(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000)
      setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
      if (Build.VERSION.SDK_INT >= 29)
        setInteger(MediaFormat.KEY_BITRATE_MODE,
          MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR)
    }
    val c = MediaCodecList(MediaCodecList.REGULAR_CODECS)
      .findEncoderForFormat(fmt)?.let { MediaCodec.createByCodecName(it) }
      ?: MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    codec = c
    c.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
    inputSurface = c.createInputSurface()
    c.start()
    curBitrate = bitrate
    wantSync = true

    vd = mp?.createVirtualDisplay(
      "aconn-mirror", w, h, resources.displayMetrics.densityDpi,
      DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
      inputSurface, null, null
    )

    encThread = Thread { drainLoop() }.also { it.start() }
  }

  private fun closeEncoder() {
    try { vd?.release() } catch (_: Exception) {}
    vd = null
    try { codec?.stop() } catch (_: Exception) {}
    try { codec?.release() } catch (_: Exception) {}
    codec = null
    try { inputSurface?.release() } catch (_: Exception) {}
    inputSurface = null
  }

  private fun drainLoop() {
    val info = MediaCodec.BufferInfo()
    while (!stopping) {
      val c = codec ?: break
      val idx = try { c.dequeueOutputBuffer(info, 100_000) } catch (_: Exception) { break }
      if (idx == MediaCodec.INFO_TRY_AGAIN_LATER) continue
      if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        sps = c.outputFormat.getByteBuffer("csd-0")?.let { ByteArray(it.remaining()).also(it::get) }
        pps = c.outputFormat.getByteBuffer("csd-1")?.let { ByteArray(it.remaining()).also(it::get) }
        emitCfg()
        continue
      }
      if (idx < 0) continue
      val buf = c.getOutputBuffer(idx) ?: continue
      val isKey = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
      val isCfg = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
      if (!isCfg && info.size > 0) {
        val raw = ByteArray(info.size)
        buf.position(info.offset); buf.limit(info.offset + info.size)
        buf.get(raw)
        emitFrame(raw, isKey, info.presentationTimeUs)
      }
      c.releaseOutputBuffer(idx, false)
      if (wantSync) {
        wantSync = false
        try {
          c.setParameters(Bundle().apply {
            putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
          })
        } catch (_: Exception) {}
      }
    }
  }

  private fun annexB(nal: ByteArray): ByteArray {
    // Android уже отдаёт Annex-B (start codes) для surface-экодеров — оставляем как есть,
    // но для ключевых кадров спереди добавляем SPS+PPS.
    return nal
  }

  private fun emitCfg() {
    val s = sps ?: return
    // codec string avc1.PPCCLL из SPS[1..3]
    val codecStr = if (s.size >= 8 && s[0].toInt() == 0 && s[1].toInt() == 0
      && s[2].toInt() == 0 && s[3].toInt() == 1
    ) {
      // csd = 00 00 00 01 <nal-hdr> <profile_idc> <constraints> <level_idc>
      String.format("avc1.%02X%02X%02X", s[5], s[6], s[7])
    } else "avc1.42E01F"
    onFrame?.invoke("cfg", true, 0L, concat(sps, pps), curW, curH, codecStr)
  }

  private fun emitFrame(nal: ByteArray, key: Boolean, tsUs: Long) {
    val data = if (key && sps != null && pps != null) concat(sps, pps, nal) else annexB(nal)
    onFrame?.invoke("f", key, tsUs, data, curW, curH, null)
  }

  private fun concat(vararg arrs: ByteArray?): ByteArray {
    var n = 0
    for (a in arrs) if (a != null) n += a.size
    val out = ByteArray(n)
    var o = 0
    for (a in arrs) if (a != null) { System.arraycopy(a, 0, out, o, a.size); o += a.size }
    return out
  }

  fun requestSyncFrame() { wantSync = true }
  fun applyBitrate(bps: Int) {
    if (bps == curBitrate || bps <= 0) return
    curBitrate = bps
    try {
      codec?.setParameters(Bundle().apply {
        putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps)
      })
    } catch (_: Exception) {}
  }

  // ---------- поворот/смена размера ----------
  private fun displayChange() {
    val m = metrics()
    if (m.first != curW || m.second != curH) {
      // новый конфиг: пересоздаём VirtualDisplay + энкодер
      if (mp != null && !stopping) {
        try { encThread?.join(2000) } catch (_: Exception) {}
        openEncoder()
      }
    }
  }
  override fun onDisplayChanged(displayId: Int) {
    if (displayId == Display.DEFAULT_DISPLAY) displayChange()
  }
  override fun onDisplayAdded(displayId: Int) {}
  override fun onDisplayRemoved(displayId: Int) {}

  override fun onDestroy() {
    stopping = true
    try { encThread?.join(3000) } catch (_: Exception) {}
    try { mp?.stop() } catch (_: Exception) {}
    mp = null
    closeEncoder()
    (getSystemService(Context.DISPLAY_SERVICE) as DisplayManager)
      .unregisterDisplayListener(this)
    try { onFrame?.invoke("end", false, 0L, null, 0, 0, null) } catch (_: Exception) {}
    running = false
    instance = null
    super.onDestroy()
  }
}
