package app.eva.remote.clean

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit

// The application's normal HTTP client is limited to the configured Remote
// origins. This client has no Remote credentials, cookies, cache or redirects.
class BalanceModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "EvaBalance"

  private val client = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false).callTimeout(12, TimeUnit.SECONDS).build()

  @ReactMethod
  fun query(endpoint: String, credential: String, promise: Promise) {
    fun failed() = promise.reject("BALANCE_UNAVAILABLE", "Balance unavailable")
    val request = try {
      val url = endpoint.toHttpUrl()
      require(url.isHttps && url.username.isEmpty() && url.password.isEmpty())
      require(url.query == null && url.fragment == null && credential.isNotBlank())
      Request.Builder().url(url)
        .header("Authorization", "Bearer $credential")
        .header("Accept", "application/json")
        .header("Cache-Control", "no-store").build()
    } catch (_: IllegalArgumentException) {
      failed()
      return
    }
    client.newCall(request).enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) = failed()
      override fun onResponse(call: Call, response: Response) {
        val result = runCatching {
          response.use {
            require(it.code == 200)
            val bytes = it.peekBody(65537L).bytes()
            require(bytes.size in 1..65536)
            String(bytes, Charsets.UTF_8)
          }
        }
        result.fold({ promise.resolve(it) }, { failed() })
      }
    })
  }

  @ReactMethod
  fun cancel() = client.dispatcher.cancelAll()

  override fun invalidate() {
    cancel()
    super.invalidate()
  }
}
