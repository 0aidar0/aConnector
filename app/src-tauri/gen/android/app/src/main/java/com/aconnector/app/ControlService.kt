package com.aconnector.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityService.GestureResultCallback
import android.accessibilityservice.GestureDescription
import android.accessibilityservice.GestureDescription.StrokeDescription
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import app.tauri.plugin.JSObject

// AccessibilityService для управления телефоном с ПК.
// Команды исполняются только пока armed=true (ставится через MirrorPlugin.ctlArm
// во время активного mirror-сеанса с согласия пользователя).
class ControlService : AccessibilityService() {

  companion object {
    var instance: ControlService? = null
      private set
    @Volatile var armed = false

    // размеры текущего экрана — обновляются сервисом
    @Volatile var displayW = 0
    @Volatile var displayH = 0
  }

  // активный штрих для streaming-drag (continueStroke)
  private var activeStroke: StrokeDescription? = null
  private var activeStrokeEnd: MirrorControl.Pt? = null

  override fun onServiceConnected() {
    instance = this
    val dm = resources.displayMetrics
    displayW = dm.widthPixels; displayH = dm.heightPixels
  }

  override fun onDestroy() {
    instance = null
    armed = false
    super.onDestroy()
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    val dm = resources.displayMetrics
    displayW = dm.widthPixels; displayH = dm.heightPixels
  }

  override fun onInterrupt() {}

  // ---------- исполнение команд {k: tap|long|ptr|scroll|text|key, ...} ----------
  fun exec(m: JSObject) {
    if (!armed) return
    val w = displayW; val h = displayH
    if (w <= 0 || h <= 0) return
    val action = when (m.getString("k")) {
      "tap" -> MirrorControl.tap(m.getDouble("x").toFloat(), m.getDouble("y").toFloat(), w, h)
      "long" -> MirrorControl.longPress(m.getDouble("x").toFloat(), m.getDouble("y").toFloat(), w, h)
      "ptr" -> MirrorControl.dragChunk(
        m.getString("ph") ?: "", m.getDouble("x").toFloat(), m.getDouble("y").toFloat(), w, h)
      "scroll" -> MirrorControl.scroll(
        m.getDouble("x").toFloat(), m.getDouble("y").toFloat(),
        m.getDouble("dy").toFloat(), w, h)
      "text" -> MirrorControl.text(m.getString("s") ?: "")
      "key" -> MirrorControl.key(m.getString("key") ?: "")
      else -> MirrorControl.Action.Unsupported
    }
    runAction(action)
  }

  private fun runAction(a: MirrorControl.Action) {
    when (a) {
      is MirrorControl.Action.Gesture -> {
        for (s in a.strokes) runStroke(s)
      }
      is MirrorControl.Action.SetText -> setText(a.text)
      is MirrorControl.Action.Key -> runGlobal(a.key)
      is MirrorControl.Action.Unsupported -> {}
    }
  }

  // ---------- жесты ----------
  private fun runStroke(s: MirrorControl.Stroke) {
    val path = Path()
    s.points.forEachIndexed { i, p -> if (i == 0) path.moveTo(p.x, p.y) else path.lineTo(p.x, p.y) }
    val dur = s.durationMs.coerceAtLeast(1)
    val stroke = if (s.continued && activeStroke != null)
      activeStroke!!.continueStroke(path, 0, dur, s.willContinue)
    else StrokeDescription(path, 0, dur, s.willContinue)
    activeStroke = if (s.willContinue) stroke else null
    val g = GestureDescription.Builder().addStroke(stroke).build()
    dispatchGesture(g, object : GestureResultCallback() {
      override fun onCompleted(gd: GestureDescription?) {}
      override fun onCancelled(gd: GestureDescription?) { activeStroke = null }
    }, null)
  }

  fun endDrag() {
    activeStroke = null
  }

  // ---------- текст ----------
  private fun setText(add: String) {
    val root = rootInActiveWindow ?: return
    var node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    if (node == null || !node.isEditable) node = findEditable(root)
    if (node != null && node.isEditable) {
      val cur = node.text?.toString() ?: ""
      val b = Bundle()
      b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, cur + add)
      node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b)
      node.recycle(); return
    }
    // fallback: буфер обмена + вставить
    try {
      val cm = getSystemService(android.content.Context.CLIPBOARD_SERVICE)
        as android.content.ClipboardManager
      cm.setPrimaryClip(android.content.ClipData.newPlainText("aConnector", add))
      node?.performAction(AccessibilityNodeInfo.ACTION_PASTE)
      node?.recycle()
    } catch (_: Exception) {}
  }

  private fun findEditable(n: AccessibilityNodeInfo): AccessibilityNodeInfo? {
    if (n.isEditable) return n
    for (i in 0 until n.childCount) {
      val c = n.getChild(i) ?: continue
      val r = findEditable(c)
      if (r != null) return r
      c.recycle()
    }
    return null
  }

  // ---------- глобальные клавиши ----------
  private fun runGlobal(k: MirrorControl.GlobalKey) {
    when (k) {
      MirrorControl.GlobalKey.BACK -> performGlobalAction(GLOBAL_ACTION_BACK)
      MirrorControl.GlobalKey.HOME -> performGlobalAction(GLOBAL_ACTION_HOME)
      MirrorControl.GlobalKey.RECENTS -> performGlobalAction(GLOBAL_ACTION_RECENTS)
      MirrorControl.GlobalKey.NOTIFICATIONS -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
      MirrorControl.GlobalKey.QUICK_SETTINGS -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
      MirrorControl.GlobalKey.LOCK ->
        if (Build.VERSION.SDK_INT >= 28) performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
        else Unit
      MirrorControl.GlobalKey.SCREENSHOT ->
        if (Build.VERSION.SDK_INT >= 28) performGlobalAction(GLOBAL_ACTION_TAKE_SCREENSHOT)
        else Unit
      MirrorControl.GlobalKey.BACKSPACE -> backspace()
      MirrorControl.GlobalKey.ENTER -> imeEnter()
    }
  }

  private fun backspace() {
    val root = rootInActiveWindow ?: return
    val node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditable(root) ?: return
    val cur = node.text?.toString() ?: ""
    if (cur.isNotEmpty()) {
      val b = Bundle()
      b.putCharSequence(
        AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
        cur.substring(0, cur.length - 1)
      )
      node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b)
    }
    node.recycle()
  }

  private fun imeEnter() {
    val root = rootInActiveWindow ?: return
    val node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditable(root) ?: return
    if (Build.VERSION.SDK_INT >= 30) {
      node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
    } else {
      performGlobalAction(GLOBAL_ACTION_BACK)
    }
    node.recycle()
  }
}
