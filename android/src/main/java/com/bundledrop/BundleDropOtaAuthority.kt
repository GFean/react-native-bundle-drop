package com.bundledrop

import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.ExecutorService
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject

internal data class BundleDropOtaLane(
  val project: String,
  val channel: String,
  val runtime: String,
) {
  fun stateKey(): String = listOf(project, channel, "android", runtime).joinToString("/", transform = ::uriComponent)

  fun matchesRuntimeKey(key: String): Boolean {
    val parts = key.split('/')
    return parts.size == 4 && parts[0] == uriComponent(project) &&
      parts[2] == "android" && parts[3] == uriComponent(runtime)
  }

  fun matches(manifest: JSONObject): Boolean = manifest.opt("projectSlug") == project &&
    manifest.opt("channelName") == channel && manifest.opt("platform") == "android" &&
    manifest.opt("runtimeVersion") == runtime
}

internal class BundleDropOtaAuthorityException(val code: String) : IllegalArgumentException(code)
internal class BundleDropMissingCurrentManifest(val leaseExpiresAt: Long?) : IllegalStateException("current manifest missing")

internal fun uriComponent(value: String): String = URLEncoder.encode(value, "UTF-8")
  .replace("+", "%20").replace("%21", "!").replace("%27", "'")
  .replace("%28", "(").replace("%29", ")").replace("%7E", "~")

internal fun JSONArray.jsonObjects(): List<JSONObject> = List(length(), ::getJSONObject)
internal fun JSONArray.strictStrings(): List<String> = List(length()) {
  get(it) as? String ?: error("Expected a string in the array")
}
internal fun JSONObject.strictString(key: String): String =
  (get(key) as? String)?.takeIf(String::isNotEmpty) ?: error("Invalid $key")
internal fun JSONObject.safeInteger(key: String, min: Long = 0L): Long {
  val value = (get(key) as? Number)?.toDouble() ?: error("Invalid $key")
  require(value >= min && value <= 9_007_199_254_740_991.0 && value % 1.0 == 0.0) { "Invalid $key" }
  return value.toLong()
}

internal fun strictUtf8(bytes: ByteArray): String =
  Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()

internal fun otaTimestamp(millis: Long = System.currentTimeMillis()): String =
  SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
    timeZone = TimeZone.getTimeZone("UTC")
  }.format(Date(millis))

internal object BundleDropOtaAuthority {
  private const val MAX_JWS_BYTES = 1024L * 1024
  private const val MANIFEST_TYPE = "bundledrop-manifest+jws"
  private const val LEASE_TYPE = "bundledrop-authority-lease+jws"
  private const val ROLLOUT_ALGORITHM = "sha256-install-id-uint32be-mod100-v1"
  private val stateLock = Any()

  data class VerifiedLane(val manifest: JSONObject, val payloadSha256: String, val envelopeSha256: String, val leaseExpiresAt: Long = 0)

  fun fetch(
    config: JSONObject,
    lane: BundleDropOtaLane,
    root: File,
    network: OkHttpClient,
    requests: ExecutorService,
    now: () -> Long = { System.currentTimeMillis() },
    timeoutMs: Long = 5_000,
    verifiedLeaseExpiresAt: Long = 0,
  ): VerifiedLane {
    val base = config.strictString("manifestBaseUrl").trimEnd('/')
    val expectedOrigin = origin(base, requireOriginOnly = true)
      ?: throw BundleDropOtaAuthorityException("authority_origin_mismatch")
    val accessId = config.strictString("manifestAccessId")
    require(Regex("^[A-Za-z0-9_-]{22,128}$").matches(accessId)) { "Invalid runtime delivery access ID" }
    val keys = config.getJSONObject("publicKeys")
    fun encoded(value: String): String = BundleDropRuntimeCrypto.encodeBase64Url(value)
    val manifestUrl = "$base/v2/${uriComponent(accessId)}/lanes/${encoded(lane.channel)}/android/${encoded(lane.runtime)}/current.json"
    val leaseUrl = "$base/v2/_authority/publisher-lease.json"
    val lease = if (verifiedLeaseExpiresAt > now() + timeoutMs) null else {
      requests.submit<String> { readJws(leaseUrl, root, network, "authority_", timeoutMs) }
    }
    val directoryEnabled = config.opt("edgeAuthorizationVersion") == 1
    val manifestNetwork = if (directoryEnabled) {
      network.newBuilder().followRedirects(false).followSslRedirects(false).build()
    } else network
    val manifest = requests.submit<String> { readJws(manifestUrl, root, manifestNetwork, "", timeoutMs, directoryEnabled) }
    try {
      val leaseResponse = runCatching { lease?.let(::awaitRequest) }
      val manifestResult = runCatching { awaitRequest(manifest) }
      val leaseResult = leaseResponse.mapCatching { leaseValue ->
        if (leaseValue != null) verifyLease(leaseValue, expectedOrigin, keys, now()) else {
          if (verifiedLeaseExpiresAt <= now()) throw BundleDropOtaAuthorityException("authority_expired")
          verifiedLeaseExpiresAt
        }
      }
      if (directoryEnabled && (manifestResult.exceptionOrNull() as? BundleDropBoundedDownloadHttpException)?.status == 404) {
        throw BundleDropMissingCurrentManifest(leaseResult.getOrNull())
      }
      val expiresAt = leaseResult.getOrElse { error ->
        throw error as? BundleDropOtaAuthorityException ?: BundleDropOtaAuthorityException("authority_invalid")
      }
      return verifyManifest(manifestResult.getOrThrow(), lane, keys).copy(leaseExpiresAt = expiresAt)
    } finally {
      lease?.takeUnless { it.isDone }?.cancel(true)
      if (!manifest.isDone) manifest.cancel(true)
    }
  }

  fun verifyLease(jws: String, expectedOrigin: String, keys: JSONObject, now: Long = System.currentTimeMillis()): Long {
    val lease = signedPayload(jws, LEASE_TYPE, keys, "authority_").first
    val version = lease.safeInteger("schemaVersion")
    val fields = setOf("schemaVersion", "type", "manifestOrigin", "generatedAt", "expiresAt")
    val expected = if (version == 2L) fields + "clientAuthority" else fields
    if (version !in 1L..2L || lease.keys().asSequence().toSet() != expected ||
      lease.opt("type") != "publisher-lease"
    ) throw BundleDropOtaAuthorityException("authority_invalid")
    if (origin(lease.strictString("manifestOrigin"), requireOriginOnly = true) != expectedOrigin) {
      throw BundleDropOtaAuthorityException("authority_origin_mismatch")
    }
    val generated = timestamp(lease.strictString("generatedAt"))
    val expires = timestamp(lease.strictString("expiresAt"))
    if (expires <= generated || expires - generated > 15_000 || generated > now + 5_000) {
      throw BundleDropOtaAuthorityException("authority_invalid")
    }
    if (expires <= now) throw BundleDropOtaAuthorityException("authority_expired")
    if (version == 2L) {
      when (lease.opt("clientAuthority")) {
        "disabled" -> throw BundleDropOtaAuthorityException("authority_disabled")
        "enabled" -> Unit
        else -> throw BundleDropOtaAuthorityException("authority_invalid")
      }
    }
    return expires
  }

  fun verifyManifest(jws: String, lane: BundleDropOtaLane, keys: JSONObject): VerifiedLane {
    val (manifest, payload) = signedPayload(jws, MANIFEST_TYPE, keys, "")
    validateManifest(manifest)
    if (!lane.matches(manifest)) throw BundleDropOtaAuthorityException("lane_mismatch")
    // The downloaded envelope was decoded with strict UTF-8. Encoding the
    // original text preserves its bytes, including whitespace and field order.
    return VerifiedLane(manifest, BundleDropRuntimeCrypto.sha256String(payload), BundleDropRuntimeCrypto.sha256String(jws))
  }

  fun recordManifest(
    root: File,
    lane: BundleDropOtaLane,
    verified: VerifiedLane,
    commit: (() -> Unit) -> Boolean = { it(); true },
    publishRevocations: (Set<String>) -> Unit,
  ): Boolean = synchronized(stateLock) {
    val file = File(root, "runtime-delivery-state.json")
    val state = readState(file)
    val lanes = state.getJSONObject("lanes")
    val key = lane.stateKey()
    val generation = verified.manifest.safeInteger("generation", 1)
    val previous = lanes.optJSONObject(key)
    if (previous != null && previous.safeInteger("highestGeneration", 1) > generation) {
      throw BundleDropOtaAuthorityException("generation_regression")
    }
    if (previous != null && previous.safeInteger("highestGeneration", 1) == generation &&
      previous.getString("payloadSha256") != verified.payloadSha256
    ) throw BundleDropOtaAuthorityException("generation_equivocation")
    lanes.put(key, JSONObject()
      .put("highestGeneration", generation)
      .put("payloadSha256", verified.payloadSha256)
      .put("revokedHashes", verified.manifest.getJSONArray("revokedHashes"))
      .put("verifiedAt", otaTimestamp()))
    val revoked = lanes.keys().asSequence().filter(lane::matchesRuntimeKey).flatMap {
      lanes.getJSONObject(it).getJSONArray("revokedHashes").strictStrings().asSequence()
    }.toSet()
    commit {
      publishRevocations(revoked)
      BundleDropFileOps.writeUtf8Atomically(file, state.toString())
    }
  }

  fun previousGeneration(root: File, lane: BundleDropOtaLane): Long? = synchronized(stateLock) {
    readState(File(root, "runtime-delivery-state.json")).getJSONObject("lanes")
      .optJSONObject(lane.stateKey())?.safeInteger("highestGeneration", 1)
  }

  fun <T> withGeneration(root: File, lane: BundleDropOtaLane, expected: Long, action: () -> T): T =
    synchronized(stateLock) {
      require((previousGeneration(root, lane) ?: 0L) == expected) {
        "Staged OTA was superseded by a newer decision generation"
      }
      action()
    }

  fun knownRevocationGeneration(root: File, lane: BundleDropOtaLane, hash: String): Long? = synchronized(stateLock) {
    val current = readState(File(root, "runtime-delivery-state.json")).getJSONObject("lanes").optJSONObject(lane.stateKey())
    current?.takeIf { it.getJSONArray("revokedHashes").strictStrings().contains(hash) }?.safeInteger("highestGeneration", 1)
  }

  private fun readState(file: File): JSONObject {
    if (!file.exists()) return JSONObject().put("schemaVersion", 1).put("lanes", JSONObject())
    val state = JSONObject(file.readText())
    require(state.keys().asSequence().toSet() == setOf("schemaVersion", "lanes") && state.opt("schemaVersion") == 1)
    val lanes = state.getJSONObject("lanes")
    for (key in lanes.keys()) {
      val lane = lanes.getJSONObject(key)
      require(key.isNotEmpty() && lane.keys().asSequence().toSet() ==
        setOf("highestGeneration", "payloadSha256", "revokedHashes", "verifiedAt"))
      lane.safeInteger("highestGeneration", 1)
      requireHash(lane, "payloadSha256")
      validateRevokedHashes(lane)
      timestamp(lane.strictString("verifiedAt"))
    }
    return state
  }

  private fun validateManifest(manifest: JSONObject) {
    requireOnly(manifest, "schemaVersion", "type", "projectSlug", "channelName", "platform", "runtimeVersion",
      "generation", "generatedAt", "resolutionMode", "dynamicReason", "publishingMode", "rolloutAlgorithm",
      "revokedHashes", "releases", "publishedRollouts", "patchPolicy", "patchEdges", "candidateSetComplete")
    require(manifest.opt("schemaVersion") == 3 && manifest.opt("type") == "lane")
    for (key in listOf("projectSlug", "channelName", "platform", "runtimeVersion")) manifest.strictString(key)
    require(manifest.opt("publishingMode") in setOf("automatic", "managed"))
    require(manifest.opt("rolloutAlgorithm") == ROLLOUT_ALGORITHM)
    manifest.safeInteger("generation", 1)
    timestamp(manifest.strictString("generatedAt"))
    validateRevokedHashes(manifest)
    if (manifest.has("dynamicReason")) manifest.strictString("dynamicReason")
    val releases = manifest.getJSONArray("releases").jsonObjects()
    val rollouts = manifest.getJSONArray("publishedRollouts").jsonObjects()
    val edges = manifest.getJSONArray("patchEdges").jsonObjects()
    require(releases.size <= 21)
    when (manifest.opt("resolutionMode")) {
      "local" -> require(manifest.opt("candidateSetComplete") == true && releases.all { it.opt("available") == true })
      "dynamic" -> {
        manifest.strictString("dynamicReason")
        require(manifest.opt("candidateSetComplete") == false &&
          releases.isEmpty() && rollouts.isEmpty() && edges.isEmpty())
      }
      else -> error("Invalid resolution mode")
    }
    val releaseRefs = mutableSetOf<String>()
    val releaseSizes = mutableMapOf<String, Long>()
    for (release in releases) {
      requireOnly(release, "releaseRef", "bundleHash", "bundleVersion", "version", "runtimeVersion",
        "manifestHash", "jsBundleHash", "fullBundleHash", "fullBundleSizeBytes", "available", "expiresAt")
      require(releaseRefs.add(release.strictString("releaseRef")))
      val hash = requireHash(release, "bundleHash")
      require(releaseSizes.put(hash, release.safeInteger("fullBundleSizeBytes", 1)) == null)
      require(release.opt("runtimeVersion") == manifest.opt("runtimeVersion"))
      requireHash(release, "manifestHash")
      requireHash(release, "jsBundleHash")
      requireHash(release, "fullBundleHash")
      release.safeInteger("bundleVersion")
      require(release.opt("available") is Boolean)
      if (release.has("version")) release.strictString("version")
      expiry(release)
    }
    val rolloutRefs = mutableSetOf<String>()
    for (rollout in rollouts) {
      requireOnly(rollout, "releaseRef", "rolloutPercentage", "status")
      val ref = rollout.strictString("releaseRef")
      require(ref in releaseRefs && rolloutRefs.add(ref))
      requireRatio(rollout, "rolloutPercentage", 100.0)
      require(rollout.opt("status") in setOf("active", "completed"))
    }
    val policy = manifest.getJSONObject("patchPolicy")
    requireOnly(policy, "enabled", "maxPatchToFullRatio")
    require(policy.opt("enabled") is Boolean)
    requireRatio(policy, "maxPatchToFullRatio", 1.0)
    val edgeIds = mutableSetOf<Triple<String, String, String>>()
    for (edge in edges) {
      requireOnly(edge, "baseHash", "targetHash", "algorithm", "patchSetHash", "patchArtifactRef",
        "patchSizeBytes", "fullBundleSizeBytes", "missingAssetsHash", "expiresAt")
      val base = requireHash(edge, "baseHash")
      val target = requireHash(edge, "targetHash")
      require(edgeIds.add(Triple(base, target, edge.strictString("algorithm"))))
      require(releaseSizes[target] == edge.safeInteger("fullBundleSizeBytes", 1))
      requireHash(edge, "patchSetHash")
      edge.strictString("patchArtifactRef")
      edge.safeInteger("patchSizeBytes", 1)
      if (!edge.isNull("missingAssetsHash")) requireHash(edge, "missingAssetsHash")
      expiry(edge)
    }
  }

  private fun validateRevokedHashes(value: JSONObject) {
    val revoked = value.getJSONArray("revokedHashes").strictStrings()
    require(revoked.size == revoked.toSet().size && revoked.all(otaHashPattern::matches))
  }

  private fun requireHash(value: JSONObject, key: String): String =
    value.strictString(key).also { require(otaHashPattern.matches(it)) { "Invalid $key" } }

  private fun requireRatio(value: JSONObject, key: String, ceiling: Double) {
    val ratio = (value.get(key) as? Number)?.toDouble()
    require(ratio != null && ratio in 0.0..ceiling) { "Invalid $key" }
  }

  private fun requireOnly(value: JSONObject, vararg keys: String) {
    require(value.keys().asSequence().all { it in keys }) { "Unsupported fields in signed payload" }
  }

  fun expiry(value: JSONObject): Long = if (value.isNull("expiresAt")) Long.MAX_VALUE
    else timestamp(value.strictString("expiresAt"))

  private val timestampPattern = Regex(
    """^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$""",
  )

  fun timestamp(value: String): Long {
    val parsed = timestampPattern.matchEntire(value) ?: error("Invalid OTA timestamp")
    val fraction = parsed.groupValues[2].take(3).padEnd(3, '0')
    val zone = parsed.groupValues[3].let { if (it == "Z") "+0000" else it.replace(":", "") }
    return SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSZ", Locale.US).apply {
      isLenient = false
    }.parse("${parsed.groupValues[1]}.$fraction$zone")?.time ?: error("Invalid OTA timestamp")
  }

  private fun signedPayload(
    jws: String,
    expectedType: String,
    keys: JSONObject,
    errorPrefix: String,
  ): Pair<JSONObject, String> {
    require(jws.toByteArray().size <= MAX_JWS_BYTES)
    val envelope = JSONObject(jws)
    requireOnly(envelope, "protected", "payload", "signature")
    val headerValue = envelope.strictString("protected")
    val payloadValue = envelope.strictString("payload")
    val signature = envelope.strictString("signature")
    val header = JSONObject(strictUtf8(BundleDropRuntimeCrypto.decodeBase64Url(headerValue)))
    requireOnly(header, "alg", "kid", "typ")
    require(header.opt("alg") == "ES256" && header.opt("typ") == expectedType)
    val key = keys.optJSONObject(header.strictString("kid"))
    if (key == null || key.opt("kty") != "EC" || key.opt("crv") != "P-256") {
      throw BundleDropOtaAuthorityException("${errorPrefix}unknown_key")
    }
    val verified = runCatching {
      BundleDropRuntimeCrypto.verifyEs256Signature(
        "$headerValue.$payloadValue", signature, key.strictString("x"), key.strictString("y"),
      )
    }.getOrDefault(false)
    if (!verified) throw BundleDropOtaAuthorityException("${errorPrefix}invalid_signature")
    return JSONObject(strictUtf8(BundleDropRuntimeCrypto.decodeBase64Url(payloadValue))) to payloadValue
  }

  private fun readJws(url: String, root: File, network: OkHttpClient, errorPrefix: String, timeoutMs: Long,
                      retainNotFound: Boolean = false): String {
    root.mkdirs()
    val temporary = File.createTempFile("ota-authority-", ".jws", root)
    return try {
      BundleDropBoundedDownloader.downloadToFile(
        network, BundleDropFileOps.validateHttpUrl(url), temporary, MAX_JWS_BYTES, timeoutMs,
      )
      strictUtf8(temporary.readBytes())
    } catch (error: Exception) {
      if (retainNotFound && error is BundleDropBoundedDownloadHttpException && error.status == 404) throw error
      val code = when (error) {
        is BundleDropBoundedDownloadHttpException -> "http_error"
        is BundleDropBoundedDownloadTimeoutException -> "timeout"
        is BundleDropBoundedDownloadTooLargeException -> "body_too_large"
        else -> "network_error"
      }
      throw BundleDropOtaAuthorityException("$errorPrefix$code")
    } finally {
      temporary.delete()
    }
  }

  private fun awaitRequest(future: java.util.concurrent.Future<String>): String = try {
    future.get()
  } catch (error: java.util.concurrent.ExecutionException) {
    throw (error.cause as? Exception ?: error)
  }

  private fun origin(value: String, requireOriginOnly: Boolean = false): String? {
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    val host = uri.host?.lowercase() ?: return null
    val labels = host.split('.')
    if (!uri.scheme.equals("https", true) || uri.rawUserInfo != null ||
      uri.rawQuery != null || uri.rawFragment != null ||
      (uri.port != -1 && uri.port !in 1..65_535) ||
      (requireOriginOnly && uri.rawPath !in setOf("", "/")) ||
      host.length > 253 || labels.any {
        it.isEmpty() || it.length > 63 || it.startsWith('-') || it.endsWith('-') ||
          !it.matches(Regex("^[a-z0-9-]+$"))
      }
    ) return null
    return if (uri.port == -1 || uri.port == 443) "https://$host" else "https://$host:${uri.port}"
  }
}
