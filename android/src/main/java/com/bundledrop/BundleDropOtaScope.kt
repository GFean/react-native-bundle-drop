package com.bundledrop

import java.io.File
import org.json.JSONObject

internal val otaHashPattern = Regex("^[a-f0-9]{64}$")

internal fun JSONObject.stringOrNull(key: String): String? =
  (opt(key) as? String)?.trim()?.takeIf { it.isNotEmpty() }

internal fun JSONObject.copyFieldsFrom(source: JSONObject, vararg keys: String): JSONObject = apply {
  keys.forEach { key -> source.opt(key)?.let { put(key, it) } }
}

internal fun allowsNativeColdPromotion(config: BundleDropOtaStartupConfig?): Boolean =
  config?.enabled != false && config?.checkOnly != true

internal data class BundleDropOtaStartupConfig(
  val channel: String?,
  val waitMs: Long,
  val environment: String?,
  val policy: String,
  val enabled: Boolean,
  val checkOnly: Boolean,
  val delivery: JSONObject,
) {
  fun canCheck(channelName: String?): Boolean = waitMs > 0 && enabled &&
    channelName != null && environment != null && policy in setOf("immediate", "on-next-launch")

  companion object {
    fun parse(json: JSONObject): BundleDropOtaStartupConfig {
      require(json.opt("schemaVersion") == 1) { "Unsupported startup config schema" }
      val wait = (json.opt("waitMs") as? Number)?.toDouble()
      require(wait != null && wait in 0.0..Int.MAX_VALUE.toDouble() && wait % 1 == 0.0) {
        "Invalid startup wait"
      }
      val options = json.getJSONObject("options")
      val policy = options.getString("policy")
      require(policy in setOf("immediate", "on-next-launch", "manual")) { "Invalid startup policy" }
      val enabled = options.opt("enabled") as? Boolean ?: error("Invalid startup enablement")
      val checkOnly = options.opt("checkOnly") as? Boolean ?: error("Invalid startup checkOnly")
      require(json.isNull("channel") || json.stringOrNull("channel") != null) { "Invalid startup channel" }
      val delivery = JSONObject().copyFieldsFrom(json, "serverUrl", "project", "rollback", "runtimeDelivery")
      val serverUrl = delivery.stringOrNull("serverUrl") ?: error("Missing startup server URL")
      val parsed = BundleDropFileOps.validateHttpUrl(serverUrl)
      require(parsed.host.isNotBlank() && parsed.userInfo == null) { "Invalid startup server URL" }
      require(delivery.optJSONObject("project")?.stringOrNull("slug") != null) { "Missing startup project" }
      BundleDropOtaRecoveryPolicy.parse(delivery.getJSONObject("rollback"))
      return BundleDropOtaStartupConfig(
        json.stringOrNull("channel"), wait.toLong(), options.stringOrNull("environment"),
        policy, enabled, checkOnly, delivery,
      )
    }
  }
}

internal data class BundleDropOtaRecoveryPolicy(
  val maxCrashCount: Int,
  val healthCheckMode: String,
  val healthyAfterSec: Double,
) {
  fun toJson(): JSONObject = JSONObject()
    .put("maxCrashCount", maxCrashCount)
    .put("healthCheckMode", healthCheckMode)
    .put("healthyAfterSec", healthyAfterSec)

  companion object {
    fun parse(value: JSONObject): BundleDropOtaRecoveryPolicy {
      val count = (value.opt("maxCrashCount") as? Number)?.toDouble()
      val mode = value.getString("healthCheckMode")
      val delay = (value.opt("healthyAfterSec") as? Number)?.toDouble()
      require(count != null && count in 0.0..Int.MAX_VALUE.toDouble() && count % 1 == 0.0)
      require(mode == "auto" || mode == "manual")
      require(delay != null && delay.isFinite() && delay >= 0)
      return BundleDropOtaRecoveryPolicy(count.toInt(), mode, delay)
    }
  }
}

/** The revision and override share one atomically replaced file. Pending work dies with its revision. */
internal class BundleDropOtaScope(private val root: File) {
  data class Snapshot(val revision: Long, val override: String?, val suspended: Boolean) {
    fun channel(bakedChannel: String?): String? = if (suspended) null else override ?: bakedChannel
  }

  data class Pending(
    val binary: String,
    val runtime: String,
    val project: String,
    val channel: String,
    val revision: Long,
    val generation: Long?,
    val targetExpiresAt: Long?,
    val allowColdLaunch: Boolean,
    val info: JSONObject,
    val rollback: BundleDropOtaRecoveryPolicy,
  ) {
    val hash: String get() = info.getString("hash")

    fun matches(binary: String, runtime: String?, revision: Long, channel: String?): Boolean =
      this.binary == binary && this.runtime == runtime &&
        this.revision == revision && this.channel == channel

    fun isExpired(now: Long): Boolean = targetExpiresAt?.let { it <= now } == true

    fun isApprovedBy(decision: JSONObject): Boolean =
      decision.opt("action") == "INSTALL" && decision.opt("hash") == hash &&
        decision.opt("runtimeVersion") == runtime &&
        decision.otaDecisionGeneration() == generation

    fun toJson(): JSONObject = JSONObject()
      .put("schemaVersion", 1)
      .put("binary", binary)
      .put("runtime", runtime)
      .put("project", project)
      .put("channel", channel)
      .put("revision", revision)
      .put("generation", generation ?: JSONObject.NULL)
      .put("targetExpiresAt", targetExpiresAt ?: JSONObject.NULL)
      .put("allowColdLaunch", allowColdLaunch)
      .put("info", info)
      .put("rollback", rollback.toJson())
  }

  private val scopeFile = File(root, "ota-launch-scope.json")
  private val pendingFile = File(root, "ota-pending-update.json")

  fun hasPending(): Boolean = readPending() != null

  fun snapshot(): Snapshot {
    if (!scopeFile.exists()) return Snapshot(0L, null, false)
    val json = JSONObject(scopeFile.readText())
    require(json.opt("schemaVersion") == 1) { "Unsupported startup scope schema" }
    val revision = json.getLong("revision")
    require(revision >= 0)
    return Snapshot(revision, json.stringOrNull("override"), json.getBoolean("suspended"))
  }

  fun saveOverride(channel: String?): Snapshot {
    val existing = snapshot()
    if (channel == null && existing.override == null) return existing
    val next = existing.copy(override = channel, suspended = false)
    return if (next == existing) existing else saveNext(next)
  }

  fun suspendStartup() {
    val existing = snapshot()
    val next = existing.copy(override = null, suspended = true)
    if (next != existing) saveNext(next)
  }

  fun advance(): Snapshot = saveNext(snapshot())

  fun readPending(): Pending? {
    if (!pendingFile.exists()) return null
    return runCatching {
      val json = JSONObject(pendingFile.readText())
      require(json.getInt("schemaVersion") == 1)
      if (json.optBoolean("retired")) return null
      val info = json.getJSONObject("info")
      val pending = Pending(
        binary = json.getString("binary"), runtime = json.getString("runtime"), project = json.strictString("project"),
        channel = json.getString("channel"), revision = json.getLong("revision"),
        generation = if (json.isNull("generation")) null else json.getLong("generation"),
        targetExpiresAt = if (json.isNull("targetExpiresAt")) null else json.getLong("targetExpiresAt"),
        allowColdLaunch = json.getBoolean("allowColdLaunch"), info = info,
        rollback = BundleDropOtaRecoveryPolicy.parse(json.getJSONObject("rollback")),
      )
      require(otaHashPattern.matches(pending.hash) && pending.revision >= 0 && info.optBoolean("pendingApply"))
      require(info.optString("runtimeVersion") == pending.runtime && info.optString("channelName") == pending.channel)
      pending
    }.getOrNull()
  }

  fun savePending(pending: Pending) {
    BundleDropFileOps.writeUtf8Atomically(pendingFile, pending.toJson().toString())
  }

  fun isPending(pending: Pending): Boolean = readPending()?.toJson()?.toString() == pending.toJson().toString()

  /**
   * The caller serializes scope mutations. A result may retire only the automatic
   * stage it observed before resolving, so an overlapping newer operation survives.
   */
  fun retireSupersededPending(observed: Pending, decision: JSONObject): Boolean {
    if (!observed.allowColdLaunch || decision.opt("action") !in setOf("INSTALL", "NOOP", "ROLLBACK") ||
      decision.opt("reason") in setOf("EDGE_GENERATION_UNAVAILABLE", "EDGE_MANIFEST_UNAVAILABLE") ||
      observed.isApprovedBy(decision) || !isPending(observed)
    ) return false
    clearPending()
    return true
  }

  fun clearPending() {
    if (!pendingFile.exists()) return
    BundleDropFileOps.writeUtf8Atomically(pendingFile, JSONObject().put("schemaVersion", 1)
      .put("retired", true).toString())
  }

  private fun saveNext(snapshot: Snapshot): Snapshot {
    check(snapshot.revision < Long.MAX_VALUE) { "Startup scope revision exhausted" }
    val next = snapshot.copy(revision = snapshot.revision + 1)
    BundleDropFileOps.writeUtf8Atomically(
      scopeFile,
      JSONObject()
        .put("schemaVersion", 1)
        .put("revision", next.revision)
        .put("override", next.override ?: JSONObject.NULL)
        .put("suspended", next.suspended)
        .toString(),
    )
    // The revision already invalidates the previous candidate if clearing its file fails.
    runCatching { clearPending() }
    return next
  }
}
