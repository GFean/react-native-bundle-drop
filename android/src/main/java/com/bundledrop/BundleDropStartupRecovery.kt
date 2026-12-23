package com.bundledrop

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.AtomicFile
import android.util.Log
import com.facebook.react.bridge.ReactMarker
import com.facebook.react.bridge.ReactMarkerConstants
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/**
 * Native source of truth for OTA launch probation.
 *
 * The ledger is persisted before an OTA path is returned to React Native. A later process can
 * therefore recover from Java, JNI, Hermes, or JS failures that happen before the bridge starts.
 */
internal class BundleDropStartupRecoveryController(
  private val bundleDropRoot: File,
  private val processToken: String,
  private val binaryIdentity: String,
  private val expectedRuntimeVersion: String?,
  private val nowMillis: () -> Long = { System.currentTimeMillis() },
  private val newId: () -> String = { UUID.randomUUID().toString() },
  private val failpoint: (String) -> Unit = {},
) {
  data class ActivationResult(val hash: String, val bundlePath: String)
  data class RollbackResult(
    val rolledBack: Boolean,
    val toEmbedded: Boolean,
    val hash: String?,
  )

  data class StartupSelection(
    val bundlePath: String?,
    val attemptHash: String? = null,
    val attemptId: String? = null,
  )

  data class StartupProof(
    val pointerHash: String?,
    val active: BundleDropOtaResolver.VerifiedBundle?,
    val bundles: Map<String, BundleDropOtaResolver.VerifiedBundle>,
  )

  private data class StartupPreview(val currentHash: String?, val previousHash: String?, val ledger: Ledger?)

  private data class RecoveryPolicy(
    val maxCrashCount: Int,
    val healthCheckMode: String,
    val healthyAfterSec: Double,
  )

  private data class ActiveAttempt(
    val hash: String,
    val attemptId: String,
    val processToken: String,
    val unacknowledgedLaunchCount: Int,
  )

  private data class RecoveryEvent(
    val id: String,
    val failedHash: String,
    val recoveryTarget: String,
    val recoveredHash: String?,
    val crashCount: Int,
    val failedAt: Long,
  )

  private data class Ledger(
    val revision: Long = 0,
    val binaryIdentity: String? = null,
    val phase: String = PHASE_IDLE,
    val candidateHash: String? = null,
    val candidateRuntimeVersion: String? = null,
    val stableHash: String? = null,
    val stableRuntimeVersion: String? = null,
    val previousStableHash: String? = null,
    val previousStableRuntimeVersion: String? = null,
    val policy: RecoveryPolicy? = null,
    val reservedAttemptId: String? = null,
    val activeAttempt: ActiveAttempt? = null,
    val lastHealthyAttemptId: String? = null,
    val quarantinedHashes: Set<String> = emptySet(),
    val revokedHashes: Set<String> = emptySet(),
    val pendingRecoveryEvents: List<RecoveryEvent> = emptyList(),
    val legacyStateImported: Boolean = false,
    val rollbackFailedHash: String? = null,
    val rollbackCrashCount: Int = 0,
    val rollbackReason: String? = null,
  )

  fun activateCandidate(
    hash: String,
    maxCrashCount: Int,
    healthCheckMode: String,
    healthyAfterSec: Double,
  ): ActivationResult {
    requireHash(hash)
    val bundle = BundleDropOtaResolver.verifyBundle(File(File(bundleDropRoot, "bundles"), hash), hash)
      ?: throw IllegalArgumentException("Candidate bundle is missing or failed native verification")
    return activateVerifiedCandidate(bundle, maxCrashCount, healthCheckMode, healthyAfterSec)
  }

  fun verifyStartupBundles(): StartupProof {
    val snapshot = synchronized(STORAGE_LOCK) {
      StartupPreview(
        readPointerHash(CURRENT_POINTER),
        readPointerHash(PREVIOUS_POINTER),
        runCatching { readLedgerForProof() }.getOrNull(),
      )
    }
    val pointer = snapshot.currentHash
    val ledger = snapshot.ledger
    val proofs = verifyHashes(listOfNotNull(pointer, ledger?.stableHash, ledger?.previousStableHash))
    val active = ledger?.let { previewStartupBundle(it, snapshot, proofs) }
    return StartupProof(pointer, active, proofs)
  }

  fun verifyKnownGoodBundles(
    verifiedCurrent: BundleDropOtaResolver.VerifiedBundle? = null,
  ): Map<String, BundleDropOtaResolver.VerifiedBundle> {
    val candidates = synchronized(STORAGE_LOCK) {
      val ledger = readLedgerForProof()
      listOfNotNull(ledger.stableHash, ledger.previousStableHash)
    }
    return verifyHashes(candidates, verifiedCurrent)
  }

  private fun verifyHashes(
    candidates: List<String>,
    verifiedCurrent: BundleDropOtaResolver.VerifiedBundle? = null,
  ): Map<String, BundleDropOtaResolver.VerifiedBundle> {
    return candidates.distinct().mapNotNull { hash ->
      val verified = verifiedCurrent?.takeIf { it.hash == hash }
        ?: bundleProof(hash, null)
      verified?.let { hash to it }
    }.toMap()
  }

  private fun previewStartupBundle(
    ledger: Ledger,
    pointers: StartupPreview,
    verified: Map<String, BundleDropOtaResolver.VerifiedBundle>,
  ): BundleDropOtaResolver.VerifiedBundle? {
    if (ledger.phase == PHASE_ROLLBACK_REQUIRED) {
      return (ledger.rollbackFailedHash ?: ledger.candidateHash)
        ?.let { recoveryTargetHash(ledger, it, verified, pointers.currentHash, pointers.previousHash) }?.let(verified::get)
    }
    val current = pointers.currentHash?.let(verified::get) ?: return null
    val hash = current.hash
    if (ledger.phase == PHASE_ARMED && hash != ledger.candidateHash) {
      return current.takeIf { isKnownGoodHash(ledger, hash, verified) }
    }
    if (current.runtimeVersion != expectedRuntimeVersion) return null
    if (hash in ledger.revokedHashes || hash in ledger.quarantinedHashes) {
      return recoveryTargetHash(ledger, hash, verified, pointers.currentHash, pointers.previousHash)?.let(verified::get)
    }
    if (isStableSelection(ledger, hash)) return current
    val policy = candidatePolicy(ledger, hash) ?: return null
    val attempt = ledger.activeAttempt
    if (policy.maxCrashCount > 0 && attempt?.hash == hash && attempt.processToken != processToken &&
      attempt.unacknowledgedLaunchCount + 1 >= policy.maxCrashCount
    ) return recoveryTargetHash(ledger, hash, verified, pointers.currentHash, pointers.previousHash)?.let(verified::get)
    return current
  }

  private fun isStableSelection(ledger: Ledger, hash: String): Boolean =
    ledger.stableHash == hash && (ledger.phase == PHASE_STABLE || ledger.phase == PHASE_RECOVERED)

  private fun candidatePolicy(ledger: Ledger, hash: String): RecoveryPolicy? {
    return ledger.policy?.takeIf {
      ledger.candidateHash == hash &&
        ledger.candidateRuntimeVersion == expectedRuntimeVersion &&
        (ledger.phase == PHASE_ARMED || ledger.phase == PHASE_LAUNCHING)
    }
  }

  fun activateVerifiedCandidate(
    bundle: BundleDropOtaResolver.VerifiedBundle,
    maxCrashCount: Int,
    healthCheckMode: String,
    healthyAfterSec: Double,
    verifiedFallbacks: Map<String, BundleDropOtaResolver.VerifiedBundle>? = null,
  ): ActivationResult = synchronized(STORAGE_LOCK) {
    val hash = bundle.hash
    val bundlePath = bundle.path
    requireHash(hash)
    require(maxCrashCount >= 0) { "maxCrashCount must not be negative" }
    require(healthCheckMode == HEALTH_AUTO || healthCheckMode == HEALTH_MANUAL) {
      "healthCheckMode must be auto or manual"
    }
    require(healthyAfterSec.isFinite() && healthyAfterSec >= 0) {
      "healthyAfterSec must be a finite non-negative number"
    }

    val candidateRuntimeVersion = bundle.runtimeVersion
      ?: throw IllegalArgumentException("Candidate runtime identity is missing")
    require(!expectedRuntimeVersion.isNullOrBlank()) {
      "Embedded runtime identity is missing; OTA startup activation is disabled"
    }
    require(candidateRuntimeVersion == expectedRuntimeVersion) {
      "Candidate runtime identity does not match the embedded binary"
    }
    var ledger = readLedgerWithLegacyImport()
    require(hash !in ledger.quarantinedHashes && hash !in ledger.revokedHashes) {
      "Candidate bundle is quarantined or revoked"
    }
    failpoint(FAIL_AFTER_VERIFICATION)

    val currentHash = if (verifiedFallbacks == null) currentHash() else readPointerHash(CURRENT_POINTER)
    val requestedPolicy = RecoveryPolicy(maxCrashCount, healthCheckMode, healthyAfterSec)
    if (
      currentHash == hash &&
      ledger.stableHash == hash &&
      (ledger.phase == PHASE_STABLE || ledger.phase == PHASE_RECOVERED)
    ) {
      return@synchronized ActivationResult(hash, bundlePath)
    }
    if (
      currentHash == hash &&
      ledger.candidateHash == hash &&
      (ledger.phase == PHASE_ARMED || ledger.phase == PHASE_LAUNCHING)
    ) {
      var updated = ledger.copy(policy = requestedPolicy)
      if (maxCrashCount == 0) {
        updated = updated.copy(
          phase = PHASE_ARMED,
          reservedAttemptId = null,
          activeAttempt = null,
          lastHealthyAttemptId = null,
        )
      } else if (updated.phase == PHASE_ARMED && updated.reservedAttemptId == null) {
        updated = updated.copy(reservedAttemptId = newId())
      }
      if (updated != ledger) persist(updated)
      return@synchronized ActivationResult(hash, bundlePath)
    }

    val previousStableHash = selectKnownGoodHash(
      ledger, excludedHash = hash, verifiedFallbacks = verifiedFallbacks,
    )
    val previousStableRuntimeVersion = when (previousStableHash) {
      ledger.stableHash -> ledger.stableRuntimeVersion
      ledger.previousStableHash -> ledger.previousStableRuntimeVersion
      else -> null
    }
    ledger = ledger.copy(
      binaryIdentity = binaryIdentity,
      phase = PHASE_ARMED,
      candidateHash = hash,
      candidateRuntimeVersion = candidateRuntimeVersion,
      previousStableHash = previousStableHash,
      previousStableRuntimeVersion = previousStableRuntimeVersion,
      policy = requestedPolicy,
      reservedAttemptId = if (maxCrashCount == 0) null else newId(),
      activeAttempt = null,
      lastHealthyAttemptId = null,
      rollbackFailedHash = null,
      rollbackCrashCount = 0,
      rollbackReason = null,
    )
    ledger = persist(ledger)
    failpoint(FAIL_AFTER_ARMED)

    if (previousStableHash != null) {
      writePointer(PREVIOUS_POINTER, previousStableHash)
      failpoint(FAIL_AFTER_PREVIOUS_POINTER)
    } else {
      deletePointer(PREVIOUS_POINTER)
    }
    writePointer(CURRENT_POINTER, hash)
    failpoint(FAIL_AFTER_CURRENT_POINTER)

    ActivationResult(hash, bundlePath)
  }

  fun selectForStartup(
    verifiedCandidate: BundleDropOtaResolver.VerifiedBundle? = null,
    recordAttempt: Boolean = true,
    verifiedBundles: Map<String, BundleDropOtaResolver.VerifiedBundle>? = null,
  ): StartupSelection = synchronized(STORAGE_LOCK) {
    var ledger = try {
      readLedgerWithLegacyImport()
    } catch (_: IncompatibleLedgerException) {
      return@synchronized resetForBinaryChange()
    } catch (_: CorruptLedgerException) {
      return@synchronized recoverFromCorruptLedger(verifiedBundles)
    }

    if (ledger.phase == PHASE_ROLLBACK_REQUIRED) {
      return@synchronized completeRecovery(
        ledger,
        recordCrashLoop = ledger.rollbackReason != ROLLBACK_REVOKED,
        verifiedBundles = verifiedBundles,
      )
    }

    val current = if (verifiedBundles == null) {
      verifiedCandidate?.takeIf { it.hash == readPointerHash(CURRENT_POINTER) }
        ?: BundleDropOtaResolver.readCurrentVerified(bundleDropRoot)
    } else {
      val pointedHash = readPointerHash(CURRENT_POINTER)
      if (pointedHash != null && pointedHash !in verifiedBundles) {
        // The pointer changed after verification. This launch cannot claim an
        // attempt for unverifiable bytes or alter the newer selection.
        return@synchronized StartupSelection(null)
      }
      pointedHash?.let(verifiedBundles::get)
    }
    val hash = current?.hash
    val path = current?.path
    if (ledger.phase == PHASE_ARMED && hash != ledger.candidateHash) {
      return@synchronized discardUnpublishedArm(ledger, path, hash, verifiedBundles)
    }
    if (path == null || hash == null) return@synchronized StartupSelection(null)

    if (
      ledger.binaryIdentity != binaryIdentity ||
      expectedRuntimeVersion.isNullOrBlank() ||
      current?.runtimeVersion != expectedRuntimeVersion
    ) {
      return@synchronized resetForBinaryChange()
    }

    if (hash in ledger.revokedHashes) {
      ledger = persist(ledger.copy(
        phase = PHASE_ROLLBACK_REQUIRED,
        rollbackFailedHash = hash,
        rollbackCrashCount = 0,
        rollbackReason = ROLLBACK_REVOKED,
      ))
      return@synchronized completeRecovery(ledger, recordCrashLoop = false, verifiedBundles)
    }

    if (hash in ledger.quarantinedHashes) {
      val crashCount = ledger.activeAttempt?.unacknowledgedLaunchCount ?: 0
      ledger = persist(ledger.copy(
        phase = PHASE_ROLLBACK_REQUIRED,
        rollbackFailedHash = hash,
        rollbackCrashCount = crashCount,
        rollbackReason = ROLLBACK_CRASH_LOOP,
      ))
      return@synchronized completeRecovery(ledger, recordCrashLoop = true, verifiedBundles)
    }

    if (isStableSelection(ledger, hash)) return@synchronized StartupSelection(path)

    val policy = candidatePolicy(ledger, hash)
    if (policy == null) {
      deletePointer(CURRENT_POINTER)
      return@synchronized StartupSelection(null)
    }

    // Zero explicitly disables crash classification while retaining revocation and integrity gates.
    if (policy.maxCrashCount == 0) {
      return@synchronized StartupSelection(path)
    }

    val activeAttempt = ledger.activeAttempt
    if (activeAttempt?.hash == hash && activeAttempt.processToken == processToken) {
      return@synchronized StartupSelection(path, hash, activeAttempt.attemptId)
    }

    val failedLaunchCount = if (activeAttempt?.hash == hash) {
      activeAttempt.unacknowledgedLaunchCount + 1
    } else {
      0
    }
    val threshold = policy.maxCrashCount
    if (threshold > 0 && failedLaunchCount >= threshold) {
      ledger = persist(ledger.copy(
        phase = PHASE_ROLLBACK_REQUIRED,
        rollbackFailedHash = hash,
        rollbackCrashCount = failedLaunchCount,
        rollbackReason = ROLLBACK_CRASH_LOOP,
        quarantinedHashes = ledger.quarantinedHashes + hash,
      ))
      failpoint(FAIL_AFTER_ROLLBACK_REQUIRED)
      return@synchronized completeRecovery(ledger, recordCrashLoop = true, verifiedBundles)
    }

    // Preflight can recover a prior failure before resolving against the local base.
    // Only the final bundle loader selection begins the new attempt.
    if (!recordAttempt) return@synchronized StartupSelection(path)

    val attempt = ActiveAttempt(
      hash = hash,
      attemptId = ledger.reservedAttemptId ?: newId(),
      processToken = processToken,
      unacknowledgedLaunchCount = failedLaunchCount,
    )
    persist(ledger.copy(
      phase = PHASE_LAUNCHING,
      reservedAttemptId = null,
      activeAttempt = attempt,
    ))
    failpoint(FAIL_AFTER_LAUNCH_PERSISTED)
    StartupSelection(path, hash, attempt.attemptId)
  }

  fun resolvePassive(
    verifiedCurrent: BundleDropOtaResolver.VerifiedBundle? = null,
  ): String? = synchronized(STORAGE_LOCK) {
    val current = verifiedCurrent?.takeIf { it.hash == readPointerHash(CURRENT_POINTER) }
      ?: BundleDropOtaResolver.readCurrentVerified(bundleDropRoot)
      ?: return@synchronized null
    val hash = current.hash
    val ledger = try {
      readLedgerWithLegacyImport()
    } catch (_: IncompatibleLedgerException) {
      return@synchronized null
    } catch (_: CorruptLedgerException) {
      return@synchronized null
    }
    if (ledger.phase == PHASE_ROLLBACK_REQUIRED) return@synchronized null
    if (hash in ledger.quarantinedHashes || hash in ledger.revokedHashes) return@synchronized null

    val recordedRuntimeVersion = when {
      ledger.stableHash == hash &&
        (ledger.phase == PHASE_STABLE || ledger.phase == PHASE_RECOVERED) -> ledger.stableRuntimeVersion
      ledger.candidateHash == hash &&
        (ledger.phase == PHASE_ARMED || ledger.phase == PHASE_LAUNCHING) &&
        ledger.policy != null -> ledger.candidateRuntimeVersion
      else -> null
    }
    if (ledger.binaryIdentity != binaryIdentity || expectedRuntimeVersion.isNullOrBlank() ||
      recordedRuntimeVersion != expectedRuntimeVersion || current.runtimeVersion != expectedRuntimeVersion
    ) null else current.path
  }

  fun markHealthy(hash: String, attemptId: String): Boolean = synchronized(STORAGE_LOCK) {
    requireHash(hash)
    val ledger = try {
      readLedgerWithLegacyImport()
    } catch (_: IncompatibleLedgerException) {
      return@synchronized false
    } catch (_: CorruptLedgerException) {
      return@synchronized false
    }
    val attempt = ledger.activeAttempt
    val recordedRuntimeVersion = when {
      ledger.phase == PHASE_STABLE &&
        ledger.stableHash == hash &&
        ledger.lastHealthyAttemptId == attemptId -> ledger.stableRuntimeVersion
      ledger.phase == PHASE_LAUNCHING &&
        ledger.candidateHash == hash &&
        attempt?.hash == hash &&
        attempt.attemptId == attemptId -> ledger.candidateRuntimeVersion
      else -> null
    }
    if (!isCurrentBundleEligible(ledger, hash, recordedRuntimeVersion)) {
      return@synchronized false
    }
    if (
      ledger.phase == PHASE_STABLE &&
      ledger.stableHash == hash &&
      ledger.lastHealthyAttemptId == attemptId
    ) {
      return@synchronized true
    }
    if (
      ledger.phase != PHASE_LAUNCHING ||
      attempt?.hash != hash ||
      attempt.attemptId != attemptId
    ) {
      return@synchronized false
    }

    persist(ledger.copy(
      phase = PHASE_STABLE,
      candidateHash = null,
      candidateRuntimeVersion = null,
      stableHash = hash,
      stableRuntimeVersion = recordedRuntimeVersion,
      policy = null,
      reservedAttemptId = null,
      activeAttempt = null,
      lastHealthyAttemptId = attemptId,
      rollbackFailedHash = null,
      rollbackCrashCount = 0,
      rollbackReason = null,
    ))
    failpoint(FAIL_AFTER_HEALTH_COMMITTED)
    true
  }

  fun setRevokedHashes(hashes: Set<String>): Unit = synchronized(STORAGE_LOCK) {
    hashes.forEach(::requireHash)
    val ledger = readLedgerWithLegacyImport()
    if (ledger.revokedHashes == hashes) return@synchronized
    persist(ledger.copy(revokedHashes = hashes))
  }

  fun rollbackStartupBundle(
    forceEmbedded: Boolean,
    verifiedFallbacks: Map<String, BundleDropOtaResolver.VerifiedBundle>? = null,
  ): RollbackResult = synchronized(STORAGE_LOCK) {
    val ledger = readLedgerWithLegacyImport()
    val currentHash = if (verifiedFallbacks == null) currentHash() else readPointerHash(CURRENT_POINTER)
    val targetHash = if (forceEmbedded) {
      null
    } else {
      selectKnownGoodHash(ledger, excludedHash = currentHash, verifiedFallbacks = verifiedFallbacks)
    }
    if (targetHash != null) {
      val targetRuntimeVersion = if (verifiedFallbacks == null) {
        BundleDropOtaResolver.readBundleRuntimeVersion(bundleDropRoot, targetHash)
      } else {
        verifiedFallbacks[targetHash]?.runtimeVersion
      }
      writePointer(CURRENT_POINTER, targetHash)
      deletePointer(PREVIOUS_POINTER)
      persist(ledger.copy(
        phase = PHASE_STABLE,
        candidateHash = targetHash,
        candidateRuntimeVersion = targetRuntimeVersion,
        stableHash = targetHash,
        stableRuntimeVersion = targetRuntimeVersion,
        previousStableHash = null,
        previousStableRuntimeVersion = null,
        reservedAttemptId = null,
        activeAttempt = null,
        lastHealthyAttemptId = null,
        policy = null,
        rollbackFailedHash = null,
        rollbackCrashCount = 0,
        rollbackReason = null,
      ))
    } else {
      deletePointer(CURRENT_POINTER)
      deletePointer(PREVIOUS_POINTER)
      persist(ledger.copy(
        phase = PHASE_IDLE,
        candidateHash = null,
        candidateRuntimeVersion = null,
        stableHash = null,
        stableRuntimeVersion = null,
        previousStableHash = null,
        previousStableRuntimeVersion = null,
        reservedAttemptId = null,
        activeAttempt = null,
        lastHealthyAttemptId = null,
        policy = null,
        rollbackFailedHash = null,
        rollbackCrashCount = 0,
        rollbackReason = null,
      ))
    }
    RollbackResult(
      rolledBack = currentHash != null,
      toEmbedded = targetHash == null,
      hash = targetHash,
    )
  }

  fun acknowledgeRecovery(eventId: String): Boolean = synchronized(STORAGE_LOCK) {
    val ledger = readLedgerWithLegacyImport()
    if (ledger.pendingRecoveryEvents.none { it.id == eventId }) return@synchronized false
    persist(ledger.copy(
      pendingRecoveryEvents = ledger.pendingRecoveryEvents.filterNot { it.id == eventId },
    ))
    true
  }

  fun snapshot(): JSONObject = synchronized(STORAGE_LOCK) {
    val ledger = readLedgerWithLegacyImport()
    val output = JSONObject()
      .put("protocolVersion", PROTOCOL_VERSION)
      .put("revision", ledger.revision)
      .put("phase", externalPhase(ledger.phase))
      .put("activeAttempt", ledger.activeAttempt?.let(::attemptJson) ?: JSONObject.NULL)
      .put("quarantinedHashes", JSONArray(ledger.quarantinedHashes.sorted()))
      .put("pendingRecoveryEvents", JSONArray(ledger.pendingRecoveryEvents.map(::eventJson)))
    ledger.candidateHash?.let { output.put("candidateHash", it) }
    ledger.stableHash?.let { output.put("stableHash", it) }
    ledger.policy?.let {
      output.put("policy", JSONObject()
        .put("maxCrashCount", it.maxCrashCount)
        .put("healthCheckMode", it.healthCheckMode)
        .put("healthyAfterSec", it.healthyAfterSec))
    }
    output
  }

  fun activeAttempt(): Pair<String, String>? = synchronized(STORAGE_LOCK) {
    val attempt = try {
      readLedgerWithLegacyImport().activeAttempt
    } catch (_: CorruptLedgerException) {
      null
    } ?: return@synchronized null
    attempt.hash to attempt.attemptId
  }

  fun scheduleContentAppearedHealth(handler: Handler = Handler(Looper.getMainLooper())) {
    val ledger = synchronized(STORAGE_LOCK) {
      try {
        readLedgerWithLegacyImport()
      } catch (_: CorruptLedgerException) {
        null
      }
    } ?: return
    val attempt = ledger.activeAttempt ?: return
    val policy = ledger.policy ?: return
    if (ledger.phase != PHASE_LAUNCHING || policy.healthCheckMode != HEALTH_AUTO) return
    val delayMillis = (policy.healthyAfterSec * 1000.0).toLong().coerceAtLeast(0)
    handler.postDelayed({ markHealthy(attempt.hash, attempt.attemptId) }, delayMillis)
  }

  private fun recoveryTargetHash(
    ledger: Ledger,
    failedHash: String,
    verified: Map<String, BundleDropOtaResolver.VerifiedBundle>?,
    current: String? = if (verified == null) currentHash() else readPointerHash(CURRENT_POINTER),
    previous: String? = readPointerHash(PREVIOUS_POINTER),
  ): String? {
    return current?.takeIf { it != failedHash && isKnownGoodHash(ledger, it, verified) }
      ?: selectKnownGoodHash(ledger, failedHash, verified)?.takeIf { previous == it }
  }

  private fun completeRecovery(
    ledger: Ledger,
    recordCrashLoop: Boolean,
    verifiedBundles: Map<String, BundleDropOtaResolver.VerifiedBundle>?,
  ): StartupSelection {
    val failedHash = ledger.rollbackFailedHash ?: ledger.candidateHash
      ?: return StartupSelection(null)
    val crashCount = ledger.rollbackCrashCount
    val targetHash = recoveryTargetHash(ledger, failedHash, verifiedBundles)
    val target = targetHash?.let { bundleProof(it, verifiedBundles) }
    val recoveryTarget: String

    if (targetHash != null) {
      writePointer(CURRENT_POINTER, targetHash)
      deletePointer(PREVIOUS_POINTER)
      recoveryTarget = RECOVERY_PREVIOUS
    } else {
      deletePointer(CURRENT_POINTER)
      deletePointer(PREVIOUS_POINTER)
      recoveryTarget = RECOVERY_EMBEDDED
    }
    failpoint(FAIL_AFTER_RECOVERY_POINTER)

    val events = if (recordCrashLoop) {
      val event = RecoveryEvent(
        id = newId(),
        failedHash = failedHash,
        recoveryTarget = recoveryTarget,
        recoveredHash = targetHash,
        crashCount = crashCount,
        failedAt = nowMillis() / 1000,
      )
      (ledger.pendingRecoveryEvents + event).takeLast(MAX_PENDING_EVENTS)
    } else {
      ledger.pendingRecoveryEvents
    }
    persist(ledger.copy(
      phase = PHASE_RECOVERED,
      candidateHash = targetHash,
      candidateRuntimeVersion = target?.runtimeVersion,
      stableHash = targetHash,
      stableRuntimeVersion = target?.runtimeVersion,
      previousStableHash = null,
      previousStableRuntimeVersion = null,
      policy = null,
      reservedAttemptId = null,
      activeAttempt = null,
      lastHealthyAttemptId = null,
      quarantinedHashes = if (recordCrashLoop) {
        ledger.quarantinedHashes + failedHash
      } else {
        ledger.quarantinedHashes
      },
      pendingRecoveryEvents = events,
      rollbackFailedHash = null,
      rollbackCrashCount = 0,
      rollbackReason = null,
    ))
    failpoint(FAIL_AFTER_RECOVERED)
    return StartupSelection(bundlePath = target?.path)
  }

  private fun discardUnpublishedArm(
    ledger: Ledger,
    currentPath: String?,
    currentHash: String?,
    verifiedBundles: Map<String, BundleDropOtaResolver.VerifiedBundle>?,
  ): StartupSelection {
    val stableCurrentHash = currentHash?.takeIf { isKnownGoodHash(ledger, it, verifiedBundles) }
    deletePointer(PREVIOUS_POINTER)

    if (stableCurrentHash == null) {
      deletePointer(CURRENT_POINTER)
      persist(ledger.copy(
        phase = PHASE_IDLE,
        candidateHash = null,
        candidateRuntimeVersion = null,
        policy = null,
        reservedAttemptId = null,
        activeAttempt = null,
        lastHealthyAttemptId = null,
        rollbackFailedHash = null,
        rollbackCrashCount = 0,
        rollbackReason = null,
      ))
      return StartupSelection(null)
    }

    val stableRuntimeVersion = bundleProof(stableCurrentHash, verifiedBundles)?.runtimeVersion
    val previousStableHash = selectKnownGoodHash(ledger, stableCurrentHash, verifiedBundles)
    val previousStableRuntimeVersion = previousStableHash?.let {
      bundleProof(it, verifiedBundles)?.runtimeVersion
    }
    persist(ledger.copy(
      phase = PHASE_STABLE,
      candidateHash = stableCurrentHash,
      candidateRuntimeVersion = stableRuntimeVersion,
      stableHash = stableCurrentHash,
      stableRuntimeVersion = stableRuntimeVersion,
      previousStableHash = previousStableHash,
      previousStableRuntimeVersion = previousStableRuntimeVersion,
      policy = null,
      reservedAttemptId = null,
      activeAttempt = null,
      lastHealthyAttemptId = null,
      rollbackFailedHash = null,
      rollbackCrashCount = 0,
      rollbackReason = null,
    ))
    return StartupSelection(currentPath)
  }

  private fun recoverFromCorruptLedger(
    verifiedBundles: Map<String, BundleDropOtaResolver.VerifiedBundle>?,
  ): StartupSelection {
    val failedHash = if (verifiedBundles == null) currentHash()
    else readPointerHash(CURRENT_POINTER)?.takeIf(verifiedBundles::containsKey)
    deletePointer(CURRENT_POINTER)
    deletePointer(PREVIOUS_POINTER)
    val quarantined = failedHash?.let(::setOf) ?: emptySet()
    persist(Ledger(
      binaryIdentity = binaryIdentity,
      phase = PHASE_RECOVERED,
      quarantinedHashes = quarantined,
      legacyStateImported = true,
    ), replaceExisting = true)
    return StartupSelection(null)
  }

  private fun bundleProof(
    hash: String,
    verifiedBundles: Map<String, BundleDropOtaResolver.VerifiedBundle>?,
  ): BundleDropOtaResolver.VerifiedBundle? = if (verifiedBundles != null) verifiedBundles[hash]
    else BundleDropOtaResolver.verifyBundle(File(File(bundleDropRoot, "bundles"), hash), hash)

  private fun resetForBinaryChange(): StartupSelection {
    deletePointer(CURRENT_POINTER)
    deletePointer(PREVIOUS_POINTER)
    persist(
      Ledger(binaryIdentity = binaryIdentity, legacyStateImported = true),
      replaceExisting = true,
    )
    return StartupSelection(null)
  }

  private fun selectKnownGoodHash(
    ledger: Ledger,
    excludedHash: String?,
    verifiedFallbacks: Map<String, BundleDropOtaResolver.VerifiedBundle>? = null,
  ): String? {
    val candidates = listOfNotNull(ledger.stableHash, ledger.previousStableHash).distinct()
    return candidates.firstOrNull { hash ->
      hash != excludedHash && isKnownGoodHash(ledger, hash, verifiedFallbacks)
    }
  }

  private fun isKnownGoodHash(
    ledger: Ledger,
    hash: String,
    verifiedFallbacks: Map<String, BundleDropOtaResolver.VerifiedBundle>? = null,
  ): Boolean {
    val recordedRuntimeVersion = when (hash) {
      ledger.stableHash -> ledger.stableRuntimeVersion
      ledger.previousStableHash -> ledger.previousStableRuntimeVersion
      else -> null
    }
    return ledger.binaryIdentity == binaryIdentity &&
      !recordedRuntimeVersion.isNullOrBlank() &&
      hash !in ledger.quarantinedHashes &&
      hash !in ledger.revokedHashes &&
      recordedRuntimeVersion == expectedRuntimeVersion &&
      (if (verifiedFallbacks == null) {
        BundleDropOtaResolver.readBundleRuntimeVersion(bundleDropRoot, hash) == expectedRuntimeVersion
      } else {
        verifiedFallbacks[hash]?.runtimeVersion == expectedRuntimeVersion
      })
  }

  private fun isCurrentBundleEligible(
    ledger: Ledger,
    hash: String,
    recordedRuntimeVersion: String?,
  ): Boolean {
    return ledger.binaryIdentity == binaryIdentity &&
      !expectedRuntimeVersion.isNullOrBlank() &&
      recordedRuntimeVersion == expectedRuntimeVersion &&
      hash !in ledger.quarantinedHashes &&
      hash !in ledger.revokedHashes &&
      currentHash() == hash &&
      BundleDropOtaResolver.readBundleRuntimeVersion(bundleDropRoot, hash) == expectedRuntimeVersion
  }

  private fun readLedgerForProof(): Ledger {
    val base = ledgerFile().baseFile
    // AtomicFile.openRead may repair journals. Preview only committed bytes.
    val legacyBackup = File(base.path + ".bak")
    val committed = if (legacyBackup.isFile) legacyBackup else base
    val ledger = if (committed.isFile) ledgerFromJson(JSONObject(committed.readText()))
      else Ledger(binaryIdentity = binaryIdentity)
    if (ledger.binaryIdentity != binaryIdentity) throw IncompatibleLedgerException()
    return if (ledger.legacyStateImported) ledger else ledger.copy(
      quarantinedHashes = ledger.quarantinedHashes + readLegacyState(),
    )
  }

  private fun readLedgerWithLegacyImport(): Ledger {
    val file = ledgerFile()
    val ledger = if (!file.baseFile.exists() && !File(file.baseFile.path + ".new").exists()) {
      Ledger(binaryIdentity = binaryIdentity)
    } else {
      try {
        ledgerFromJson(JSONObject(String(file.readFully(), Charsets.UTF_8)))
      } catch (error: Exception) {
        throw CorruptLedgerException(error)
      }
    }
    if (ledger.binaryIdentity != binaryIdentity) throw IncompatibleLedgerException()
    if (ledger.legacyStateImported) return ledger

    val legacy = readLegacyState()
    val imported = ledger.copy(
      quarantinedHashes = ledger.quarantinedHashes + legacy,
      legacyStateImported = true,
    )
    return persist(imported)
  }

  private fun readLegacyState(): Set<String> {
    return try {
      val stateFile = File(bundleDropRoot, LEGACY_STATE)
      if (!stateFile.exists()) return emptySet()
      val json = JSONObject(stateFile.readText())
      val failedBundles = json.optJSONObject("failedBundles")
      val failed = mutableListOf<LegacyFailedHash>()
      failedBundles?.keys()?.forEach { hash ->
        if (isValidHash(hash)) {
          val timestamp = failedBundles.optJSONObject(hash)
            ?.optDouble("failedAt", Double.NaN)
            ?.takeIf { it.isFinite() && it >= 0 }
          failed.add(LegacyFailedHash(hash, timestamp))
        }
      }
      failed.sortedWith(
        compareByDescending<LegacyFailedHash> { it.failedAt != null }
          .thenByDescending { it.failedAt ?: Double.NEGATIVE_INFINITY }
          .thenBy { it.hash },
      ).take(MAX_LEGACY_FAILED_HASHES).mapTo(linkedSetOf()) { it.hash }
    } catch (_: Exception) {
      emptySet()
    }
  }

  private data class LegacyFailedHash(val hash: String, val failedAt: Double?)

  private fun persist(ledger: Ledger, replaceExisting: Boolean = false): Ledger {
    failpoint(FAIL_BEFORE_LEDGER_COMMIT)
    if (!replaceExisting) {
      val diskRevision = readPersistedRevision()
      check(diskRevision == ledger.revision) {
        "Startup recovery ledger changed before commit " +
          "(expected revision ${ledger.revision}, found $diskRevision)"
      }
    }
    val next = ledger.copy(revision = ledger.revision + 1)
    writeAtomic(ledgerFile(), ledgerJson(next).toString())
    return next
  }

  private fun readPersistedRevision(): Long {
    val file = ledgerFile()
    if (!file.baseFile.exists() && !File(file.baseFile.path + ".new").exists()) return 0
    return JSONObject(String(file.readFully(), Charsets.UTF_8)).getLong("revision")
  }

  private fun ledgerJson(ledger: Ledger): JSONObject {
    val json = JSONObject()
      .put("schemaVersion", PROTOCOL_VERSION)
      .put("revision", ledger.revision)
      .put("binaryIdentity", ledger.binaryIdentity)
      .put("phase", ledger.phase)
      .put("quarantinedHashes", JSONArray(ledger.quarantinedHashes.sorted()))
      .put("revokedHashes", JSONArray(ledger.revokedHashes.sorted()))
      .put("pendingRecoveryEvents", JSONArray(ledger.pendingRecoveryEvents.map(::eventJson)))
      .put("legacyStateImported", ledger.legacyStateImported)
      .put("rollbackCrashCount", ledger.rollbackCrashCount)
    ledger.reservedAttemptId?.let { json.put("reservedAttemptId", it) }
    ledger.candidateHash?.let { json.put("candidateHash", it) }
    ledger.candidateRuntimeVersion?.let { json.put("candidateRuntimeVersion", it) }
    ledger.stableHash?.let { json.put("stableHash", it) }
    ledger.stableRuntimeVersion?.let { json.put("stableRuntimeVersion", it) }
    ledger.previousStableHash?.let { json.put("previousStableHash", it) }
    ledger.previousStableRuntimeVersion?.let { json.put("previousStableRuntimeVersion", it) }
    ledger.rollbackFailedHash?.let { json.put("rollbackFailedHash", it) }
    ledger.rollbackReason?.let { json.put("rollbackReason", it) }
    ledger.lastHealthyAttemptId?.let { json.put("lastHealthyAttemptId", it) }
    ledger.policy?.let {
      json.put("policy", JSONObject()
        .put("maxCrashCount", it.maxCrashCount)
        .put("healthCheckMode", it.healthCheckMode)
        .put("healthyAfterSec", it.healthyAfterSec))
    }
    ledger.activeAttempt?.let {
      json.put("activeAttempt", attemptJson(it).put("processToken", it.processToken))
    }
    return json
  }

  private fun ledgerFromJson(json: JSONObject): Ledger {
    if (json.getInt("schemaVersion") != PROTOCOL_VERSION) {
      throw IllegalArgumentException("Unsupported startup recovery schema")
    }
    val policyJson = json.optionalObject("policy")
    val policy = policyJson?.let {
      RecoveryPolicy(
        maxCrashCount = it.getInt("maxCrashCount"),
        healthCheckMode = it.getString("healthCheckMode"),
        healthyAfterSec = it.getDouble("healthyAfterSec"),
      )
    }
    val attemptJson = json.optionalObject("activeAttempt")
    val attempt = attemptJson?.let {
      ActiveAttempt(
        hash = it.getString("hash"),
        attemptId = it.getString("attemptId"),
        processToken = it.getString("processToken"),
        unacknowledgedLaunchCount = it.getInt("unacknowledgedLaunchCount"),
      )
    }
    val events = json.requiredObjectList("pendingRecoveryEvents").map {
      require(it.getString("reason") == ROLLBACK_CRASH_LOOP) {
        "Invalid startup recovery event reason"
      }
      RecoveryEvent(
        id = it.getString("id"),
        failedHash = it.getString("failedHash"),
        recoveryTarget = it.getString("recoveryTarget"),
        recoveredHash = it.optionalString("recoveredHash"),
        crashCount = it.getInt("crashCount"),
        failedAt = it.getLong("failedAt"),
      )
    }
    return Ledger(
      revision = json.getLong("revision"),
      binaryIdentity = json.getString("binaryIdentity"),
      phase = json.getString("phase"),
      candidateHash = json.optionalString("candidateHash"),
      candidateRuntimeVersion = json.optionalString("candidateRuntimeVersion"),
      stableHash = json.optionalString("stableHash"),
      stableRuntimeVersion = json.optionalString("stableRuntimeVersion"),
      previousStableHash = json.optionalString("previousStableHash"),
      previousStableRuntimeVersion = json.optionalString("previousStableRuntimeVersion"),
      policy = policy,
      reservedAttemptId = json.optionalString("reservedAttemptId"),
      activeAttempt = attempt,
      lastHealthyAttemptId = json.optionalString("lastHealthyAttemptId"),
      quarantinedHashes = json.requiredHashSet("quarantinedHashes"),
      revokedHashes = json.requiredHashSet("revokedHashes"),
      pendingRecoveryEvents = events,
      legacyStateImported = json.getBoolean("legacyStateImported"),
      rollbackFailedHash = json.optionalString("rollbackFailedHash"),
      rollbackCrashCount = json.getInt("rollbackCrashCount"),
      rollbackReason = json.optionalString("rollbackReason"),
    ).also(::validateLedger)
  }

  private fun validateLedger(ledger: Ledger) {
    require(ledger.revision >= 0) { "Invalid startup recovery revision" }
    require(!ledger.binaryIdentity.isNullOrBlank()) { "Startup recovery ledger is missing its binary identity" }
    require(ledger.phase in setOf(
      PHASE_IDLE,
      PHASE_ARMED,
      PHASE_LAUNCHING,
      PHASE_STABLE,
      PHASE_ROLLBACK_REQUIRED,
      PHASE_RECOVERED,
    )) { "Invalid startup recovery phase" }
    ledger.candidateHash?.let(::requireHash)
    ledger.stableHash?.let(::requireHash)
    ledger.previousStableHash?.let(::requireHash)
    ledger.rollbackFailedHash?.let(::requireHash)
    ledger.activeAttempt?.let {
      requireHash(it.hash)
      require(it.attemptId.isNotBlank()) { "Active startup attempt is missing its ID" }
      require(it.processToken.isNotBlank()) { "Active startup attempt is missing its process token" }
      require(it.unacknowledgedLaunchCount >= 0) { "Invalid startup launch count" }
    }
    ledger.policy?.let {
      require(it.maxCrashCount >= 0) { "Invalid startup crash limit" }
      require(it.healthCheckMode == HEALTH_AUTO || it.healthCheckMode == HEALTH_MANUAL) {
        "Invalid startup health mode"
      }
      require(it.healthyAfterSec.isFinite() && it.healthyAfterSec >= 0) {
        "Invalid startup health delay"
      }
    }
    if (ledger.phase == PHASE_ARMED && (ledger.policy?.maxCrashCount ?: 0) > 0) {
      require(ledger.candidateHash != null && !ledger.reservedAttemptId.isNullOrBlank()) {
        "Armed startup candidate is missing its reserved attempt ID"
      }
    }
    if (ledger.phase == PHASE_LAUNCHING) {
      require(ledger.activeAttempt != null && ledger.reservedAttemptId == null) {
        "Launching startup candidate has invalid attempt state"
      }
    }
    require(ledger.rollbackReason == null || ledger.rollbackReason in setOf(
      ROLLBACK_CRASH_LOOP,
      ROLLBACK_REVOKED,
    )) { "Invalid startup rollback reason" }
    require(ledger.rollbackCrashCount >= 0) { "Invalid startup rollback crash count" }
    ledger.pendingRecoveryEvents.forEach { event ->
      require(event.id.isNotBlank()) { "Startup recovery event is missing its ID" }
      requireHash(event.failedHash)
      require(event.crashCount >= 0) { "Invalid startup recovery event crash count" }
      require(event.failedAt >= 0) { "Invalid startup recovery event timestamp" }
      require(
        (event.recoveryTarget == RECOVERY_EMBEDDED && event.recoveredHash == null) ||
          (event.recoveryTarget == RECOVERY_PREVIOUS &&
            event.recoveredHash?.let(::isValidHash) == true)
      ) { "Invalid startup recovery event target" }
    }
  }

  private fun attemptJson(attempt: ActiveAttempt): JSONObject = JSONObject()
    .put("hash", attempt.hash)
    .put("attemptId", attempt.attemptId)
    .put("status", PHASE_LAUNCHING)
    .put("unacknowledgedLaunchCount", attempt.unacknowledgedLaunchCount)

  private fun eventJson(event: RecoveryEvent): JSONObject {
    val json = JSONObject()
      .put("id", event.id)
      .put("failedHash", event.failedHash)
      .put("recoveryTarget", event.recoveryTarget)
      .put("crashCount", event.crashCount)
      .put("reason", "crash_loop")
      .put("failedAt", event.failedAt)
    event.recoveredHash?.let { json.put("recoveredHash", it) }
    return json
  }

  private fun externalPhase(phase: String): String = when (phase) {
    PHASE_ROLLBACK_REQUIRED -> PHASE_LAUNCHING
    else -> phase
  }

  private fun currentHash(): String? = BundleDropOtaResolver.readCurrentPointer(bundleDropRoot)
    ?.let(::hashFromBundlePath)

  private fun readPointerHash(name: String): String? {
    return try {
      val pointer = File(bundleDropRoot, name)
      if (!pointer.isFile) return null
      JSONObject(pointer.readText()).optString("hash", "").takeIf(::isValidHash)
    } catch (_: Exception) {
      null
    }
  }

  private fun hashFromBundlePath(path: String): String? = File(path).parentFile?.name?.takeIf(::isValidHash)

  private fun writePointer(name: String, hash: String) {
    requireHash(hash)
    bundleDropRoot.mkdirs()
    val json = JSONObject()
      .put("hash", hash)
      .put("updatedAt", isoTimestamp(nowMillis()))
    writeAtomic(AtomicFile(File(bundleDropRoot, name)), json.toString())
  }

  private fun deletePointer(name: String) {
    AtomicFile(File(bundleDropRoot, name)).delete()
  }

  private fun ledgerFile(): AtomicFile = AtomicFile(File(bundleDropRoot, RECOVERY_LEDGER))

  private fun isoTimestamp(timestampMillis: Long): String =
    SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
      timeZone = TimeZone.getTimeZone("UTC")
    }.format(Date(timestampMillis))

  private fun writeAtomic(file: AtomicFile, content: String) {
    file.baseFile.parentFile?.mkdirs()
    var stream: FileOutputStream? = null
    try {
      stream = file.startWrite()
      stream.write(content.toByteArray(Charsets.UTF_8))
      file.finishWrite(stream)
    } catch (error: Exception) {
      if (stream != null) file.failWrite(stream)
      throw error
    }
  }

  private fun JSONObject.optionalObject(key: String): JSONObject? {
    if (!has(key) || isNull(key)) return null
    return getJSONObject(key)
  }

  private fun JSONObject.optionalString(key: String): String? {
    if (!has(key) || isNull(key)) return null
    return getString(key)
  }

  private fun JSONObject.requiredHashSet(key: String): Set<String> {
    val array = getJSONArray(key)
    val values = linkedSetOf<String>()
    for (index in 0 until array.length()) {
      val value = array.getString(index)
      requireHash(value)
      require(values.add(value)) { "Startup recovery ledger contains duplicate $key entries" }
    }
    return values
  }

  private fun JSONObject.requiredObjectList(key: String): List<JSONObject> {
    val array = getJSONArray(key)
    return (0 until array.length()).map(array::getJSONObject)
  }

  private fun requireHash(hash: String) {
    require(isValidHash(hash)) { "Bundle hash must be a canonical lowercase SHA-256" }
  }

  private fun isValidHash(hash: String): Boolean = BUNDLE_HASH.matches(hash)

  private class CorruptLedgerException(cause: Throwable) : Exception(cause)
  private class IncompatibleLedgerException : Exception()

  companion object {
    const val PROTOCOL_VERSION = 1
    const val RECOVERY_LEDGER = "startup-recovery.json"
    const val FAIL_AFTER_ARMED = "after_armed"
    const val FAIL_AFTER_VERIFICATION = "after_verification"
    const val FAIL_BEFORE_LEDGER_COMMIT = "before_ledger_commit"
    const val FAIL_AFTER_PREVIOUS_POINTER = "after_previous_pointer"
    const val FAIL_AFTER_CURRENT_POINTER = "after_current_pointer"
    const val FAIL_AFTER_LAUNCH_PERSISTED = "after_launch_persisted"
    const val FAIL_AFTER_HEALTH_COMMITTED = "after_health_committed"
    const val FAIL_AFTER_ROLLBACK_REQUIRED = "after_rollback_required"
    const val FAIL_AFTER_RECOVERY_POINTER = "after_recovery_pointer"
    const val FAIL_AFTER_RECOVERED = "after_recovered"

    private const val CURRENT_POINTER = "current.json"
    private const val PREVIOUS_POINTER = "previous.json"
    private const val LEGACY_STATE = "state.json"
    private const val MAX_PENDING_EVENTS = 20
    private const val MAX_LEGACY_FAILED_HASHES = 20
    private const val HEALTH_AUTO = "auto"
    private const val HEALTH_MANUAL = "manual"
    private const val PHASE_IDLE = "idle"
    private const val PHASE_ARMED = "armed"
    private const val PHASE_LAUNCHING = "launching"
    private const val PHASE_STABLE = "stable"
    private const val PHASE_ROLLBACK_REQUIRED = "rollback_required"
    private const val PHASE_RECOVERED = "recovered"
    private const val RECOVERY_PREVIOUS = "previous"
    private const val RECOVERY_EMBEDDED = "embedded"
    private const val ROLLBACK_CRASH_LOOP = "crash_loop"
    private const val ROLLBACK_REVOKED = "revoked"
    private val BUNDLE_HASH = Regex("^[a-f0-9]{64}$")
    private val STORAGE_LOCK = Any()
  }
}

/** Process-scoped facade used by cold-start resolution and the React Native bridge. */
internal object BundleDropStartupRecovery {
  private val processToken = UUID.randomUUID().toString()

  @Volatile private var startupAttemptHash: String? = null
  @Volatile private var startupAttemptId: String? = null
  data class CapturedBundle(val path: String?)

  @Volatile private var startupSelectedHash: String? = null
  @Volatile private var startupBundle: CapturedBundle? = null
  @Volatile private var contentListenerInstalled = false
  @Volatile private var scheduledHealthAttemptKey: String? = null

  fun controller(context: Context): BundleDropStartupRecoveryController =
    BundleDropStartupRecoveryController(
      bundleDropRoot = File(context.filesDir, "bundle-drop"),
      processToken = processToken,
      binaryIdentity = BundleDropNativePaths.currentBinaryIdentity(context),
      expectedRuntimeVersion = BundleDropNativePaths.readEmbeddedRuntimeVersion(context),
    )

  fun selectForStartup(
    context: Context,
    select: () -> BundleDropStartupRecoveryController.StartupSelection = {
      controller(context).selectForStartup()
    },
  ): BundleDropStartupRecoveryController.StartupSelection {
    val selection = try {
      select()
    } catch (error: Exception) {
      Log.e("BundleDrop", "Startup recovery failed closed to the embedded bundle", error)
      BundleDropStartupRecoveryController.StartupSelection(null)
    }
    startupBundle = CapturedBundle(selection.bundlePath)
    startupAttemptHash = selection.attemptHash
    startupAttemptId = selection.attemptId
    startupSelectedHash = selection.bundlePath
      ?.let(::File)
      ?.parentFile
      ?.name
      ?.takeIf { it.matches(Regex("^[a-f0-9]{64}$")) }
    if (selection.attemptId != null) installContentAppearedListener(context)
    return selection
  }

  fun startupAttempt(): Pair<String, String>? {
    val hash = startupAttemptHash ?: return null
    val id = startupAttemptId ?: return null
    return hash to id
  }

  fun startupSelectedHash(): String? = startupSelectedHash

  fun capturedBundle(): CapturedBundle? = startupBundle

  fun clearStartupSelection() {
    startupBundle = null
    startupAttemptHash = null
    startupAttemptId = null
    startupSelectedHash = null
  }

  internal fun scheduleContentAppearedHealthOnce(
    hash: String,
    attemptId: String,
    schedule: () -> Unit,
  ): Boolean = synchronized(this) {
    val attemptKey = "$hash:$attemptId"
    if (scheduledHealthAttemptKey == attemptKey) return@synchronized false
    scheduledHealthAttemptKey = attemptKey
    schedule()
    true
  }

  private fun installContentAppearedListener(context: Context) {
    if (contentListenerInstalled) return
    synchronized(this) {
      if (contentListenerInstalled) return
      ReactMarker.addListener(object : ReactMarker.MarkerListener {
        override fun logMarker(name: ReactMarkerConstants, tag: String?, instanceKey: Int) {
          if (name == ReactMarkerConstants.CONTENT_APPEARED) {
            val (hash, attemptId) = startupAttempt() ?: return
            scheduleContentAppearedHealthOnce(hash, attemptId) {
              controller(context).scheduleContentAppearedHealth()
            }
          }
        }
      })
      contentListenerInstalled = true
    }
  }
}
