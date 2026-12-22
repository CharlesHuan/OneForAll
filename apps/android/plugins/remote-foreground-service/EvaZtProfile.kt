package app.eva.remote.clean

import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.FileVisitResult
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest

internal const val WORLD_LIMIT = 4096 // ZTS_STORE_DATA_LEN
internal const val MAX_MOONS = 4

internal enum class RootKind { planet, moon }

// Document providers are allowed to omit or misreport the length. Never read
// unbounded user data or keep a persistent grant to the selected document.
internal fun readWorld(input: InputStream): ByteArray {
  val bytes = ByteArray(WORLD_LIMIT + 1)
  var n = 0
  while (n < bytes.size) {
    val count = input.read(bytes, n, bytes.size - n)
    if (count < 0) break
    require(count > 0)
    n += count
  }
  require(n in 1..WORLD_LIMIT)
  return bytes.copyOf(n)
}

internal fun fallbackWorldId(bytes: ByteArray): Long {
  if (bytes.size >= 9) {
    var id = 0L
    for (i in 1..8) id = (id shl 8) or (bytes[i].toLong() and 0xffL)
    if (id != 0L) return id
  }
  val hash = bytes.contentHashCode().toLong() and 0xffffffffffL
  return if (hash == 0L) 1L else hash
}

internal class MoonBlob(val id: Long, val bytes: ByteArray) {
  init {
    require(id != 0L && bytes.size in 1..WORLD_LIMIT)
  }
  val hexId: String get() = "%010x".format(id)

  override fun equals(other: Any?): Boolean =
    other is MoonBlob && id == other.id && bytes.contentEquals(other.bytes)

  override fun hashCode(): Int = 31 * id.hashCode() + bytes.contentHashCode()
}

internal data class EvaZtProfile(
  val networkId: String = "",
  val enabled: Boolean = false,
  val planet: ByteArray? = null,
  val moons: List<MoonBlob> = emptyList(),
) {
  val moon: ByteArray? get() = moons.firstOrNull()?.bytes

  init {
    require((networkId.isEmpty() && !enabled) ||
      (Regex("[0-9a-f]{16}").matches(networkId) && networkId.toULong(16) != 0uL))
    require(planet == null || planet.size in 1..WORLD_LIMIT)
    require(moons.size <= MAX_MOONS && moons.map { it.id }.distinct().size == moons.size)
  }

  fun network(value: String): EvaZtProfile {
    val id = value.trim().lowercase()
    return copy(networkId = id, enabled = enabled && id.isNotEmpty())
  }

  fun replace(
    kind: RootKind,
    data: ByteArray,
    validate: (ByteArray, Boolean) -> Boolean,
    idOf: (ByteArray) -> Long = ::fallbackWorldId,
  ): EvaZtProfile {
    require(data.size in 1..WORLD_LIMIT && validate(data, kind == RootKind.moon))
    return when (kind) {
      RootKind.planet -> copy(planet = data.copyOf())
      RootKind.moon -> {
        val id = idOf(data)
        require(id != 0L)
        val entry = MoonBlob(id, data.copyOf())
        val index = moons.indexOfFirst { it.id == id }
        val next = if (index >= 0) {
          moons.toMutableList().also { it[index] = entry }
        } else {
          require(moons.size < MAX_MOONS)
          moons + entry
        }
        copy(moons = next)
      }
    }
  }

  fun remove(kind: String): EvaZtProfile = when {
    kind == "planet" -> copy(planet = null)
    kind == "moon" -> copy(moons = emptyList())
    kind == "all" -> copy(planet = null, moons = emptyList())
    kind.startsWith("moon:") -> {
      val hex = kind.removePrefix("moon:").trim().lowercase()
      require(Regex("[0-9a-f]{1,16}").matches(hex))
      val target = hex.toULong(16).toLong()
      copy(moons = moons.filterNot { it.id == target })
    }
    else -> throw IllegalArgumentException()
  }

  fun encode(): ByteArray {
    val buffer = ByteArrayOutputStream()
    DataOutputStream(buffer).use { stream ->
      stream.writeInt(2)
      stream.writeUTF(networkId)
      stream.writeBoolean(enabled)
      stream.writeInt(planet?.size ?: 0)
      if (planet != null) stream.write(planet)
      stream.writeInt(moons.size)
      for (entry in moons) {
        stream.writeLong(entry.id)
        stream.writeInt(entry.bytes.size)
        stream.write(entry.bytes)
      }
    }
    return buffer.toByteArray()
  }

  override fun equals(other: Any?): Boolean = other is EvaZtProfile &&
    networkId == other.networkId &&
    enabled == other.enabled &&
    ((planet == null && other.planet == null) || (planet != null && other.planet != null && planet.contentEquals(other.planet))) &&
    moons == other.moons

  override fun hashCode(): Int {
    var result = networkId.hashCode()
    result = 31 * result + enabled.hashCode()
    result = 31 * result + (planet?.contentHashCode() ?: 0)
    result = 31 * result + moons.hashCode()
    return result
  }

  companion object {
    internal const val MAX_ENCODED_BYTES = 256 + (1 + MAX_MOONS) * (WORLD_LIMIT + 16)

    fun decode(bytes: ByteArray): EvaZtProfile {
      require(bytes.size <= MAX_ENCODED_BYTES)
      DataInputStream(bytes.inputStream()).use { stream ->
        val version = stream.readInt()
        require(version == 1 || version == 2)
        val network = stream.readUTF()
        val enabled = stream.readBoolean()
        fun readBlob(): ByteArray? {
          val n = stream.readInt()
          require(n in 0..WORLD_LIMIT)
          return if (n == 0) null else ByteArray(n).also { stream.readFully(it) }
        }
        val planet = readBlob()
        val moons = if (version == 1) {
          val single = readBlob()
          if (single == null) emptyList() else listOf(MoonBlob(fallbackWorldId(single), single))
        } else {
          val count = stream.readInt()
          require(count in 0..MAX_MOONS)
          List(count) {
            val id = stream.readLong()
            val n = stream.readInt()
            require(n in 1..WORLD_LIMIT)
            val data = ByteArray(n).also { stream.readFully(it) }
            MoonBlob(id, data)
          }
        }
        val profile = EvaZtProfile(network, enabled, planet, moons)
        require(stream.read() == -1)
        return profile
      }
    }
  }
}

// One atomic snapshot prevents interrupted imports from mixing generations.
// This public root data is separate from the SDK's private node identity.
internal class EvaZtStore(private val directory: File) {
  private val file = File(directory, "eva-zt.profile")
  val nodeDirectory = File(directory, "eva-zt-node")

  // Only after the service has terminated. Walk without following symbolic
  // links and leave all unrelated application files untouched.
  fun erase() {
    val node = nodeDirectory.toPath()
    if (Files.exists(node, LinkOption.NOFOLLOW_LINKS)) {
      Files.walkFileTree(node, object : SimpleFileVisitor<Path>() {
        override fun visitFile(path: Path, attrs: BasicFileAttributes): FileVisitResult {
          Files.delete(path)
          return FileVisitResult.CONTINUE
        }
        override fun postVisitDirectory(path: Path, error: java.io.IOException?): FileVisitResult {
          if (error != null) throw error
          Files.delete(path)
          return FileVisitResult.CONTINUE
        }
      })
    }
    Files.deleteIfExists(File(directory, "eva-zt.pending").toPath())
    Files.deleteIfExists(file.toPath())
  }

  fun load(): EvaZtProfile {
    if (!file.exists()) return EvaZtProfile()
    require(file.length() in 33L..(32L + EvaZtProfile.MAX_ENCODED_BYTES))
    DataInputStream(file.inputStream()).use { stream ->
      val expected = ByteArray(32).also { stream.readFully(it) }
      val body = stream.readBytes()
      require(MessageDigest.isEqual(expected, MessageDigest.getInstance("SHA-256").digest(body)))
      return EvaZtProfile.decode(body)
    }
  }

  fun save(profile: EvaZtProfile) {
    val body = profile.encode()
    val temp = File(directory, "eva-zt.pending")
    try {
      FileOutputStream(temp).use {
        it.write(MessageDigest.getInstance("SHA-256").digest(body))
        it.write(body)
        it.fd.sync()
      }
      Files.move(temp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally { temp.delete() }
  }

  // The caller serializes changes. A failed native start or file write must
  // leave the previous roots on disk and restore the previously running node.
  fun commit(old: EvaZtProfile, next: EvaZtProfile, apply: (EvaZtProfile) -> Unit) {
    try {
      apply(next)
      save(next)
    } catch (e: Exception) {
      runCatching { apply(old) }
      throw e
    }
  }
}
