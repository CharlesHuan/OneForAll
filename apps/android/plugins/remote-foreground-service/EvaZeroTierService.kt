package app.eva.remote.clean

import android.app.ActivityManager
import android.app.Application
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.*
import java.io.IOException

// Only validation and worldId are invoked outside :eva_zt. The node and its
// private identity belong to the isolated process for one configuration generation.
internal object EvaZt {
  init { System.loadLibrary("eva_zt") }
  external fun validate(data: ByteArray, moon: Boolean): Boolean
  external fun worldId(data: ByteArray, moon: Boolean): Long
  external fun start(directory: String, planet: ByteArray?, moons: Array<ByteArray>?, networkId: Long): Boolean
  external fun status(): String
  external fun connect(host: String, port: Int, timeoutMs: Int): Int
}

class EvaZeroTierService : Service() {
  companion object {
    private const val DESCRIPTOR = "app.eva.remote.clean.zerotier.v1"
    private const val START = IBinder.FIRST_CALL_TRANSACTION
    private const val STATUS = START + 1
    private const val CONNECT = START + 2

    fun inNodeProcess(context: Context): Boolean {
      val name = if (Build.VERSION.SDK_INT >= 28) Application.getProcessName()
        else context.getSystemService(ActivityManager::class.java)?.runningAppProcesses
          ?.firstOrNull { it.pid == Process.myPid() }?.processName
      return name == context.packageName + ":eva_zt"
    }

    private inline fun <T> request(node: IBinder, code: Int, write: (Parcel) -> Unit, read: (Parcel) -> T): T {
      val data = Parcel.obtain()
      val reply = Parcel.obtain()
      try {
        data.writeInterfaceToken(DESCRIPTOR)
        write(data)
        if (!node.transact(code, data, reply, 0)) throw IOException("ZeroTier unavailable")
        reply.readException()
        return read(reply)
      } catch (_: RemoteException) {
        throw IOException("ZeroTier disconnected")
      } finally {
        reply.recycle()
        data.recycle()
      }
    }

    internal fun start(node: IBinder, profile: EvaZtProfile, targets: List<EvaTarget>) = request(node, START, {
      it.writeByteArray(profile.encode())
      it.writeInt(targets.size)
      for (target in targets) {
        it.writeString(target.host)
        it.writeInt(target.port)
      }
    }) { it.readInt() == 1 }

    internal fun status(node: IBinder) = request(node, STATUS, {}) { it.readString() ?: "error" }

    internal fun connect(node: IBinder, index: Int, ms: Int) = request(node, CONNECT, {
      it.writeInt(index)
      it.writeInt(ms)
    }) {
      if (it.readInt() != 1) throw IOException("ZeroTier connection unavailable")
      ParcelFileDescriptor.CREATOR.createFromParcel(it)
    }
  }

  private var started = false
  @Volatile private var targets: List<EvaTarget>? = null

  override fun onCreate() {
    super.onCreate()
    check(inNodeProcess(this))
  }

  @Synchronized private fun startOnce(data: Parcel): Boolean {
    if (started) return false
    started = true
    return runCatching {
      val profile = EvaZtProfile.decode(checkNotNull(data.createByteArray()))
      require(profile.enabled)
      val count = data.readInt()
      require(count in 0..MAX_REMOTE_ROUTES)
      val allowed = List(count) { EvaTarget(checkNotNull(data.readString()), data.readInt()) }
      val directory = EvaZtStore(noBackupFilesDir).nodeDirectory
      check(directory.isDirectory || directory.mkdir())
      val moons = profile.moons.map { it.bytes }.takeIf { it.isNotEmpty() }?.toTypedArray()
      check(EvaZt.start(directory.absolutePath, profile.planet, moons, profile.networkId.toULong(16).toLong()))
      targets = allowed
      true
    }.getOrDefault(false)
  }

  // The CONNECT transaction only accepts slots from the immutable allowlist
  // established at node creation. No proxy, arbitrary destination or identity
  // is exposed to other apps or the JavaScript bridge.
  private val endpoint = object : Binder() {
    override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
      if (reply == null || code !in START..CONNECT) return super.onTransact(code, data, reply, flags)
      if (getCallingUid() != Process.myUid()) throw SecurityException()
      data.enforceInterface(DESCRIPTOR)
      reply.writeNoException()
      when (code) {
        START -> reply.writeInt(if (startOnce(data)) 1 else 0)
        STATUS -> reply.writeString(if (targets != null) EvaZt.status() else "error")
        CONNECT -> {
          val target = targets?.getOrNull(data.readInt())
          val ms = data.readInt()
          val fd = if (target != null && ms in 1..15000) EvaZt.connect(target.host, target.port, ms) else -1
          reply.writeInt(if (fd < 0) 0 else 1)
          if (fd >= 0) ParcelFileDescriptor.adoptFd(fd).use { it.writeToParcel(reply, 0) }
        }
      }
      return true
    }
  }

  override fun onBind(intent: Intent): IBinder = endpoint

  override fun onDestroy() {
    super.onDestroy()
    if (inNodeProcess(this)) Process.killProcess(Process.myPid())
  }
}
