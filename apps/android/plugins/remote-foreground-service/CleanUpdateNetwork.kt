package app.eva.remote.clean

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal class CleanUpdateFailure(val code: String, message: String) : Exception(message)

/** The paired relay is authoritative. No URL from a manifest is ever dialed. */
internal class CleanUpdateSource(val baseUrl: String, val binding: Any? = null) {
  private val uri = URI(baseUrl)
  val origin = uri.scheme + "://" + uri.rawAuthority

  init {
    require(uri.scheme in setOf("https", "http") && !uri.host.isNullOrEmpty() &&
      uri.rawFragment == null && uri.rawQuery == null && uri.rawUserInfo == null &&
      uri.port in -1..65535 && uri.port != 0 && baseUrl.length <= 2048)
    if (uri.scheme == "http" && !privateHost(uri.host)) {
      throw CleanUpdateFailure("UPDATE_SOURCE", "公网更新必须使用 HTTPS。")
    }
  }

  fun apkPath(value: Any?): String {
    if (value != APK_PATH) throw CleanUpdateFailure("UPDATE_MANIFEST", "安装包必须使用主服务的固定下载路径。")
    return APK_PATH
  }

  companion object {
    const val MANIFEST_PATH = "/updates/android.json"
    const val APK_PATH = "/updates/eva-remote.apk"
  }

  private fun privateHost(host: String): Boolean {
    if (host == "[::1]" || host == "localhost") return true
    if (host.startsWith("[")) return Regex("^\\[f[cd][0-9a-f]{2}:[a-f0-9:]+]$").matches(host.lowercase())
    val fields = host.split('.')
    if (fields.size != 4 || fields.any { it.toIntOrNull() !in 0..255 || it.toInt().toString() != it }) return false
    val (a, b) = fields.map(String::toInt)
    return a == 10 || a == 172 && b in 16..31 || a == 192 && b == 168 ||
      a == 127 || a == 100 && b in 64..127
  }
}

internal data class CleanUpdateArtifact(
  val versionCode: Long,
  val versionName: String,
  val sizeBytes: Long,
  val sha256: String,
  val apkPath: String,
  val releaseNotes: String,
) {
  val identity get() = listOf(versionCode, versionName, sizeBytes, sha256, apkPath)
}

internal data class CleanUpdateOffer(
  val artifact: CleanUpdateArtifact,
  val source: CleanUpdateSource,
  val profile: GitProfile? = null,
  val direct: GitPackage? = null,
)

internal object CleanUpdatePolicy {
  const val PACKAGE_ID = "app.eva.remote.clean"
  const val MAX_APK_BYTES = 250L * 1024 * 1024

  fun artifact(
    schema: Any?, id: Any?, code: Any?, name: Any?, size: Any?, sha: Any?, url: Any?, notes: Any?,
    source: CleanUpdateSource,
  ): CleanUpdateArtifact {
    if (schema != 1 || id != PACKAGE_ID || (code !is Int && code !is Long)
      || (size !is Int && size !is Long) || name !is String || sha !is String || notes !is String) invalid()
    val version = (code as Number).toLong()
    val bytes = (size as Number).toLong()
    if (version !in 1..Int.MAX_VALUE.toLong() || bytes !in 1..MAX_APK_BYTES
      || name.isBlank() || name.length > 128 || name.any { it.isISOControl() }
      || !Regex("^[0-9a-f]{64}$").matches(sha) || notes.length > 4000) invalid()
    return CleanUpdateArtifact(version, name, bytes, sha, source.apkPath(url), notes)
  }

  private fun invalid(): Nothing = throw CleanUpdateFailure("UPDATE_MANIFEST", "更新清单或安装包地址无效，已停止更新。")
}

internal class CleanUpdateNetwork(
  private val parse: (ByteArray, CleanUpdateSource) -> CleanUpdateArtifact,
  private val releases: GitReleases? = null,
  private val openConnection: (CleanUpdateSource, URL) -> HttpURLConnection,
) : Closeable {
  private val closed = AtomicBoolean(false)
  private val deadlines = Executors.newSingleThreadScheduledExecutor()
  private val active = ConcurrentHashMap.newKeySet<Scope>()

  fun ensureOpen() {
    if (closed.get() || Thread.currentThread().isInterrupted) throw CleanUpdateFailure("UPDATE_CANCELLED", "更新任务已取消。")
  }

  private inner class Scope(budgetMs: Long) : Closeable {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs.coerceAtLeast(1))
    private val stopped = AtomicBoolean(false)
    private val connections = ConcurrentHashMap.newKeySet<HttpURLConnection>()
    private val streams = ConcurrentHashMap.newKeySet<Closeable>()
    @Volatile private var alarm: Future<*>? = null

    init {
      active.add(this)
      try {
        alarm = deadlines.schedule({ close() }, budgetMs.coerceAtLeast(1), TimeUnit.MILLISECONDS)
        if (stopped.get()) alarm?.cancel(false)
      } catch (error: Exception) { active.remove(this); throw error }
    }

    fun check() {
      ensureOpen()
      if (stopped.get() || System.nanoTime() >= deadline) throw CleanUpdateFailure("UPDATE_TIMEOUT", "更新连接超时。")
    }

    fun timeout(maximum: Int): Int {
      check()
      return TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()).coerceIn(1, maximum.toLong()).toInt()
    }

    fun connection(source: CleanUpdateSource, token: String, path: String): HttpURLConnection {
      check()
      if (token.isBlank() || token.any { it.isWhitespace() || it.isISOControl() }) {
        throw CleanUpdateFailure("UPDATE_AUTH", "请先登录主服务并授权此设备。")
      }
      val apk = path == CleanUpdateSource.APK_PATH
      val connection = openConnection(source, URI(source.origin + path).toURL())
      connections.add(connection)
      if (stopped.get() || closed.get()) { connection.disconnect(); check() }
      connection.requestMethod = "GET"
      connection.instanceFollowRedirects = false
      connection.useCaches = false
      connection.connectTimeout = timeout(8_000)
      connection.readTimeout = timeout(15_000)
      connection.setRequestProperty("Authorization", "Bearer $token")
      connection.setRequestProperty("Accept", if (apk) "application/octet-stream" else "application/json")
      connection.setRequestProperty("Accept-Encoding", "identity")
      connection.setRequestProperty("Cache-Control", "no-cache")
      connection.setRequestProperty("User-Agent", "EVA-Remote-Android")
      return connection
    }

    fun status(connection: HttpURLConnection, allowMissing: Boolean = false): Int {
      check()
      val status = connection.responseCode
      check()
      if (status == 401 || status == 403) throw CleanUpdateFailure("UPDATE_AUTH", "设备尚未获授权或登录已失效，请重新登录主服务。")
      if (allowMissing && status == 404) return status
      if (status == 404 || status == 410 || status == 204) throw CleanUpdateFailure("UPDATE_UNAVAILABLE", "主服务暂未提供 Android 更新。")
      if (status in 300..399) throw CleanUpdateFailure("UPDATE_SOURCE", "更新源返回了重定向，已停止使用该来源。")
      if (connection.contentEncoding?.lowercase()?.let { it != "identity" } == true) {
        throw CleanUpdateFailure("UPDATE_SOURCE", "更新源返回了无效的内容编码。")
      }
      return status
    }

    fun <T> read(connection: HttpURLConnection, action: (java.io.InputStream) -> T): T {
      check()
      return stream(connection.inputStream, action)
    }

    fun <T : Closeable, R> stream(value: T, action: (T) -> R): R {
      streams.add(value)
      try { return value.use { check(); action(it) } }
      finally { streams.remove(value) }
    }

    override fun close() {
      active.remove(this)
      if (!stopped.compareAndSet(false, true)) return
      alarm?.cancel(false)
      connections.forEach { runCatching { it.disconnect() } }
      streams.forEach { runCatching { it.close() } }
      connections.clear()
      streams.clear()
      active.remove(this)
    }
  }

  private fun Scope.body(connection: HttpURLConnection, limit: Int): ByteArray {
    if (connection.contentLengthLong > limit) throw CleanUpdateFailure("UPDATE_MANIFEST", "更新清单过大。")
    return read(connection) { input ->
      val output = ByteArrayOutputStream()
      val buffer = ByteArray(4096)
      while (true) {
        check()
        val count = input.read(buffer)
        check()
        if (count < 0) break
        if (output.size() + count > limit) throw CleanUpdateFailure("UPDATE_MANIFEST", "更新清单过大。")
        output.write(buffer, 0, count)
      }
      output.toByteArray()
    }
  }

  private fun profile(source: CleanUpdateSource, token: String, git: GitReleases): GitProfile? {
    val prior = git.cached(source.baseUrl)
    val text = try {
      Scope(12_000).use { scope ->
        val connection = scope.connection(source, token, "/updates/source.json")
        when (scope.status(connection, allowMissing = true)) {
          200 -> scope.body(connection, 8192).decodeToString(throwOnInvalidSequence = true)
          404 -> if (prior == null) return null else throw CleanUpdateFailure("UPDATE_SOURCE", "已绑定的发布源不可用。")
          else -> throw CleanUpdateFailure("UPDATE_SOURCE", "无法获取发布源配置。")
        }
      }
    } catch (error: IOException) {
      ensureOpen()
      if (prior == null || !error.unreachable()) throw error
      return GitProfile.parse(prior)
    }
    val next = try { GitProfile.parse(text) }
    catch (error: CleanUpdateFailure) {
      // A revoked or malformed profile must not leave the old source live offline.
      git.save(source.baseUrl, "{\"provider\":\"disabled\"}")
      throw error
    }
    if (prior != text) git.save(source.baseUrl, text)
    return next
  }

  fun primeSource(source: CleanUpdateSource, token: String) {
    ensureOpen()
    val git = releases ?: return
    if (git.cached(source.baseUrl) == null) profile(source, token, git)
  }

  fun checkForUpdate(source: CleanUpdateSource, token: String): CleanUpdateOffer {
    ensureOpen()
    val git = releases ?: return hub(source, token)
    if (token.isEmpty()) {
      // The paired account still exists, but its access grant could not be
      // refreshed offline. Only an anonymous request to the cached source is allowed.
      val cached = git.cached(source.baseUrl) ?: throw CleanUpdateFailure("UPDATE_AUTH", "请先连接并登录主服务。")
      return git.check(source, GitProfile.parse(cached))
    }
    val config = profile(source, token, git) ?: return hub(source, token)
    try {
      return git.check(source, config)
    } catch (error: IOException) {
      ensureOpen()
      if (!error.unreachable()) throw error
      return hub(source, token, config)
    }
  }

  private fun hub(source: CleanUpdateSource, token: String, profile: GitProfile? = null): CleanUpdateOffer {
    val path = CleanUpdateSource.MANIFEST_PATH + if (profile == null) "" else "?refresh=1"
    // Poll only while this user-initiated request is active. Old Hubs get a single legacy request.
    Scope(if (profile == null) 15_000L else 180_000L).use { scope ->
      repeat(60) { attempt ->
        val connection = scope.connection(source, token, path)
        try {
          when (scope.status(connection)) {
            200 -> return CleanUpdateOffer(parse(scope.body(connection, 32 * 1024), source), source, profile)
            202 -> if (profile == null) throw IOException("Manifest response unavailable")
            else -> {
              if (profile == null) throw IOException("Manifest response unavailable")
              throw CleanUpdateFailure("UPDATE_UNAVAILABLE", "主服务无法获取更新，请稍后重试。")
            }
          }
        } finally { connection.disconnect() }
        if (attempt < 59) Thread.sleep(scope.timeout(2_000).toLong())
        scope.check()
      }
    }
    throw CleanUpdateFailure("UPDATE_TIMEOUT", "主服务仍在同步安装包，请稍后再检查。")
  }

  private fun sameOffer(offer: CleanUpdateOffer, next: CleanUpdateOffer): CleanUpdateOffer {
    if (next.profile != offer.profile || next.artifact.identity != offer.artifact.identity ||
        (next.direct != null && offer.direct != null && next.direct.tag != offer.direct.tag))
      throw CleanUpdateFailure("UPDATE_MANIFEST", "更新来源或清单已变化，请重新检查更新。")
    return next
  }

  fun refreshOffer(offer: CleanUpdateOffer, token: String) =
    sameOffer(offer, checkForUpdate(offer.source, token))

  fun download(offer: CleanUpdateOffer, token: String, partial: File, verify: (File) -> Unit, progress: (Int) -> Unit) {
    val current = refreshOffer(offer, token)
    if (current.direct != null) {
      try {
        releases!!.download(current, partial, progress)
        ensureOpen()
        verify(partial)
        return
      } catch (error: IOException) {
        ensureOpen()
        if (token.isEmpty() || !error.unreachable()) throw error
        sameOffer(current, hub(offer.source, token, current.profile))
      }
    }
    Scope(420_000).use { scope ->
      progress(0)
      downloadFrom(offer, token, partial, scope, progress)
      scope.check()
      verify(partial)
      scope.check()
    }
  }

  private fun downloadFrom(offer: CleanUpdateOffer, token: String, partial: File, scope: Scope, progress: (Int) -> Unit) {
    val artifact = offer.artifact
    val connection = scope.connection(offer.source, token, CleanUpdateSource.APK_PATH)
    if (scope.status(connection) != 200) throw IOException("APK response unavailable")
    if (connection.contentLengthLong != artifact.sizeBytes) throw CleanUpdateFailure("UPDATE_CHECKSUM", "安装包长度与清单不一致。")
    scope.read(connection) { input ->
      val target = try { partial.outputStream() }
      catch (_: IOException) { scope.check(); throw CleanUpdateFailure("UPDATE_STORAGE", "无法保存安装包，请检查手机可用空间。") }
      scope.stream(target) { output ->
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        var previous = -1
        while (true) {
          scope.check()
          val count = input.read(buffer)
          scope.check()
          if (count < 0) break
          total += count
          if (total > artifact.sizeBytes) throw CleanUpdateFailure("UPDATE_CHECKSUM", "安装包超出清单长度。")
          try { output.write(buffer, 0, count) }
          catch (_: IOException) { scope.check(); throw CleanUpdateFailure("UPDATE_STORAGE", "无法保存安装包，请检查手机可用空间。") }
          val percent = (total * 100 / artifact.sizeBytes).toInt()
          if (percent >= previous + 2 || (percent == 100 && previous != 100)) { previous = percent; scope.check(); progress(percent) }
        }
        if (total != artifact.sizeBytes) throw IOException("Incomplete APK")
      }
    }
  }

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    active.toList().forEach { it.close() }
    releases?.close()
    deadlines.shutdownNow()
  }
}
