package com.borisdemay.synapse

import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // ADR 0027: no screenshot, screen recording or Recents thumbnail of
    // decrypted notes. Set before any content exists.
    window.setFlags(
      WindowManager.LayoutParams.FLAG_SECURE,
      WindowManager.LayoutParams.FLAG_SECURE,
    )
    // Release builds are never inspectable, whatever the WebView defaults.
    val debuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    WebView.setWebContentsDebuggingEnabled(debuggable)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
