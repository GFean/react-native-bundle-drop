package com.bundledrop

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.File
import org.json.JSONObject

/**
 * Resolves the on-disk OTA JS bundle path (no React / bridge types).
 *
 * Cold-start resolution records a launch attempt, while bridge lookups are passive and never
 * change the attempt selected for the current React runtime.
 */
object BundleDropNativePaths {
  private const val KEY_BINARY_VERSION = "binary_version"
  private const val BUILD_IDENTITY_ASSET = "bundle-drop/build-identity.json"

  internal fun binaryVersionKey(
    versionName: String,
    versionCode: Long,
    runtimeVersion: String?,
  ): String {
    val binaryVersion = "$versionName-$versionCode"
    return if (runtimeVersion?.trim().isNullOrEmpty()) {
      binaryVersion
    } else {
      "runtime:$runtimeVersion|binary:$binaryVersion"
    }
  }

  private fun getBinaryVersionKey(context: Context, runtimeVersion: String?): String {
    val pInfo = context.packageManager.getPackageInfo(context.packageName, 0)
    val versionName = pInfo.versionName ?: "unknown"
    @Suppress("DEPRECATION")
    val versionCode = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
      pInfo.longVersionCode
    } else {
      pInfo.versionCode.toLong()
    }
    return binaryVersionKey(versionName, versionCode, runtimeVersion)
  }

  internal fun currentBinaryIdentity(context: Context): String =
    getBinaryVersionKey(context, readEmbeddedRuntimeVersion(context))

  internal fun readEmbeddedRuntimeVersion(context: Context): String? {
    return try {
      context.assets.open(BUILD_IDENTITY_ASSET).bufferedReader().use { reader ->
        val identity = JSONObject(reader.readText())
        if (identity.optInt("schemaVersion") != 1 || identity.optString("platform") != "android") {
          return null
        }
        identity
          .optString("runtimeVersion", "")
          .takeIf { it.trim().isNotEmpty() }
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun getStoredBinaryVersion(context: Context): String? {
    return context.getSharedPreferences(BundleDropOtaPrefs.PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_BINARY_VERSION, null)
  }

  private fun setStoredBinaryVersion(context: Context, version: String) {
    context.getSharedPreferences(BundleDropOtaPrefs.PREFS_NAME, Context.MODE_PRIVATE)
      .edit().putString(KEY_BINARY_VERSION, version).apply()
  }

  @JvmStatic
  fun startStartupPreflight(context: Context) {
    try {
      BundleDropStartupOta.get(context).startForegroundStartup()
    } catch (_: Exception) {
      Log.w("BundleDrop", "Could not start native OTA preflight. Starting normally.")
    }
  }

  @JvmStatic
  fun prepareStartup(context: Context, onReady: Runnable) {
    val main = Looper.getMainLooper()
    if (Looper.myLooper() != main) {
      Handler(main).post { prepareStartup(context, onReady) }
      return
    }
    val scheduled = try {
      BundleDropStartupOta.get(context).prepareForegroundStartup {
        if (Looper.myLooper() == main) onReady.run() else Handler(main).post(onReady)
      }
    } catch (_: Exception) {
      Log.w("BundleDrop", "Could not start native OTA preflight. Starting normally.")
      false
    }
    if (!scheduled) onReady.run()
  }

  @JvmStatic
  fun getDownloadedBundlePath(context: Context): String? {
    if (!BundleDropOtaPrefs.isOtaEnabled(context)) {
      BundleDropStartupRecovery.clearStartupSelection()
      return null
    }
    val selection = try {
      BundleDropStartupOta.get(context)
        .selectFromBundleLoader(onMainThread = Looper.myLooper() == Looper.getMainLooper())
    } catch (_: Exception) {
      Log.w("BundleDrop", "Could not start native OTA preflight. Starting normally.")
      null
    }
    return if (selection == null) {
      getDownloadedBundlePath(context, readEmbeddedRuntimeVersion(context))
    } else {
      logResolvedPath(selection.path)
      selection.path
    }
  }

  internal fun getDownloadedBundlePath(context: Context, runtimeVersion: String?): String? {
    if (!BundleDropOtaPrefs.isOtaEnabled(context)) {
      BundleDropStartupRecovery.clearStartupSelection()
      return null
    }
    resolveForBinary(context, runtimeVersion)
    val selection = BundleDropStartupRecovery.selectForStartup(context)
    logResolvedPath(selection.bundlePath)
    return selection.bundlePath
  }

  internal fun getDownloadedBundlePathPassive(context: Context): String? {
    if (!BundleDropOtaPrefs.isOtaEnabled(context)) return null
    BundleDropStartupOta.get(context).capturedBundleForSession()?.let { return it.path }
    val resolved = resolveForBinary(context, readEmbeddedRuntimeVersion(context))
    if (resolved == null) return null
    val path = BundleDropStartupRecovery.controller(context).resolvePassive()
    logResolvedPath(path)
    return path
  }

  private fun resolveForBinary(context: Context, runtimeVersion: String?): String? {
    val bundleDropRoot = File(context.filesDir, "bundle-drop")
    val result = BundleDropOtaResolver.resolve(
      bundleDropRoot = bundleDropRoot,
      filesDir = context.filesDir,
      currentBinaryVersion = getBinaryVersionKey(context, runtimeVersion),
      storedBinaryVersion = getStoredBinaryVersion(context),
    )

    result.storedVersion?.let { setStoredBinaryVersion(context, it) }

    if (result.clearedOta) {
      Log.d("BundleDrop", "Binary updated, clearing OTA bundle")
    }
    return result.bundlePath
  }

  internal fun prepareBinary(context: Context, runtimeVersion: String) {
    val stored = getStoredBinaryVersion(context)
    val current = getBinaryVersionKey(context, runtimeVersion)
    if (stored != null && stored != current) {
      BundleDropOtaResolver.clearOtaState(File(context.filesDir, "bundle-drop"), context.filesDir)
    }
    if (stored != current) setStoredBinaryVersion(context, current)
  }

  private fun logResolvedPath(path: String?) {
    if (path == null) {
      Log.d("BundleDrop", "📦 No OTA bundle found.")
    } else {
      Log.d("BundleDrop", "🔁 Using OTA bundle at: $path")
    }
  }
}
