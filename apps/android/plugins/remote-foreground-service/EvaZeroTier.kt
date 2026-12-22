package app.eva.remote.clean

import android.content.*
import android.os.*
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.network.OkHttpClientProvider
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

internal object EvaZeroTier {
  private lateinit var context: Context
  private lateinit var store: EvaZtStore
  private var damaged = false
  private var profile = EvaZtProfile()
  private var initialized = false
  private val worker = Executors.newSingleThreadExecutor()
  @Volatile private var binding: Binding? = null
  private var terminating: IBinder? = null

  val enabled get() = EvaRoutes.enabled
  val socketFactory: SocketFactory = EvaSocketFactory(overlayOnly = true)
  fun usesOverlay(url: URL) = enabled && EvaOrigin.parse(url.toString())?.let {
    EvaRoutes.origins.target(it) != null
  } == true

  fun execute(action: () -> Unit) { worker.execute(action) }

  private class Binding(val targets: List<EvaTarget>) : ServiceConnection {
    val connected = CountDownLatch(1)
    @Volatile var service: IBinder? = null
    @Volatile var ready = false

    override fun onServiceConnected(name: ComponentName, service: IBinder) {
      if (binding !== this) return
      this.service = service
      if (connected.count > 0) connected.countDown()
      else execute {
        // Android automatically rebinds a bound service after process loss.
        if (binding === this && this.service === service) {
          runCatching { start(service, profile) }.onFailure { stop() }
        }
      }
    }
    override fun onServiceDisconnected(name: ComponentName) { ready = false; service = null }
    override fun onBindingDied(name: ComponentName) {
      onServiceDisconnected(name)
      connected.countDown()
      execute { if (binding === this) runCatching { activate(profile) } }
    }
    override fun onNullBinding(name: ComponentName) { connected.countDown() }

    fun start(node: IBinder, next: EvaZtProfile) {
      check(EvaZeroTierService.start(node, next, targets))
      // Wait only for local node construction and world read-back. Controller
      // authorization and network connectivity are intentionally asynchronous.
      val deadline = SystemClock.elapsedRealtime() + 30000
      while (binding === this && service === node && SystemClock.elapsedRealtime() < deadline) {
        when (EvaZeroTierService.status(node).substringBefore('|')) {
          "starting" -> Thread.sleep(80)
          "connecting", "authorizing", "online", "denied" -> { ready = true; return }
          else -> break
        }
      }
      throw IOException("ZeroTier initialization failed")
    }
  }

  fun install(app: Context) {
    context = app.applicationContext
    store = EvaZtStore(context.noBackupFilesDir)
    OkHttpClientProvider.setOkHttpClientFactory {
      EvaRoutes.restrict(OkHttpClientProvider.createClientBuilder())
        .socketFactory(EvaSocketFactory(overlayOnly = false))
        .build()
    }
    // No targets are accepted until the saved app configuration is supplied.
    execute {
      profile = runCatching { store.load() }.getOrElse { damaged = true; EvaZtProfile() }
    }
  }

  fun setTargets(origins: EvaOrigins) {
    val replace = !initialized || origins.targets != EvaRoutes.origins.targets
    initialized = true
    EvaRoutes.publish(origins, profile.enabled || damaged)
    EvaSocket.revoke()
    if (profile.enabled && (replace || binding == null)) {
      // Node failure leaves selected overlay destinations blocked. The other
      // configured routes remain usable even while the controller is down.
      runCatching { activate(profile) }
    }
  }

  private fun stop() {
    val old = binding
    binding = null
    val dead = CountDownLatch(1)
    val node = old?.service ?: terminating
    terminating = node
    val recipient = IBinder.DeathRecipient { dead.countDown() }
    if (node != null) runCatching { node.linkToDeath(recipient, 0) }
    if (old != null) runCatching { context.unbindService(old) }
    // libzt owns one process-global node. Don't reuse the previous process
    // while it is still tearing down the old root set and its descriptors.
    if (node?.isBinderAlive == true && !dead.await(5, TimeUnit.SECONDS)) {
      runCatching { node.unlinkToDeath(recipient, 0) }
      if (node.isBinderAlive) throw IOException("ZeroTier shutdown incomplete")
    }
    terminating = null
  }

  fun resetProfile() {
    EvaRoutes.publish(EvaOrigins(), false)
    EvaSocket.revoke()
    // Ensure a crash during deletion cannot restart the prior profile.
    profile = EvaZtProfile()
    initialized = true
    damaged = false
    stop()
    store.save(profile)
    store.erase()
  }

  private fun activate(next: EvaZtProfile) {
    if (next.enabled) {
      EvaRoutes.publish(EvaRoutes.origins, true)
      EvaSocket.revoke()
    }
    stop()
    if (!next.enabled) {
      EvaRoutes.publish(EvaRoutes.origins, false)
      EvaSocket.revoke()
      return
    }
    val session = Binding(EvaRoutes.origins.targets)
    binding = session
    try {
      check(context.bindService(
        Intent(context, EvaZeroTierService::class.java),
        session,
        Context.BIND_AUTO_CREATE or Context.BIND_IMPORTANT,
      ))
      check(session.connected.await(10, TimeUnit.SECONDS))
      session.start(checkNotNull(session.service), next)
    } catch (e: Exception) {
      stop()
      throw e
    }
  }

  fun change(transform: (EvaZtProfile) -> EvaZtProfile) {
    val next = transform(profile)
    if (!damaged && next == profile && (!next.enabled || binding != null)) return
    store.commit(profile, next, ::activate)
    profile = next
    damaged = false
  }

  fun status(): WritableMap {
    val session = binding
    val state = when {
      damaged -> "error"
      !profile.enabled -> "off"
      !initialized -> "starting"
      session == null -> "error"
      !session.ready -> "starting"
      else -> session.service?.let { runCatching { EvaZeroTierService.status(it) }.getOrDefault("connecting") } ?: "starting"
    }.split('|')
    return Arguments.createMap().apply {
      putBoolean("enabled", profile.enabled)
      putString("networkId", profile.networkId)
      putBoolean("hasPlanet", profile.planet != null)
      putBoolean("hasMoon", profile.moons.isNotEmpty())
      putInt("moonCount", profile.moons.size)
      putArray("moonIds", Arguments.createArray().apply {
        profile.moons.forEach { pushString(it.hexId) }
      })
      putString("state", state.first())
      state.getOrNull(1)?.takeIf { it.matches(Regex("[0-9a-f]{10}")) }?.let { putString("nodeId", it) }
      state.getOrNull(2)?.takeIf { EvaTarget.isIpv4(it) }?.let { putString("address", it) }
    }
  }

  fun open(target: EvaTarget, timeout: Int, cancelled: () -> Boolean): ParcelFileDescriptor {
    val session = binding ?: throw IOException("ZeroTier disabled")
    val index = session.targets.indexOf(target)
    if (index < 0 || target !in EvaRoutes.origins.targets) throw IOException("ZeroTier target rejected")
    val end = SystemClock.elapsedRealtime() + (if (timeout > 0) minOf(timeout, 15000) else 15000)
    while (binding === session && !cancelled()) {
      val remaining = (end - SystemClock.elapsedRealtime()).toInt()
      if (remaining <= 0) throw SocketTimeoutException("ZeroTier timeout")
      val remote = session.service
      if (session.ready && remote != null) {
        when (EvaZeroTierService.status(remote).substringBefore('|')) {
          "online" -> {
            val result = EvaZeroTierService.connect(remote, index, remaining)
            if (binding === session && session.service === remote && !cancelled()) return result
            result.close()
            break
          }
          "denied", "error", "off" -> break
        }
      }
      try { Thread.sleep(minOf(remaining, 100).toLong()) }
      catch (_: InterruptedException) { Thread.currentThread().interrupt(); break }
    }
    throw IOException("ZeroTier unavailable")
  }
}
