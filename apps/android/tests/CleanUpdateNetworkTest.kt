package app.eva.remote.clean

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

// The network client injects JSON parsing and package verification. Exercise its
// actual URL and metadata policy, HTTP requests, bounds and verifier dispatch.
// The test payload is synthetic and is never offered to an Android installer.
private val payload = ByteArray(128 * 1024 + 1) { (it % 197).toByte() }
private fun hash(bytes: ByteArray) =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
private val expected = hash(payload)
private const val manifestPath = "/updates/android.json"
private const val apkPath = "/updates/eva-remote.apk"
private val session = java.util.UUID.randomUUID().toString()

private fun manifest(
    source: CleanUpdateSource,
    schema: Any? = 1, id: Any? = "app.eva.remote.clean", version: Any? = 2L,
    name: Any? = "2.0", size: Any? = payload.size, sha: Any? = expected,
    url: Any? = apkPath, notes: Any? = "test",
) = CleanUpdatePolicy.artifact(schema, id, version, name, size, sha, url, notes, source)

private fun parse(bytes: ByteArray, source: CleanUpdateSource) = when (bytes.decodeToString()) {
    "valid" -> manifest(source)
    "change" -> manifest(source, sha = "0".repeat(64))
    "other-origin" -> manifest(source, url = "https://updates.invalid/other.apk")
    else -> error("Unexpected input passed to parser")
}

private fun failure(code: String, block: () -> Unit) {
    try { block(); error("Expected $code") }
    catch (e: CleanUpdateFailure) { check(e.code == code) { "Expected $code, got ${e.code}" } }
}

private class LocalSource : AutoCloseable {
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val source = CleanUpdateSource("http://127.0.0.1:${server.address.port}/remote")
    val requests = CopyOnWriteArrayList<String>()
    @Volatile var text = "valid"
    @Volatile var redirect: String? = null
    @Volatile var encoding: String? = null
    @Volatile var content = payload
    @Volatile var chunked = false
    @Volatile var interruptAfter = Int.MAX_VALUE
    @Volatile var status = 200

    init {
        server.createContext("/") { request -> request.use { respond(it) } }
        server.start()
    }

    private fun respond(request: HttpExchange) {
        val path = request.requestURI.toString()
        requests.add(path)
        check(request.requestMethod == "GET" && request.requestHeaders.getFirst("Accept-Encoding") == "identity")
        check(request.requestHeaders.getFirst("Authorization") == "Bearer $session")
        check(request.requestHeaders.getFirst("Cookie") == null)
        if (redirect == path) {
            request.responseHeaders.set("Location", "/forbidden")
            request.sendResponseHeaders(302, -1L)
            return
        }
        encoding?.let { request.responseHeaders.set("Content-Encoding", it) }
        check(path == manifestPath || path == apkPath)
        val body = if (path == manifestPath) text.encodeToByteArray() else content
        request.sendResponseHeaders(status, if (chunked) 0L else body.size.toLong())
        val length = if (path == apkPath) minOf(interruptAfter, body.size) else body.size
        request.responseBody.write(body, 0, length)
    }

    override fun close() { server.stop(0) }
}

private fun scenario(action: (LocalSource, CleanUpdateNetwork, File) -> Unit) {
    val temp = Files.createTempFile("ota-", ".partial").toFile()
    try {
        LocalSource().use { server ->
            CleanUpdateNetwork(::parse) { _, url ->
                url.openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
            }.use { client -> action(server, client, temp) }
        }
    } finally { temp.delete() }
}

private fun verify(file: File, offer: CleanUpdateOffer) {
    if (file.length() != offer.artifact.sizeBytes || hash(file.readBytes()) != offer.artifact.sha256) {
        throw CleanUpdateFailure("UPDATE_CHECKSUM", "Mismatching synthetic payload")
    }
}

private fun lateStream() {
    val opened = CountDownLatch(1)
    val release = CountDownLatch(1)
    val closed = CountDownLatch(1)
    val thrown = AtomicReference<Throwable?>()
    val source = CleanUpdateSource("https://relay.invalid")
    val client = CleanUpdateNetwork(::parse) { _, url ->
        object : HttpURLConnection(url) {
            override fun connect() {}
            override fun disconnect() {}
            override fun usingProxy() = false
            override fun getResponseCode() = 200
            override fun getContentLengthLong() = 5L
            override fun getInputStream(): InputStream {
                opened.countDown()
                check(release.await(5, TimeUnit.SECONDS))
                return object : ByteArrayInputStream("valid".encodeToByteArray()) {
                    override fun close() { closed.countDown(); super.close() }
                }
            }
        }
    }
    try {
        val worker = thread { thrown.set(runCatching { client.checkForUpdate(source, session) }.exceptionOrNull()) }
        check(opened.await(2, TimeUnit.SECONDS))
        client.close()
        release.countDown()
        worker.join(3_000)
        check(!worker.isAlive && closed.await(1, TimeUnit.SECONDS))
        check((thrown.get() as? CleanUpdateFailure)?.code == "UPDATE_CANCELLED")
        failure("UPDATE_CANCELLED") { client.checkForUpdate(source, session) }
    } finally { release.countDown(); client.close() }
}

// Exercise the native release path with two independent loopback origins.
// Only the Hub may see the phone session. No real accounts or APKs are used.
private fun directRelease() {
    val pair = java.security.KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
    val key = java.util.Base64.getEncoder().encodeToString(pair.public.encoded.takeLast(32).toByteArray())
    val git = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val host = "http://127.0.0.1:" + git.address.port
    val hub = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val source = CleanUpdateSource("http://127.0.0.1:" + hub.address.port)
    val repo = "test/mobile"
    val api = "/api/v1/repos/$repo/releases"
    val tag = "release-test"
    val fileHost = "/$repo/releases/download/$tag"
    val apk = org.json.JSONObject().put("versionCode", 2).put("versionName", "2.0").put("packageId", CleanUpdatePolicy.PACKAGE_ID)
        .put("sizeBytes", payload.size).put("name", "client.apk").put("sha256", expected)
    val body = org.json.JSONObject().put("provider", "gitea").put("repository", repo).put("tag", tag)
        .put("schemaVersion", 1).put("windows", org.json.JSONObject()).put("android", apk).toString().encodeToByteArray()
    val signature = java.security.Signature.getInstance("Ed25519").run { initSign(pair.private); update(body); sign() }
    val index = org.json.JSONObject().put("tag_name", tag).put("draft", false).put("prerelease", false)
        .put("url", "https://canonical.invalid$api/17").put("assets", org.json.JSONArray().apply {
            for ((name, size) in mapOf("clients.json" to body.size, "clients.json.sig" to 64, "client.apk" to payload.size)) {
                put(org.json.JSONObject().put("name", name).put("size", size).put("browser_download_url", "https://ignore.invalid"))
            }
        }).toString().encodeToByteArray()
    val calls = CopyOnWriteArrayList<String>()
    val profile = org.json.JSONObject().put("provider", "gitea").put("server", host).put("repository", repo)
    val live = profile.put("publicKey", key).toString()
    val cfg = AtomicReference(live)
    val signed = AtomicReference(signature)
    var cached: String? = null
    val pending = java.util.concurrent.atomic.AtomicBoolean(true)
    fun reply(exchange: HttpExchange, status: Int, bytes: ByteArray) {
        exchange.sendResponseHeaders(status, bytes.size.toLong())
        exchange.responseBody.write(bytes)
    }
    git.createContext("/") { exchange ->
        exchange.use {
            check(exchange.requestHeaders.getFirst("Authorization") == null && exchange.requestHeaders.getFirst("Cookie") == null)
            val path = exchange.requestURI.toString()
            calls.add(path)
            val bytes = when (path) {
                "$api/latest", "$api/tags/$tag" -> index
                "$fileHost/clients.json" -> body
                "$fileHost/clients.json.sig" -> signed.get()
                "$fileHost/client.apk" -> payload
                else -> error("Wrong release URL")
            }
            reply(exchange, 200, bytes)
        }
    }
    hub.createContext("/") { exchange ->
        exchange.use {
            check(exchange.requestHeaders.getFirst("Authorization") == "Bearer $session")
            val path = exchange.requestURI.toString()
            calls.add(path)
            when (path) {
                "/updates/source.json" -> reply(exchange, if (cfg.get() == "") 404 else 200, cfg.get().encodeToByteArray())
                "$manifestPath?refresh=1" -> if (pending.getAndSet(false)) reply(exchange, 202, "{}".encodeToByteArray())
                    else reply(exchange, 200, "valid".encodeToByteArray())
                manifestPath -> reply(exchange, 200, "valid".encodeToByteArray())
                apkPath -> reply(exchange, 200, payload)
                else -> error("Unexpected fallback URL")
            }
        }
    }
    hub.start()
    git.start()
    val target = Files.createTempFile("ota-direct-", ".apk").toFile()
    try {
        val releases = GitReleases({ cached }, { _, value -> cached = value }, { check(it.baseUrl == source.baseUrl) })
        CleanUpdateNetwork(::parse, releases) { _, url -> url.openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection }.use { client ->
            cfg.set("")
            check(client.checkForUpdate(source, session).profile == null)
            check(calls == listOf("/updates/source.json", manifestPath))
            calls.clear()
            cfg.set(live)
            failure("UPDATE_AUTH") { client.checkForUpdate(source, "") }
            client.primeSource(source, session)
            client.primeSource(source, session)
            check(calls == listOf("/updates/source.json") && cached == live)
            calls.clear()
            check(client.checkForUpdate(source, "").direct?.tag == tag)
            check(calls.none { it.startsWith("/updates/") })
            val offer = client.checkForUpdate(source, session)
            check(offer.direct?.tag == tag && cached == live)
            client.download(offer, session, target, { verify(it, offer) }) {}
            check(calls.last() == "$fileHost/client.apk" && calls.none { it.startsWith(manifestPath) })
            signed.set(ByteArray(64))
            failure("UPDATE_MANIFEST") { client.checkForUpdate(source, session) }
            check(calls.none { it.startsWith(manifestPath) })
            signed.set(signature)
            profile.remove("publicKey")
            cfg.set(profile.put("releaseTag", tag).put("manifestSha256", hash(body)).toString())
            val pinned = client.checkForUpdate(source, session)
            check(pinned.direct?.tag == tag && calls.contains("$api/tags/$tag"))
            failure("UPDATE_MANIFEST") { client.download(offer, session, target, { error("changed source") }) {} }
            cfg.set(profile.put("manifestSha256", "0".repeat(64)).toString())
            failure("UPDATE_MANIFEST") { client.checkForUpdate(source, session) }
            cfg.set(org.json.JSONObject().put("provider", "disabled").toString())
            failure("UPDATE_DISABLED") { client.checkForUpdate(source, session) }
            cfg.set("")
            failure("UPDATE_SOURCE") { client.checkForUpdate(source, session) }
            cfg.set(live)
            git.stop(0)
            val fallback = client.checkForUpdate(source, session)
            check(fallback.direct == null && calls.count { it == "$manifestPath?refresh=1" } == 2)
            client.download(fallback, session, target, { verify(it, fallback) }) {}
            check(calls.last() == apkPath)
        }
    } finally {
        git.stop(0)
        hub.stop(0)
        target.delete()
    }
}

private fun giteeAttachments() {
    val profile = org.json.JSONObject().put("provider", "gitee").put("repository", "demo/OneForAll")
        .put("releaseTag", "v1").put("manifestSha256", expected)
    val pinned = GitProfile.parse(profile.toString())
    val api = "https://gitee.com/api/v5/repos/demo/OneForAll/releases"
    check(pinned.api == api && pinned.label == "Gitee")
    val index = """{"tag_name":"v1","id":7,"prerelease":false,"assets":[{"name":"v1.zip"}]}"""
    val link = "https://gitee.com/demo/oneforall/releases/download/v1/clients.json"
    val row = """{"name":"clients.json","size":17,"id":123,"browser_download_url":"$link"}"""
    GitReleases({ null }, { _, _ -> }, {}).use { git ->
        fun read(metadata: String = index, entries: String = "[$row]") = git.releaseIndex(pinned) { url ->
            when (url) {
                "$api/tags/v1" -> metadata.encodeToByteArray()
                "$api/7/attach_files?per_page=100" -> entries.encodeToByteArray()
                else -> error("Unexpected URL")
            }
        }
        val (tag, assets) = read()
        check(tag == "v1" && assets.size == 1)
        check(assets["clients.json"] == GitReleases.Asset(
            "https://gitee.com/demo/OneForAll/attach_files/123/download/clients.json", 17))
        failure("UPDATE_MANIFEST") { read(index.replace("false", "true")) }
        failure("UPDATE_MANIFEST") { read(index.replace("v1", "v2")) }
        failure("UPDATE_MANIFEST") { read(entries = "[$row,$row]") }
        for (bad in listOf(row.replace("17", "0"), row.replace("123", "-1"), row.replace("gitee.com", "gitee.com.invalid"),
            row.replace("/demo/", "/other/"), row.replace("/v1/", "/v0/"), row.replace("https://", "http://"))) {
            failure("UPDATE_MANIFEST") { read(entries = "[$bad]") }
        }
    }
    failure("UPDATE_MANIFEST") { GitProfile.parse(profile.put("server", "https://other.invalid").toString()) }
    val cdn = "https://foruda.gitee.com/attach_file/1/clients.json"
    check(pinned.assetRedirect(cdn) == cdn)
    for (bad in listOf(cdn.replace("https:", "http:"), cdn.replace(".com/", ".com.invalid/"),
        cdn.replace(".com/", ".com:8443/"), cdn.replace("/attach_file/", "/other/"), "$cdn#fragment")) {
        failure("UPDATE_MANIFEST") { pinned.assetRedirect(bad) }
    }
    for (provider in listOf("github", "gitea")) {
        failure("UPDATE_MANIFEST") { pinned.copy(provider = provider).assetRedirect(cdn) }
    }
}

fun main() {
    val cases = linkedMapOf<String, () -> Unit>(
        "invalid relay URLs rejected offline" to {
            for (url in listOf("", "file:///updates.json", "ftp://host.invalid/file",
                "http://public.example.invalid", "http://203.0.113.10", "http://169.254.1.1", "http://[2001:db8::1]",
                "https://user@host.invalid/feed", "https://host.invalid:0/feed",
                "https://host.invalid:65536/feed", "https://host.invalid/feed?query",
                "https://host.invalid/feed#fragment", "https://host.invalid/" + "x".repeat(2048))) {
                check(runCatching { CleanUpdateSource(url) }.isFailure)
            }
        },
        "only the fixed relay APK path can be requested" to {
            val s = CleanUpdateSource("https://relay.invalid:9443/service")
            check(s.apkPath(apkPath) == apkPath)
            for (origin in listOf("http://10.0.2.2", "http://172.16.1.1", "http://100.64.1.2", "http://[fd00::1]")) {
                check(CleanUpdateSource(origin).origin == origin)
            }
            for (url in listOf("http://relay.invalid:9443$apkPath", s.origin + apkPath,
                "https://other.invalid:9443$apkPath", "//other.invalid$apkPath", "/updates/../eva-remote.apk",
                "/updates/%65va-remote.apk", "$apkPath?x", "$apkPath#y", "other.apk", null)) {
                failure("UPDATE_MANIFEST") { s.apkPath(url) }
            }
        },
        "missing or malformed authorization fails before dial" to {
            scenario { server, client, _ ->
                for (value in listOf("", " ", "x\ny")) failure("UPDATE_AUTH") { client.checkForUpdate(server.source, value) }
                check(server.requests.isEmpty())
            }
        },
        "relay distinguishes expired authorization from absent updates" to {
            scenario { server, client, _ ->
                for (status in listOf(401, 403, 404, 410)) {
                    server.status = status
                    failure(if (status in listOf(401, 403)) "UPDATE_AUTH" else "UPDATE_UNAVAILABLE") {
                        client.checkForUpdate(server.source, session)
                    }
                }
                check(server.requests == List(4) { manifestPath })
            }
        },
        "schema, package, types, sizes and digest" to {
            val s = CleanUpdateSource("https://relay.invalid")
            check(manifest(s).versionCode == 2L)
            failure("UPDATE_MANIFEST") { manifest(s, schema = 2) }
            failure("UPDATE_MANIFEST") { manifest(s, id = "example.invalid") }
            for (value in listOf(null, 0, "2", 2.0, Long.MAX_VALUE)) {
                failure("UPDATE_MANIFEST") { manifest(s, version = value) }
            }
            for (value in listOf(0, 1.0, CleanUpdatePolicy.MAX_APK_BYTES + 1)) {
                failure("UPDATE_MANIFEST") { manifest(s, size = value) }
            }
            failure("UPDATE_MANIFEST") { manifest(s, name = "bad\nname") }
            failure("UPDATE_MANIFEST") { manifest(s, notes = "n".repeat(4001)) }
            failure("UPDATE_MANIFEST") { manifest(s, sha = "x".repeat(64)) }
            failure("UPDATE_MANIFEST") { manifest(s, sha = "a".repeat(63)) }
        },
        "check, refresh, stream, progress and SHA-256" to {
            scenario { server, client, file ->
                val offer = client.checkForUpdate(server.source, session)
                val updates = mutableListOf<Int>()
                var verified = 0
                client.download(offer, session, file, { verify(it, offer); verified++ }) { updates.add(it) }
                check(verified == 1 && file.readBytes().contentEquals(payload))
                check(updates.first() == 0 && updates.last() == 100 && updates == updates.sorted())
                check(server.requests == listOf(manifestPath, manifestPath, apkPath))
            }
        },
        "manifest redirect refused" to {
            scenario { server, client, _ ->
                server.redirect = manifestPath
                failure("UPDATE_SOURCE") { client.checkForUpdate(server.source, session) }
                check(server.requests == listOf(manifestPath))
            }
        },
        "APK redirect refused" to {
            scenario { server, client, file ->
                server.redirect = apkPath
                val offer = client.checkForUpdate(server.source, session)
                failure("UPDATE_SOURCE") { client.download(offer, session, file, { error("verified redirect") }) {} }
                check(server.requests == listOf(manifestPath, manifestPath, apkPath))
            }
        },
        "unexpected content encoding" to {
            scenario { server, client, _ ->
                server.encoding = "gzip"
                failure("UPDATE_SOURCE") { client.checkForUpdate(server.source, session) }
            }
        },
        "oversized fixed and chunked manifests" to {
            scenario { server, client, _ ->
                server.text = "x".repeat(32 * 1024 + 1)
                for (chunked in listOf(false, true)) {
                    server.chunked = chunked
                    failure("UPDATE_MANIFEST") { client.checkForUpdate(server.source, session) }
                }
            }
        },
        "cross-origin APK rejected before dial" to {
            scenario { server, client, _ ->
                server.text = "other-origin"
                failure("UPDATE_MANIFEST") { client.checkForUpdate(server.source, session) }
                check(server.requests == listOf(manifestPath))
            }
        },
        "digest changes during refresh" to {
            scenario { server, client, file ->
                val offer = client.checkForUpdate(server.source, session)
                server.text = "change"
                failure("UPDATE_MANIFEST") { client.download(offer, session, file, { error("verified changed artifact") }) {} }
                check(server.requests == listOf(manifestPath, manifestPath))
            }
        },
        "mismatched declared size" to {
            scenario { server, client, file ->
                val offer = client.checkForUpdate(server.source, session)
                server.content = payload.copyOf(32)
                failure("UPDATE_CHECKSUM") { client.download(offer, session, file, { error("verified short body") }) {} }
            }
        },
        "same-size corruption fails SHA-256" to {
            scenario { server, client, file ->
                val offer = client.checkForUpdate(server.source, session)
                server.content = payload.copyOf().also { it[1] = 0 }
                failure("UPDATE_CHECKSUM") { client.download(offer, session, file, { verify(it, offer) }) {} }
            }
        },
        "disconnect mid-download prevents verification" to {
            scenario { server, client, file ->
                val offer = client.checkForUpdate(server.source, session)
                server.interruptAfter = 1024
                val exception = runCatching { client.download(offer, session, file, { error("verified partial data") }) {} }.exceptionOrNull()
                check(exception is IOException && file.length() < payload.size)
            }
        },
        "unavailable source never publishes an offer" to {
            scenario { server, client, _ ->
                server.status = 503
                check(runCatching { client.checkForUpdate(server.source, session) }.exceptionOrNull() is IOException)
            }
        },
        "cancel during download blocks verification" to {
            scenario { server, client, file ->
                val offer = client.checkForUpdate(server.source, session)
                failure("UPDATE_CANCELLED") {
                    client.download(offer, session, file, { error("verified cancelled download") }) { if (it > 0) client.close() }
                }
            }
        },
        "late response stream closed after cancellation" to ::lateStream,
        "anonymous direct release, signature, pin, source transitions, legacy and bounded Hub fallback" to ::directRelease,
        "Gitee release, exact attachment metadata, and provider-specific CDN" to ::giteeAttachments,
    )
    for ((name, action) in cases) {
        try { action(); println("PASS $name") }
        catch (e: Throwable) { throw AssertionError("FAIL $name", e) }
    }
    println("PASS ${cases.size} OTA policy and network scenarios")
}

