package app.eva.remote.clean

import com.sun.net.httpserver.HttpServer
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.net.InetSocketAddress
import java.net.URI
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

private fun rejected(block: () -> Unit) { check(runCatching(block).isFailure) }
private fun scenario(name: String, block: () -> Unit) {
  block()
  println("PASS $name")
}

private fun makeV1Profile(networkId: String, enabled: Boolean, planet: ByteArray?, moon: ByteArray?): ByteArray {
  val buf = ByteArrayOutputStream()
  DataOutputStream(buf).use { s ->
    s.writeInt(1)
    s.writeUTF(networkId)
    s.writeBoolean(enabled)
    for (root in listOf(planet, moon)) {
      s.writeInt(root?.size ?: 0)
      if (root != null) s.write(root)
    }
  }
  return buf.toByteArray()
}

fun main(args: Array<String>) {
  val dir = Files.createTempDirectory(File(args.single()).toPath(), "EvaProfile").toFile()
  val store = EvaZtStore(dir)
  try {
    val base = store.load()
    scenario("blank profile and unsigned Network ID") {
      check(base == EvaZtProfile())
      rejected { base.copy(enabled = true) }
      for (invalid in listOf("0".repeat(16), "9".repeat(15), "x".repeat(16), "0x1234")) {
        rejected { base.network(invalid) }
      }
      val active = base.network("  A123456789ABCDEF ").copy(enabled = true)
      check(active.networkId == "a123456789abcdef")
      check(active.networkId.toULong(16).toLong() < 0)
      check(active.network("") == base)
    }
    scenario("picker byte limit, zero length and invalid input") {
      check(readWorld(ByteArray(WORLD_LIMIT).inputStream()).size == WORLD_LIMIT)
      rejected { readWorld(ByteArray(WORLD_LIMIT + 1).inputStream()) }
      rejected { readWorld(ByteArray(0).inputStream()) }
      rejected { base.replace(RootKind.moon, byteArrayOf(1), { _, _ -> false }) }
    }
    val planet = base.network("abc123456789def0").copy(enabled = true)
      .replace(RootKind.planet, byteArrayOf(1), { _, moon -> !moon })
    val both = planet.replace(RootKind.moon, byteArrayOf(2), { _, moon -> moon }, { 0x1111111111L })
    val multi = both.replace(RootKind.moon, byteArrayOf(3), { _, moon -> moon }, { 0x2222222222L })
    scenario("single, multi-moon, replace-same-id, remove-one, v1 migration and persistence") {
      check(multi.moons.size == 2)
      val replaced = multi.replace(RootKind.moon, byteArrayOf(9), { _, moon -> moon }, { 0x1111111111L })
      check(replaced.moons.size == 2 && replaced.moons[0].bytes.contentEquals(byteArrayOf(9)))
      val trimmed = replaced.remove("moon:001111111111")
      check(trimmed.moons.size == 1 && trimmed.moons[0].id == 0x2222222222L)
      val full = multi
        .replace(RootKind.moon, byteArrayOf(4), { _, m -> m }, { 0x3333333333L })
        .replace(RootKind.moon, byteArrayOf(5), { _, m -> m }, { 0x4444444444L })
      check(full.moons.size == MAX_MOONS)
      rejected { full.replace(RootKind.moon, byteArrayOf(6), { _, m -> m }, { 0x5555555555L }) }
      check(EvaZtProfile.decode(multi.encode()) == multi)
      val v1 = EvaZtProfile.decode(makeV1Profile("abc123456789def0", true, byteArrayOf(1), byteArrayOf(2)))
      check(v1.enabled && v1.planet!!.contentEquals(byteArrayOf(1)) && v1.moons.size == 1 && v1.moon!!.contentEquals(byteArrayOf(2)))
      for (profile in listOf(planet, both, multi, trimmed, multi.remove("planet"), multi.remove("moon"), multi.remove("all"))) {
        store.save(profile)
        val restored = EvaZtStore(dir).load()
        check(profile == restored && profile.encode().contentEquals(restored.encode()))
      }
      check(both.remove("all").planet == null && both.remove("all").moons.isEmpty())
      check(both.remove("moon").moons.isEmpty() && both.remove("planet").planet == null)
    }
    scenario("failed native load rolls back the active node and disk") {
      store.save(planet)
      val activated = mutableListOf<EvaZtProfile>()
      rejected {
        store.commit(planet, both) {
          activated.add(it)
          if (it.moons.isNotEmpty()) throw IOException("simulated startup failure")
        }
      }
      check(activated == listOf(both, planet))
      check(store.load().encode().contentEquals(planet.encode()))
      val file = File(dir, "eva-zt.profile")
      file.writeBytes(file.readBytes().dropLast(1).toByteArray())
      rejected { store.load() }
    }
    scenario("reset removes node identity and pending imports, preserves unrelated files") {
      store.save(multi)
      check(store.nodeDirectory.mkdir())
      val unrelated = File(dir, "unrelated")
      try {
        unrelated.writeText("ok")
        File(store.nodeDirectory, "identity.public").writeText("fixture")
        File(store.nodeDirectory, "identity.secret").writeText("fixture")
        File(dir, "eva-zt.pending").writeText("fixture")
        store.erase()
        store.erase()
        check(!store.nodeDirectory.exists() && !File(dir, "eva-zt.pending").exists())
        check(store.load() == EvaZtProfile() && unrelated.readText() == "ok")
      } finally { unrelated.delete() }
    }
  } finally {
    File(dir, "eva-zt.profile").delete()
    dir.delete()
  }

  val primary = "https://203.0.113.1:8443"
  val lan = "http://192.0.2.1"
  val backupDomain = "https://backup.invalid"
  val backupIp = "http://198.51.100.2:18090"
  val originsDomain = EvaOrigins.parse(primary, lan, backupDomain)
  val originsIp = EvaOrigins.parse(primary, lan, backupIp)
  val origin = checkNotNull(originsDomain.remote)
  scenario("deny by default, scheme and port, primary/backup IPv4 ZeroTier targets") {
    rejected { EvaRoutes.select(origin) }
    EvaRoutes.publish(originsDomain, true)
    check(EvaRoutes.select(origin).overlay == EvaTarget("203.0.113.1", 8443))
    check(EvaRoutes.select(checkNotNull(originsDomain.lan)).overlay == null)
    check(EvaRoutes.select(checkNotNull(originsDomain.backup)).overlay == null)
    EvaRoutes.publish(originsIp, true)
    check(originsIp.targets.size == 2)
    check(EvaRoutes.select(checkNotNull(originsIp.backup)).overlay == EvaTarget("198.51.100.2", 18090))
    check(EvaRoutes.select(checkNotNull(originsIp.lan)).overlay == null)
    rejected { EvaRoutes.select(origin.copy(scheme = "http")) }
    rejected { EvaRoutes.select(origin.copy(port = 8444)) }
    rejected { EvaTarget("203.0.113.001", 80) }
    rejected { EvaTarget("example.invalid", 80) }
    rejected { EvaOrigin.parse("https://user@example.invalid") }
    rejected { openEvaUpdateConnection(URI(primary).toURL(), null) }
    rejected { openEvaUpdateConnection(URI(lan).toURL(), null) }
    check(!originsIp.permitsUpdate(URI(backupIp).toURL()))
    check(originsIp.permitsUpdate(URI("$primary/updates/android.json").toURL()))
  }
  scenario("switch, removal and route revocation") {
    val old = EvaRoutes.select(origin)
    val local = EvaRoutes.select(checkNotNull(originsIp.lan))
    EvaRoutes.publish(originsIp, false)
    check(!EvaRoutes.active(old) && EvaRoutes.active(local))
    check(EvaRoutes.select(origin).overlay == null)
    check(EvaRoutes.select(checkNotNull(originsIp.backup)).overlay == null)
    EvaRoutes.publish(EvaOrigins(), false)
    check(!EvaRoutes.active(local))
    rejected { EvaRoutes.select(origin) }
  }
  scenario("LAN transfer grants exactly one private WebSocket path, revoked on route change") {
    val value = "ws://10.42.0.10:30000/ds-harness-remote/upload/" + "a".repeat(43)
    val request = Request.Builder().url(value).header("Upgrade", "websocket").build()
    check(!EvaRoutes.allowUpload(primary, value))
    EvaRoutes.publish(originsIp, true)
    for (host in listOf("127.0.0.1", "203.0.113.10", "example.invalid")) {
      check(!EvaRoutes.allowUpload(primary, value.replace("10.42.0.10", host)))
    }
    check(!EvaRoutes.allowUpload(primary, value + "?unexpected"))
    check(!EvaRoutes.allowUpload(primary, value.dropLast(1)))
    check(EvaRoutes.allowUpload(primary, value))
    rejected { EvaRoutes.forRequest(request.newBuilder().removeHeader("Upgrade").build()) }
    rejected { EvaRoutes.forRequest(request.newBuilder().url(value.dropLast(1) + "x").build()) }
    val granted = EvaRoutes.forRequest(request)
    check(granted.overlay == null && EvaRoutes.active(granted))
    rejected { EvaRoutes.select(granted.origin) }
    rejected { EvaRoutes.forRequest(request) }
    EvaRoutes.publish(EvaOrigins(), false)
    check(!EvaRoutes.active(granted))
  }
  scenario("custom ZeroTier, LAN and independent origins route through assigned networks only") {
    val rows = (1..MAX_REMOTE_ROUTES).map { "https://203.0.113.$it" to (it % 2 == 0) }
    val active = EvaOrigins.fromPaths(rows[0].first, rows)
    EvaRoutes.publish(active, true)
    check(active.remotes.size == MAX_REMOTE_ROUTES && active.targets.size == MAX_REMOTE_ROUTES / 2)
    for ((url, virtual) in rows) {
      check((EvaRoutes.select(checkNotNull(EvaOrigin.parse(url))).overlay != null) == virtual)
    }
    val stale = EvaRoutes.select(checkNotNull(EvaOrigin.parse(rows[1].first)))
    EvaRoutes.publish(EvaOrigins(), false)
    check(!EvaRoutes.active(stale))
    rejected { EvaOrigins.fromPaths(rows[0].first, rows + rows[0]) }
    rejected { EvaOrigins.fromPaths(rows[0].first, listOf(rows[0], rows[0])) }
    rejected { EvaOrigins.fromPaths(rows[0].first, rows.drop(1)) }
  }
  scenario("real loopback HTTP, redirect and foreign target denied before dialing") {
    val hits = AtomicInteger()
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val address = "http://127.0.0.1:" + server.address.port
    val auth = java.util.UUID.randomUUID().toString()
    server.createContext("/") { exchange ->
      exchange.use {
        val expected = if (it.requestURI.path == "/updates/android.json") "Bearer $auth" else null
        check(it.requestHeaders.getFirst("Cookie") == null && it.requestHeaders.getFirst("Authorization") == expected)
        hits.incrementAndGet()
        it.responseHeaders.set("Location", address + "/unexpected")
        it.sendResponseHeaders(302, -1)
      }
    }
    server.start()
    try {
      val client = EvaRoutes.restrict(OkHttpClient.Builder()).build()
      fun fetch() = client.newCall(Request.Builder().url(address).build()).execute().use { it.code }
      rejected { fetch() }
      check(hits.get() == 0)
      EvaRoutes.publish(EvaOrigins.parse(address, "", ""), false)
      check(fetch() == 302)
      EvaRoutes.publish(EvaOrigins(), false)
      rejected { fetch() }
      check(hits.get() == 1)

      // Native update downloads omit system cookies even when the process has
      // a system cookie for the same origin.
      val previous = java.net.CookieHandler.getDefault()
      try {
        val cookies = java.net.CookieManager()
        cookies.cookieStore.add(URI(address), java.net.HttpCookie("example", "test"))
        java.net.CookieHandler.setDefault(cookies)
        val url = URI("$address/updates/android.json").toURL()
        EvaRoutes.publish(EvaOrigins.parse("", "", address), false)
        rejected { openEvaUpdateConnection(url, null) }
        EvaRoutes.publish(EvaOrigins.parse(address, "", ""), false)
        val conn = openEvaUpdateConnection(url, null)
        conn.setRequestProperty("Authorization", "Bearer $auth")
        try {
          check(conn.responseCode == 302 && conn.getHeaderField("Location") == "$address/unexpected")
        } finally { conn.disconnect() }
        val pending = openEvaUpdateConnection(url, null)
        EvaRoutes.publish(EvaOrigins(), false)
        EvaRoutes.publish(EvaOrigins.parse(address, "", ""), false)
        rejected { pending.responseCode }
        pending.disconnect()
        check(hits.get() == 2)
      } finally { java.net.CookieHandler.setDefault(previous) }
    } finally { server.stop(0) }
  }
}
