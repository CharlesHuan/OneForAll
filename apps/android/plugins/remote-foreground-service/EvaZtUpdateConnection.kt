package app.eva.remote.clean

import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

/** Signed update policy validates the paths. Recheck the current origin before each dial. */
internal fun openEvaUpdateConnection(url: URL, overlay: SocketFactory?, lease: Any? = EvaRoutes.lease): HttpURLConnection {
  if (lease !== EvaRoutes.lease || !EvaRoutes.origins.permitsUpdate(url)) throw IOException("Update source changed")
  val selected = EvaRoutes.select(EvaOrigin.from(url.toString().toHttpUrl()))
  if (selected.overlay != null) {
    return EvaZtUpdateConnection(url, overlay ?: throw IOException("ZeroTier unavailable"), lease)
  }
  return EvaZtUpdateConnection(url, null, lease)
}

private val updateClient by lazy {
  EvaRoutes.restrict(OkHttpClient.Builder())
    .addNetworkInterceptor { chain ->
      // A user can replace the primary route during DNS or TLS negotiation.
      // Check the binding again immediately before sending any credentials.
      val request = chain.request()
      if (request.tag() !== EvaRoutes.lease || !EvaRoutes.origins.permitsUpdate(request.url.toUrl()))
        throw IOException("Update source changed")
      // OkHttp retries 503 + Retry-After: 0 independently of retryOnConnectionFailure.
      // Keep each manual request single-shot.
      val response = chain.proceed(request)
      if (response.code == 503) response.newBuilder().removeHeader("Retry-After").build() else response
    }
    .build()
}

/** A manual update stays bound to the paired primary route until the last read. */
private class EvaZtUpdateConnection(
  url: URL, private val overlay: SocketFactory?, private val lease: Any?,
) : HttpURLConnection(url) {
  private val lock = Any()
  private var cancelled = false
  private var call: Call? = null
  private var result: Response? = null
  private val request = Request.Builder().url(url).tag(lease)

  override fun setRequestProperty(key: String, value: String) {
    request.header(key, value)
  }

  private fun response(): Response {
    if (lease !== EvaRoutes.lease || !EvaRoutes.origins.permitsUpdate(url)) throw IOException("Update source changed")
    val pending = synchronized(lock) {
      if (cancelled || Thread.currentThread().isInterrupted) throw IOException("Update request cancelled")
      result?.let { return it }
      if (call != null || method != "GET") throw IOException("Invalid update request")
      val client = updateClient.newBuilder()
        .apply { if (overlay != null) socketFactory(overlay) }
        .connectTimeout(connectTimeout.toLong(), TimeUnit.MILLISECONDS)
        .readTimeout(readTimeout.toLong(), TimeUnit.MILLISECONDS)
        .build()
      client.newCall(request.method(method, null).build()).also { call = it }
    }

    // Cancellation must be able to interrupt connect() and reads before any headers have arrived.
    val reply = pending.execute()
    synchronized(lock) {
      if (!cancelled && !Thread.currentThread().isInterrupted) {
        connected = true
        result = reply
        return reply
      }
    }
    reply.close()
    throw IOException("Update request cancelled")
  }

  override fun connect() { response() }
  override fun usingProxy() = false
  override fun getResponseCode() = response().code
  override fun getHeaderField(name: String): String? = response().header(name)
  override fun getContentEncoding(): String? = response().header("Content-Encoding")
  override fun getContentLengthLong() = response().header("Content-Length")?.toLongOrNull() ?: -1L
  override fun getInputStream(): InputStream = response().body?.byteStream() ?: throw IOException("Missing update body")

  override fun disconnect() {
    val (pending, reply) = synchronized(lock) {
      if (cancelled) return
      cancelled = true
      call to result
    }
    pending?.cancel()
    reply?.close()
  }
}
