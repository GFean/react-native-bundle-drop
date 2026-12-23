package com.bundledrop

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class BundleDropOtaInstallerTest {
  @get:Rule val temp = TemporaryFolder()

  private data class Artifact(val hash: String, val manifest: JSONObject, val files: Map<String, ByteArray>) {
    fun archive(): ByteArray = zip(files + ("bundle-manifest.json" to manifest.toString().toByteArray()))
  }

  @Test
  fun `full installer verifies target and cleans interrupted native work without removing a live lease`() {
    val root = temp.newFolder("bundle-drop")
    val artifact = artifact("launch JS", "downloaded asset")
    val scratch = File(root, "bundles/_patch_target_${artifact.hash}")
    val abandoned = File(scratch, "native-${UUID.randomUUID()}").apply { mkdirs() }
    File(abandoned, "full.zip").writeText("interrupted")
    val live = File(scratch, "native-${UUID.randomUUID()}").apply { mkdirs() }
    val requests = mutableListOf<String>()
    val installer = installer(root, requests, mapOf("/full" to (200 to artifact.archive())))
    RandomAccessFile(File(live, ".transfer"), "rw").use { transfer ->
      transfer.channel.lock().use {
        val target = installer.install(fullDecision(artifact), "runtime") { throw AssertionError("Unexpected patch fallback") }
        assertEquals("launch JS", File(target.path).readText())
        assertEquals(artifact.hash, target.hash)
        assertFalse(abandoned.exists())
        assertTrue(live.exists())
        assertEquals(listOf("/full"), requests)
      }
    }
  }

  @Test
  fun `asset-only patch combines cached content and content-addressed asset archive`() {
    val root = temp.newFolder("bundle-drop")
    val base = artifact("same JS", "old asset")
    val target = artifact("same JS", "new asset")
    val full = target.archive()
    val assets = zip(mapOf("assets/intro.txt" to "new asset".toByteArray()))
    val patch = zip(mapOf("bundle-manifest.json" to target.manifest.toString().toByteArray()))
    writeBase(root, base)
    val decision = patchDecision(base, target, patch).also {
      it.getJSONObject("patchSet").put("assets", JSONObject()
        .put("missingAssetsUrl", "https://cdn.example.test/assets").put("missingAssetsHash", hash(assets)))
    }
    val requests = mutableListOf<String>()
    val result = installer(root, requests, mapOf(
      "/patch" to (200 to patch), "/assets" to (200 to assets), "/full" to (200 to full),
    )).install(decision, "runtime") { throw AssertionError("Unexpected patch fallback") }
    assertEquals("same JS", File(result.path).readText())
    assertEquals("new asset", File(File(result.path).parentFile, "assets/intro.txt").readText())
    assertEquals(listOf("/patch", "/assets"), requests)
    assertEquals(base.hash, BundleDropOtaInstaller.readPointerHash(root))
  }

  @Test
  fun `only unmanaged patch ZIP authorization rejection can try same-target full directly`() {
    val root = temp.newFolder("bundle-drop")
    val base = artifact("same JS", "old asset")
    val target = artifact("same JS", "new asset")
    writeBase(root, base)
    val emptyPatch = zip(emptyMap())
    val decision = patchDecision(base, target, emptyPatch)
    val requests = mutableListOf<String>()
    val installer = installer(root, requests, mapOf(
      "/patch" to (403 to ByteArray(0)), "/full" to (200 to target.archive()),
    ))
    val reachedFallback = mutableListOf<String>()
    assertEquals(target.hash, installer.install(decision, "runtime") { reachedFallback.add("full") }.hash)
    assertEquals(listOf("full"), reachedFallback)
    assertEquals(listOf("/patch", "/full"), requests)

    requests.clear()
    val signed = JSONObject(decision.toString()).put("runtimeDelivery", JSONObject())
    val patchDenied = assertThrows(BundleDropOtaTransferException::class.java) {
      installer.install(signed, "runtime") { throw AssertionError("Managed rejection requires refreshed capability") }
    }
    assertEquals("patch-set", patchDenied.source)
    assertTrue(patchDenied.capabilityRejected)
    assertEquals(listOf("/patch"), requests)

    requests.clear()
    val manifestDenied = installer(root, requests, mapOf(
      "/patch" to (200 to emptyPatch), "/manifest" to (401 to ByteArray(0)), "/full" to (200 to target.archive()),
    ))
    assertEquals("target-manifest", assertThrows(BundleDropOtaTransferException::class.java) {
      manifestDenied.install(decision, "runtime") { throw AssertionError("Manifest rejection must not fall back") }
    }.source)
    assertEquals(listOf("/patch", "/manifest"), requests)
  }

  @Test
  fun `full bundle must match signed archive, manifest, JS hash, and embedded runtime`() {
    val root = temp.newFolder("bundle-drop")
    val artifact = artifact("new JS", "an asset")
    val archive = artifact.archive()
    val signed = JSONObject().put("fullBundleHash", hash(archive))
      .copyFieldsFrom(artifact.manifest, "manifestHash", "jsBundleHash")
    val installer = installer(root, mutableListOf(), mapOf("/full" to (200 to archive)))
    val decision = fullDecision(artifact).put("runtimeDelivery", signed)
    assertEquals(artifact.hash, installer.install(decision, "runtime") { error("Unexpected fallback") }.hash)
    for (field in listOf("fullBundleHash", "manifestHash", "jsBundleHash")) {
      val original = signed.getString(field)
      signed.put(field, "0".repeat(64))
      assertThrows(IllegalArgumentException::class.java) {
        installer.install(decision, "runtime") { error("Unexpected fallback") }
      }
      signed.put(field, original)
    }
    assertThrows(IllegalArgumentException::class.java) {
      installer.install(decision, "incompatible") { error("Unexpected fallback") }
    }
  }

  private fun installer(root: File, requests: MutableList<String>, replies: Map<String, Pair<Int, ByteArray>>) =
    BundleDropOtaInstaller(root, OkHttpClient.Builder().addInterceptor { chain ->
      val request = chain.request()
      val path = request.url.encodedPath
      requests.add(path)
      val (status, body) = replies.getValue(path)
      Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status)
        .message("QA fixture").body(body.toResponseBody()).build()
    }.build())

  private fun fullDecision(artifact: Artifact): JSONObject = JSONObject().put("action", "INSTALL")
    .put("hash", artifact.hash).put("runtimeVersion", "runtime").put("mode", "full")
    .put("downloadUrl", "https://cdn.example.test/full")

  private fun patchDecision(base: Artifact, target: Artifact, archive: ByteArray): JSONObject =
    fullDecision(target).put("mode", "patch").put("baseHash", base.hash)
      .put("manifestUrl", "https://cdn.example.test/manifest")
      .put("patchSet", JSONObject().put("algorithm", "asset-only-v1")
        .put("patchesUrl", "https://cdn.example.test/patch").put("patchSetHash", hash(archive)))
      .put("fallback", JSONObject().put("mode", "full").put("downloadUrl", "https://cdn.example.test/full"))

  private fun writeBase(root: File, artifact: Artifact) {
    val folder = File(root, "bundles/${artifact.hash}").apply { mkdirs() }
    for ((path, bytes) in artifact.files) File(folder, path).apply { parentFile?.mkdirs(); writeBytes(bytes) }
    File(folder, "bundle-manifest.json").writeText(artifact.manifest.toString())
    File(root, "current.json").writeText(JSONObject().put("hash", artifact.hash).toString())
  }

  private fun artifact(js: String, asset: String): Artifact {
    val files = sortedMapOf(
      "assets/intro.txt" to ("asset" to asset.toByteArray()),
      "image-manifest.json" to ("androidImageManifest" to "{}".toByteArray()),
      "main.jsbundle" to ("jsbundle" to js.toByteArray()),
      "metadata-android.json" to ("metadata" to """{"runtimeVersion":"runtime","bundleVersion":1}""".toByteArray()),
    )
    val canonicalFiles = files.entries.joinToString(",", prefix = "[", postfix = "]") { (path, value) ->
      val (role, bytes) = value
      """{"path":"$path","role":"$role","sha256":"${hash(bytes)}","size":${bytes.size}}"""
    }
    val bundleHash = hash("""{"files":$canonicalFiles,"manifestVersion":1}""".toByteArray())
    val jsHash = hash(files.getValue("main.jsbundle").second)
    val manifestHash = hash((
      """{"bundleHash":"$bundleHash","files":$canonicalFiles,"jsBundleHash":"$jsHash","manifestVersion":1,""" +
        """"platform":"android","runtimeVersion":"runtime","version":"1"}"""
      ).toByteArray())
    val manifest = JSONObject().put("bundleHash", bundleHash).put("files", JSONArray(canonicalFiles))
      .put("jsBundleHash", jsHash).put("manifestVersion", 1).put("platform", "android")
      .put("runtimeVersion", "runtime").put("version", "1").put("manifestHash", manifestHash)
    return Artifact(bundleHash, manifest, files.mapValues { it.value.second })
  }

  companion object {
    private fun zip(files: Map<String, ByteArray>): ByteArray = ByteArrayOutputStream().use { bytes ->
      ZipOutputStream(bytes).use { zip ->
        for ((path, content) in files) {
          zip.putNextEntry(ZipEntry(path))
          zip.write(content)
          zip.closeEntry()
        }
      }
      bytes.toByteArray()
    }

    private fun hash(bytes: ByteArray): String =
      MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
  }
}
