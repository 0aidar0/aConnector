package com.aconnector.app

import org.junit.Assert.*
import org.junit.Test

class MirrorControlTest {

  @Test
  fun tap_denormalizes_to_px() {
    val a = MirrorControl.tap(0.5f, 0.25f, 1080, 2400)
    assertTrue(a is MirrorControl.Action.Gesture)
    val s = (a as MirrorControl.Action.Gesture).strokes[0]
    assertEquals(540f, s.points[0].x, 0.01f)
    assertEquals(600f, s.points[0].y, 0.01f)
    assertFalse(s.willContinue)
  }

  @Test
  fun long_press_has_hold_duration() {
    val a = MirrorControl.longPress(0f, 1f, 1000, 2000) as MirrorControl.Action.Gesture
    assertTrue(a.strokes[0].durationMs in 300..3000)
  }

  @Test
  fun drag_phases_chain() {
    val d = MirrorControl.dragChunk("down", .1f, .1f, 100, 100) as MirrorControl.Action.Gesture
    assertTrue(d.strokes[0].willContinue); assertFalse(d.strokes[0].continued)
    val m = MirrorControl.dragChunk("move", .5f, .5f, 100, 100) as MirrorControl.Action.Gesture
    assertTrue(m.strokes[0].continued); assertTrue(m.strokes[0].willContinue)
    val u = MirrorControl.dragChunk("up", .9f, .9f, 100, 100) as MirrorControl.Action.Gesture
    assertTrue(u.strokes[0].continued); assertFalse(u.strokes[0].willContinue)
    assertTrue(MirrorControl.dragChunk("bad", .5f, .5f, 100, 100) is MirrorControl.Action.Unsupported)
  }

  @Test
  fun scroll_positive_dy_swipes_up() {
    val a = MirrorControl.scroll(.5f, .5f, .1f, 1000, 1000) as MirrorControl.Action.Gesture
    val s = a.strokes[0]
    assertTrue(s.points.last().y < s.points.first().y)
    assertTrue(MirrorControl.scroll(.5f, .5f, 0f, 1000, 1000) is MirrorControl.Action.Unsupported)
  }

  @Test
  fun key_whitelist() {
    for (k in listOf("back","home","recents","notifications","quick_settings","lock","screenshot","backspace","enter"))
      assertTrue(k, MirrorControl.key(k) is MirrorControl.Action.Key)
    assertTrue(MirrorControl.key("alt+f4") is MirrorControl.Action.Unsupported)
    assertTrue(MirrorControl.key("poweroff") is MirrorControl.Action.Unsupported)
    assertTrue(MirrorControl.key("") is MirrorControl.Action.Unsupported)
  }

  @Test
  fun text_passthrough_and_empty() {
    assertEquals(MirrorControl.Action.SetText("привет"), MirrorControl.text("привет"))
    assertTrue(MirrorControl.text("") is MirrorControl.Action.Unsupported)
  }

  @Test
  fun coords_clamped_to_screen() {
    val a = MirrorControl.tap(2f, -1f, 1000, 1000) as MirrorControl.Action.Gesture
    assertEquals(999f, a.strokes[0].points[0].x, 0.01f)
    assertEquals(0f, a.strokes[0].points[0].y, 0.01f)
  }
}
