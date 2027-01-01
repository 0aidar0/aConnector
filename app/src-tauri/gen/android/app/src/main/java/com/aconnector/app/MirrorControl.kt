package com.aconnector.app

// Чистое преобразование нормализованных команд управления (0..1 от экрана)
// в план жестов/клавиш — без android-классов, тестируется JVM unit-тестами.
// ControlService переводит план в GestureDescription / global actions.
object MirrorControl {

  // точка в пикселях экрана
  data class Pt(val x: Float, val y: Float)

  // один штрих жеста: точки и суммарная длительность;
  // continued — продолжение идущего штриха, willContinue — за ним следуют ещё сегменты
  data class Stroke(
    val durationMs: Long, val points: List<Pt>,
    val continued: Boolean = false, val willContinue: Boolean = false
  )

  enum class GlobalKey {
    BACK, HOME, RECENTS, NOTIFICATIONS, QUICK_SETTINGS, LOCK, SCREENSHOT, BACKSPACE, ENTER
  }

  sealed class Action {
    data class Gesture(val strokes: List<Stroke>) : Action()
    data class Key(val key: GlobalKey) : Action()
    data class SetText(val text: String) : Action()      // дописать текст в фокусное поле
    object Unsupported : Action()
  }

  fun px(n: Float, size: Int): Float = (n.coerceIn(0f, 1f) * size).coerceIn(0f, size - 1f)
  fun toPx(x: Float, y: Float, w: Int, h: Int): Pt = Pt(px(x, w), px(y, h))

  // tap: одиночный короткий штрих из одной точки (путь в ту же точку обязателен)
  fun tap(x: Float, y: Float, w: Int, h: Int): Action =
    Action.Gesture(listOf(Stroke(50, listOf(toPx(x, y, w, h)))))

  fun longPress(x: Float, y: Float, w: Int, h: Int, holdMs: Long = 600): Action =
    Action.Gesture(listOf(Stroke(holdMs.coerceIn(300, 3000), listOf(toPx(x, y, w, h)))))

  // потоковый drag: ph = down | move | up; continued=true для move/up —
  // сервис склеит их через StrokeDescription.continueStroke
  fun dragChunk(ph: String, x: Float, y: Float, w: Int, h: Int, segMs: Long = 16): Action {
    val p = toPx(x, y, w, h)
    return when (ph) {
      "down" -> Action.Gesture(listOf(Stroke(segMs, listOf(p), willContinue = true)))
      "move" -> Action.Gesture(listOf(Stroke(segMs, listOf(p), continued = true, willContinue = true)))
      "up" -> Action.Gesture(listOf(Stroke(segMs, listOf(p), continued = true, willContinue = false)))
      else -> Action.Unsupported
    }
  }

  // колесо: dy>0 (контент вниз) -> свайп вверх (палец вверх)
  fun scroll(x: Float, y: Float, dy: Float, w: Int, h: Int): Action {
    val start = toPx(x, y, w, h)
    val dist = (dy.coerceIn(-1f, 1f) * h).coerceIn(-h * 0.8f, h * 0.8f)
    if (dist == 0f) return Action.Unsupported
    val end = Pt(start.x, (start.y - dist).coerceIn(0f, h - 1f))
    return Action.Gesture(listOf(Stroke(120, listOf(start, end))))
  }

  fun text(s: String): Action =
    if (s.isEmpty()) Action.Unsupported else Action.SetText(s)

  fun key(name: String): Action {
    val k = when (name.lowercase()) {
      "back" -> GlobalKey.BACK
      "home" -> GlobalKey.HOME
      "recents" -> GlobalKey.RECENTS
      "notifications" -> GlobalKey.NOTIFICATIONS
      "quick_settings", "quicksettings" -> GlobalKey.QUICK_SETTINGS
      "lock" -> GlobalKey.LOCK
      "screenshot" -> GlobalKey.SCREENSHOT
      "backspace" -> GlobalKey.BACKSPACE
      "enter" -> GlobalKey.ENTER
      else -> return Action.Unsupported
    }
    return Action.Key(k)
  }
}
