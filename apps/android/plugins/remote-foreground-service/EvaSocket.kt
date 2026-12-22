package app.eva.remote.clean

import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructTimeval
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.*
import javax.net.SocketFactory

internal class EvaSocketFactory(private val overlayOnly: Boolean) : SocketFactory() {
  override fun createSocket() = EvaSocket(EvaRoutes.connecting(), overlayOnly)
  override fun createSocket(host: String, port: Int) = createSocket().apply { connect(InetSocketAddress(host, port)) }
  override fun createSocket(host: InetAddress, port: Int) = createSocket().apply { connect(InetSocketAddress(host, port)) }
  override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket =
    throw SocketException("Explicit local bind unsupported")
  override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket =
    throw SocketException("Explicit local bind unsupported")
}

// OkHttp connects the socket before reading streams. The original remote URL,
// HTTP Host and WebSocket origin are never rewritten to a local proxy.
internal class EvaSocket(private val route: EvaRoute, private val overlayOnly: Boolean) : Socket(Proxy.NO_PROXY) {
  @Volatile private var channel: ParcelFileDescriptor? = null
  @Volatile private var inputClosed = false
  @Volatile private var outputClosed = false
  private var destination: InetSocketAddress? = null
  private var readTimeout = 0
  val overlay get() = destination != null

  override fun connect(endpoint: SocketAddress) = connect(endpoint, 0)
  companion object {
    private val live = java.util.concurrent.ConcurrentHashMap.newKeySet<EvaSocket>()
    fun revoke() {
      for (socket in live) if (!EvaRoutes.active(socket.route)) runCatching { socket.close() }
    }
  }

  override fun connect(endpoint: SocketAddress, timeout: Int) {
    val remote = endpoint as? InetSocketAddress ?: throw SocketException("Invalid socket address")
    val target = route.overlay
    live.add(this)
    try {
      if (!EvaRoutes.active(route) || remote.port != route.origin.port)
        throw SocketException("Route changed")
      if (target == null) {
        if (overlayOnly) throw SocketException("ZeroTier route disabled")
        super.connect(endpoint, timeout)
        return
      }
      if (remote.address?.hostAddress != target.host || isClosed || isConnected)
        throw SocketException("Invalid ZeroTier destination")
      val connected = EvaZeroTier.open(target, timeout) { isClosed }
      synchronized(this) {
        if (isClosed || isConnected || !EvaRoutes.active(route)) {
          connected.close()
          throw SocketException("Socket closed")
        }
        if (readTimeout > 0) {
          applyReceiveTimeout(connected.fileDescriptor, readTimeout)
        }
        destination = remote
        channel = connected
      }
    } catch (e: Exception) {
      close()
      throw e
    }
  }

  private fun applyReceiveTimeout(fd: java.io.FileDescriptor, ms: Int) {
    try {
      Os.setsockoptTimeval(fd, OsConstants.SOL_SOCKET, OsConstants.SO_RCVTIMEO, StructTimeval.fromMillis(ms.coerceAtLeast(0).toLong()))
    } catch (e: ErrnoException) {
      throw IOException(e)
    }
  }

  override fun isConnected() = overlay || super.isConnected()
  override fun isBound() = overlay || super.isBound()
  override fun getRemoteSocketAddress(): SocketAddress? = destination ?: super.getRemoteSocketAddress()
  override fun getInetAddress(): InetAddress? = destination?.address ?: super.getInetAddress()
  override fun getPort() = destination?.port ?: super.getPort()
  override fun getLocalAddress(): InetAddress = if (overlay) InetAddress.getLoopbackAddress() else super.getLocalAddress()
  override fun getLocalPort(): Int = if (overlay) 0 else super.getLocalPort()
  override fun getLocalSocketAddress(): SocketAddress? =
    if (overlay) InetSocketAddress(InetAddress.getLoopbackAddress(), 0) else super.getLocalSocketAddress()
  override fun getSoTimeout() = if (overlay) readTimeout else super.getSoTimeout()
  override fun setSoTimeout(ms: Int) {
    require(ms >= 0) { "timeout can't be negative" }
    readTimeout = ms
    if (!overlay) {
      super.setSoTimeout(ms)
      return
    }
    io { applyReceiveTimeout(it, ms) }
  }

  override fun setTcpNoDelay(on: Boolean) { if (!overlay) super.setTcpNoDelay(on) }
  override fun getTcpNoDelay(): Boolean = if (overlay) true else super.getTcpNoDelay()
  override fun setKeepAlive(on: Boolean) { if (!overlay) super.setKeepAlive(on) }
  override fun getKeepAlive(): Boolean = if (overlay) false else super.getKeepAlive()
  override fun setSendBufferSize(size: Int) { if (!overlay) super.setSendBufferSize(size) }
  override fun setReceiveBufferSize(size: Int) { if (!overlay) super.setReceiveBufferSize(size) }

  override fun shutdownInput() {
    if (!overlay) { super.shutdownInput(); return }
    inputClosed = true
    channel?.let { runCatching { Os.shutdown(it.fileDescriptor, OsConstants.SHUT_RD) } }
  }

  override fun shutdownOutput() {
    if (!overlay) { super.shutdownOutput(); return }
    outputClosed = true
    channel?.let { runCatching { Os.shutdown(it.fileDescriptor, OsConstants.SHUT_WR) } }
  }

  override fun isInputShutdown(): Boolean = if (overlay) inputClosed || isClosed else super.isInputShutdown()
  override fun isOutputShutdown(): Boolean = if (overlay) outputClosed || isClosed else super.isOutputShutdown()

  private inline fun <T> io(action: (java.io.FileDescriptor) -> T): T {
    val descriptor = channel ?: throw SocketException("Socket closed")
    try { return action(descriptor.fileDescriptor) }
    catch (e: ErrnoException) {
      if (e.errno == OsConstants.EAGAIN) throw SocketTimeoutException()
      throw IOException(e)
    }
  }

  override fun getInputStream(): InputStream {
    if (!overlay) return super.getInputStream()
    return object : InputStream() {
      override fun read(): Int {
        val b = ByteArray(1)
        return if (read(b, 0, 1) < 0) -1 else b[0].toInt() and 255
      }
      override fun read(b: ByteArray, offset: Int, len: Int): Int {
        if (len == 0) return 0
        return io { Os.read(it, b, offset, len).let { n -> if (n == 0) -1 else n } }
      }
      override fun close() = this@EvaSocket.close()
    }
  }

  override fun getOutputStream(): OutputStream {
    if (!overlay) return super.getOutputStream()
    return object : OutputStream() {
      override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
      override fun write(b: ByteArray, offset: Int, len: Int) {
        var pos = 0
        while (pos < len) {
          val n = io { Os.write(it, b, offset + pos, len - pos) }
          if (n <= 0) throw SocketException("Write failed")
          pos += n
        }
      }
      override fun close() = this@EvaSocket.close()
    }
  }

  @Synchronized override fun close() {
    live.remove(this)
    inputClosed = true
    outputClosed = true
    val descriptor = channel
    channel = null
    try {
      if (descriptor != null) descriptor.use {
        // Wake concurrent read/write calls, including WebSocket reads with no timeout.
        runCatching { Os.shutdown(it.fileDescriptor, OsConstants.SHUT_RDWR) }
      }
    } finally { super.close() }
  }
}
