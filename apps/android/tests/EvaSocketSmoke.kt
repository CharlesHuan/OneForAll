package app.eva.remote.clean

import android.os.ParcelFileDescriptor
import okhttp3.*
import java.io.*
import java.net.SocketTimeoutException
import java.net.URI
import java.security.KeyStore
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import javax.net.ssl.*
import kotlin.concurrent.thread
import kotlin.system.exitProcess

private val remoteUrl = "http://203.0.113.10:3210"
private val backupUrl = "http://198.51.100.20:5432"
private val origins = EvaOrigins.parse(remoteUrl, "", backupUrl)
private val remoteRoute = EvaRoute(origins.remote!!, origins.remote.target())
private val backupRoute = EvaRoute(origins.backup!!, origins.backup.target())

internal object EvaZeroTier {
  @Volatile var accept: (EvaTarget, ParcelFileDescriptor) -> Unit = { _, _ -> error("No peer") }
  fun open(target: EvaTarget, timeout: Int, cancelled: () -> Boolean): ParcelFileDescriptor {
    check(target in origins.targets && timeout >= 0 && !cancelled())
    val (local, peer) = ParcelFileDescriptor.createSocketPair()
    accept(target, peer)
    return local
  }
}

private fun peer(
  name: String,
  expected: EvaRoute,
  handler: (InputStream, OutputStream) -> Unit,
  action: () -> Unit,
) {
  val done = CompletableFuture<Unit>()
  EvaZeroTier.accept = { target, descriptor ->
    check(target == expected.overlay)
    thread(isDaemon = true) {
      try {
        descriptor.use { handler(FileInputStream(it.fileDescriptor), FileOutputStream(it.fileDescriptor)) }
        done.complete(Unit)
      } catch (error: Throwable) { done.completeExceptionally(error) }
    }
  }
  try {
    action()
    done.get(6, TimeUnit.SECONDS)
    println("PASS $name")
  } finally { EvaZeroTier.accept = { _, _ -> error("Unexpected peer") } }
}

private fun headers(input: InputStream): String {
  val text = StringBuilder()
  while (!text.endsWith("\r\n\r\n")) {
    val value = input.read()
    check(value >= 0 && text.length < 8192)
    text.append(value.toChar())
  }
  return text.toString()
}

private fun http(input: InputStream, output: OutputStream, url: String, body: String = "ok") {
  check(headers(input).contains("Host: " + URI(url).authority + "\r\n", true))
  val bytes = body.toByteArray()
  output.write(("HTTP/1.1 200 OK\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n").toByteArray())
  output.write(bytes)
  output.flush()
}

private val factory = EvaSocketFactory(overlayOnly = true)
private fun client() = EvaRoutes.restrict(OkHttpClient.Builder())
  .socketFactory(factory).readTimeout(2, TimeUnit.SECONDS).connectTimeout(2, TimeUnit.SECONDS).build()

private fun testFullTls(p12Path: String, password: String) {
  val ks = KeyStore.getInstance("PKCS12").apply {
    FileInputStream(p12Path).use { load(it, password.toCharArray()) }
  }
  val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, password.toCharArray()) }
  val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(ks) }
  val tm = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
  val ctx = SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, arrayOf(tm), null) }

  val tlsOrigin = remoteRoute.origin.copy(scheme = "https")
  val tlsRoute = EvaRoute(tlsOrigin, tlsOrigin.target())
  EvaRoutes.publish(origins.copy(remote = tlsOrigin), true)
  val payload = "eva-tls-ok-".repeat(4096)
  val done = CompletableFuture<Unit>()
  EvaZeroTier.accept = { target, descriptor ->
    check(target == tlsRoute.overlay)
    thread(isDaemon = true) {
      try {
        val serverSock = ctx.socketFactory.createSocket(
          object : java.net.Socket() {
            override fun isConnected() = true
            override fun getInputStream() = FileInputStream(descriptor.fileDescriptor)
            override fun getOutputStream() = FileOutputStream(descriptor.fileDescriptor)
            override fun close() = descriptor.close()
          },
          "203.0.113.10", 3210, true
        ) as SSLSocket
        serverSock.useClientMode = false
        serverSock.use { s ->
          s.startHandshake()
          http(s.inputStream, s.outputStream, remoteUrl.replace("http:", "https:"), payload)
        }
        done.complete(Unit)
      } catch (e: Throwable) { done.completeExceptionally(e) }
    }
  }
  try {
    val tlsClient = EvaRoutes.restrict(OkHttpClient.Builder())
      .socketFactory(factory)
      .sslSocketFactory(ctx.socketFactory, tm)
      .readTimeout(4, TimeUnit.SECONDS)
      .connectTimeout(4, TimeUnit.SECONDS)
      .build()
    val req = Request.Builder().url(remoteUrl.replace("http:", "https:") + "/health").build()
    tlsClient.newCall(req).execute().use { resp ->
      check(resp.code == 200)
      check(resp.body?.string() == payload)
    }
    done.get(6, TimeUnit.SECONDS)
    println("PASS full Conscrypt TLS handshake and encrypted body over EvaSocket")
  } finally {
    EvaZeroTier.accept = { _, _ -> error("Unexpected peer") }
    EvaRoutes.publish(origins, true)
  }
}

fun main(args: Array<String>) {
  try {
    EvaRoutes.publish(origins, true)
    peer("Remote original host", remoteRoute, { i, o -> http(i, o, remoteUrl) }) {
      client().newCall(Request.Builder().url("$remoteUrl/health").build()).execute().use {
        check(it.code == 200 && it.body?.string() == "ok")
      }
    }
    peer("Backup Remote IPv4 via ZeroTier", backupRoute, { i, o -> http(i, o, backupUrl) }) {
      client().newCall(Request.Builder().url("$backupUrl/health").build()).execute().use {
        check(it.code == 200 && it.body?.string() == "ok")
      }
    }
    peer("Remote update host and body", remoteRoute, { i, o -> http(i, o, remoteUrl) }) {
      val req = openEvaUpdateConnection(URI("$remoteUrl/updates/android.json").toURL(), factory)
      try {
        req.connectTimeout = 2000
        req.readTimeout = 2000
        check(req.responseCode == 200 && req.contentLengthLong == 2L)
        check(req.inputStream.bufferedReader().readText() == "ok")
      } finally { req.disconnect() }
    }
    if (args.size == 2) {
      testFullTls(args[0], args[1])
    } else {
      val tlsOrigin = remoteRoute.origin.copy(scheme = "https")
      EvaRoutes.publish(origins.copy(remote = tlsOrigin), true)
      peer("TLS ClientHello via the selected socket", remoteRoute, { input, _ ->
        check(input.read() == 22 && input.read() == 3)
      }) {
        val request = Request.Builder().url(remoteUrl.replace("http:", "https:")).build()
        check(runCatching { client().newCall(request).execute() }.isFailure)
      }
      EvaRoutes.publish(origins, true)
    }
    peer("pre-connect setSoTimeout applied after connect", remoteRoute, { input, _ -> input.read() }) {
      EvaSocket(remoteRoute, true).use {
        it.soTimeout = 150
        it.connect(java.net.InetSocketAddress(remoteRoute.origin.host, remoteRoute.origin.port))
        check(it.soTimeout == 150)
        check(runCatching { it.inputStream.read() }.exceptionOrNull() is SocketTimeoutException)
      }
    }
    peer("shutdownOutput half-close preserves response", remoteRoute, { input, output ->
      val req = input.readBytes()
      check(req.decodeToString() == "ping")
      output.write("pong".toByteArray())
      output.flush()
    }) {
      EvaSocket(remoteRoute, true).use {
        it.connect(java.net.InetSocketAddress(remoteRoute.origin.host, remoteRoute.origin.port))
        it.tcpNoDelay = true
        it.outputStream.write("ping".toByteArray())
        it.shutdownOutput()
        check(it.isOutputShutdown && !it.isInputShutdown)
        check(it.inputStream.readBytes().decodeToString() == "pong")
      }
    }
    peer("disable interrupts blocked read", remoteRoute, { input, _ -> input.read() }) {
      EvaSocket(remoteRoute, true).use {
        it.connect(java.net.InetSocketAddress(remoteRoute.origin.host, remoteRoute.origin.port))
        val t = thread(isDaemon = true) { runCatching { it.inputStream.read() } }
        Thread.sleep(120)
        check(t.isAlive)
        EvaRoutes.publish(origins, false)
        EvaSocket.revoke()
        t.join(1000)
        check(it.isClosed && !t.isAlive)
      }
      EvaRoutes.publish(origins, true)
    }
    peer("WebSocket handshake, text and disconnect", remoteRoute, { input, output ->
      val key = headers(input).lines().first { it.startsWith("Sec-WebSocket-Key:", true) }.substringAfter(':').trim()
      val value = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1")
        .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray()))
      output.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
        "Connection: Upgrade\r\nSec-WebSocket-Accept: $value\r\n\r\n").toByteArray())
      output.write(byteArrayOf(0x81.toByte(), 2, 111, 107))
      input.read()
    }) {
      val message = CompletableFuture<String>()
      val ws = client().newWebSocket(Request.Builder().url(remoteUrl).build(), object : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, text: String) { message.complete(text) }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { message.completeExceptionally(t) }
      })
      try { check(message.get(3, TimeUnit.SECONDS) == "ok") } finally { ws.cancel() }
    }
    exitProcess(0)
  } catch (e: Throwable) {
    e.printStackTrace(System.out)
    exitProcess(1)
  }
}
