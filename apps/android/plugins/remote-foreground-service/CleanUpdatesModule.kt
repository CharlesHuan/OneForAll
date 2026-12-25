package app.eva.remote.clean

import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** Clean APK updates are separate from Remote's encrypted session protocol. */
class CleanUpdatesModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val worker = Executors.newSingleThreadExecutor()
  private val busy = AtomicBoolean(false)
  private val closed = AtomicBoolean(false)
  private val lifecycle = Any()
  private var offered: CleanUpdateOffer? = null
  private var prepared: File? = null
  private val packageId = CleanUpdatePolicy.PACKAGE_ID
  private val profiles = context.getSharedPreferences("eva-update-source-v1", android.content.Context.MODE_PRIVATE)
  private val releases = GitReleases(
    cached = { base -> if (profiles.getString("base", null) == base) profiles.getString("profile", null) else null },
    save = { base, value ->
      if (!profiles.edit().clear().putString("base", base).putString("profile", value).commit())
        throw CleanUpdateFailure("UPDATE_STORAGE", "无法保存更新设置。")
    },
    verify = ::verifySource,
  )
  private val network = CleanUpdateNetwork(::parseManifest, releases) { source, url ->
    verifySource(source)
    openEvaUpdateConnection(url, if (EvaZeroTier.enabled) EvaZeroTier.socketFactory else null, source.binding)
  }

  private fun verifySource(source: CleanUpdateSource) {
    if (closed.get() || source.binding !== EvaRoutes.lease || source.baseUrl != EvaRoutes.origins.remoteUrl)
      throw CleanUpdateFailure("UPDATE_SOURCE", "主服务或网络配置已改变，请重新检查更新。")
  }

  private fun currentOffer(baseUrl: String): CleanUpdateOffer {
    val offer = offered ?: throw CleanUpdateFailure("UPDATE_MANIFEST", "请先检查可用更新。")
    if (offer.source.baseUrl != baseUrl) throw CleanUpdateFailure("UPDATE_SOURCE", "主服务已改变，请重新检查更新。")
    verifySource(offer.source)
    return offer
  }

  private val networkMessage = "无法连接目标，请检查地址或网络后重试。"
  override fun getName() = "EvaUpdates"

  @Suppress("DEPRECATION")
  private fun currentInfo(): PackageInfo = context.packageManager.getPackageInfo(context.packageName, 0)
  @Suppress("DEPRECATION")
  private fun versionCode(info: PackageInfo): Long = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()

  // Explicit Remote health probes do not use device credentials.
  @ReactMethod
  fun testAddress(value: String, promise: Promise) = run(promise) {
    val url = java.net.URI("$value/health").toURL()
    val saved = EvaOrigin.parse(value) in EvaRoutes.origins.remotes
    val client = okhttp3.OkHttpClient.Builder().apply {
      if (saved) {
        EvaRoutes.restrict(this)
        if (EvaZeroTier.usesOverlay(url)) socketFactory(EvaZeroTier.socketFactory)
      }
    }.proxy(java.net.Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
      .retryOnConnectionFailure(false).callTimeout(8, java.util.concurrent.TimeUnit.SECONDS).build()
    val request = okhttp3.Request.Builder().url(url).header("Cache-Control", "no-cache").build()
    client.newCall(request).execute().use { response ->
      require(response.code == 200)
      val bytes = response.peekBody(32 * 1024L + 1).bytes()
      require(bytes.size <= 32 * 1024)
      require(JSONObject(String(bytes, Charsets.UTF_8)).optString("status") == "ok")
    }
    promise.resolve(true)
  }

  private fun publish(action: () -> Unit) = synchronized(lifecycle) {
    if (closed.get()) throw CleanUpdateFailure("UPDATE_CANCELLED", "更新任务已取消。")
    network.ensureOpen()
    action()
  }

  private fun progress(percent: Int) = synchronized(lifecycle) {
    if (!closed.get()) context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit("EvaUpdateProgress", percent)
  }

  private fun run(promise: Promise, action: () -> Unit) {
    if (closed.get() || !busy.compareAndSet(false, true)) {
      promise.reject("UPDATE_BUSY", "更新任务正在进行，请稍后重试。")
      return
    }
    try {
      worker.execute {
        try { network.ensureOpen(); action() }
        catch (error: CleanUpdateFailure) { promise.reject(error.code, error.message) }
        catch (_: Exception) { promise.reject("UPDATE_NETWORK", networkMessage) }
        finally { busy.set(false) }
      }
    } catch (_: java.util.concurrent.RejectedExecutionException) {
      busy.set(false)
      promise.reject("UPDATE_CANCELLED", "更新任务已取消。")
    }
  }

  private fun parseManifest(bytes: ByteArray, source: CleanUpdateSource): CleanUpdateArtifact {
    if (context.packageName != packageId) throw CleanUpdateFailure("UPDATE_MANIFEST", "更新清单与这个应用不匹配，已停止更新。")
    return try {
      val value = JSONObject(String(bytes, Charsets.UTF_8))
      CleanUpdatePolicy.artifact(
        value.opt("schemaVersion"), value.opt("packageId"), value.opt("versionCode"), value.opt("versionName"),
        value.opt("sizeBytes"), value.opt("sha256"), value.opt("apkUrl"), if (value.has("releaseNotes")) value.opt("releaseNotes") else "", source,
      )
    } catch (error: CleanUpdateFailure) { throw error }
    catch (_: Exception) { throw CleanUpdateFailure("UPDATE_MANIFEST", "无法读取更新清单，已停止使用该来源。") }
  }

  // Serialized with manual checks, without setting their busy flag or delaying login.
  @ReactMethod
  fun primeSource(baseUrl: String, token: String, promise: Promise) {
    if (closed.get()) { promise.resolve(null); return }
    try {
      worker.execute {
        try {
          val source = CleanUpdateSource(baseUrl, EvaRoutes.lease)
          verifySource(source)
          if (profiles.getString("probed", null) != baseUrl) {
            network.primeSource(source, token)
            verifySource(source)
            profiles.edit().putString("probed", baseUrl).apply()
          }
        } catch (_: Exception) {
          // Detached setup is best-effort. The next explicit check can try again.
        } finally { promise.resolve(null) }
      }
    } catch (_: java.util.concurrent.RejectedExecutionException) { promise.resolve(null) }
  }

  @ReactMethod
  fun checkForUpdate(baseUrl: String, token: String, promise: Promise) = run(promise) {
    publish { offered = null; prepared = null }
    if (baseUrl.isBlank() || EvaRoutes.origins.remote == null)
      throw CleanUpdateFailure("UPDATE_DISABLED", "请先配置 Remote 主地址并登录。")
    val source = CleanUpdateSource(baseUrl, EvaRoutes.lease)
    verifySource(source)
    val offer = network.checkForUpdate(source, token)
    val value = offer.artifact
    val installed = currentInfo()
    val available = value.versionCode > versionCode(installed)
    publish {
      verifySource(offer.source)
      offered = if (available) offer else null
      promise.resolve(Arguments.createMap().apply {
        putBoolean("available", available)
        putString("versionName", value.versionName)
        putDouble("versionCode", value.versionCode.toDouble())
        putString("releaseNotes", when {
          offer.direct != null -> offer.profile!!.label + " Release"
          offer.profile != null -> "OneForAll · " + value.releaseNotes
          else -> value.releaseNotes
        })
        putDouble("sizeBytes", value.sizeBytes.toDouble())
        putString("installedVersionName", installed.versionName ?: "")
        putDouble("installedVersionCode", versionCode(installed).toDouble())
      })
    }
  }

  private fun digest(file: File): String {
    val hash = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { source ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        network.ensureOpen()
        val count = source.read(buffer)
        if (count < 0) break
        hash.update(buffer, 0, count)
      }
    }
    return hash.digest().joinToString("") { "%02x".format(it) }
  }

  @Suppress("DEPRECATION")
  private fun signers(info: PackageInfo): Set<String> {
    val signatures = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
    return signatures?.map { MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { byte -> "%02x".format(byte) } }?.toSet() ?: emptySet()
  }

  @Suppress("DEPRECATION")
  private fun validateApk(file: File, value: CleanUpdateArtifact) {
    if (!file.isFile || file.length() != value.sizeBytes || digest(file) != value.sha256) {
      throw CleanUpdateFailure("UPDATE_CHECKSUM", "安装包完整性校验失败，已删除损坏文件，请重新下载。")
    }
    // Android 9, 10 and the first Android 13 read the certificates of a file only if the old flag is set as well.
    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
      else PackageManager.GET_SIGNATURES
    val archive = context.packageManager.getPackageArchiveInfo(file.path, flags)
      ?: throw CleanUpdateFailure("UPDATE_PACKAGE", "安装包无法识别，已停止安装。")
    val installed = context.packageManager.getPackageInfo(packageId, flags)
    val signing = signers(installed)
    if (archive.packageName != packageId || versionCode(archive) != value.versionCode || archive.versionName != value.versionName || versionCode(archive) <= versionCode(installed) || signing.isEmpty() || signing != signers(archive)) {
      throw CleanUpdateFailure("UPDATE_PACKAGE", "安装包版本、包名或签名不匹配，已停止安装。")
    }
  }

  @ReactMethod
  fun downloadUpdate(baseUrl: String, token: String, promise: Promise) = run(promise) {
    val offer = currentOffer(baseUrl)
    val value = offer.artifact
    val directory = File(context.cacheDir, "eva-updates").apply { mkdirs() }
    val file = File(directory, "update-${value.versionCode}.apk")
    val partial = File(directory, "pending.apk")
    publish { prepared = null }
    try {
      if (file.exists()) {
        network.refreshOffer(offer, token)
        try {
          validateApk(file, value)
          publish { verifySource(offer.source); prepared = file; promise.resolve(null) }
          return@run
        } catch (error: Exception) { file.delete(); network.ensureOpen() }
      }
      directory.listFiles()?.filter { it != file }?.forEach { it.delete() }
      network.download(offer, token, partial, verify = { validateApk(it, value) }, progress = ::progress)
      if (!partial.renameTo(file)) throw CleanUpdateFailure("UPDATE_STORAGE", "无法保存安装包，请检查手机可用空间。")
      publish { verifySource(offer.source); prepared = file; promise.resolve(null) }
    } catch (error: Exception) { partial.delete(); file.delete(); throw error }
  }

  @ReactMethod
  fun installUpdate(baseUrl: String, promise: Promise) = run(promise) {
    val value = currentOffer(baseUrl).artifact
    val file = prepared ?: throw CleanUpdateFailure("UPDATE_PACKAGE", "请先下载并校验安装包。")
    validateApk(file, value)
    publish {
      currentOffer(baseUrl)
      if (!context.packageManager.canRequestPackageInstalls()) {
        context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        promise.resolve("permission-required")
      } else {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.evaupdates", file)
        context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
        promise.resolve("installer-opened")
      }
    }
  }

  override fun invalidate() {
    synchronized(lifecycle) { closed.set(true); offered = null; prepared = null }
    network.close()
    worker.shutdownNow()
    super.invalidate()
  }
}

