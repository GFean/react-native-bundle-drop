package com.bundledrop

import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.channels.OverlappingFileLockException
import java.util.UUID
import okhttp3.OkHttpClient
import org.json.JSONObject

internal class BundleDropOtaTransferException(val source: String, cause: Exception) : IOException(cause) {
  val capabilityRejected: Boolean
    get() = (cause as? BundleDropBoundedDownloadHttpException)?.status in setOf(401, 403)
}

internal class BundleDropOtaResolveException : IOException("OTA update resolution failed")

internal class BundleDropOtaInstaller(
  private val root: File,
  private val network: OkHttpClient,
) {
  private val bundles = File(root, "bundles")

  fun install(
    decision: JSONObject,
    runtime: String,
    protectedHash: String? = null,
    canContinue: () -> Boolean = { true },
    onPatchFailure: (Exception) -> Unit,
  ): BundleDropOtaResolver.VerifiedBundle {
    val hash = decision.getString("hash")
    require(otaHashPattern.matches(hash)) { "Invalid target bundle hash" }
    require(decision.getString("runtimeVersion") == runtime) { "Incompatible OTA runtime" }
    val signed = decision.optJSONObject("runtimeDelivery")

    // Keep concurrent transfers for different targets independent, and never overwrite a
    // target directory still being verified by another local operation.
    return synchronized(installLocks[(hash.hashCode() and Int.MAX_VALUE) % installLocks.size]) {
      check(canContinue()) { "OTA channel changed" }
      val finalDir = File(bundles, hash)
      val workspace = openWorkspace(hash)
      var completed: BundleDropOtaResolver.VerifiedBundle? = null
      try {
        if (decision.optString("mode") == "patch") {
          try {
            completed = installPatch(workspace.directory, decision, hash, runtime, canContinue)
          } catch (error: Exception) {
            val rejected = error as? BundleDropOtaTransferException
            if (rejected?.capabilityRejected == true && (signed != null || rejected.source != "patch-set")) {
              throw error
            }
            check(canContinue()) { "OTA channel changed" }
            onPatchFailure(error)
          }
        }
        check(canContinue()) { "OTA channel changed" }
        val downloaded = completed ?: installFull(workspace.directory, decision, hash, runtime)
        check(canContinue()) { "OTA channel changed" }
        val existing = BundleDropOtaResolver.verifyBundle(finalDir, hash)
        if (existing?.runtimeVersion == runtime &&
          existing.manifest.optString("manifestHash") == downloaded.manifest.optString("manifestHash")
        ) {
          return@synchronized existing
        }
        if (protectedHash == hash || readPointerHash(root) == hash) {
          throw IOException("Active bundle directory failed validation")
        }
        if (finalDir.exists() && !finalDir.deleteRecursively()) throw IOException("Cannot replace invalid OTA")
        val verifiedDirectory = File(downloaded.path).parentFile ?: error("Missing verified directory")
        check(verifiedDirectory.renameTo(finalDir)) { "Could not promote verified OTA directory" }
        downloaded.copy(path = File(finalDir, "main.jsbundle").absolutePath)
      } finally {
        workspace.close()
      }
    }
  }

  private fun installFull(
    workspace: File,
    decision: JSONObject,
    hash: String,
    runtime: String,
  ): BundleDropOtaResolver.VerifiedBundle {
    val target = File(workspace, "full")
    val zip = File(workspace, "full.zip")
    val signed = decision.optJSONObject("runtimeDelivery")
    val url = if (decision.optString("mode") == "patch") {
      val fallback = decision.getJSONObject("fallback")
      require(fallback.getString("mode") == "full")
      fallback.getString("downloadUrl")
    } else {
      decision.getString("downloadUrl")
    }
    download(url, zip, "full")
    signed?.stringOrNull("fullBundleHash")?.let { expected ->
      require(BundleDropFileOps.sha256File(zip) == expected) { "Full archive hash mismatch" }
    }
    BundleDropFileOps.unzipFile(zip.path, target.path)
    return verifyTarget(target, hash, runtime, signed)
  }

  private fun installPatch(
    workspace: File,
    decision: JSONObject,
    targetHash: String,
    runtime: String,
    canContinue: () -> Boolean,
  ): BundleDropOtaResolver.VerifiedBundle {
    val patch = decision.getJSONObject("patchSet")
    val algorithm = patch.getString("algorithm")
    require(algorithm in supportedPatchAlgorithms()) { "Unsupported patch algorithm" }
    val baseHash = decision.getString("baseHash")
    require(otaHashPattern.matches(baseHash) && readPointerHash(root) == baseHash) {
      "Patch base does not match the current bundle"
    }
    val baseDir = File(bundles, baseHash)
    val base = BundleDropOtaResolver.verifyBundle(baseDir, baseHash)
      ?: throw IOException("Patch base failed verification")
    require(base.runtimeVersion == runtime) { "Patch base runtime does not match" }

    val patchDir = File(workspace, "patch")
    val archive = File(workspace, "patch.zip")
    download(patch.getString("patchesUrl"), archive, "patch-set")
    check(BundleDropFileOps.sha256File(archive) == patch.getString("patchSetHash")) { "Patch set hash mismatch" }
    BundleDropFileOps.unzipFile(archive.path, patchDir.path)

    val manifestFile = File(patchDir, "bundle-manifest.json")
    if (!manifestFile.isFile) {
      check(canContinue()) { "OTA channel changed" }
      download(decision.getString("manifestUrl"), manifestFile, "target-manifest", maxBytes = ZIP_ENTRY_BYTES)
    }
    require(manifestFile.length() in 1..ZIP_ENTRY_BYTES) { "Invalid patch target manifest length" }
    val manifest = JSONObject(manifestFile.readText())
    val targetFiles = manifestFiles(manifest)
    require(manifest.getString("bundleHash") == targetHash && manifest.getString("runtimeVersion") == runtime)
    val signed = decision.optJSONObject("runtimeDelivery")
    verifySignedIdentity(manifest, signed)

    val assets = patch.optJSONObject("assets")
    assets?.stringOrNull("missingAssetsUrl")?.let { url ->
      check(canContinue()) { "OTA channel changed" }
      val assetsZip = File(workspace, "assets.zip")
      download(url, assetsZip, "missing-assets")
      check(BundleDropFileOps.sha256File(assetsZip) == assets.getString("missingAssetsHash")) {
        "Missing assets archive hash mismatch"
      }
      BundleDropFileOps.unzipFile(assetsZip.path, File(patchDir, "missing-assets").path)
    }

    val baseFiles = manifestFiles(base.manifest)
    val targetDir = File(workspace, "target")
    for ((relativePath, targetFile) in targetFiles) {
      val destination = File(targetDir, relativePath)
      val source = listOf(
        File(patchDir, "files/full/$relativePath"),
        File(patchDir, "missing-assets/$relativePath"),
      ).firstOrNull(File::isFile)
      val delta = File(patchDir, "files/xdelta/$relativePath.vcdiff")
      val baseFile = baseFiles[relativePath]
      destination.parentFile?.mkdirs()
      when {
        source != null -> BundleDropFileOps.copyFile(source, destination)
        algorithm == XDELTA && delta.isFile ->
          BundleDropFileOps.applyXdelta(File(baseDir, relativePath), delta, destination)
        baseFile?.opt("sha256") == targetFile.opt("sha256") &&
          baseFile?.opt("size") == targetFile.opt("size") ->
          BundleDropFileOps.copyFile(File(baseDir, relativePath), destination)
        else -> throw IOException("Patch is missing a changed file")
      }
    }
    BundleDropFileOps.copyFile(manifestFile, File(targetDir, "bundle-manifest.json"))
    return verifyTarget(targetDir, targetHash, runtime, signed)
  }

  private fun verifyTarget(
    folder: File,
    hash: String,
    runtime: String,
    signed: JSONObject?,
  ): BundleDropOtaResolver.VerifiedBundle {
    val verified = BundleDropOtaResolver.verifyBundle(folder, hash)
      ?: throw IOException("Downloaded bundle failed verification")
    require(verified.runtimeVersion == runtime) { "Downloaded bundle runtime does not match" }
    verifySignedIdentity(verified.manifest, signed)
    return verified
  }

  private fun verifySignedIdentity(manifest: JSONObject, signed: JSONObject?) {
    if (signed == null) return
    require(manifest.optString("manifestHash") == signed.getString("manifestHash")) {
      "Signed manifest hash does not match the downloaded bundle"
    }
    require(manifest.optString("jsBundleHash") == signed.getString("jsBundleHash")) {
      "Signed JS hash does not match the downloaded bundle"
    }
  }

  private fun manifestFiles(manifest: JSONObject): Map<String, JSONObject> {
    val files = manifest.getJSONArray("files")
    return buildMap {
      for (index in 0 until files.length()) {
        val file = files.getJSONObject(index)
        val path = file.getString("path")
        require(BundleDropBundleVerifier.isSafeManifestPath(path) && !containsKey(path)) {
          "Unsafe or duplicate manifest path"
        }
        put(path, file)
      }
    }
  }

  private fun download(url: String, destination: File, source: String, maxBytes: Long = ARCHIVE_BYTES) {
    try {
      BundleDropBoundedDownloader.downloadToFile(
        network, BundleDropFileOps.validateHttpUrl(url), destination, maxBytes, 60_000,
      )
    } catch (error: Exception) {
      throw BundleDropOtaTransferException(source, error)
    }
  }

  private class Workspace(val directory: File, private val lease: RandomAccessFile) {
    fun close() {
      try {
        directory.deleteRecursively()
        directory.parentFile?.delete()
      } finally {
        lease.close()
      }
    }
  }

  private fun openWorkspace(hash: String): Workspace = synchronized(workspaceLock) {
    root.mkdirs()
    RandomAccessFile(File(root, "ota-installer.lock"), "rw").use { gate ->
      gate.channel.lock().use {
        if (root.absolutePath !in cleanedRoots) {
          cleanInterruptedTransfers()
          cleanedRoots.add(root.absolutePath)
        }
        val directory = File(bundles, "_patch_target_$hash/native-${UUID.randomUUID()}")
        check(directory.mkdirs()) { "Could not create OTA transfer workspace" }
        val lease = RandomAccessFile(File(directory, ".transfer"), "rw")
        try {
          lease.channel.lock()
          Workspace(directory, lease)
        } catch (error: Exception) {
          lease.close()
          directory.deleteRecursively()
          throw error
        }
      }
    }
  }

  private fun cleanInterruptedTransfers() {
    for (target in bundles.listFiles().orEmpty()) {
      if (!target.isDirectory || !target.name.startsWith("_patch_target_") ||
        !otaHashPattern.matches(target.name.removePrefix("_patch_target_"))
      ) continue
      for (workspace in target.listFiles().orEmpty()) {
        if (!workspace.isDirectory || !workspaceName.matches(workspace.name)) continue
        runCatching {
          RandomAccessFile(File(workspace, ".transfer"), "rw").use { lease ->
            val lock = try { lease.channel.tryLock() } catch (_: OverlappingFileLockException) { null }
            lock?.use { workspace.deleteRecursively() }
          }
        }
      }
      target.delete()
    }
  }

  companion object {
    private val installLocks = List(16) { Any() }
    private val workspaceLock = Any()
    private val cleanedRoots = mutableSetOf<String>()
    private val workspaceName = Regex("^native-[a-f0-9-]{36}$")
    private const val ZIP_ENTRY_BYTES = 128L * 1024 * 1024
    private const val ARCHIVE_BYTES = 256L * 1024 * 1024
    const val XDELTA = "xdelta3-vcdiff"
    private const val ASSET_ONLY = "asset-only-v1"

    fun supportedPatchAlgorithms(): List<String> =
      if (BundleDropFileOps.supportsXdelta()) listOf(XDELTA, ASSET_ONLY) else listOf(ASSET_ONLY)

    fun readPointerHash(root: File): String? = runCatching {
      JSONObject(File(root, "current.json").readText()).getString("hash").takeIf(otaHashPattern::matches)
    }.getOrNull()
  }
}
