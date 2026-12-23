package com.bundledrop

import java.io.File
import java.io.IOException
import java.text.Collator
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

private const val PRIVATE_TARGETING_BINDING_VERSION = 1L
private const val PRIVATE_TARGETING_ENVELOPE_VERSION = 1L
private const val PRIVATE_TARGETING_SCOPE_DENIED = "PRIVATE_TARGETING_SCOPE_DENIED"
private val directAuthorizationSlug = Regex("[a-z0-9]+(?:-[a-z0-9]+)*")
private data class PrivateTargetingManifest(val generation: Long, val envelopeSha256: String)

internal fun otaPostUrl(
  serverUrl: String, slug: String, path: String, directoryEnabled: Boolean, confirmedOrigin: String? = null,
): String {
  val server = serverUrl.trimEnd('/')
  val segment = uriComponent(slug)
  if (path == "artifacts/authorize" && directoryEnabled && directAuthorizationSlug.matches(slug)) {
    val origin = server.lowercase()
    if (origin == "https://api.bundledrop.app" || origin == "https://api.bundledrop.app:443" ||
      origin.startsWith("https://") && confirmedOrigin == server) {
      return "$server/ota/artifacts/authorize/$segment"
    }
  }
  return "$server/projects/$segment/ota/$path"
}

internal fun JSONObject.otaDecisionGeneration(): Long? =
  optJSONObject("runtimeDelivery")?.safeInteger("generation", 1)
    ?: if (has("privateTargetingGeneration")) safeInteger("privateTargetingGeneration", 1)
    else if (has("scopedOriginGeneration")) safeInteger("scopedOriginGeneration") else null

internal class BundleDropOtaDelivery(
  private val root: File,
  private val config: JSONObject,
  private val channel: String,
  private val runtime: String,
  private val environment: String?,
  private val controller: BundleDropStartupRecoveryController,
  private val tasks: ExecutorService,
  private val client: OkHttpClient,
  private val currentHash: String?,
  private val currentInfo: JSONObject?,
  private val canFallbackToOrigin: () -> Boolean = { true },
  private val onDiagnostic: (JSONObject) -> Unit = {},
  private val commitWhileCurrent: (() -> Unit) -> Boolean = { it(); true },
  private val now: () -> Long = { System.currentTimeMillis() },
  private val patchAlgorithms: () -> List<String> = { BundleDropOtaInstaller.supportedPatchAlgorithms() },
  private val generationRefreshBudgetMs: (() -> Long)? = null,
  private val authorizeRefreshedInstall: Boolean = true,
  private val monotonicMs: () -> Long = { TimeUnit.NANOSECONDS.toMillis(System.nanoTime()) },
) {
  private val project = config.getJSONObject("project")
  private val slug = project.strictString("slug")
  private val lane = BundleDropOtaLane(slug, channel, runtime)
  private val trust = config.optJSONObject("runtimeDelivery")
  private val directoryEnabled = trust?.opt("edgeAuthorizationVersion") == 1
  private val edgeEnrolled = (directoryEnabled || trust?.opt("edgeAuthorizationChannel") == channel) &&
    project.stringOrNull("apiKey") != null
  private val recoverStaleGeneration = generationRefreshBudgetMs != null && edgeEnrolled
  private var verifiedLeaseExpiresAt = 0L
  private val installer = BundleDropOtaInstaller(root, client)
  private val algorithms by lazy(patchAlgorithms)
  private val installId by lazy { readOrCreateInstallId(root) }
  private val rejected by lazy {
    controller.snapshot().getJSONArray("quarantinedHashes").strictStrings().toSet()
  }
  private val properties by lazy { readUserProperties(root) }
  private val currentChannel by lazy {
    currentInfo?.takeIf {
      currentHash != null && it.opt("hash") == currentHash &&
        it.opt("platform") == "android" && it.opt("runtimeVersion") == runtime
    }?.stringOrNull("channelName")
  }

  fun resolve(
    reportHeartbeat: Boolean,
    prefetchedAuthority: (() -> BundleDropOtaAuthority.VerifiedLane)? = null,
  ): JSONObject? {
    if (!canFallbackToOrigin()) return null
    if (reportHeartbeat) reportActiveInstall()
    if (trust == null) return originOrRollback()
    var recoveryBudget: (() -> Long)? = null
    var dynamicGeneration: Long? = null
    var privateManifest: PrivateTargetingManifest? = null
    try {
      val verified = try {
        prefetchedAuthority?.invoke() ?: BundleDropOtaAuthority.fetch(trust, lane, root, client, tasks, now)
      } catch (missing: BundleDropMissingCurrentManifest) {
        if (!directoryEnabled || generationRefreshBudgetMs == null) throw missing
        revokeIfKnown()?.let { return it }
        val leaseExpiresAt = missing.leaseExpiresAt ?: return missingManifestResult("unknown")
        val cutoff = monotonicMs() + minOf(2_000, generationRefreshBudgetMs.invoke())
        fun remaining() = minOf(cutoff - monotonicMs(), generationRefreshBudgetMs.invoke())
        recoveryBudget = ::remaining
        val status = lookupMissingManifest(trust, leaseExpiresAt, remaining())
        if (status != "published") return missingManifestResult(status)
        val timeout = remaining()
        if (!canFallbackToOrigin() || timeout <= 0 || leaseExpiresAt <= now()) return missingManifestResult("unknown")
        try {
          BundleDropOtaAuthority.fetch(trust, lane, root, client, tasks, now, timeout, leaseExpiresAt)
        } catch (again: BundleDropMissingCurrentManifest) {
          val recoveryTimeout = remaining()
          if (again.leaseExpiresAt == null || !canFallbackToOrigin() || again.leaseExpiresAt <= now() || recoveryTimeout <= 0) {
            return missingManifestResult("unknown")
          }
          diagnose("origin_fallback", "published_manifest_missing")
          val recovered = originOrRollback(recoveryTimeout)
          return recovered?.takeIf { canFallbackToOrigin() && remaining() > 0 } ?: missingManifestResult("unknown")
        } catch (_: Exception) {
          return missingManifestResult("unknown")
        }
      }
      verifiedLeaseExpiresAt = verified.leaseExpiresAt
      if (!canFallbackToOrigin()) return null
      val manifest = verified.manifest
      if (manifest.opt("dynamicReason") == "private_targeting") {
        privateManifest = PrivateTargetingManifest(manifest.safeInteger("generation", 1), verified.envelopeSha256)
      }
      if (!BundleDropOtaAuthority.recordManifest(root, lane, verified, commitWhileCurrent, controller::setRevokedHashes)) {
        return null
      }
      diagnose("manifest_hit")
      if (manifest.opt("resolutionMode") == "local") {
        val decision = resolveLane(manifest)
        val selection = decision.optJSONObject("runtimeDelivery")
        val remaining = recoveryBudget ?: return decision
        if (selection == null || !authorizeRefreshedInstall) return decision
        val budget = remaining()
        if (budget <= 0) return missingManifestResult("unknown")
        val authorized = authorizeExact(decision, selection, budget)
        if (!canFallbackToOrigin() || decision.otaDecisionGeneration() != rollbackGeneration()) return null
        if (remaining() <= 0) return missingManifestResult("unknown")
        if (authorized.opt("action") == "INSTALL") selection.put("generationRefreshAuthorized", true)
        return authorized
      }
      val reason = manifest.stringOrNull("dynamicReason") ?: "unspecified"
      val generation = manifest.safeInteger("generation", 1)
      dynamicGeneration = generation
      val binding = privateManifest
      diagnose("dynamic_manifest", reason)
      if (binding != null && edgeEnrolled) {
        var fallbackReason = "private_targeting_edge_invalid_or_unavailable"
        val decision = try {
          val budget = recoveryBudget?.invoke()
          if (budget != null && budget <= 0) return missingManifestResult("unknown")
          resolvePrivateTargeting(manifest, binding, minOf(2_000, budget ?: 2_000))
        } catch (error: Exception) {
          if (error is OtaGenerationChanged && recoverStaleGeneration) {
            return if (recoveryBudget == null) refreshGeneration(generation) else missingManifestResult("unknown")
          }
          if (error is OtaGenerationChanged) return deferGeneration()
          if (error is OtaHttpException && !error.allowsOriginFallback) {
            diagnose("private_targeting_edge_rejected", "http_${error.status}")
            if (error.status != 403) return authorizationUnavailable()
            return privateTargetingDenied(generation)
          }
          if (error is OtaHttpException) fallbackReason = "private_targeting_edge_http_${error.status}"
          null
        }
        if (!canFallbackToOrigin() || rollbackGeneration() != generation) return null
        if ((recoveryBudget?.invoke() ?: 1) <= 0) return missingManifestResult("unknown")
        if (decision != null) {
          diagnose("private_targeting_edge_hit", decision.getString("action"))
          return decision
        }
        diagnose("origin_fallback", fallbackReason)
      } else if (canFallbackToOrigin()) {
        diagnose("origin_fallback", "dynamic:$reason")
      }
    } catch (error: Exception) {
      val reason = when (error) {
        is BundleDropOtaAuthorityException -> error.code
        is BundleDropMissingCurrentManifest -> "http_error"
        else -> "invalid_manifest"
      }
      diagnose(diagnosticName(reason))
      if (privateManifest != null) return deferGeneration()
      if (recoveryBudget != null) return missingManifestResult("unknown")
      if (canFallbackToOrigin()) diagnose("origin_fallback", reason)
    }
    if (!canFallbackToOrigin()) return revokeIfKnown()
    val budget = recoveryBudget ?: return originOrRollback(generation = dynamicGeneration,
      privateManifest = privateManifest, allowPrivateRefresh = recoverStaleGeneration)
    val timeout = budget()
    if (timeout <= 0) return missingManifestResult("unknown")
    val recovered = originOrRollback(timeout, dynamicGeneration, privateManifest)
    return if (canFallbackToOrigin() && budget() > 0 && recovered != null) recovered else missingManifestResult("unknown")
  }

  private fun lookupMissingManifest(trust: JSONObject, leaseExpiresAt: Long, timeout: Long): String {
    val https = runCatching { BundleDropFileOps.validateHttpUrl(config.strictString("serverUrl")).protocol == "https" }.getOrDefault(false)
    if (!https || timeout <= 0 || leaseExpiresAt <= now() || !canFallbackToOrigin()) return "unknown"
    val scope = JSONObject().put("lookupVersion", 1).put("manifestAccessId", trust.strictString("manifestAccessId"))
      .put("channelName", channel).put("platform", "android").put("runtimeVersion", runtime)
    val value = runCatching { post("artifacts/authorize", scope, timeout) }.getOrNull() ?: return "unknown"
    if (leaseExpiresAt <= now() || !canFallbackToOrigin() ||
      listOf("lookupVersion", "channelName", "platform", "runtimeVersion").any { value.opt(it) != scope.opt(it) }) {
      return "unknown"
    }
    return when (val state = value.stringOrNull("state")) {
      "unpublished", "invalid_channel", "publishing", "published" -> state
      else -> "unknown"
    }
  }

  private fun missingManifestResult(state: String): JSONObject? {
    if (!canFallbackToOrigin()) return null
    revokeIfKnown()?.let { return it }
    diagnose("edge_manifest_missing", state)
    if (state == "invalid_channel") diagnose("edge_invalid_channel")
    return noop(when (state) {
      "unpublished" -> "NO_PUBLISHED_BUNDLE"
      "invalid_channel" -> "INVALID_CHANNEL"
      else -> "EDGE_MANIFEST_UNAVAILABLE"
    }, local = false)
  }

  data class Prepared(
    val decision: JSONObject,
    val bundle: BundleDropOtaResolver.VerifiedBundle? = null,
  )

  fun download(decision: JSONObject, onAuthorizedDecision: (JSONObject) -> Unit = {}): Prepared {
    if (decision.optString("action") != "INSTALL") return Prepared(decision)
    val hash = decision.strictString("hash")
    if (hash in rejected) return Prepared(rejectedBundle(hash))
    if (decision.optString("runtimeVersion") != runtime) return Prepared(noop("NO_COMPATIBLE_BUNDLE", local = false))
    var authorized = authorize(decision) ?: throw BundleDropOtaResolveException()
    onAuthorizedDecision(authorized)
    var retried = false
    var patchFallbackChosen = false
    while (authorized.optString("action") == "INSTALL") {
      if (authorized.optString("runtimeVersion") != runtime) {
        return Prepared(noop("NO_COMPATIBLE_BUNDLE", local = false))
      }
      if (authorized.optString("hash") in rejected) return Prepared(rejectedBundle(authorized.getString("hash")))
      val target = if (patchFallbackChosen && authorized.optString("mode") == "patch") {
        JSONObject(authorized.toString())
          .put("mode", "full")
          .put("downloadUrl", authorized.getJSONObject("fallback").getString("downloadUrl"))
      } else authorized
      try {
        val bundle = installer.install(target, runtime, currentHash, canContinue = canFallbackToOrigin) { error ->
          patchFallbackChosen = true
          reportPatchFailure(authorized, error)
        }
        return Prepared(authorized, bundle)
      } catch (error: BundleDropOtaTransferException) {
        if (retried || decision.optJSONObject("runtimeDelivery") == null || !error.capabilityRejected ||
          authorized.optJSONObject("runtimeDelivery")?.optBoolean("generationRefreshAuthorized") == true) throw error
        retried = true
        val refreshed = authorize(decision, allowGenerationRefresh = false)
        if (refreshed != null) onAuthorizedDecision(refreshed)
        if (refreshed?.opt("action") == "ROLLBACK" ||
          (refreshed?.opt("action") == "NOOP" && refreshed.opt("reason") in
            listOf("CURRENT_BUNDLE_NEWER", "EDGE_GENERATION_UNAVAILABLE"))) {
          return Prepared(refreshed)
        }
        require(refreshed != null && sameSelection(decision, refreshed)) {
          "Refreshed authorization changed the selected update identity"
        }
        authorized = refreshed
      }
    }
    return Prepared(authorized)
  }

  fun rollbackGeneration(): Long? = if (trust == null) null else runCatching {
    BundleDropOtaAuthority.previousGeneration(root, lane)
  }.getOrNull()

  private fun resolvePrivateTargeting(manifest: JSONObject, binding: PrivateTargetingManifest, timeoutMs: Long): JSONObject? {
    val generation = binding.generation
    if (!canFallbackToOrigin() || rollbackGeneration() != generation) return null
    val payload = resolveIdentity()
      .put("edgeResolve", true).put("generation", generation)
      .put("privateTargetingBindingVersion", PRIVATE_TARGETING_BINDING_VERSION)
      .put("privateTargetingEnvelopeVersion", PRIVATE_TARGETING_ENVELOPE_VERSION)
      .put("manifestEnvelopeSha256", binding.envelopeSha256)
      .put("manifestAccessId", requireNotNull(trust).strictString("manifestAccessId"))
      .put("currentUserProperties", properties).put("transport", transport(false))
    val response = post("artifacts/authorize", payload, timeoutMs)
    require(response.safeInteger("privateTargetingBindingVersion", 1) == PRIVATE_TARGETING_BINDING_VERSION)
    require(response.safeInteger("privateTargetingEnvelopeVersion", 1) == PRIVATE_TARGETING_ENVELOPE_VERSION)
    val decision = mapServerDecision(response)
    if (decision.opt("action") == "INSTALL") {
      val revoked = manifest.getJSONArray("revokedHashes").strictStrings()
      require(decision.opt("runtimeVersion") == runtime && decision.getString("hash") !in revoked)
      if (decision.opt("mode") == "patch") {
        require(currentHash != null && currentHash !in revoked && currentHash !in rejected &&
          decision.opt("baseHash") == currentHash && decision.getJSONObject("patchSet").strictString("algorithm") in algorithms)
      }
    }
    return decision.put("privateTargetingGeneration", generation)
  }

  private fun authorize(decision: JSONObject, allowGenerationRefresh: Boolean = true): JSONObject? {
    if (!canFallbackToOrigin()) return null
    if (decision.has("privateTargetingGeneration") || decision.has("scopedOriginGeneration")) {
      if (decision.otaDecisionGeneration() != runCatching { originGeneration() }.getOrNull()) return null
    }
    val selection = decision.optJSONObject("runtimeDelivery") ?: return decision
    if (selection.optBoolean("generationRefreshAuthorized")) {
      return decision.takeIf { it.otaDecisionGeneration() == rollbackGeneration() }
    }
    return try {
      authorizeExact(decision, selection)
    } catch (error: Exception) {
      if (!canFallbackToOrigin()) return revokeIfKnown()
      val generation = selection.safeInteger("generation", 1)
      fun refreshOrDefer(): JSONObject? = if (allowGenerationRefresh && recoverStaleGeneration) {
        refreshGeneration(generation)
      } else deferGeneration()
      if (error is OtaGenerationChanged) return refreshOrDefer()
      if (error is OtaAuthorizationRejected || error is OtaHttpException && !error.allowsOriginFallback) {
        diagnose("edge_authorization_rejected")
        return authorizationUnavailable()
      }
      if (rollbackGeneration() != generation) return deferGeneration()
      diagnose("origin_fallback", "artifact_authorization_failed")
      val authorized = try {
        origin(15_000, decision)
      } catch (_: OtaGenerationChanged) {
        return refreshOrDefer()
      } catch (_: Exception) {
        return authorizationUnavailable()
      }
      if (!canFallbackToOrigin() || rollbackGeneration() != generation) return null
      if (authorized.opt("action") == "ROLLBACK") authorized.put("privateTargetingGeneration", generation)
      if (authorized.opt("action") == "NOOP") revokeIfKnown() ?: authorized else authorized
    }
  }

  private fun authorizeExact(decision: JSONObject, selection: JSONObject, timeoutMs: Long = 15_000): JSONObject {
    val payload = JSONObject()
      .put("channelName", channel)
      .put("platform", "android")
      .put("runtimeVersion", runtime)
      .put("generation", selection.get("generation"))
      .put("targetReleaseRef", selection.get("targetReleaseRef"))
      .put("targetHash", decision.get("hash"))
      .put("mode", selection.get("selectedMode"))
      .put("patchArtifactRef", selection.opt("patchArtifactRef") ?: JSONObject.NULL)
      .put("currentHash", currentHash ?: JSONObject.NULL)
      .put("currentChannelName", currentChannel)
      .put("rejectedHashes", JSONArray(rejected))
      .put("installId", installId)
      .put("transport", transport(false))
    val result = mapServerDecision(post("artifacts/authorize", payload, timeoutMs))
    if (result.optString("action") != "INSTALL") return result
    if (result.opt("hash") != decision.opt("hash") || result.opt("runtimeVersion") != runtime) throw OtaAuthorizationRejected()
    if (result.optString("mode") == "patch") {
      val patch = result.getJSONObject("patchSet")
      if (selection.opt("selectedMode") != "patch" || result.opt("baseHash") != selection.opt("baseHash") ||
        patch.opt("algorithm") != selection.opt("patchAlgorithm") || patch.opt("patchSetHash") != selection.opt("patchSetHash") ||
        patch.optJSONObject("assets")?.stringOrNull("missingAssetsHash") != selection.stringOrNull("missingAssetsHash")) {
        throw OtaAuthorizationRejected()
      }
    }
    return result.put("runtimeDelivery", selection)
  }

  private fun refreshGeneration(staleGeneration: Long): JSONObject? {
    val budget = generationRefreshBudgetMs ?: return null
    val expiresAt = monotonicMs() + minOf(2_000, budget())
    fun remainingMs() = minOf(expiresAt - monotonicMs(), budget())
    val timeout = remainingMs()
    if (!canFallbackToOrigin() || timeout <= 0) return deferGeneration()
    diagnose("edge_generation_refresh")
    return try {
      val verified = BundleDropOtaAuthority.fetch(
        requireNotNull(trust), lane, root, client, tasks, now, timeout, verifiedLeaseExpiresAt,
      )
      if (!canFallbackToOrigin() || !BundleDropOtaAuthority.recordManifest(
          root, lane, verified, commitWhileCurrent, controller::setRevokedHashes,
        )) return null
      val manifest = verified.manifest
      val generation = manifest.safeInteger("generation", 1)
      if (generation <= staleGeneration || remainingMs() <= 0) return deferGeneration()
      val decision = when {
        manifest.opt("resolutionMode") == "local" -> {
          val selected = resolveLane(manifest)
          val selection = selected.optJSONObject("runtimeDelivery")
          val authorizationBudget = remainingMs()
          if (selection == null || !authorizeRefreshedInstall) selected
          else if (authorizationBudget > 0 && canFallbackToOrigin() && rollbackGeneration() == generation) {
            authorizeExact(selected, selection, authorizationBudget).also { authorized ->
              authorized.optJSONObject("runtimeDelivery")?.put("generationRefreshAuthorized", true)
            }
          } else return deferGeneration()
        }
        manifest.opt("dynamicReason") == "private_targeting" -> {
          val authorizationBudget = remainingMs()
          if (authorizationBudget <= 0) return deferGeneration()
          try {
            resolvePrivateTargeting(manifest, PrivateTargetingManifest(generation, verified.envelopeSha256), authorizationBudget)
              ?: return deferGeneration()
          } catch (error: OtaHttpException) {
            if (error.status != 403) throw error
            diagnose("private_targeting_edge_rejected", "http_403")
            return privateTargetingDenied(generation)
          }
        }
        else -> return deferGeneration()
      }
      if (!canFallbackToOrigin() || rollbackGeneration() != generation) return null
      if (remainingMs() <= 0) return deferGeneration()
      // Terminal wire decisions carry the refreshed generation for rollback fencing.
      if (decision.opt("action") == "ROLLBACK" && decision.otaDecisionGeneration() == null) {
        decision.put("privateTargetingGeneration", generation)
      }
      diagnose("edge_generation_recovered", decision.strictString("action"))
      decision
    } catch (_: Exception) {
      deferGeneration()
    }
  }

  private fun deferGeneration(): JSONObject? {
    if (!canFallbackToOrigin()) return null
    diagnose("edge_generation_deferred")
    return revokeIfKnown() ?: noop("EDGE_GENERATION_UNAVAILABLE", local = false)
  }

  private fun sameSelection(before: JSONObject, after: JSONObject): Boolean {
    if (after.opt("action") != "INSTALL" || before.opt("hash") != after.opt("hash") ||
      before.opt("runtimeVersion") != after.opt("runtimeVersion")
    ) return false
    val selection = after.optJSONObject("runtimeDelivery") ?: return false
    val previous = before.getJSONObject("runtimeDelivery")
    return listOf("generation", "targetReleaseRef", "selectedMode", "baseHash", "patchAlgorithm",
      "patchSetHash", "patchArtifactRef", "missingAssetsHash", "manifestHash", "jsBundleHash", "fullBundleHash",
      "targetExpiresAt")
      .all { key -> previous.opt(key).let { if (it == JSONObject.NULL) null else it } ==
        selection.opt(key).let { if (it == JSONObject.NULL) null else it }
      }
  }

  private fun resolveLane(manifest: JSONObject): JSONObject {
    val now = now()
    val revoked = manifest.getJSONArray("revokedHashes").strictStrings().toSet()
    val currentRevoked = currentHash in revoked
    val releases = manifest.getJSONArray("releases").jsonObjects()
    val managed = manifest.opt("publishingMode") == "managed"
    fun safe(release: JSONObject): Boolean = release.opt("available") == true &&
      release.getString("bundleHash") !in revoked && release.getString("bundleHash") !in rejected &&
      BundleDropOtaAuthority.expiry(release) > now
    var missingReason = "NO_COMPATIBLE_BUNDLE"
    val target = if (managed) {
      val byRef = releases.associateBy { it.getString("releaseRef") }
      val bucket = BundleDropRuntimeCrypto.sha256String(installId).take(8).toLong(16) % 100
      missingReason = "NO_PUBLISHED_BUNDLE"
      manifest.getJSONArray("publishedRollouts").jsonObjects().firstNotNullOfOrNull { rollout ->
        val release = byRef.getValue(rollout.getString("releaseRef"))
        if (!safe(release)) null else if (bucket < rollout.getDouble("rolloutPercentage")) release else {
          missingReason = "ROLLOUT_NOT_ELIGIBLE"
          null
        }
      }
    } else releases.firstOrNull(::safe)
    if (target == null) return if (currentRevoked) rollback("CURRENT_REVOKED_NO_COMPATIBLE_TARGET") else noop(missingReason)
    val hash = target.getString("bundleHash")
    if (hash == currentHash) return noop("UP_TO_DATE")
    val currentVersion = runCatching { currentInfo?.safeInteger("bundleVersion") }.getOrNull()
    if (managed && currentHash != null && !currentRevoked && currentHash !in rejected &&
      currentChannel == channel && currentVersion != null && currentVersion > target.getLong("bundleVersion")
    ) return noop("CURRENT_BUNDLE_NEWER")
    val patchPolicy = manifest.getJSONObject("patchPolicy")
    val edge = if (!currentRevoked && currentHash != null && currentHash !in rejected && patchPolicy.getBoolean("enabled")) {
      manifest.getJSONArray("patchEdges").jsonObjects().firstOrNull {
        it.getString("baseHash") == currentHash && it.getString("targetHash") == hash &&
          it.getString("algorithm") in algorithms && BundleDropOtaAuthority.expiry(it) > now &&
          it.getLong("patchSizeBytes") <= it.getLong("fullBundleSizeBytes") * patchPolicy.getDouble("maxPatchToFullRatio")
      }
    } else null
    val mode = if (edge == null) "full" else "patch"
    val signed = JSONObject()
      .put("generation", manifest.getLong("generation"))
      .put("targetReleaseRef", target.getString("releaseRef"))
      .put("selectedMode", mode)
      .put("targetExpiresAt", target.stringOrNull("expiresAt"))
      .copyFieldsFrom(target, "manifestHash", "jsBundleHash", "fullBundleHash")
    if (edge != null) {
      signed.copyFieldsFrom(edge, "baseHash", "patchSetHash", "patchArtifactRef", "missingAssetsHash")
        .put("patchAlgorithm", edge.getString("algorithm"))
    }
    return JSONObject()
      .put("action", "INSTALL").put("upToDate", false).put("channelName", channel)
      .put("hash", hash).put("bundleHash", hash).put("mode", mode).put("runtimeDelivery", signed)
      .put("baseHash", edge?.getString("baseHash"))
      .copyFieldsFrom(target, "bundleVersion", "version", "runtimeVersion")
  }

  private fun originOrRollback(timeoutMs: Long = 15_000, generation: Long? = null,
                               privateManifest: PrivateTargetingManifest? = null, allowPrivateRefresh: Boolean = false): JSONObject? {
    return try {
      // Zero represents an origin decision made before any verified lane generation was recorded.
      val expected = if (trust != null) generation ?: originGeneration() else null
      if (expected != null && expected != originGeneration()) return revokeIfKnown()
      val result = origin(timeoutMs, privateManifest = privateManifest)
      if (!canFallbackToOrigin()) return null
      if (expected != null && expected != originGeneration()) return revokeIfKnown()
      if (expected != null && (privateManifest != null || result.opt("action") != "NOOP")) {
        result.put("scopedOriginGeneration", expected)
      }
      if (result.opt("action") == "NOOP") revokeIfKnown() ?: result else result
    } catch (error: OtaHttpException) {
      when {
        privateManifest != null && error is OtaGenerationChanged ->
          if (allowPrivateRefresh) refreshGeneration(privateManifest.generation) else deferGeneration()
        privateManifest != null && error.status == 403 -> privateTargetingDenied(privateManifest.generation)
        else -> revokeIfKnown()
      }
    } catch (_: Exception) {
      revokeIfKnown()
    }
  }

  private fun originGeneration() = BundleDropOtaAuthority.previousGeneration(root, lane) ?: 0L

  private fun origin(timeoutMs: Long, selected: JSONObject? = null, privateManifest: PrivateTargetingManifest? = null): JSONObject {
    val payload = resolveIdentity()
      .put("environment", environment ?: JSONObject.NULL).put("currentUserProperties", properties)
      .put("transport", transport(trust != null))
    val selection = selected?.getJSONObject("runtimeDelivery")
    if (trust != null) {
      val scope = JSONObject().put("version", 1).put("manifestAccessId", trust.strictString("manifestAccessId"))
      payload.put("rejectedHashes", JSONArray(rejected.take(20)))
      if (selection != null) {
        scope.put("exact", JSONObject().put("generation", selection.get("generation"))
          .put("targetReleaseRef", selection.get("targetReleaseRef")).put("targetHash", selected.get("hash")))
      }
      if (privateManifest != null) {
        scope.put("privateTargeting", JSONObject().put("version", PRIVATE_TARGETING_ENVELOPE_VERSION)
          .put("generation", privateManifest.generation).put("manifestEnvelopeSha256", privateManifest.envelopeSha256))
      } else if (selection == null) {
        scope.put("requirePrivateEnvelopeVersion", PRIVATE_TARGETING_ENVELOPE_VERSION)
      }
      payload.put("scopedFallback", scope)
    }
    val response = post("resolve", payload, timeoutMs)
    if (trust != null) require(response.safeInteger("scopedFallbackVersion", 1) == 1L)
    if (trust != null && selection == null) {
      require(response.safeInteger("privateTargetingEnvelopeVersion", 1) == PRIVATE_TARGETING_ENVELOPE_VERSION)
    }
    if (trust != null && response.opt("action") == "INSTALL") {
      val target = response.getJSONObject("target")
      val hash = target.strictString("bundleHash")
      require(target.opt("runtimeVersion") == runtime && knownRevocation(hash) == null)
      if (selection != null) require(response.opt("mode") == "full" && hash == selected.opt("hash"))
    }
    val decision = mapServerDecision(response)
    if (selection != null && decision.opt("action") == "INSTALL") decision.put("runtimeDelivery", selection)
    return decision
  }

  private fun authorizationUnavailable(): JSONObject? = if (canFallbackToOrigin()) {
    revokeIfKnown() ?: noop("EDGE_MANIFEST_UNAVAILABLE", local = false)
  } else null

  private fun privateTargetingDenied(generation: Long): JSONObject? {
    if (!canFallbackToOrigin() || rollbackGeneration() != generation) return null
    return revokeIfKnown() ?: noop(PRIVATE_TARGETING_SCOPE_DENIED, local = false)
      .put("privateTargetingGeneration", generation)
  }

  private fun resolveIdentity() = JSONObject()
    .put("channelName", channel).put("platform", "android").put("runtimeVersion", runtime)
    .put("currentHash", currentHash ?: JSONObject.NULL).put("currentChannelName", currentChannel)
    .put("rejectedHashes", JSONArray(rejected)).put("installId", installId)

  private fun revokeIfKnown(): JSONObject? {
    val hash = currentHash ?: return null
    val generation = knownRevocation(hash) ?: return null
    return rollback("CURRENT_REVOKED_ORIGIN_UNAVAILABLE").put("privateTargetingGeneration", generation)
  }

  private fun knownRevocation(hash: String): Long? = if (trust == null) null else runCatching {
    BundleDropOtaAuthority.knownRevocationGeneration(root, lane, hash)
  }.getOrNull()

  private fun mapServerDecision(decision: JSONObject): JSONObject {
    return when (decision.getString("action")) {
      "NOOP" -> noop(decision.stringOrNull("reason"), local = false)
        .copyFieldsFrom(decision, "requestedRuntimeVersion", "latestRuntimeVersionOnChannel")
      "ROLLBACK" -> rollback(decision.stringOrNull("reason")).also { it.remove("runtimeVersion") }
      "INSTALL" -> {
        val target = decision.getJSONObject("target")
        val hash = target.strictString("bundleHash")
        require(otaHashPattern.matches(hash))
        target.strictString("runtimeVersion")
        target.strictString("manifestUrl")
        val mode = decision.getString("mode")
        if (mode == "full") {
          target.strictString("downloadUrl")
        } else {
          require(mode == "patch" && otaHashPattern.matches(decision.strictString("baseHash")))
          val patch = decision.getJSONObject("patchSet")
          require(otaHashPattern.matches(patch.strictString("patchSetHash")))
          patch.strictString("algorithm")
          patch.strictString("patchesUrl")
          val fallback = decision.getJSONObject("fallback")
          require(fallback.opt("mode") == "full")
          fallback.strictString("downloadUrl")
        }
        if (hash in rejected) return rejectedBundle(hash)
        JSONObject().put("action", "INSTALL").put("upToDate", false).put("channelName", channel)
          .put("hash", hash).put("bundleHash", hash).put("mode", mode)
          .copyFieldsFrom(decision, "baseHash", "patchSet", "fallback")
          .copyFieldsFrom(target, "downloadUrl", "manifestUrl", "bundleVersion", "version", "runtimeVersion")
      }
      else -> error("Unsupported OTA resolve decision")
    }
  }

  private fun noop(reason: String?, local: Boolean = true): JSONObject {
    val incompatible = reason == "NO_COMPATIBLE_BUNDLE"
    val upToDate = if (local) reason in setOf("UP_TO_DATE", "CURRENT_BUNDLE_NEWER") else !incompatible
    return JSONObject().put("action", "NOOP").put("channelName", channel).put("reason", reason)
      .put("upToDate", upToDate).also {
        if (local) it.put("runtimeVersion", runtime)
        if (incompatible) {
          it.put("incompatible", true)
          if (local) it.put("requestedRuntimeVersion", runtime)
        }
      }
  }

  private fun rollback(reason: String?): JSONObject = JSONObject()
    .put("action", "ROLLBACK").put("channelName", channel).put("reason", reason).put("runtimeVersion", runtime)

  private fun rejectedBundle(hash: String): JSONObject = noop("BUNDLE_PREVIOUSLY_FAILED", local = false)
    .put("upToDate", false).put("skippedFailedBundle", true).put("skippedHash", hash)

  private fun transport(heartbeat: Boolean) = JSONObject().put("manifestVersion", 1)
    .put("patchAlgorithms", JSONArray(algorithms)).put("supportsContentAddressedAssets", true).also {
      if (heartbeat) it.put("activeInstallHeartbeatVersion", 1)
    }

  private fun post(path: String, payload: JSONObject, timeoutMs: Long): JSONObject {
    val url = BundleDropFileOps.validateHttpUrl(
      otaPostUrl(config.strictString("serverUrl"), slug, path, directoryEnabled,
        trust?.stringOrNull("directArtifactAuthorizationOrigin"))
    )
    val request = Request.Builder().url(url).header("Accept", "application/json")
    project.stringOrNull("apiKey")?.let { request.header("x-api-key", it) }
    val body = payload.toString().toRequestBody("application/json".toMediaType())
    // Never forward a project API key through a redirect to a different origin.
    val calls = client.newBuilder().followRedirects(false).followSslRedirects(false)
      .callTimeout(timeoutMs, TimeUnit.MILLISECONDS).build()
    return calls.newCall(request.post(body).build()).execute().use { response ->
      if (!response.isSuccessful) {
        if ((path == "artifacts/authorize" || path == "resolve" && payload.has("scopedFallback")) && response.code == 409) {
          val errorBody = response.body?.source()
          val error = runCatching {
            if (errorBody == null || errorBody.request(4_097)) null else JSONObject(strictUtf8(errorBody.readByteArray()))
          }.getOrNull()
          if (error?.opt("error") == "STALE_MANIFEST" && error.opt("reason") == "generation_changed") {
            throw OtaGenerationChanged()
          }
          if (path == "artifacts/authorize" && error?.opt("error") == "CLIENT_AUTHORITY_DISABLED" &&
            error.opt("reason") == "global_circuit_breaker") throw OtaAuthorityDisabled()
        }
        throw OtaHttpException(response.code)
      }
      val stream = response.body?.source() ?: return@use JSONObject()
      val limit = 1024L * 1024L
      if (stream.request(limit + 1)) throw IOException("OTA API response exceeds size limit")
      val content = stream.readByteArray()
      if (content.isEmpty()) JSONObject() else JSONObject(strictUtf8(content))
    }
  }

  private open class OtaHttpException(val status: Int) : IOException("OTA API returned HTTP $status") {
    val allowsOriginFallback: Boolean get() = this is OtaAuthorityDisabled || status == 404 || status == 408 || status in 500..599
  }
  private class OtaGenerationChanged : OtaHttpException(409)
  private class OtaAuthorityDisabled : OtaHttpException(409)
  private class OtaAuthorizationRejected : IOException("OTA authorization changed the selected artifact")

  fun reportActiveInstall() {
    if (trust == null) return
    val key = "${lane.stateKey()}/${uriComponent(installId)}"
    synchronized(heartbeatLock) {
      if (!heartbeatsInFlight.add(key)) return
    }
    tasks.execute {
      try {
        val file = File(root, "runtime-delivery-heartbeats.json")
        val payload = JSONObject()
          .put("channelName", channel).put("platform", "android").put("runtimeVersion", runtime)
          .put("installId", installId).put("currentHash", currentHash ?: JSONObject.NULL)
          .put("environment", environment)
        val sortedProperties = JSONObject()
        val collator = Collator.getInstance(Locale.US)
        properties.keys().asSequence().sortedWith(collator).forEach { sortedProperties.put(it, properties.get(it)) }
        if (sortedProperties.length() > 0) payload.put("userProperties", sortedProperties)
        val fingerprint = BundleDropRuntimeCrypto.sha256String(JSONObject()
          .put("currentHash", currentHash ?: JSONObject.NULL)
          .put("environment", environment ?: JSONObject.NULL)
          .put("userProperties", if (sortedProperties.length() == 0) JSONObject.NULL else sortedProperties)
          .toString().replace("\\/", "/"))
        val now = System.currentTimeMillis()
        val due = synchronized(heartbeatLock) {
          val persisted = readHeartbeats(file)
          persisted.getJSONObject("fingerprints").optString(key) != fingerprint ||
            now - persisted.getJSONObject("reportedAt").optLong(key, 0L) >= 7L * 24 * 60 * 60 * 1000
        }
        if (!due) return@execute
        post("active-install", payload, 3_000)
        synchronized(heartbeatLock) {
          val latest = readHeartbeats(file)
          latest.getJSONObject("reportedAt").put(key, now)
          latest.getJSONObject("fingerprints").put(key, fingerprint)
          BundleDropFileOps.writeUtf8Atomically(file, latest.toString())
        }
      } catch (_: Exception) {
        // Reporting is independent of bundle eligibility and retries when next due.
      } finally {
        synchronized(heartbeatLock) { heartbeatsInFlight.remove(key) }
      }
    }
  }

  private fun reportPatchFailure(decision: JSONObject, error: Exception) {
    tasks.execute {
      runCatching {
        post("patch/apply-failure", JSONObject()
          .put("platform", "android").put("runtimeVersion", runtime).put("installId", installId)
          .put("baseHash", decision.opt("baseHash")).put("targetHash", decision.opt("hash"))
          .put("algorithm", decision.getJSONObject("patchSet").opt("algorithm"))
          .put("reason", if (error is BundleDropOtaTransferException) "patch_download_failed" else "patch_install_failed"), 1_500)
      }
    }
  }

  private fun diagnose(name: String, reason: String? = null) {
    onDiagnostic(JSONObject().put("name", name).put("details", JSONObject()
      .put("channelName", channel).put("reason", reason)))
  }

  companion object {
    private val installIdLock = Any()
    private val heartbeatLock = Any()
    private val heartbeatsInFlight = mutableSetOf<String>()

    internal fun readOrCreateInstallId(root: File): String = synchronized(installIdLock) {
      val file = File(root, "install-id.txt")
      if (file.exists()) file.readText().trim().takeIf(String::isNotEmpty)?.let { return@synchronized it }
      val id = UUID.randomUUID().toString()
      BundleDropFileOps.writeUtf8Atomically(file, id)
      id
    }

    private fun readUserProperties(root: File): JSONObject {
      val properties = runCatching {
        JSONObject(File(root, "user-properties.json").readText()).getJSONObject("properties")
      }.getOrNull() ?: return JSONObject()
      return JSONObject().apply {
        for (key in properties.keys()) {
          val normalized = key.trim()
          val value = properties.opt(key)
          if (normalized.length !in 1..128 || normalized.startsWith('$') || '.' in normalized ||
            '\u0000' in normalized || normalized in setOf("constructor", "prototype", "__proto__")
          ) continue
          if (value is String || value is Boolean || (value is Number && value.toDouble().isFinite())) {
            put(normalized, value)
          }
        }
      }
    }

    private fun readHeartbeats(file: File): JSONObject {
      val persisted = runCatching { JSONObject(file.readText()) }.getOrNull()
      if (persisted?.opt("schemaVersion") == 1 && persisted.optJSONObject("reportedAt") != null) {
        if (persisted.optJSONObject("fingerprints") == null) persisted.put("fingerprints", JSONObject())
        return persisted
      }
      return JSONObject().put("schemaVersion", 1).put("reportedAt", JSONObject())
        .put("fingerprints", JSONObject())
    }

    private fun diagnosticName(reason: String): String = when (reason) {
      "body_too_large" -> "manifest_too_large"
      "http_error" -> "manifest_http_error"
      "network_error" -> "manifest_network_error"
      "timeout" -> "manifest_timeout"
      "invalid_manifest" -> "manifest_invalid"
      "authority_body_too_large" -> "authority_lease_too_large"
      else -> if (reason.startsWith("authority_")) reason.replaceFirst("authority_", "authority_lease_") else reason
    }
  }
}
