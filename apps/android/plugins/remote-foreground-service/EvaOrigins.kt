package app.eva.remote.clean

import okhttp3.ConnectionPool
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.URL
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

// The socket API only supports IPv4. Never reclassify a DNS response as an
// overlay target after resolving it: selection uses the original URL.
internal data class EvaTarget(val host: String, val port: Int) {
  init { require(isIpv4(host) && port in 1..65535) }
  companion object {
    fun isIpv4(host: String): Boolean {
      val fields = host.split('.')
      return fields.size == 4 && fields.all {
        val n = it.toIntOrNull()
        n != null && n in 0..255 && n.toString() == it
      }
    }
  }
}

internal data class EvaOrigin(val scheme: String, val host: String, val port: Int) {
  fun target() = if (EvaTarget.isIpv4(host)) EvaTarget(host, port) else null
  companion object {
    fun from(url: HttpUrl): EvaOrigin {
      require(url.username.isEmpty() && url.password.isEmpty() && url.host != "filesystem.local")
      return EvaOrigin(url.scheme, url.host, url.port)
    }
    fun parse(value: String): EvaOrigin? = if (value.isBlank()) null else from(value.toHttpUrl())
  }
}

internal const val MAX_REMOTE_ROUTES = 16

internal data class EvaOrigins(
  val remote: EvaOrigin? = null,
  val remoteUrl: String = "",
  val lan: EvaOrigin? = null,
  val backup: EvaOrigin? = null,
  val paths: Map<EvaOrigin, Boolean>? = null,
) {
  val remotes = paths?.keys ?: setOfNotNull(remote, lan, backup)
  val targets = remotes.mapNotNull(::target).distinct()
  fun target(origin: EvaOrigin) = if (paths?.get(origin) ?: (origin == remote || origin == backup))
    origin.target() else null
  fun permitsUpdate(url: URL) = remote != null && runCatching { EvaOrigin.parse(url.toString()) == remote }.getOrDefault(false)

  companion object {
    fun fromPaths(remote: String, entries: List<Pair<String, Boolean>>): EvaOrigins {
      require(entries.size in 1..MAX_REMOTE_ROUTES)
      val paths = entries.associate { (url, overlay) -> requireNotNull(EvaOrigin.parse(url)) to overlay }
      val primary = requireNotNull(EvaOrigin.parse(remote))
      require(primary in paths && paths.size == entries.size)
      return EvaOrigins(primary, remote, paths = paths)
    }

    fun parse(remote: String, lan: String, backup: String) = EvaOrigins(
      EvaOrigin.parse(remote), remote, EvaOrigin.parse(lan), EvaOrigin.parse(backup)
    )
  }
}

internal data class EvaRoute(val origin: EvaOrigin, val overlay: EvaTarget?, val uploadLease: Any? = null)

// Both app HTTP and WebSocket handshakes run through OkHttp's application
// interceptor before DNS. Bind the original origin to the connecting thread.
// Disable connection coalescing and keep-alive across changes of node/route.
internal object EvaRoutes {
  private class Policy(val origins: EvaOrigins, val enabled: Boolean, val lease: Any = Any())
  @Volatile private var policy = Policy(EvaOrigins(), false)
  val origins get() = policy.origins
  val enabled get() = policy.enabled
  val lease get() = policy.lease
  private val current = ThreadLocal<EvaRoute>()

  private val uploads = mutableMapOf<HttpUrl, Long>()

  @Synchronized
  fun publish(origins: EvaOrigins, enabled: Boolean) {
    if (policy.origins == origins && policy.enabled == enabled) return
    uploads.clear()
    policy = Policy(origins, enabled)
  }

  // The authenticated RPC has pinned this ticket to the selected LAN ICE peer.
  // Never add its ephemeral port to the list of ordinary HTTP/WS origins.
  @Synchronized
  fun allowUpload(control: String, value: String): Boolean {
    if (EvaOrigin.parse(control) !in policy.origins.remotes || !value.startsWith("ws://") || value.length > 512) return false
    val url = ("http://" + value.removePrefix("ws://")).toHttpUrl()
    if (!EvaTarget.isIpv4(url.host) || value != "ws://${url.host}:${url.port}${url.encodedPath}"
        || !Regex("/ds-harness-remote/upload/[A-Za-z0-9_-]{43}").matches(url.encodedPath)) return false
    val (a, b) = url.host.split('.').map { it.toInt() }
    if (!(a == 10 || a == 172 && b in 16..31 || a == 192 && b == 168)) return false
    val now = System.nanoTime()
    uploads.entries.removeAll { now - it.value >= 0 }
    if (uploads.size >= 4 || uploads.containsKey(url)) return false
    uploads[url] = now + TimeUnit.SECONDS.toNanos(3)
    return true
  }

  @Synchronized
  fun forRequest(request: okhttp3.Request): EvaRoute {
    val url = request.url
    val origin = EvaOrigin.from(url)
    if (url.encodedPath.startsWith("/ds-harness-remote/upload/")) {
      if (request.method != "GET" || !request.header("Upgrade").equals("websocket", true))
        throw IOException("Expected upload WebSocket")
      val deadline = uploads.remove(url) ?: throw IOException("Missing LAN upload ticket")
      if (System.nanoTime() - deadline >= 0) throw IOException("Expired LAN upload ticket")
      return EvaRoute(origin, null, policy.lease)
    }
    return select(origin)
  }

  fun select(origin: EvaOrigin): EvaRoute {
    val snapshot = policy
    if (origin !in snapshot.origins.remotes) throw IOException("Unconfigured origin")
    return EvaRoute(origin, if (snapshot.enabled) snapshot.origins.target(origin) else null)
  }

  fun active(route: EvaRoute): Boolean = if (route.uploadLease != null) route.uploadLease === policy.lease
    else try { select(route.origin) == route } catch (_: IOException) { false }

  fun connecting(): EvaRoute = current.get() ?: throw IOException("Missing origin")

  fun restrict(builder: OkHttpClient.Builder): OkHttpClient.Builder = builder
    .proxy(Proxy.NO_PROXY)
    .protocols(listOf(Protocol.HTTP_1_1))
    .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .dns(object : okhttp3.Dns {
      override fun lookup(hostname: String): List<InetAddress> {
        if (hostname == "filesystem.local") throw UnknownHostException()
        return okhttp3.Dns.SYSTEM.lookup(hostname)
      }
    })
    .addInterceptor { chain ->
      val request = chain.request()
      val url = request.url
      // Expo consumes this synthetic URL in its file interceptor. DNS and
      // sockets deny it if no file interceptor is installed.
      if (url.host == "filesystem.local") return@addInterceptor chain.proceed(request)
      if (url.username.isNotEmpty() || url.password.isNotEmpty() || request.header("Host") != null)
        throw IOException("Invalid origin")
      val route = forRequest(request)
      current.set(route)
      try { chain.proceed(request) } finally { current.remove() }
    }
}
