package com.aconnector.app

import android.os.Bundle
import android.view.KeyEvent
import androidx.activity.enableEdgeToEdge
import app.tauri.plugin.JSObject

class MainActivity : TauriActivity() {

  companion object {
    // кнопки громкости -> событие android-key в JS (только пока включено пультом)
    @Volatile var volKeysOn = false
    @Volatile var volKeyChannel: app.tauri.plugin.Channel? = null
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (volKeysOn && event.action == KeyEvent.ACTION_DOWN) {
      val k = when (event.keyCode) {
        KeyEvent.KEYCODE_VOLUME_UP -> "up"
        KeyEvent.KEYCODE_VOLUME_DOWN -> "down"
        else -> null
      }
      if (k != null) {
        try {
          volKeyChannel?.send(JSObject().put("key", k))
        } catch (_: Exception) {}
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }
}
