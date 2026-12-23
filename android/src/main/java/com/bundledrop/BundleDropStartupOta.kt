package com.bundledrop

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.facebook.react.modules.network.OkHttpClientProvider
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

/** One launch decision. A completion at the deadline belongs to the running app, not its first load. */
internal class BundleDropLaunchDeadline<T>(waitMs: Long, private val clock: () -> Long) {
  private var expiresAt = clock() + waitMs
  private var chosen = false
  val result = BundleDropOtaCompletion<T?>()

  fun choose(candidate: T?): Boolean = synchronized(this) {
    if (chosen || (candidate != null && clock() >= expiresAt)) return false
    chosen = true
    result.complete(candidate)
    true
  }

  fun chooseFallbackAfter(pendingProof: Future<*>?) {
    if (result.isComplete()) return
    val wait = remainingMs()
    if (pendingProof != null && wait > 0) {
      try {
        pendingProof.get(wait, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
      } catch (_: Exception) {
        // The deadline timer remains responsible for releasing the launch independently.
      }
    }
    choose(null)
  }

  fun limitRemainingTime(waitMs: Long) = synchronized(this) {
    expiresAt = minOf(expiresAt, clock() + waitMs)
  }

  fun remainingMs(): Long = synchronized(this) { (expiresAt - clock()).coerceAtLeast(0) }

  fun hasTime(): Boolean = synchronized(this) { clock() < expiresAt }

  fun readyWithinWindow(verifiedAt: Long): Boolean = synchronized(this) { verifiedAt < expiresAt }
}

/** A single value and completion listeners, including on Android versions before API 24. */
internal class BundleDropOtaCompletion<T> {
  private data class Completed<T>(val value: T)

  private val ready = CountDownLatch(1)
  private var completed: Completed<T>? = null
  private val listeners = mutableListOf<(T) -> Unit>()

  fun complete(value: T) {
    val callbacks = synchronized(this) {
      check(completed == null)
      completed = Completed(value)
      ready.countDown()
      listeners.toList().also { listeners.clear() }
    }
    callbacks.forEach { it(value) }
  }

  fun await(): T {
    ready.await()
    return value()
  }

  fun value(): T = checkNotNull(synchronized(this) { completed }).value

  fun awaitFor(waitMs: Long): Boolean = ready.await(waitMs, TimeUnit.MILLISECONDS)

  fun isComplete(): Boolean = ready.count == 0L

  fun whenComplete(listener: (T) -> Unit) {
    val result = synchronized(this) {
      completed.also { if (it == null) listeners.add(listener) }
    }
    if (result != null) listener(result.value)
  }
}

internal fun verifiedStartedBundle(
  selectedPath: String?,
  local: Collection<BundleDropOtaResolver.VerifiedBundle>,
  pending: BundleDropOtaResolver.VerifiedBundle?,
): BundleDropOtaResolver.VerifiedBundle? {
  if (selectedPath == null) return null
  return pending?.takeIf { it.path == selectedPath }
    ?: local.firstOrNull { it.path == selectedPath }
}

internal class BundleDropStartupOta private constructor(private val context: Context) {
  private data class LocalLaunch(
    val active: BundleDropOtaResolver.VerifiedBundle?,
    val activeInfo: JSONObject?,
    val pointerHash: String?,
    val localProofs: Map<String, BundleDropOtaResolver.VerifiedBundle>,
    val verifiedAt: Long = SystemClock.elapsedRealtime(),
  ) {
    val activeHash: String? get() = active?.hash
  }

  private data class VerifiedPending(
    val pending: BundleDropOtaScope.Pending,
    val bundle: BundleDropOtaResolver.VerifiedBundle,
    val fallbacks: Map<String, BundleDropOtaResolver.VerifiedBundle>,
    val verifiedAt: Long = SystemClock.elapsedRealtime(),
  )

  private data class LaunchDecision(
    val candidate: VerifiedPending? = null,
    val rollback: StartupRollback? = null,
    val stageVerifiedCandidate: Boolean = false,
  )
  private data class Lease(val channel: String, val revision: Long)
  private data class StartupRollback(
    val lease: Lease,
    val binary: String,
    val runtime: String,
    val project: String,
    val hash: String,
    val reason: String,
    val generation: Long?,
  )
  private data class LaunchRun(
    val config: BundleDropOtaStartupConfig?,
    val snapshot: BundleDropOtaScope.Snapshot,
    val channel: String?,
    val runtime: String,
    val deadline: BundleDropLaunchDeadline<LaunchDecision>,
    val local: Future<LocalLaunch>,
    val pending: Future<VerifiedPending?>,
    val completion: BundleDropOtaCompletion<String?>,
    val checksNetwork: Boolean,
    val hasRecoveryWork: Boolean,
    var reconciledLocal: LocalLaunch? = null,
  )

  data class SelectedBundle(val path: String?)
  private data class CachedDecision(
    val lease: Lease,
    val config: JSONObject,
    val environment: String?,
    val value: JSONObject,
  )

  private val root = File(context.filesDir, "bundle-drop")
  private val bundleInfoFile = File(context.filesDir, "bundle-info.json")
  private val scope = BundleDropOtaScope(root)
  private val deliveryClient by lazy { OkHttpClientProvider.getOkHttpClient() }
  private val stateLock = Any()
  private val diagnostics = mutableListOf<JSONObject>()
  private val recentlyResolved = mutableListOf<CachedDecision>()
  private var sessionChannel: String? = null
  private var launchChannel: String? = null
  private var launchRevision: Long? = null
  private var startupStage: BundleDropOtaCompletion<JSONObject?>? = null
  private var launchRun: LaunchRun? = null
  private var startupTarget: String? = null
  private var startupPhase = "checking"
  private var launchDecided = false
  @Volatile private var startupLocalVerificationDeferred = false
  private var startupPending = false
  @Volatile var progress: ((JSONObject) -> Unit)? = null

  private val buildConfig by lazy {
    try {
      context.assets.open("bundle-drop/startup-config.json").use { input ->
        val bytes = ByteArray(64 * 1024 + 1)
        var offset = 0
        while (offset < bytes.size) {
          val read = input.read(bytes, offset, bytes.size - offset)
          if (read < 0) break
          offset += read
        }
        require(offset in 1 until bytes.size)
        BundleDropOtaStartupConfig.parse(JSONObject(strictUtf8(bytes.copyOf(offset))))
      }
    } catch (_: java.io.FileNotFoundException) {
      null
    } catch (_: Exception) {
      Log.w(TAG, "Ignoring invalid optional native OTA startup config")
      null
    }
  }

  private val controller get() = BundleDropStartupRecovery.controller(context)
  private val binary get() = BundleDropNativePaths.currentBinaryIdentity(context)
  private val runtime get() = BundleDropNativePaths.readEmbeddedRuntimeVersion(context)

  fun startForegroundStartup() {
    beginStartup(allowNetwork = true)
  }

  fun prepareForegroundStartup(onReady: Runnable): Boolean {
    val launch = beginStartup(allowNetwork = true, allowLocalWorker = true) ?: return false
    launch.completion.whenComplete { onReady.run() }
    launch.deadline.result.whenComplete { outcome ->
      android.os.Handler(android.os.Looper.getMainLooper()).post { selectLaunch(launch, outcome) }
    }
    return true
  }

  fun selectFromBundleLoader(onMainThread: Boolean): SelectedBundle? {
    val launch = beginStartup(allowNetwork = false) ?: return null
    if (onMainThread && launch.deadline.remainingMs() > MAX_SYNCHRONOUS_WAIT_MS) {
      launch.deadline.limitRemainingTime(MAX_SYNCHRONOUS_WAIT_MS)
      Log.w(TAG, "The host reached OTA bundle selection synchronously. Limiting its network wait.")
    }
    val decisionReady = runCatching { launch.deadline.result.awaitFor(launch.deadline.remainingMs()) }
      .getOrDefault(false)
    if (!decisionReady) launch.deadline.choose(null)
    return SelectedBundle(selectLaunch(launch, launch.deadline.result.value()))
  }

  private fun beginStartup(
    allowNetwork: Boolean,
    allowLocalWorker: Boolean = false,
  ): LaunchRun? = synchronized(stateLock) {
    if (launchDecided) return@synchronized launchRun
    launchDecided = true
    if (!BundleDropOtaPrefs.isOtaEnabled(context)) return@synchronized null
    val runtimeVersion = runtime ?: return@synchronized null
    // Binary migration only touches the small compatibility and recovery records.
    // It must finish before any read-only proof or delivery starts.
    BundleDropNativePaths.prepareBinary(context, runtimeVersion)
    val config = buildConfig
    val launchScope = runCatching { scope.snapshot() }.getOrElse {
      Log.w(TAG, "Ignoring invalid native OTA launch scope")
      return@synchronized null
    }
    val startupChannel = launchScope.channel(config?.channel)
    val eligible = config?.canCheck(startupChannel) == true
    val check = allowNetwork && eligible
    if (!allowNetwork && eligible) {
      Log.w(TAG, "The React host reached bundle selection without foreground OTA setup. Using local startup.")
    }
    val hasRecoveryWork = BundleDropOtaResolver.hasOtaState(root, context.filesDir)
    if (!check && !scope.hasPending() && !pendingRollbackFile.exists() &&
      !(allowLocalWorker && hasRecoveryWork)
    ) return@synchronized null
    if (check) {
      launchChannel = startupChannel
      launchRevision = launchScope.revision
      startupPending = true
      startupStage = BundleDropOtaCompletion()
    }
    val completion = BundleDropOtaCompletion<String?>()
    val wait = if (check) config!!.waitMs else MAX_SYNCHRONOUS_WAIT_MS
    val deadline = BundleDropLaunchDeadline<LaunchDecision>(wait, SystemClock::elapsedRealtime)
    val local = workers.submit<LocalLaunch> {
      val proof = controller.verifyStartupBundles()
      LocalLaunch(proof.active, readBundleInfo(), proof.pointerHash, proof.bundles)
    }
    val pendingProof = workers.submit<VerifiedPending?> {
      if (!allowsNativeColdPromotion(config)) return@submit null
      scope.readPending()?.takeIf {
        val channel = startupChannel ?: it.channel.takeIf { !launchScope.suspended }
        it.allowColdLaunch && it.matches(binary, runtimeVersion, launchScope.revision, channel)
      }?.let { runCatching { verifyPending(it) }.getOrNull() }
    }
    val authorityFetch = config?.delivery?.optJSONObject("runtimeDelivery")?.takeIf { check }
      ?.let { trust ->
        val lane = BundleDropOtaLane(config.delivery.getJSONObject("project").strictString("slug"),
          startupChannel!!, runtimeVersion)
        workers.submit<BundleDropOtaAuthority.VerifiedLane> {
          BundleDropOtaAuthority.fetch(trust, lane, root, deliveryClient, requests)
        }
      }
    val launch = LaunchRun(config, launchScope, startupChannel, runtimeVersion,
      deadline, local, pendingProof, completion, check, hasRecoveryWork)
    launchRun = launch
    timer.schedule({ deadline.choose(null) }, deadline.remainingMs(), TimeUnit.MILLISECONDS)
    if (check && config != null && startupChannel != null) {
      val lease = Lease(startupChannel, launchScope.revision)
      workers.execute { preflight(config, runtimeVersion, lease, launch, authorityFetch) }
    } else {
      workers.execute {
        runCatching { local.get(); pendingProof.get() }
        deadline.choose(null)
      }
    }
    launch
  }

  private fun selectLaunch(launch: LaunchRun, outcome: LaunchDecision?): String? = synchronized(launch) {
    if (launch.completion.isComplete()) return@synchronized launch.completion.value()
    var selected: String? = null
    try {
      selected = BundleDropStartupRecovery.selectForStartup(context) {
        val local = launch.reconciledLocal ?: if (launch.local.isDone) {
          runCatching { launch.local.get() }.getOrNull()
        } else null
        if (local == null || !launch.deadline.readyWithinWindow(local.verifiedAt)) {
          startupLocalVerificationDeferred = launch.hasRecoveryWork
          Log.w(TAG, "Native OTA startup did not finish local verification within the launch window.")
          return@selectForStartup BundleDropStartupRecoveryController.StartupSelection(null)
        }
        val candidate = if (launch.pending.isDone) runCatching {
          launch.pending.get()?.takeIf { launch.deadline.readyWithinWindow(it.verifiedAt) }
        }.getOrNull() else null
        val settled = settleLocalRecovery(launch, local)
        if (settled == null) {
          startupLocalVerificationDeferred = launch.hasRecoveryWork
          return@selectForStartup BundleDropStartupRecoveryController.StartupSelection(null)
        }
        val selectedProof = applyLaunchDecision(outcome, settled, candidate, launch)
        val verified = local.localProofs + listOfNotNull(selectedProof).associateBy { it.hash }
        controller.selectForStartup(verifiedBundles = verified)
      }.bundlePath
    } finally {
      launch.completion.complete(selected)
    }
    val config = launch.config
    val channel = launch.channel
    if (launch.checksNetwork && config != null && channel != null) {
      workers.execute {
        deliver(config.delivery, channel, launch.runtime, config.environment,
          selected?.let { File(it).parentFile?.name }, readBundleInfo()).reportActiveInstall()
      }
    }
    selected
  }

  private fun settleLocalRecovery(
    launch: LaunchRun,
    local: LocalLaunch,
    requireOpenWindow: Boolean = false,
  ): LocalLaunch? = synchronized(stateLock) {
    if (!BundleDropOtaPrefs.isOtaEnabled(context) ||
      scope.snapshot().revision != launch.snapshot.revision ||
      BundleDropOtaInstaller.readPointerHash(root) != local.pointerHash ||
      (requireOpenWindow && (!launch.deadline.hasTime() || launch.deadline.result.isComplete()))
    ) return@synchronized null

    // This step can finish recovery for the previous process. Only the final
    // selector records the new process's recovery attempt.
    val path = controller.selectForStartup(recordAttempt = false, verifiedBundles = local.localProofs).bundlePath
    val active = local.localProofs.values.firstOrNull { it.path == path }
    local.copy(active = active, pointerHash = BundleDropOtaInstaller.readPointerHash(root))
  }

  private fun preflight(
    config: BundleDropOtaStartupConfig,
    runtimeVersion: String,
    lease: Lease,
    launch: LaunchRun,
    authorityFetch: Future<BundleDropOtaAuthority.VerifiedLane>?,
  ) {
    val deadline = launch.deadline
    val completion = launch.completion
    var result: JSONObject? = null
    try {
      val proof = launch.local.get()
      if (!isCurrent(lease)) return
      val timely = synchronized(launch) {
        if (!deadline.hasTime() || deadline.result.isComplete()) return@synchronized null
        settleLocalRecovery(launch, proof, requireOpenWindow = true).also { launch.reconciledLocal = it }
      }
      if (!isCurrent(lease)) return
      val state = timely ?: run {
        if (deadline.hasTime() && !deadline.result.isComplete()) return
        // The actual host owns completion. Read its sealed result outside all
        // launch and scope locks before making decisions for a late transfer.
        val selectedPath = completion.await()
        val pending = if (launch.pending.isDone) runCatching { launch.pending.get()?.bundle }.getOrNull() else null
        val started = verifiedStartedBundle(selectedPath, proof.localProofs.values, pending)
        proof.copy(active = started, activeInfo = readBundleInfo(), pointerHash = started?.hash)
      }
      if (!isCurrent(lease)) return
      val observed = observeColdPending(config.delivery, lease, runtimeVersion)
      val delivery = deliver(config.delivery, lease.channel, runtimeVersion, config.environment,
        state.activeHash, state.activeInfo, { isCurrent(lease) }, ::startupDiagnostic,
        { work -> commitIfCurrent(lease, work) },
        generationRefreshBudgetMs = { if (deadline.result.isComplete()) 0 else deadline.remainingMs() },
        authorizeRefreshedInstall = !config.checkOnly)
      emit("startup", lease.channel, "checking", "Checking for updates…")
      val decision = delivery.resolve(reportHeartbeat = false, prefetchedAuthority = authorityFetch?.let { fetch ->
        {
          try {
            fetch.get()
          } catch (error: java.util.concurrent.ExecutionException) {
            throw (error.cause as? Exception ?: error)
          }
        }
      })
      if (decision == null) return
      retireSuperseded(lease, observed, decision)
      if (decision.opt("action") != "INSTALL") result = downloadResult(decision)
      if (decision.opt("action") == "ROLLBACK" && (!config.checkOnly || forcedRollback(decision.optString("reason")))) {
        finishOrRecordRollback(config.delivery, lease, runtimeVersion, state, decision, delivery, deadline, completion)
        return
      }
      if (decision.opt("reason") in setOf("EDGE_MANIFEST_UNAVAILABLE", "EDGE_GENERATION_UNAVAILABLE")) return
      if (config.checkOnly || decision.opt("action") != "INSTALL") {
        deadline.choose(LaunchDecision())
        return
      }
      if (!isCurrent(lease)) return
      val cached = if (observed?.isApprovedBy(decision) != true) null else {
        runCatching { launch.pending.get() }.getOrNull()?.takeIf { scope.isPending(it.pending) }
      }
      if (cached != null) {
        deadline.choose(LaunchDecision(candidate = cached))
        result = if (completion.await() == cached.bundle.path) status("upToDate").put("reason", "UP_TO_DATE")
        else status("staged").put("bundlePath", cached.bundle.path).put("hash", cached.bundle.hash)
        return
      }
      synchronized(stateLock) {
        startupTarget = decision.stringOrNull("hash")
        startupPhase = "downloading"
      }
      emit("startup", lease.channel, "downloading", "Downloading update…")
      val prepared = delivery.download(decision) { authorized -> retireSuperseded(lease, observed, authorized) }
      if (prepared.bundle == null) result = downloadResult(prepared.decision)
      if (prepared.decision.opt("action") == "ROLLBACK") {
        finishOrRecordRollback(config.delivery, lease, runtimeVersion, state, prepared.decision, delivery, deadline, completion)
        return
      }
      val bundle = prepared.bundle ?: run {
        deadline.choose(LaunchDecision())
        return
      }
      val pending = makePending(config.delivery, lease, runtimeVersion, prepared.decision, bundle, allowColdLaunch = true)
      val candidate = VerifiedPending(pending, bundle, controller.verifyKnownGoodBundles(state.active))
      if (!isCurrent(lease)) return
      deadline.choose(LaunchDecision(candidate, stageVerifiedCandidate = true))
      val launched = completion.await()
      if (launched == bundle.path) {
        result = status("upToDate").put("reason", "UP_TO_DATE")
      } else if (savePending(candidate.pending)) {
        result = status("staged").put("bundlePath", bundle.path).put("hash", bundle.hash)
      }
    } catch (_: Exception) {
      Log.w(TAG, "Native OTA preflight did not produce an eligible update")
    } finally {
      // An unresolved check (for example, an immediate offline error) still
      // allows the parallel pending proof to finish within this launch window.
      // An authoritative decision already sealed the result and returns immediately.
      deadline.chooseFallbackAfter(launch.pending.takeIf { allowsNativeColdPromotion(config) })
      synchronized(stateLock) {
        val current = runCatching { isCurrent(lease) }.getOrDefault(false)
        startupStage?.complete(if (current) result else null)
        startupPending = false
      }
      emit("startup", lease.channel, "idle")
    }
  }

  private fun finishOrRecordRollback(
    config: JSONObject,
    lease: Lease,
    runtimeVersion: String,
    state: LocalLaunch,
    decision: JSONObject,
    delivery: BundleDropOtaDelivery,
    deadline: BundleDropLaunchDeadline<LaunchDecision>,
    completion: BundleDropOtaCompletion<String?>,
  ) {
    val target = state.activeHash
    val rollback = target?.let {
      StartupRollback(lease, binary, runtimeVersion, config.getJSONObject("project").strictString("slug"),
        it, decision.stringOrNull("reason") ?: "ROLLBACK", decision.otaDecisionGeneration() ?: delivery.rollbackGeneration())
    }
    if (!deadline.choose(LaunchDecision(rollback = rollback)) && rollback != null) {
      completion.await()
      if (BundleDropStartupRecovery.startupSelectedHash() == target) {
        withRollbackGeneration(rollback) {
          commitIfCurrent(lease) { recordLateRollback(rollback) }
        }
      }
    }
  }

  private fun applyLaunchDecision(
    outcome: LaunchDecision?,
    local: LocalLaunch,
    localCandidate: VerifiedPending?,
    launch: LaunchRun,
  ): BundleDropOtaResolver.VerifiedBundle? {
    val launchScope = launch.snapshot
    val rollback = outcome?.rollback ?: if (outcome == null) {
      readPendingRollback(launchScope, launch.channel, local.pointerHash)
    } else null
    if (rollback != null) {
      val forced = forcedRollback(rollback.reason)
      val fallbacks = if (forced) emptyMap() else local.localProofs
      var selected: BundleDropOtaResolver.VerifiedBundle? = null
      val applied = runCatching {
        withRollbackGeneration(rollback) {
          synchronized(stateLock) {
            if (scope.snapshot().revision != launchScope.revision ||
              !BundleDropOtaPrefs.isOtaEnabled(context)
            ) return@synchronized false
            val pointer = BundleDropOtaInstaller.readPointerHash(root)
            if (pointer != rollback.hash && !(local.pointerHash == rollback.hash && pointer == local.activeHash)) {
              return@synchronized false
            }
            val result = controller.rollbackStartupBundle(forced, fallbacks)
            selected = result.hash?.let(fallbacks::get)
            if (result.rolledBack) {
              runCatching { scope.clearPending() }
              pendingRollbackFile.delete()
            }
            result.rolledBack
          }
        }
      }.getOrDefault(false)
      if (applied) return selected
    }
    if (!allowsNativeColdPromotion(launch.config)) return null
    val candidate = outcome?.candidate ?: localCandidate?.takeIf { outcome == null }
      ?: return null
    val activation = runCatching {
      withCurrentGeneration(candidate.pending) {
        synchronized(stateLock) {
          if (scope.snapshot().revision != candidate.pending.revision ||
            !BundleDropOtaPrefs.isOtaEnabled(context) ||
            candidate.pending.isExpired(System.currentTimeMillis()) ||
            (outcome?.stageVerifiedCandidate == true && !launch.deadline.hasTime())
          ) return@synchronized false
          if (outcome?.stageVerifiedCandidate == true) scope.savePending(candidate.pending)
          activateLocked(candidate)
        }
      }
    }.getOrDefault(false)
    if (!activation) Log.w(TAG, "Pending native OTA failed startup revalidation")
    return candidate.bundle.takeIf { activation }
  }

  fun configureSession(request: JSONObject): String = synchronized(stateLock) {
    val requested = request.strictString("channelName")
    val explicit = request.optBoolean("explicitChannel")
    val saved = scope.snapshot()
    val effective = saved.channel(buildConfig?.channel)
    val selected = if (explicit) requested else saved.override ?: requested
    val enabled = request.optBoolean("enabled", true)
    val wasEnabled = BundleDropOtaPrefs.isOtaEnabled(context)
    if (!enabled && wasEnabled) scope.advance()
    if (enabled != wasEnabled) BundleDropOtaPrefs.writeOtaEnabled(context, enabled)
    if (effective != null && effective != selected) {
      scope.suspendStartup()
    }
    if (sessionChannel != null && sessionChannel != selected) scope.advance()
    sessionChannel = selected
    val startupOwned = enabled && launchChannel == selected && launchRevision == scope.snapshot().revision
    JSONObject().put("startupCheckOwned", startupOwned)
      .put("startupChannel", if (explicit) null else saved.override)
      .put("startupLocalVerificationDeferred", startupLocalVerificationDeferred)
      .put("startupPending", startupOwned && startupPending)
      .put("startupPhase", startupPhase.takeIf { startupOwned && startupPending })
      .put("diagnostics", JSONArray(diagnostics.toList())).toString().also { diagnostics.clear() }
  }

  fun capturedBundleForSession(): BundleDropStartupRecovery.CapturedBundle? = synchronized(stateLock) {
    if (sessionChannel != null) BundleDropStartupRecovery.capturedBundle() else null
  }

  fun setOverride(channelName: String?) = synchronized(stateLock) {
    val normalized = channelName?.trim()
    require(normalized == null || normalized.isNotEmpty()) { "Invalid startup OTA channel" }
    val before = scope.snapshot()
    if (scope.saveOverride(normalized) == before) return@synchronized false
    recentlyResolved.clear()
    true
  }

  fun setSessionChannel(channelName: String) = synchronized(stateLock) {
    val normalized = channelName.trim()
    require(normalized.isNotEmpty()) { "Invalid OTA session channel" }
    if (sessionChannel == normalized) return@synchronized
    if (sessionChannel != null || (launchChannel != null && launchChannel != normalized)) scope.advance()
    sessionChannel = normalized
    recentlyResolved.clear()
  }

  fun resolve(request: JSONObject): String {
    val lease = capture(request)
    val events = mutableListOf<JSONObject>()
    val runtimeVersion = runtime ?: return reply("decision", JSONObject.NULL, lease.revision, events)
    val config = request.getJSONObject("config")
    val observed = observeColdPending(config, lease, runtimeVersion)
    emit("bridge", lease.channel, "checking", "Checking for updates…")
    val result = bridgeDelivery(request, lease, runtimeVersion, events::add).resolve(reportHeartbeat = true)
    val accepted = synchronized(stateLock) {
      if (!isCurrent(lease)) null
      else result?.also {
        retireSuperseded(lease, observed, it)
        if (recentlyResolved.size >= 8) recentlyResolved.removeAt(0)
        recentlyResolved.add(CachedDecision(lease, config, request.stringOrNull("environment"), it))
      }
    }
    return reply("decision", accepted ?: JSONObject.NULL, lease.revision, events)
  }

  fun stage(request: JSONObject): String {
    val lease = capture(request)
    val events = mutableListOf<JSONObject>()
    val runtimeVersion = runtime ?: return reply("result", status("incompatible"), lease.revision, events)
    val config = request.getJSONObject("config")
    val delivery = bridgeDelivery(request, lease, runtimeVersion, events::add)
    val supplied = request.optJSONObject("decision")
    if (supplied != null) verifyBridgedDecision(request, lease, supplied)
    val joined = synchronized(stateLock) {
      startupStage?.takeIf {
        val config = buildConfig
        startupPending && launchChannel == lease.channel && launchRevision == lease.revision &&
          config?.checkOnly == false && config.environment == request.stringOrNull("environment") &&
          (supplied == null || (startupTarget != null && startupTarget == supplied.stringOrNull("hash"))) &&
          sameJson(config.delivery, request.optJSONObject("config"))
      }
    }
    joined?.await()?.let { return reply("result", it, lease.revision, events) }
    // A manual bundle-list selection is not a new authority decision.
    val observed = if (supplied != null && request.isNull("scopeRevision")) null
      else observeColdPending(config, lease, runtimeVersion)
    val decision = supplied ?: delivery.resolve(reportHeartbeat = true) ?: throw BundleDropOtaResolveException()
    if (!isCurrent(lease)) return reply("result", status("disabled"), lease.revision, events)
    if (supplied == null) retireSuperseded(lease, observed, decision)
    if (decision.opt("action") == "INSTALL") emit("bridge", lease.channel, "downloading", "Downloading update…")
    val prepared = delivery.download(decision) { authorized -> retireSuperseded(lease, observed, authorized) }
    val installed = prepared.bundle
    val result = if (installed == null) downloadResult(prepared.decision) else {
      val allowColdLaunch = request.optBoolean("allowColdLaunch", request.opt("policy") != "manual")
      val pending = makePending(config, lease, runtimeVersion, prepared.decision, installed, allowColdLaunch)
      if (savePending(pending)) status("staged").put("bundlePath", installed.path).put("hash", installed.hash)
      else status("disabled")
    }
    return reply("result", result, lease.revision, events)
  }

  fun staged(): String? {
    val pending = synchronized(stateLock) {
      val saved = scope.snapshot()
      val candidate = scope.readPending() ?: return@synchronized null
      candidate.takeIf { it.matches(binary, runtime, saved.revision, sessionChannel ?: saved.channel(buildConfig?.channel)) }
    } ?: return null
    return runCatching {
      withCurrentGeneration(pending) {
        synchronized(stateLock) {
          if (!isCurrent(Lease(pending.channel, pending.revision)) || !scope.isPending(pending) ||
            pending.isExpired(System.currentTimeMillis())
          ) return@synchronized null
          val path = File(File(File(root, "bundles"), pending.hash), "main.jsbundle")
          if (!path.isFile) null else JSONObject().put("bundlePath", path.absolutePath).put("info", pending.info).toString()
        }
      }
    }.getOrNull()
  }

  fun activate(hash: String): Boolean {
    val pending = synchronized(stateLock) {
      scope.readPending()?.takeIf { it.hash == hash }
    } ?: return false
    val candidate = verifyPending(pending) ?: return false
    return withCurrentGeneration(pending) {
      synchronized(stateLock) {
        if (!isCurrent(Lease(pending.channel, pending.revision))) return@synchronized false
        activateLocked(candidate)
      }
    }
  }

  private fun activateLocked(candidate: VerifiedPending): Boolean {
    val pending = candidate.pending
    if (!scope.isPending(pending) || pending.isExpired(System.currentTimeMillis())) return false
    val policy = pending.rollback
    val info = JSONObject(pending.info.toString())
    val previous = readBundleInfo()
    if (previous != null) info.copyFieldsFrom(previous, "lastInstalledReportedHash", "installedReportedHashes")
    BundleDropFileOps.writeUtf8Atomically(bundleInfoFile, info.toString())
    try {
      controller.activateVerifiedCandidate(
        candidate.bundle, policy.maxCrashCount, policy.healthCheckMode, policy.healthyAfterSec, candidate.fallbacks,
      )
    } catch (error: Exception) {
      runCatching {
        if (previous == null) bundleInfoFile.delete()
        else BundleDropFileOps.writeUtf8Atomically(bundleInfoFile, previous.toString())
      }
      throw error
    }
    // A clear failure after the pointer commit cannot undo the activation.
    runCatching { scope.clearPending() }
    return true
  }

  private fun verifyPending(pending: BundleDropOtaScope.Pending): VerifiedPending? {
    val bundleDir = File(File(root, "bundles"), pending.hash)
    val verified = BundleDropOtaResolver.verifyBundle(bundleDir, pending.hash)
      ?.takeIf { it.runtimeVersion == pending.runtime } ?: return null
    return VerifiedPending(pending, verified, controller.verifyKnownGoodBundles())
  }

  private fun makePending(
    config: JSONObject,
    lease: Lease,
    runtimeVersion: String,
    decision: JSONObject,
    bundle: BundleDropOtaResolver.VerifiedBundle,
    allowColdLaunch: Boolean,
  ): BundleDropOtaScope.Pending {
    val info = JSONObject()
      .put("hash", bundle.hash)
      .put("channelName", lease.channel)
      .put("platform", "android")
      .put("installedAt", otaTimestamp())
      .put("pendingApply", true)
      .put("runtimeVersion", runtimeVersion)
      .copyFieldsFrom(bundle.manifest, "version")
    val metadata = runCatching { JSONObject(File(File(bundle.path).parentFile, "metadata-android.json").readText()) }.getOrNull()
    metadata?.let { info.copyFieldsFrom(it, "bundleVersion", "version") }
    info.copyFieldsFrom(decision, "bundleVersion", "version")
    return BundleDropOtaScope.Pending(
      binary, runtimeVersion, config.getJSONObject("project").strictString("slug"), lease.channel, lease.revision,
      decision.otaDecisionGeneration(),
      decision.optJSONObject("runtimeDelivery")?.stringOrNull("targetExpiresAt")?.let(BundleDropOtaAuthority::timestamp),
      allowColdLaunch, info, BundleDropOtaRecoveryPolicy.parse(config.getJSONObject("rollback")),
    )
  }

  private fun <T> withCurrentGeneration(pending: BundleDropOtaScope.Pending, action: () -> T): T {
    val expected = pending.generation ?: return action()
    val lane = BundleDropOtaLane(pending.project, pending.channel, pending.runtime)
    return BundleDropOtaAuthority.withGeneration(root, lane, expected, action)
  }

  private fun savePending(pending: BundleDropOtaScope.Pending): Boolean {
    return withCurrentGeneration(pending) {
      synchronized(stateLock) {
        if (!isCurrent(Lease(pending.channel, pending.revision)) ||
          pending.isExpired(System.currentTimeMillis())
        ) return@synchronized false
        scope.savePending(pending)
        true
      }
    }
  }

  private fun observeColdPending(config: JSONObject, lease: Lease, runtime: String): BundleDropOtaScope.Pending? =
    synchronized(stateLock) {
      val project = config.getJSONObject("project").strictString("slug")
      scope.readPending()?.takeIf {
        it.project == project && it.allowColdLaunch && it.matches(binary, runtime, lease.revision, lease.channel)
      }
    }

  private fun retireSuperseded(lease: Lease, observed: BundleDropOtaScope.Pending?, decision: JSONObject) {
    if (observed == null) return
    val retire = {
      synchronized(stateLock) {
        if (isCurrent(lease)) scope.retireSupersededPending(observed, decision)
      }
    }
    val generation = decision.otaDecisionGeneration()
    if (generation == null) retire() else BundleDropOtaAuthority.withGeneration(
      root, BundleDropOtaLane(observed.project, observed.channel, observed.runtime), generation, retire,
    )
  }

  private fun capture(request: JSONObject): Lease = synchronized(stateLock) {
    val channel = request.strictString("channelName")
    require(sessionChannel == channel) { "OTA session channel changed" }
    Lease(channel, scope.snapshot().revision)
  }

  private fun isCurrent(lease: Lease): Boolean = synchronized(stateLock) {
    scope.snapshot().revision == lease.revision &&
      (sessionChannel ?: launchChannel) == lease.channel && BundleDropOtaPrefs.isOtaEnabled(context)
  }

  private fun commitIfCurrent(lease: Lease, commit: () -> Unit): Boolean = synchronized(stateLock) {
    if (!isCurrent(lease)) return@synchronized false
    commit()
    true
  }

  private fun verifyBridgedDecision(request: JSONObject, lease: Lease, decision: JSONObject) {
    val suppliedRevision = (request.opt("scopeRevision") as? Number)?.toLong()
    val trusted = synchronized(stateLock) {
      suppliedRevision == lease.revision && recentlyResolved.any {
        it.lease == lease && it.environment == request.stringOrNull("environment") &&
          sameJson(it.config, request.optJSONObject("config")) && sameJson(it.value, decision)
      }
    }
    val legacyList = suppliedRevision == null && request.getJSONObject("config").isNull("runtimeDelivery") &&
      decision.opt("action") == "INSTALL" && decision.opt("mode") == "full" &&
      decision.isNull("runtimeDelivery") && decision.isNull("privateTargetingGeneration") &&
      decision.isNull("scopedOriginGeneration") &&
      decision.isNull("patchSet") && decision.opt("channelName") == lease.channel
    require(trusted || legacyList) { "OTA decision is stale or did not come from this session" }
  }

  private fun sameJson(left: Any?, right: Any?): Boolean = when {
    left is JSONObject && right is JSONObject -> left.length() == right.length() &&
      left.keys().asSequence().all { right.has(it) && sameJson(left.opt(it), right.opt(it)) }
    left is JSONArray && right is JSONArray -> left.length() == right.length() &&
      (0 until left.length()).all { sameJson(left.opt(it), right.opt(it)) }
    left is Number && right is Number -> left.toDouble() == right.toDouble()
    else -> left == right
  }

  private fun bridgeDelivery(
    request: JSONObject, lease: Lease, runtimeVersion: String, diagnostic: (JSONObject) -> Unit,
  ): BundleDropOtaDelivery = deliver(
    request.getJSONObject("config"), lease.channel, runtimeVersion, request.stringOrNull("environment"),
    BundleDropStartupRecovery.startupSelectedHash(), readBundleInfo(), { isCurrent(lease) }, diagnostic,
    { work -> commitIfCurrent(lease, work) },
    if (request.optBoolean("automatic")) ({ 2_000L }) else null,
    !request.optBoolean("checkOnly"),
  )

  private fun deliver(
    config: JSONObject,
    channel: String,
    runtimeVersion: String,
    environment: String?,
    currentHash: String?,
    info: JSONObject?,
    allowOrigin: () -> Boolean = { true },
    diagnostic: (JSONObject) -> Unit = {},
    commitWhileCurrent: (() -> Unit) -> Boolean = { it(); true },
    generationRefreshBudgetMs: (() -> Long)? = null,
    authorizeRefreshedInstall: Boolean = true,
  ): BundleDropOtaDelivery {
    return BundleDropOtaDelivery(root, config, channel, runtimeVersion, environment, controller, requests,
      deliveryClient, currentHash, info, allowOrigin, diagnostic, commitWhileCurrent,
      generationRefreshBudgetMs = generationRefreshBudgetMs,
      authorizeRefreshedInstall = authorizeRefreshedInstall)
  }

  private fun readBundleInfo(): JSONObject? = runCatching { JSONObject(bundleInfoFile.readText()) }.getOrNull()

  private val pendingRollbackFile get() = File(root, "ota-startup-rollback.json")

  private fun recordLateRollback(rollback: StartupRollback) {
    BundleDropFileOps.writeUtf8Atomically(pendingRollbackFile, JSONObject()
      .put("binary", rollback.binary).put("runtime", rollback.runtime).put("project", rollback.project)
      .put("revision", rollback.lease.revision).put("channel", rollback.lease.channel)
      .put("hash", rollback.hash).put("reason", rollback.reason)
      .put("generation", rollback.generation ?: JSONObject.NULL).toString())
  }

  private fun readPendingRollback(
    snapshot: BundleDropOtaScope.Snapshot,
    channel: String?,
    hash: String?,
  ): StartupRollback? = runCatching {
    val rollback = JSONObject(pendingRollbackFile.readText())
    if (hash == null || channel == null || rollback.opt("binary") != binary || rollback.opt("runtime") != runtime ||
      rollback.optLong("revision", -1L) != snapshot.revision || rollback.opt("hash") != hash ||
      rollback.opt("channel") != channel
    ) return@runCatching null
    StartupRollback(Lease(channel, snapshot.revision), rollback.strictString("binary"), rollback.strictString("runtime"),
      rollback.strictString("project"), hash, rollback.strictString("reason"),
      if (rollback.isNull("generation")) null else rollback.safeInteger("generation"))
  }.getOrNull()

  private fun <T> withRollbackGeneration(rollback: StartupRollback, commit: () -> T): T {
    val expected = rollback.generation ?: return commit()
    val lane = BundleDropOtaLane(rollback.project, rollback.lease.channel, rollback.runtime)
    return BundleDropOtaAuthority.withGeneration(root, lane, expected, commit)
  }

  private fun forcedRollback(reason: String): Boolean = reason in setOf(
    "CURRENT_REVOKED_NO_COMPATIBLE_TARGET", "CURRENT_REVOKED_NO_SAFE_TARGET", "CURRENT_REVOKED_ORIGIN_UNAVAILABLE",
  )

  private fun startupDiagnostic(event: JSONObject) {
    val listener = synchronized(stateLock) {
      progress.also {
        if (it == null || sessionChannel == null) {
          if (diagnostics.size >= 30) diagnostics.removeAt(0)
          diagnostics.add(event)
        }
      }.takeIf { sessionChannel != null }
    }
    listener?.invoke(JSONObject().put("source", "startup").put("channelName", launchChannel)
      .put("phase", startupPhase).put("diagnostics", JSONArray(listOf(event))))
  }

  private fun emit(source: String, channel: String, phase: String, status: String? = null) {
    progress?.invoke(JSONObject().put("source", source).put("channelName", channel)
      .put("phase", phase).put("status", status))
  }

  private fun status(name: String): JSONObject = JSONObject().put("status", name)

  private fun downloadResult(decision: JSONObject): JSONObject = when {
    decision.optBoolean("incompatible") -> status("incompatible")
    decision.opt("action") == "ROLLBACK" -> status("rollback").copyFieldsFrom(decision, "reason")
    else -> status("upToDate").copyFieldsFrom(decision, "reason", "skippedFailedBundle", "skippedHash")
  }

  private fun reply(key: String, value: Any, revision: Long, events: List<JSONObject>): String =
    JSONObject().put(key, value).put("scopeRevision", revision).put("diagnostics", JSONArray(events)).toString()

  companion object {
    private const val TAG = "BundleDrop"
    private const val MAX_SYNCHRONOUS_WAIT_MS = 2_000L
    private val workers = Executors.newCachedThreadPool()
    internal val requests = Executors.newFixedThreadPool(4)
    private val timer = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var shared: BundleDropStartupOta? = null

    fun get(context: Context): BundleDropStartupOta = shared ?: synchronized(this) {
      shared ?: BundleDropStartupOta(context.applicationContext).also { shared = it }
    }

    fun runOnWorker(action: () -> Unit) {
      workers.execute(action)
    }
  }
}
