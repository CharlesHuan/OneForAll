package app.eva.remote.clean

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import com.facebook.react.bridge.*
import java.util.concurrent.atomic.AtomicReference

class EvaZeroTierModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private companion object { const val PICK_WORLD = 0x4517 }
  private data class Selection(val kind: RootKind, val promise: Promise)
  private val pending = AtomicReference<Selection?>(null)
  private val listener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != PICK_WORLD) return
      val selection = pending.getAndSet(null) ?: return
      submit(selection.promise) {
        if (resultCode == Activity.RESULT_OK) {
          val uri = requireNotNull(data?.data)
          require(uri.scheme == ContentResolver.SCHEME_CONTENT)
          val bytes = requireNotNull(context.contentResolver.openInputStream(uri)).use(::readWorld)
          EvaZeroTier.change { profile ->
            profile.replace(selection.kind, bytes, EvaZt::validate) { EvaZt.worldId(it, true) }
          }
        }
        EvaZeroTier.status()
      }
    }
  }

  init { context.addActivityEventListener(listener) }
  override fun getName() = "EvaZeroTier"

  private fun submit(promise: Promise, action: () -> Any?) {
    EvaZeroTier.execute {
      runCatching { action() }.fold(
        onSuccess = { promise.resolve(it) },
        onFailure = { promise.reject("EVA_ZT", "ZeroTier configuration or connection failed") },
      )
    }
  }

  @ReactMethod fun getStatus(promise: Promise) = submit(promise) { EvaZeroTier.status() }

  @ReactMethod fun resetProfile(promise: Promise) {
    pending.getAndSet(null)?.promise?.reject("EVA_ZT", "Document selection cancelled")
    submit(promise) {
      EvaZeroTier.resetProfile()
      EvaZeroTier.status()
    }
  }

  @ReactMethod fun setTargets(remote: String, lan: String, backup: String, promise: Promise) =
    submit(promise) {
      EvaZeroTier.setTargets(EvaOrigins.parse(remote, lan, backup))
      null
    }

  @ReactMethod fun setRouteTargets(remote: String, entries: ReadableArray, promise: Promise) =
    submit(promise) {
      require(entries.size() in 1..MAX_REMOTE_ROUTES)
      val paths = List(entries.size()) { index ->
        val row = requireNotNull(entries.getMap(index))
        requireNotNull(row.getString("url")) to row.getBoolean("overlay")
      }
      EvaZeroTier.setTargets(EvaOrigins.fromPaths(remote, paths))
      null
    }

  @ReactMethod fun setEnabled(value: Boolean, promise: Promise) = submit(promise) {
    EvaZeroTier.change { it.copy(enabled = value) }
    EvaZeroTier.status()
  }

  @ReactMethod fun setNetworkId(value: String, promise: Promise) = submit(promise) {
    EvaZeroTier.change { it.network(value) }
    EvaZeroTier.status()
  }

  @ReactMethod fun removeRoot(kind: String, promise: Promise) = submit(promise) {
    EvaZeroTier.change { it.remove(kind) }
    EvaZeroTier.status()
  }

  @ReactMethod fun importRoot(kind: String, promise: Promise) {
    val selection = try { Selection(RootKind.valueOf(kind), promise) }
      catch (_: IllegalArgumentException) { promise.reject("EVA_ZT", "Unknown world type"); return }
    if (!pending.compareAndSet(null, selection)) {
      promise.reject("EVA_ZT", "A document selection is already active")
      return
    }
    UiThreadUtil.runOnUiThread {
      try {
        val activity = checkNotNull(context.currentActivity)
        if (pending.get() !== selection) return@runOnUiThread
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
          addCategory(Intent.CATEGORY_OPENABLE)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          type = "*/*"
        }
        activity.startActivityForResult(intent, PICK_WORLD)
      } catch (_: Exception) {
        if (pending.compareAndSet(selection, null)) promise.reject("EVA_ZT", "Document picker unavailable")
      }
    }
  }

  override fun invalidate() {
    context.removeActivityEventListener(listener)
    pending.getAndSet(null)?.promise?.reject("EVA_ZT", "Document selection cancelled")
    super.invalidate()
  }
}
