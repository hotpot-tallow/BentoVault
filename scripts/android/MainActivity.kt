import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

class MainActivity : TauriActivity() {
  private var appDark: Boolean? = null

  @Suppress("DEPRECATION") // adjustResize is required for IME insets before API 30.
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    val content = requireNotNull(findViewById<View>(android.R.id.content))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      // getInsets takes the maximum per edge, so the IME replaces the navigation gap.
      val safe = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
      WindowInsetsCompat.CONSUMED
    }
    updateSystemBars(resources.configuration)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    // Only the local app can override the system theme. Older WebViews follow Android.
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.addWebMessageListener(
        webView, "BentoVaultBars", setOf("http://tauri.localhost", "https://tauri.localhost")
      ) { _, message, _, mainFrame, _ ->
        if (mainFrame && message.type == androidx.webkit.WebMessageCompat.TYPE_STRING) {
          appDark = when (message.data) {
            "dark" -> true
            "light" -> false
            else -> null
          }
          updateSystemBars(resources.configuration)
        }
      }
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    updateSystemBars(newConfig)
  }

  private fun updateSystemBars(config: Configuration) {
    val dark = appDark ?: ((config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)
    val nightSurface = Color.rgb(28, 31, 41) // --surface in src/index.css
    val content = requireNotNull(findViewById<View>(android.R.id.content))
    content.setBackgroundColor(if (dark) nightSurface else Color.WHITE)
    // API 24–25 only support white navigation icons, so keep their navigation bar dark.
    enableEdgeToEdge(
      navigationBarStyle = if (dark) SystemBarStyle.dark(Color.TRANSPARENT)
        else SystemBarStyle.light(Color.TRANSPARENT, nightSurface)
    )
    WindowCompat.getInsetsController(window, content).apply {
      isAppearanceLightStatusBars = !dark
      isAppearanceLightNavigationBars = !dark
    }
    ViewCompat.requestApplyInsets(content)
  }
}
