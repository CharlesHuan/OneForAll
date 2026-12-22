package app.eva.remote.clean

import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import org.bouncycastle.math.ec.rfc8032.Ed25519
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.Proxy
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.TimeUnit

private const val MAX_MANIFEST = 8192
private const val GITHUB = "https://github.com"
private const val GITHUB_API = "https://api.github.com"
private val cdn = setOf("release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com")
private val tagPattern = Regex("[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")
private val assetPattern = Regex("[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}")
private val digestPattern = Regex("[a-f0-9]{64}")

private fun invalid(): Nothing = throw CleanUpdateFailure("UPDATE_MANIFEST", "发布信息或签名无效，已停止更新。")

private inline fun <T> validate(block: () -> T): T = try { block() }
catch (error: CleanUpdateFailure) { throw error }
catch (_: Exception) { invalid() }

private fun JSONObject.text(name: String): String = opt(name) as? String ?: invalid()
private fun JSONObject.number(name: String): Long = when (val value = opt(name)) {
  is Int -> value.toLong()
  is Long -> value
  else -> invalid()
}

internal data class GitProfile(
  val provider: String, val repository: String, val origin: String,
  val key: String?, val tag: String?, val digest: String?,
) {
  val github get() = provider == "github"
  val api get() = (if (github) GITHUB_API else origin + "/api/v1") + "/repos/" + repository + "/releases"

  companion object {
    fun parse(text: String): GitProfile = validate {
      val row = JSONObject(text)
      val provider = row.text("provider")
      if (provider == "disabled" && row.length() == 1)
        throw CleanUpdateFailure("UPDATE_DISABLED", "主服务已关闭更新。")
      val fields = row.keys().asSequence().toSet() - setOf("provider", "server", "repository")
      val name = "[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}"
      val repo = row.text("repository")
      if (!Regex(name + "/" + name).matches(repo)) invalid()
      val server = if (row.has("server")) row.text("server") else ""
      val origin = when (provider) {
        "github" -> if (server in setOf("", GITHUB, "$GITHUB/")) GITHUB else invalid()
        "gitea" -> {
          if (server.length > 512 || !Regex("https?://(?:[a-zA-Z0-9.-]+|\\[[a-fA-F0-9:]+])(?::[0-9]{1,5})?/?").matches(server)) invalid()
          val trusted = CleanUpdateSource(server)
          if (server.startsWith("http:") && URI(server).host == "localhost") invalid()
          trusted.origin
        }
        else -> invalid()
      }
      when (fields) {
        setOf("publicKey") -> {
          val key = row.text("publicKey")
          val bytes = Base64.getDecoder().decode(key)
          if (bytes.size != 32 || Base64.getEncoder().encodeToString(bytes) != key || !Ed25519.validatePublicKeyFull(bytes, 0)) invalid()
          GitProfile(provider, repo, origin, key, null, null)
        }
        setOf("releaseTag", "manifestSha256") -> {
          val pin = row.text("manifestSha256")
          val tag = row.text("releaseTag")
          if (!tagPattern.matches(tag) || !digestPattern.matches(pin)) invalid()
          GitProfile(provider, repo, origin, null, tag, pin)
        }
        else -> invalid()
      }
    }
  }
}

internal data class GitPackage(val url: String, val tag: String)
internal fun IOException.unreachable() =
  this is SocketException || this is UnknownHostException || this is SocketTimeoutException ||
    (this is java.io.InterruptedIOException && !Thread.currentThread().isInterrupted)

/** Only the paired Hub can supply a profile. The anonymous HTTP stack never receives device credentials. */
internal class GitReleases(
  val cached: (String) -> String?,
  val save: (String, String) -> Unit,
  private val verify: (CleanUpdateSource) -> Unit,
) : AutoCloseable {
  private val http = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).cookieJar(CookieJar.NO_COOKIES)
    .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
    .connectTimeout(5, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS)
    .addNetworkInterceptor { chain ->
      verify(chain.request().tag() as CleanUpdateSource)
      chain.proceed(chain.request())
    }.build()

  private fun <T> request(
    source: CleanUpdateSource, url: String, githubAsset: Boolean, size: Long?, apk: Boolean = false,
    read: (InputStream) -> T,
  ): T {
    var target = url
    for (hop in 0..1) {
      verify(source)
      val request = Request.Builder().url(target).tag(source)
        .header("User-Agent", "EVA-Remote-Android").header("Accept-Encoding", "identity")
        .header("Accept", if (size == null) "application/json" else "application/octet-stream").build()
      val call = http.newCall(request)
      call.timeout().timeout(if (apk) 420L else 20L, TimeUnit.SECONDS)
      call.execute().use { response ->
        verify(source)
        if (hop == 0 && githubAsset && response.code in setOf(301, 302, 303, 307, 308)) {
          val location = response.header("Location") ?: invalid()
          val uri = validate { URI(location) }
          if (location.length > 8192 || uri.scheme != "https" || uri.rawAuthority !in cdn ||
            !uri.rawPath.startsWith("/") || uri.rawPath.startsWith("//") || uri.rawFragment != null) invalid()
          target = location
        } else {
          if (response.code != 200 || !response.header("Content-Encoding", "identity").equals("identity", true)) invalid()
          val body = response.body ?: invalid()
          val length = body.contentLength()
          if (length > (size ?: (2L shl 20)) || (size != null && length >= 0 && length != size)) invalid()
          return read(body.byteStream()).also { verify(source) }
        }
      }
    }
    invalid()
  }

  private fun bytes(source: CleanUpdateSource, url: String, github: Boolean, size: Long? = null): ByteArray {
    return request(source, url, github && size != null, size) { input ->
      val out = ByteArrayOutputStream()
      val buffer = ByteArray(8192)
      while (true) {
        val count = input.read(buffer)
        if (count < 0) break
        if (out.size() + count > (size ?: (2L shl 20))) invalid()
        out.write(buffer, 0, count)
      }
      if (size != null && out.size().toLong() != size) invalid()
      out.toByteArray()
    }
  }

  private data class Asset(val url: String, val size: Long)

  fun check(source: CleanUpdateSource, profile: GitProfile): CleanUpdateOffer {
    val endpoint = profile.api + (profile.tag?.let { "/tags/$it" } ?: "/latest")
    val index = bytes(source, endpoint, profile.github)
    val assets = mutableMapOf<String, Asset>()
    val tag = validate {
      val release = JSONObject(index.decodeToString(throwOnInvalidSequence = true))
      val link = URI(release.text("url"))
      // Gitea may advertise a different canonical host. Check the repository path and never dial this URL.
      val path = Regex(Regex.escape(URI(profile.api).rawPath) + "/[0-9]+", RegexOption.IGNORE_CASE)
      if (release.opt("draft") != false || release.opt("prerelease") != false ||
        link.host.isNullOrEmpty() || link.scheme !in setOf("http", "https") ||
        link.userInfo != null || link.query != null || link.fragment != null || !path.matches(link.rawPath) ||
        profile.github && (link.scheme != "https" || link.rawAuthority != "api.github.com")) invalid()
      val tag = release.text("tag_name")
      if (!tagPattern.matches(tag) || profile.tag != null && tag != profile.tag) invalid()
      val entries = release.getJSONArray("assets")
      if (entries.length() !in 1..1024) invalid()
      for (i in 0 until entries.length()) {
        val item = entries.getJSONObject(i)
        val name = item.text("name")
        val size = item.number("size")
        if (!assetPattern.matches(name) || size < 0 || name in assets) invalid()
        val url = if (profile.github && item.has("id")) {
          val id = item.number("id")
          if (id < 1) invalid()
          profile.api + "/assets/$id"
        } else profile.origin + "/" + profile.repository + "/releases/download/$tag/$name"
        assets[name] = Asset(url, size)
      }
      tag
    }
    fun asset(name: String): ByteArray {
      val item = assets[name] ?: invalid()
      if (item.size !in 1..MAX_MANIFEST.toLong() || name.endsWith(".sig") && item.size != 64L) invalid()
      return bytes(source, item.url, profile.github, item.size)
    }
    val raw = asset("clients.json")
    if (profile.key != null) {
      val signature = asset("clients.json.sig")
      val key = Base64.getDecoder().decode(profile.key)
      if (!validate { Ed25519.verify(signature, 0, key, 0, raw, 0, raw.size) }) invalid()
    } else {
      val hash = MessageDigest.getInstance("SHA-256").digest(raw).joinToString("") { "%02x".format(it) }
      if (hash != profile.digest) invalid()
    }
    return validate {
      val manifest = JSONObject(raw.decodeToString(throwOnInvalidSequence = true))
      if (manifest.length() != 6 || manifest.number("schemaVersion") != 1L || manifest.text("provider") != profile.provider ||
        manifest.text("repository") != profile.repository || manifest.text("tag") != tag || manifest.optJSONObject("windows") == null) invalid()
      val apk = manifest.getJSONObject("android")
      val name = apk.text("name")
      val payload = assets[name] ?: invalid()
      if (apk.length() != 6 || !name.endsWith(".apk") || payload.size != apk.number("sizeBytes")) invalid()
      val artifact = CleanUpdatePolicy.artifact(1, apk.text("packageId"), apk.number("versionCode"), apk.text("versionName"),
        payload.size, apk.text("sha256"), CleanUpdateSource.APK_PATH, "", source)
      CleanUpdateOffer(artifact, source, profile, GitPackage(payload.url, tag))
    }
  }

  fun download(offer: CleanUpdateOffer, target: File, progress: (Int) -> Unit) {
    val pkg = offer.direct ?: invalid()
    val size = offer.artifact.sizeBytes
    request(offer.source, pkg.url, offer.profile!!.github, size, apk = true) { input ->
      target.outputStream().use { output ->
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        var last = -1
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          total += count
          if (total > size) invalid()
          output.write(buffer, 0, count)
          val percent = (total * 100 / size).toInt()
          if (percent >= last + 2 || percent == 100 && percent != last) { progress(percent); last = percent }
        }
        if (total != size) invalid()
      }
    }
  }

  override fun close() {
    http.dispatcher.cancelAll()
    http.connectionPool.evictAll()
  }
}
