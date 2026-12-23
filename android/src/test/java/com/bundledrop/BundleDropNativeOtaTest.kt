package com.bundledrop

import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class BundleDropNativeOtaTest {
  @get:Rule val temp = TemporaryFolder()

  @Test
  fun `authorization uses canonical path only for supported directory servers`() {
    val staging = "https://api-staging.bundledrop.app"
    val production = "https://api.bundledrop.app"
    val custom = "https://custom.example.test/service"
    val authorize = "artifacts/authorize"
    assertEquals("$staging/projects/demo-app/ota/$authorize", otaPostUrl("$staging/", "demo-app", authorize, true))
    assertEquals("$staging/ota/$authorize/demo-app", otaPostUrl("$staging/", "demo-app", authorize, true, staging))
    assertEquals("$custom/projects/demo-app/ota/$authorize", otaPostUrl(custom, "demo-app", authorize, true, staging))
    assertEquals("$production/ota/$authorize/demo-app", otaPostUrl(production, "demo-app", authorize, true))
    assertEquals("$production:443/ota/$authorize/demo-app", otaPostUrl("$production:443", "demo-app", authorize, true))
    assertEquals("$custom/projects/demo-app/ota/$authorize", otaPostUrl(custom, "demo-app", authorize, true))
    assertEquals("$staging.example.test/projects/demo-app/ota/$authorize",
      otaPostUrl("$staging.example.test", "demo-app", authorize, true))
    assertEquals("$production/projects/demo-app/ota/$authorize", otaPostUrl(production, "demo-app", authorize, false))
    assertEquals("$production/projects/demo%2Fapp/ota/$authorize", otaPostUrl(production, "demo/app", authorize, true))
    for (path in listOf("resolve", "manual/authorize", "patch/apply-failure", "active-install")) {
      assertEquals("$production/projects/demo-app/ota/$path", otaPostUrl(production, "demo-app", path, true))
    }
  }

  @Test
  fun `private targeting preserves worker decisions and scopes availability fallback`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val identity = fixture.getJSONObject("identity")
    val runtime = identity.getString("runtimeVersion")
    val lane = fixture.getJSONObject("platforms").getJSONObject("android").getJSONObject("privateTargeting")
    val envelope = "\n$lane\n"
    val envelopeHash = BundleDropRuntimeCrypto.sha256String(envelope)
    val hash = fixture.getJSONObject("expected").getJSONObject("full").getString("targetHash")
    val work = Executors.newFixedThreadPool(2)
    try {
      for (scenario in listOf("match", "nonmatch", "rejected", "unavailable",
        "legacy-install", "legacy-noop", "malformed-ack", "different-channel")) {
        val root = temp.newFolder(scenario)
        File(root, "user-properties.json").writeText("""{"properties":{"group":"$scenario"}}""")
        val paths = java.util.Collections.synchronizedList(mutableListOf<String>())
        val client = clientWith { request ->
          val path = request.url.encodedPath.substringAfter("/ota/", request.url.encodedPath)
          paths.add(path)
          when {
            path.endsWith("publisher-lease.json") -> 200 to fixture.getJSONObject("lease").toString()
            path.endsWith("current.json") -> 200 to envelope
            path == "artifacts/authorize" -> {
              assertEquals("api.example.test", request.url.host)
              assertEquals("fixture-key", request.header("x-api-key"))
              val payload = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
              assertTrue(payload.getBoolean("edgeResolve"))
              assertEquals(9L, payload.getLong("generation"))
              assertEquals(1L, payload.getLong("privateTargetingBindingVersion"))
              assertEquals(1L, payload.getLong("privateTargetingEnvelopeVersion"))
              assertEquals(envelopeHash, payload.getString("manifestEnvelopeSha256"))
              assertEquals(fixture.getString("manifestAccessId"), payload.getString("manifestAccessId"))
              assertEquals(scenario, payload.getJSONObject("currentUserProperties").getString("group"))
              assertFalse(payload.has("targetHash"))
              when (scenario) {
                "rejected" -> 403 to """{"error":"PRIVATE_TARGETING_SCOPE_DENIED"}"""
                "unavailable" -> 503 to "{}"
                "match", "legacy-install", "malformed-ack" -> {
                  val response = JSONObject().put("action", "INSTALL").put("mode", "full")
                    .put("target", JSONObject().put("bundleHash", hash).put("runtimeVersion", runtime)
                      .put("manifestUrl", "https://cdn.example.test/manifest.json")
                      .put("downloadUrl", "https://cdn.example.test/full.zip"))
                  response.put("privateTargetingBindingVersion", 1)
                  if (scenario == "match") response.put("privateTargetingEnvelopeVersion", 1)
                  if (scenario == "malformed-ack") response.put("privateTargetingEnvelopeVersion", "1")
                  200 to response.toString()
                }
                "legacy-noop" -> 200 to """{"action":"NOOP","reason":"TARGETING_NOT_MATCHED"}"""
                else -> 200 to """{"action":"NOOP","reason":"TARGETING_NOT_MATCHED","privateTargetingBindingVersion":1,"privateTargetingEnvelopeVersion":1}"""
              }
            }
            path == "resolve" -> {
              val payload = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
              val scope = payload.getJSONObject("scopedFallback")
              assertFalse(scope.has("exact"))
              val binding = scope.getJSONObject("privateTargeting")
              assertEquals(1L, binding.getLong("version"))
              assertEquals(9L, binding.getLong("generation"))
              assertEquals(envelopeHash, binding.getString("manifestEnvelopeSha256"))
              200 to """{"action":"NOOP","reason":"NO_PUBLISHED_BUNDLE","scopedFallbackVersion":1,"privateTargetingEnvelopeVersion":1}"""
            }
            else -> error("Unexpected QA request")
          }
        }
        val diagnostics = mutableListOf<JSONObject>()
        val enrollment = if (scenario == "different-channel") "other" else identity.getString("channelName")
        val result = delivery(fixture, root, client, work, null, 0, edgeChannel = enrollment,
          diagnostic = { diagnostics.add(it) }).resolve(reportHeartbeat = false)!!
        val edgeOnly = scenario in setOf("match", "nonmatch")
        assertEquals(scenario, if (scenario == "match") "INSTALL" else "NOOP", result.getString("action"))
        if (scenario == "rejected") assertEquals("PRIVATE_TARGETING_SCOPE_DENIED", result.getString("reason"))
        assertEquals(scenario, 9L, result.otaDecisionGeneration())
        if (scenario == "match") assertEquals(hash, result.getString("hash"))
        assertEquals(scenario, if (scenario == "different-channel") 0 else 1, paths.count { it == "artifacts/authorize" })
        assertEquals(scenario, if (edgeOnly || scenario == "rejected") 0 else 1, paths.count { it == "resolve" })
        if (scenario == "unavailable") assertTrue(diagnostics.any { it.toString().contains("private_targeting_edge_http_503") })
      }
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `enrolled automatic authorization refreshes a rejected generation at most once`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val lane = fixture.getJSONObject("platforms").getJSONObject("android")
    val identity = fixture.getJSONObject("identity")
    val oldHash = "a".repeat(64)
    val newHash = "6".repeat(64)
    val stale = 409 to """{"error":"STALE_MANIFEST","reason":"generation_changed","fallback":"resolve"}"""
    class StopBeforeTransfer : RuntimeException()
    val work = Executors.newFixedThreadPool(2)
    try {
      for ((name, newerLane, expectedAction, expectedReason, expectedGrants) in listOf(
        RecoveryCase("unchanged", "manifest", "NOOP", "EDGE_GENERATION_UNAVAILABLE", listOf(7L)),
        RecoveryCase("newer", "recoveryInstall", "INSTALL", null, listOf(7L, 10L)),
        RecoveryCase("fresh-noop", "recoveryNoop", "NOOP", "NO_PUBLISHED_BUNDLE", listOf(7L)),
        RecoveryCase("deadline", "recoveryInstall", "NOOP", "EDGE_GENERATION_UNAVAILABLE", listOf(7L)),
        RecoveryCase("second-stale", "recoveryInstall", "NOOP", "EDGE_GENERATION_UNAVAILABLE", listOf(7L, 10L)),
        RecoveryCase("private-newer", "recoveryPrivate", "INSTALL", null, listOf(9L, 10L)),
        RecoveryCase("private-denied-after-refresh", "recoveryPrivate", "NOOP", "PRIVATE_TARGETING_SCOPE_DENIED", listOf(9L, 10L)),
        RecoveryCase("private-to-local", "recoveryInstall", "INSTALL", null, listOf(9L, 10L)),
        RecoveryCase("private-revoked", "recoveryRevoked", "ROLLBACK", "CURRENT_REVOKED_NO_COMPATIBLE_TARGET", listOf(9L)),
        RecoveryCase("breaker", "recoveryInstall", "NOOP", "NO_PUBLISHED_BUNDLE", listOf(7L)),
      )) {
        val root = temp.newFolder(name)
        File(root, "install-id.txt").writeText(fixture.getJSONObject("installIds").getString("inRollout"))
        val manifestReads = AtomicInteger()
        val leaseReads = AtomicInteger()
        val originCalls = AtomicInteger()
        val monotonic = AtomicLong(10)
        val grants = mutableListOf<Long>()
        val diagnostics = mutableListOf<JSONObject>()
        val client = clientWith { request ->
          when {
            request.url.encodedPath.endsWith("publisher-lease.json") -> {
              leaseReads.incrementAndGet()
              200 to fixture.getJSONObject("lease").toString()
            }
            request.url.encodedPath.endsWith("current.json") -> {
              val read = manifestReads.incrementAndGet()
              if (name == "deadline" && read == 2) monotonic.addAndGet(1_000)
              val first = if (name.startsWith("private")) "privateTargeting" else "manifest"
              200 to lane.getJSONObject(if (read == 1) first else newerLane).toString()
            }
            request.url.encodedPath.endsWith("/ota/artifacts/authorize") -> {
              val payload = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
              val generation = payload.getLong("generation")
              grants.add(generation)
              if (payload.optBoolean("edgeResolve")) {
                assertEquals(1L, payload.getLong("privateTargetingBindingVersion"))
                assertEquals(fixture.getString("manifestAccessId"), payload.getString("manifestAccessId"))
              } else {
                assertFalse(payload.has("privateTargetingBindingVersion"))
                assertFalse(payload.has("manifestAccessId"))
              }
              if (name == "breaker") 409 to """{"error":"CLIENT_AUTHORITY_DISABLED","reason":"global_circuit_breaker"}"""
              else if (generation < 10L || name == "second-stale") stale
              else if (name == "private-denied-after-refresh") 403 to """{"error":"PRIVATE_TARGETING_SCOPE_DENIED"}"""
              else {
                if (name == "private-newer") assertTrue(payload.getBoolean("edgeResolve"))
                else assertEquals(newHash, payload.getString("targetHash"))
                val response = JSONObject().put("action", "INSTALL").put("mode", "full").put("target", JSONObject()
                  .put("bundleHash", newHash).put("runtimeVersion", identity.getString("runtimeVersion"))
                  .put("manifestUrl", "https://cdn.example.test/manifest.json")
                  .put("downloadUrl", "https://cdn.example.test/full.zip"))
                if (name == "private-newer") response.put("privateTargetingBindingVersion", 1).put("privateTargetingEnvelopeVersion", 1)
                200 to response.toString()
              }
            }
            request.url.encodedPath.endsWith("/ota/resolve") -> {
              originCalls.incrementAndGet()
              200 to """{"action":"NOOP","reason":"NO_PUBLISHED_BUNDLE","scopedFallbackVersion":1,"privateTargetingEnvelopeVersion":1}"""
            }
            else -> throw AssertionError("Unexpected test request")
          }
        }
        val engine = delivery(fixture, root, client, work, oldHash.takeIf { name == "private-revoked" }, 0,
          edgeChannel = identity.getString("channelName"), diagnostic = diagnostics::add,
          generationRefreshBudgetMs = { 1_000 }, monotonicMs = monotonic::get)
        val initial = requireNotNull(engine.resolve(reportHeartbeat = false))
        val decision = if (expectedAction == "INSTALL") {
          var authorized: JSONObject? = null
          assertThrows(StopBeforeTransfer::class.java) {
            engine.download(initial) { authorized = it; throw StopBeforeTransfer() }
          }
          requireNotNull(authorized)
        } else if (initial.opt("action") == "INSTALL") engine.download(initial).decision else initial
        assertEquals(name, expectedAction, decision.getString("action"))
        assertEquals(name, expectedReason, decision.stringOrNull("reason"))
        if (expectedAction == "INSTALL") assertEquals(name, newHash, decision.getString("hash"))
        assertEquals(name, expectedGrants, grants)
        assertEquals(name, if (name == "breaker") 1 else 2, manifestReads.get())
        assertEquals(name, 1, leaseReads.get())
        assertEquals(name, if (name == "breaker") 1 else 0, originCalls.get())
      }
    } finally {
      work.shutdownNow()
    }
  }

  private data class RecoveryCase(
    val name: String, val lane: String, val action: String, val reason: String?, val generations: List<Long>,
  )

  @Test
  fun `scoped exact fallback preserves a signed target and refuses missing acknowledgments`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val lane = fixture.getJSONObject("platforms").getJSONObject("android").getJSONObject("manifest")
    val identity = fixture.getJSONObject("identity")
    val expected = fixture.getJSONObject("expected").getJSONObject("patch")
    val work = Executors.newFixedThreadPool(2)
    class StopBeforeTransfer : RuntimeException()
    try {
      for (scenario in listOf("full", "old-backend", "wrong-ack", "other-target", "wrong-key", "selection-changed", "stale-origin")) {
        val root = temp.newFolder(scenario)
        File(root, "install-id.txt").writeText(fixture.getJSONObject("installIds").getString("inRollout"))
        val originCalls = AtomicInteger()
        val manifestReads = AtomicInteger()
        val client = clientWith { request ->
          when {
            request.url.encodedPath.endsWith("publisher-lease.json") -> 200 to fixture.getJSONObject("lease").toString()
            request.url.encodedPath.endsWith("current.json") -> {
              manifestReads.incrementAndGet()
              200 to lane.toString()
            }
            request.url.encodedPath.endsWith("/artifacts/authorize") -> if (scenario == "selection-changed") {
              409 to """{"error":"STALE_MANIFEST","reason":"selection_changed"}"""
            } else 503 to "{}"
            request.url.encodedPath.endsWith("/resolve") -> {
              originCalls.incrementAndGet()
              val scope = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8()).getJSONObject("scopedFallback")
              assertEquals(1, scope.getInt("version"))
              assertEquals(fixture.getString("manifestAccessId"), scope.getString("manifestAccessId"))
              val exact = scope.getJSONObject("exact")
              assertEquals(7L, exact.getLong("generation"))
              assertEquals("release-2", exact.getString("targetReleaseRef"))
              assertEquals(expected.getString("targetHash"), exact.getString("targetHash"))
              when (scenario) {
                "wrong-key" -> 403 to """{"error":"SCOPED_FALLBACK_DENIED"}"""
                "stale-origin" -> 409 to """{"error":"STALE_MANIFEST","reason":"generation_changed"}"""
                else -> {
                  val response = JSONObject().put("action", "INSTALL").put("mode", "full").put("target", JSONObject()
                    .put("bundleHash", if (scenario == "other-target") "6".repeat(64) else expected.getString("targetHash"))
                    .put("runtimeVersion", identity.getString("runtimeVersion"))
                    .put("manifestUrl", "https://cdn.example.test/manifest.json")
                    .put("downloadUrl", "https://cdn.example.test/full.zip"))
                  if (scenario != "old-backend") response.put("scopedFallbackVersion", if (scenario == "wrong-ack") "1" else 1)
                  200 to response.toString()
                }
              }
            }
            else -> throw AssertionError("An unauthorized response started a transfer")
          }
        }
        val engine = delivery(fixture, root, client, work, expected.getString("currentHash"), 1,
          edgeChannel = identity.getString("channelName"), generationRefreshBudgetMs = { 1_000 })
        val decision = requireNotNull(engine.resolve(reportHeartbeat = false))
        assertEquals("patch", decision.getString("mode"))
        if (scenario == "full") {
          assertThrows(StopBeforeTransfer::class.java) {
            engine.download(decision) { candidate ->
              assertEquals("full", candidate.getString("mode"))
              assertEquals(expected.getString("targetHash"), candidate.getString("hash"))
              assertEquals(7L, candidate.otaDecisionGeneration())
              assertEquals(decision.getJSONObject("runtimeDelivery").toString(), candidate.getJSONObject("runtimeDelivery").toString())
              throw StopBeforeTransfer()
            }
          }
        } else {
          assertEquals("NOOP", engine.download(decision).decision.getString("action"))
        }
        assertEquals(scenario, if (scenario == "selection-changed") 0 else 1, originCalls.get())
        assertEquals(scenario, if (scenario == "stale-origin") 2 else 1, manifestReads.get())
      }
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `first signed generation fences an earlier scoped origin decision`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val root = temp.newFolder()
    val lane = fixture.getJSONObject("platforms").getJSONObject("android").getJSONObject("recoveryNoop")
    val identity = fixture.getJSONObject("identity")
    val runtime = identity.getString("runtimeVersion")
    val work = Executors.newFixedThreadPool(2)
    var missing = true
    try {
      val client = clientWith { request ->
        when {
          request.url.encodedPath.endsWith("publisher-lease.json") -> 200 to fixture.getJSONObject("lease").toString()
          request.url.encodedPath.endsWith("current.json") -> if (missing) 503 to "{}" else 200 to lane.toString()
          request.url.encodedPath.endsWith("/resolve") -> 200 to JSONObject().put("action", "INSTALL").put("mode", "full")
            .put("scopedFallbackVersion", 1).put("privateTargetingEnvelopeVersion", 1).put("target", JSONObject().put("bundleHash", "a".repeat(64))
              .put("runtimeVersion", runtime).put("manifestUrl", "https://cdn.example.test/manifest.json")
              .put("downloadUrl", "https://cdn.example.test/full.zip")).toString()
          else -> throw AssertionError("Superseded fallback must not start a transfer")
        }
      }
      val delivery = delivery(fixture, root, client, work, null, 0)
      val scoped = requireNotNull(delivery.resolve(reportHeartbeat = false))
      assertEquals(0L, scoped.otaDecisionGeneration())
      val authorityLane = BundleDropOtaLane(identity.getString("projectSlug"), identity.getString("channelName"), runtime)
      assertTrue(BundleDropOtaAuthority.withGeneration(root, authorityLane, 0L) { true })

      missing = false
      assertEquals("NOOP", delivery.resolve(reportHeartbeat = false)?.getString("action"))
      assertThrows(BundleDropOtaResolveException::class.java) { delivery.download(scoped) }
      assertThrows(IllegalArgumentException::class.java) { BundleDropOtaAuthority.withGeneration(root, authorityLane, 0L) {} }
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `authoritative 404 uses one scoped lookup and bounds recovery`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val signedNoop = fixture.getJSONObject("platforms").getJSONObject("android").getJSONObject("recoveryNoop")
    val work = Executors.newFixedThreadPool(2)
    try {
      for (scenario in fixture("native-ota-directory-v1.json").getJSONArray("cases").jsonObjects()) {
        val name = scenario.getString("name")
        val manifest = AtomicInteger()
        val lease = AtomicInteger()
        val lookup = AtomicInteger()
        val origin = AtomicInteger()
        val monotonic = AtomicLong(10)
        val client = clientWith { request ->
          when {
            request.url.encodedPath.endsWith("/current.json") -> {
              val read = manifest.incrementAndGet()
              if (name == "deadline" && read == 2) monotonic.addAndGet(1_000)
              when {
                name == "non-404" -> 503 to ""
                name == "signed-hit" || name == "published-available" && read == 2 -> 200 to signedNoop.toString()
                else -> 404 to ""
              }
            }
            request.url.encodedPath.endsWith("/publisher-lease.json") -> {
              lease.incrementAndGet()
              200 to if (name == "invalid-lease") "{}" else fixture.getJSONObject("lease").toString()
            }
            request.url.encodedPath.endsWith("/artifacts/authorize") -> {
              lookup.incrementAndGet()
              val payload = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
              assertEquals(fixture.getString("manifestAccessId"), payload.getString("manifestAccessId"))
              assertEquals(1, payload.getInt("lookupVersion"))
              payload.remove("manifestAccessId")
              if (name == "scope-mismatch") payload.put("channelName", "wrong-channel")
              200 to payload.put("state", scenario.getString("state")).toString()
            }
            request.url.encodedPath.endsWith("/ota/resolve") -> {
              origin.incrementAndGet()
              val scope = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8()).getJSONObject("scopedFallback")
              assertEquals(fixture.getString("manifestAccessId"), scope.getString("manifestAccessId"))
              assertFalse(scope.has("exact"))
              200 to """{"action":"NOOP","reason":"TARGETING_NOT_MATCHED","scopedFallbackVersion":1,"privateTargetingEnvelopeVersion":1}"""
            }
            else -> throw AssertionError("Unexpected request in $name")
          }
        }
        val budget: (() -> Long)? = if (name == "manual") null else ({ 1_000 })
        val engine = delivery(fixture, temp.newFolder(name), client, work, null, 0, directory = true,
          generationRefreshBudgetMs = budget, monotonicMs = monotonic::get)
        assertEquals(name, scenario.getString("decision"), engine.resolve(reportHeartbeat = false)?.getString("reason"))
        assertEquals(name, scenario.getInt("manifest"), manifest.get())
        assertEquals(name, scenario.getInt("lookup"), lookup.get())
        assertEquals(name, scenario.getInt("origin"), origin.get())
        assertEquals(name, 1, lease.get())
      }
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `shared startup fixture sets native eligibility and exact deadline boundary`() {
    val fixture = fixture("native-ota-startup-contract-v1.json")
    val base = fixture.getJSONObject("startupConfig")
    val config = BundleDropOtaStartupConfig.parse(base)
    assertTrue(config.canCheck(config.channel))
    for (scenario in fixture.getJSONArray("scenarios").jsonObjects().filter { it.has("nativeCheck") }) {
      val resource = JSONObject(base.toString()).copyFieldsFrom(scenario, "waitMs", "channel")
      resource.getJSONObject("options").copyFieldsFrom(scenario, "policy", "enabled", "checkOnly")
      val startup = BundleDropOtaStartupConfig.parse(resource)
      val scope = if (scenario.optBoolean("suspended")) null else startup.channel
      assertEquals(scenario.getString("name"), scenario.getBoolean("nativeCheck"), startup.canCheck(scope))
    }
    var now = 200L
    val early = BundleDropLaunchDeadline<String>(1500L) { now }
    val late = BundleDropLaunchDeadline<String>(1500L) { now }
    now = 1699L
    assertTrue(early.choose("candidate"))
    assertFalse(early.choose(null))
    assertEquals("candidate", early.result.await())
    now = 1700L
    assertFalse(late.choose("candidate"))
    assertTrue(late.choose(null))
    assertNull(late.result.await())
  }

  @Test
  fun `check-only and disabled startup never promote a pending candidate`() {
    val resource = fixture("native-ota-startup-contract-v1.json").getJSONObject("startupConfig")
    val options = resource.getJSONObject("options")
    assertTrue(allowsNativeColdPromotion(BundleDropOtaStartupConfig.parse(resource)))
    options.put("checkOnly", true)
    val checkOnly = BundleDropOtaStartupConfig.parse(resource)
    assertTrue(checkOnly.canCheck(checkOnly.channel))
    assertFalse(allowsNativeColdPromotion(checkOnly))
    options.put("checkOnly", false).put("enabled", false)
    assertFalse(allowsNativeColdPromotion(BundleDropOtaStartupConfig.parse(resource)))
  }

  @Test
  fun `late delivery accepts only the verified bundle captured by the actual loader`() {
    val local = BundleDropOtaResolver.VerifiedBundle("local", "/ota/local/main.jsbundle", JSONObject())
    val staged = BundleDropOtaResolver.VerifiedBundle("staged", "/ota/staged/main.jsbundle", JSONObject())
    assertNull(verifiedStartedBundle(null, listOf(local), staged))
    assertNull(verifiedStartedBundle("/other/main.jsbundle", listOf(local), staged))
    assertEquals(local, verifiedStartedBundle(local.path, listOf(local), staged))
    assertEquals(staged, verifiedStartedBundle(staged.path, listOf(local), staged))
  }

  @Test
  fun `a queued activation loses its window at the monotonic deadline`() {
    var now = 100L
    val deadline = BundleDropLaunchDeadline<String>(50L) { now }
    now = 149L
    assertTrue(deadline.choose("verified"))
    assertTrue(deadline.hasTime())
    now = 150L
    assertFalse(deadline.hasTime())
    assertEquals("verified", deadline.result.value())
  }

  @Test
  fun `a completion queued before the deadline cannot use an out of date clock sample`() {
    val clock = AtomicLong(10L)
    val race = BundleDropLaunchDeadline<String>(20L, clock::get)
    val work = Executors.newSingleThreadExecutor()
    val attempted = CountDownLatch(1)
    try {
      lateinit var result: java.util.concurrent.Future<Boolean>
      synchronized(race) {
        clock.set(29L)
        result = work.submit<Boolean> {
          attempted.countDown()
          race.choose("candidate")
        }
        assertTrue(attempted.await(1, TimeUnit.SECONDS))
        clock.set(30L)
      }
      assertFalse(result.get(1, TimeUnit.SECONDS))
      val listeners = mutableListOf<String?>()
      race.result.whenComplete(listeners::add)
      assertTrue(race.choose(null))
      race.result.whenComplete(listeners::add)
      assertEquals(listOf(null, null), listeners)
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `the synchronous loader can shorten an open window without extending that deadline`() {
    var now = 100L
    val race = BundleDropLaunchDeadline<String>(5000L) { now }
    now = 200L
    race.limitRemainingTime(2000L)
    assertEquals(2000L, race.remainingMs())
    now = 1000L
    race.limitRemainingTime(2000L)
    assertEquals(1200L, race.remainingMs())
    now = 2200L
    assertFalse(race.choose("late bundle"))
    assertTrue(race.choose(null))
  }

  @Test
  fun `a bounded loader fallback seals its result before a late worker supplies proof`() {
    val clock = AtomicLong(10L)
    val race = BundleDropLaunchDeadline<String>(20L, clock::get)
    assertFalse(race.result.awaitFor(0L))
    clock.set(30L)
    assertTrue(race.choose(null))
    assertNull(race.result.value())
    assertFalse(race.choose("verified late"))
    assertNull(race.result.value())
  }

  @Test
  fun `unresolved network keeps an already running pending proof eligible until the deadline`() {
    val race = BundleDropLaunchDeadline<String>(1_000L) { 0L }
    val entered = CountDownLatch(1)
    val pending = object : FutureTask<String>({ "verified pending" }) {
      override fun get(timeout: Long, unit: TimeUnit): String {
        assertEquals(1_000L, unit.toMillis(timeout))
        entered.countDown()
        return super.get(timeout, unit)
      }
    }
    val worker = Executors.newSingleThreadExecutor()
    try {
      val fallback = worker.submit { race.chooseFallbackAfter(pending) }
      assertTrue(entered.await(1, TimeUnit.SECONDS))
      assertFalse(race.result.isComplete())
      pending.run()
      fallback.get(1, TimeUnit.SECONDS)
      assertNull(race.result.value())
      assertEquals("verified pending", pending.get())
    } finally {
      worker.shutdownNow()
    }
  }

  @Test
  fun `the launch timer can seal fallback while pending proof is still blocked`() {
    val clock = AtomicLong(10L)
    val race = BundleDropLaunchDeadline<String>(1_000L, clock::get)
    val entered = CountDownLatch(1)
    val pending = object : FutureTask<String>({ "late pending" }) {
      override fun get(timeout: Long, unit: TimeUnit): String {
        entered.countDown()
        return super.get(timeout, unit)
      }
    }
    val worker = Executors.newSingleThreadExecutor()
    try {
      val fallback = worker.submit { race.chooseFallbackAfter(pending) }
      assertTrue(entered.await(1, TimeUnit.SECONDS))
      clock.set(1_010L)
      assertTrue(race.choose(null))
      assertNull(race.result.value())
      assertFalse(pending.isDone)
      pending.run()
      fallback.get(1, TimeUnit.SECONDS)
      assertFalse(race.readyWithinWindow(clock.get()))
    } finally {
      worker.shutdownNow()
    }
  }

  @Test
  fun `an authoritative decision seals launch without waiting for pending proof`() {
    val decision = BundleDropLaunchDeadline<String>(1_000L) { 0L }
    val pending = object : FutureTask<String>({ "irrelevant pending" }) {
      override fun get(timeout: Long, unit: TimeUnit): String = throw AssertionError("The proof must not be awaited")
    }
    assertTrue(decision.choose("NOOP"))
    decision.chooseFallbackAfter(pending)
    assertEquals("NOOP", decision.result.value())
  }

  @Test
  fun `online authority retires only the stale automatic stage across an offline restart`() {
    val root = temp.newFolder("retirement")
    val store = BundleDropOtaScope(root)
    val revision = store.saveOverride("develop").revision
    val policy = BundleDropOtaRecoveryPolicy(3, "auto", 0.0)
    fun candidate(hash: String, allowColdLaunch: Boolean = true, generation: Long? = null) =
      BundleDropOtaScope.Pending(
        "binary", "runtime", "project", "develop", revision, generation, 150L, allowColdLaunch,
        JSONObject().put("hash", hash).put("pendingApply", true)
          .put("runtimeVersion", "runtime").put("channelName", "develop"),
        policy,
      )
    val first = candidate("a".repeat(64))
    val second = candidate("b".repeat(64))
    val noop = JSONObject().put("action", "NOOP").put("reason", "NO_PUBLISHED_BUNDLE")
    fun install(pending: BundleDropOtaScope.Pending) = JSONObject()
      .put("action", "INSTALL").put("hash", pending.hash).put("runtimeVersion", pending.runtime)

    store.savePending(first)
    assertFalse("the same approved hash stays eligible", store.retireSupersededPending(first, install(first)))
    for (reason in listOf("EDGE_GENERATION_UNAVAILABLE", "EDGE_MANIFEST_UNAVAILABLE")) {
      assertFalse("a deferred check leaves the verified stage eligible", store.retireSupersededPending(first,
        JSONObject().put("action", "NOOP").put("reason", reason)))
      assertEquals(first.hash, BundleDropOtaScope(root).readPending()?.hash)
    }
    assertTrue(store.retireSupersededPending(first, noop))
    assertNull(BundleDropOtaScope(root).readPending())
    assertFalse(BundleDropOtaScope(root).hasPending())
    assertEquals(revision, BundleDropOtaScope(root).snapshot().revision)

    store.savePending(second)
    assertFalse("a late response cannot erase a newer stage", store.retireSupersededPending(first, noop))
    assertEquals(second.hash, store.readPending()?.hash)
    assertTrue(store.retireSupersededPending(second, install(first)))
    assertNull(BundleDropOtaScope(root).readPending())

    val manual = candidate("c".repeat(64), allowColdLaunch = false)
    store.savePending(manual)
    assertFalse("an explicit manual selection remains available", store.retireSupersededPending(manual, noop))
    assertEquals(manual.hash, store.readPending()?.hash)

    val signed = candidate(first.hash, generation = 4L)
    store.savePending(signed)
    val newGeneration = install(signed).put("runtimeDelivery", JSONObject().put("generation", 5L))
    assertTrue(store.retireSupersededPending(signed, newGeneration))
    assertFalse(signed.isExpired(149L))
    assertTrue(signed.isExpired(150L))
  }

  @Test
  fun `persisted channel revisions invalidate saved and in-flight work across process death`() {
    val root = temp.newFolder("scope")
    val initial = BundleDropOtaScope(root)
    val lease = initial.saveOverride("develop")
    val hash = "a".repeat(64)
    val pending = BundleDropOtaScope.Pending(
      "binary", "runtime", "project", "develop", lease.revision, 19L, null, true,
      JSONObject().put("hash", hash).put("pendingApply", true)
        .put("runtimeVersion", "runtime").put("channelName", "develop"),
      BundleDropOtaRecoveryPolicy(3, "auto", 0.0),
    )
    initial.savePending(pending)
    val freshProcess = BundleDropOtaScope(root)
    assertEquals(hash, freshProcess.readPending()?.hash)
    assertTrue(freshProcess.readPending()!!.matches("binary", "runtime", lease.revision, "develop"))
    assertFalse(freshProcess.readPending()!!.matches("new-binary", "runtime", lease.revision, "develop"))
    assertEquals(lease, freshProcess.saveOverride("develop"))
    freshProcess.saveOverride("other")
    val roundTrip = freshProcess.saveOverride("develop")
    assertTrue(roundTrip.revision > lease.revision)
    assertNull(freshProcess.readPending())
    assertFalse(pending.matches("binary", "runtime", roundTrip.revision, "develop"))
  }

  @Test
  fun `clearing an override restores ordinary cold launch and fences old work`() {
    val root = temp.newFolder("clear-override")
    val store = BundleDropOtaScope(root)
    val initial = store.snapshot()
    assertEquals(initial, store.saveOverride(null))
    val config = BundleDropOtaStartupConfig.parse(
      fixture("native-ota-startup-contract-v1.json").getJSONObject("startupConfig"),
    )
    val beta = store.saveOverride("beta")
    val pending = BundleDropOtaScope.Pending(
      "binary", "runtime", "project", "beta", beta.revision, null, null, true,
      JSONObject().put("hash", "a".repeat(64)).put("pendingApply", true)
        .put("runtimeVersion", "runtime").put("channelName", "beta"),
      BundleDropOtaRecoveryPolicy(3, "auto", 0.0),
    )
    store.savePending(pending)

    assertEquals("beta", BundleDropOtaScope(root).snapshot().channel(config.channel))
    val cleared = store.saveOverride(null)
    val fresh = BundleDropOtaScope(root)
    assertEquals(beta.revision + 1, cleared.revision)
    assertEquals(cleared, fresh.snapshot())
    assertEquals("develop", cleared.channel(config.channel))
    assertTrue(config.canCheck(cleared.channel(config.channel)))
    assertFalse(config.copy(waitMs = 0).canCheck(cleared.channel(config.channel)))
    assertNull(cleared.channel(null))
    assertFalse(config.canCheck(cleared.channel(null)))
    assertNull(fresh.readPending())
    assertFalse(pending.matches("binary", "runtime", cleared.revision, "beta"))
    assertEquals(cleared, fresh.saveOverride(null))
  }

  @Test
  fun `null leaves internal startup suspension in effect`() {
    val root = temp.newFolder("startup-suspension")
    val store = BundleDropOtaScope(root)
    val beta = store.saveOverride("beta")
    store.suspendStartup()
    val suspended = BundleDropOtaScope(root).snapshot()
    assertEquals(beta.revision + 1, suspended.revision)
    assertNull(suspended.channel("develop"))
    assertEquals(suspended, store.saveOverride(null))
    store.suspendStartup()
    assertEquals(suspended, store.snapshot())
    assertEquals("other", store.saveOverride("other").channel("develop"))
  }

  @Test
  fun `signed CDN vectors keep noops local and authorize exact install selections`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val expected = fixture.getJSONObject("expected")
    for (name in listOf("upToDate", "ineligible", "full", "patch", "assetOnly", "noDowngrade", "revoked", "targeted")) {
      val scenario = expected.getJSONObject(name)
      val root = temp.newFolder(name)
      File(root, "install-id.txt").writeText(fixture.getJSONObject("installIds")
        .getString(if (name == "ineligible") "outOfRollout" else "inRollout"))
      val requests = java.util.Collections.synchronizedList(mutableListOf<Request>())
      val client = clientWith { request ->
        requests.add(request)
        val route = request.url.encodedPath
        when {
          route.endsWith("publisher-lease.json") -> 200 to fixture.getJSONObject("lease").toString()
          route.endsWith("current.json") -> 200 to fixture.getJSONObject("platforms").getJSONObject("android")
            .getJSONObject(if (name in setOf("revoked", "targeted")) name else "manifest").toString()
          route.endsWith("/ota/resolve") -> 200 to """{"action":"NOOP","reason":"TARGETING_NOT_MATCHED","scopedFallbackVersion":1,"privateTargetingEnvelopeVersion":1}"""
          route.endsWith("/ota/artifacts/authorize") -> 200 to """{"action":"NOOP","reason":"CURRENT_BUNDLE_NEWER"}"""
          else -> error("Unexpected QA request")
        }
      }
      val work = Executors.newFixedThreadPool(2)
      try {
        val currentHash = scenario.stringOrNull("currentHash")
        val result = delivery(fixture, root, client, work, currentHash, scenario.optInt("currentBundleVersion", 0))
        val decision = result.resolve(reportHeartbeat = false)
        assertNotNull(name, decision)
        if (name != "targeted") assertEquals(name, scenario.getString("action"), decision!!.getString("action"))
        if (scenario.has("reason")) assertEquals(name, scenario.getString("reason"), decision!!.getString("reason"))
        if (decision!!.opt("action") == "INSTALL") {
          assertEquals(name, scenario.getString("mode"), decision.getString("mode"))
          assertEquals(name, scenario.getString("targetHash"), decision.getString("hash"))
          val selection = decision.getJSONObject("runtimeDelivery")
          assertEquals(scenario.stringOrNull("algorithm"), selection.stringOrNull("patchAlgorithm"))
          assertEquals("CURRENT_BUNDLE_NEWER", result.download(decision).decision.getString("reason"))
          val request = requests.single { it.url.encodedPath.endsWith("/ota/artifacts/authorize") }
          val body = Buffer().also { request.body!!.writeTo(it) }
          val payload = JSONObject(body.readUtf8())
          assertEquals(decision.getString("hash"), payload.getString("targetHash"))
          assertEquals(selection.getLong("generation"), payload.getLong("generation"))
          assertEquals(selection.getString("targetReleaseRef"), payload.getString("targetReleaseRef"))
          assertEquals(selection.stringOrNull("patchArtifactRef"), payload.stringOrNull("patchArtifactRef"))
        }
        assertEquals(name, scenario.getInt("originResolve"), requests.count { it.url.encodedPath.endsWith("/ota/resolve") })
        assertEquals(name, scenario.getInt("authorize"), requests.count {
          it.url.encodedPath.endsWith("/ota/artifacts/authorize")
        })
      } finally {
        work.shutdownNow()
      }
    }
  }

  @Test
  fun `invalid signed delivery falls back once unless a channel change fences origin resolution`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val work = Executors.newFixedThreadPool(2)
    try {
      for (case in listOf("bad-lease", "bad-manifest", "fenced-scope", "offline")) {
        val root = temp.newFolder(case)
        val originCalls = java.util.concurrent.atomic.AtomicInteger()
        val client = clientWith { request ->
          when {
            case == "offline" -> throw IOException("Offline QA fixture")
            request.url.encodedPath.endsWith("publisher-lease.json") ->
              200 to if (case == "bad-lease" || case == "fenced-scope") "{}" else fixture.getJSONObject("lease").toString()
            request.url.encodedPath.endsWith("current.json") -> 200 to "{}"
            else -> {
              originCalls.incrementAndGet()
              200 to """{"action":"NOOP","reason":"NO_COMPATIBLE_BUNDLE","scopedFallbackVersion":1,"privateTargetingEnvelopeVersion":1}"""
            }
          }
        }
        val result = delivery(fixture, root, client, work, currentHash = null, currentVersion = 0,
          allowOrigin = { case != "fenced-scope" }).resolve(reportHeartbeat = false)
        val found = case !in setOf("fenced-scope", "offline")
        assertEquals(case, if (found) 1 else 0, originCalls.get())
        if (found) {
          assertEquals("NOOP", result?.getString("action"))
          assertTrue(result!!.getBoolean("incompatible"))
        } else assertNull(result)
      }
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `an expired artifact capability renews once without an origin resolve`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val root = temp.newFolder("capability")
    File(root, "install-id.txt").writeText(fixture.getJSONObject("installIds").getString("inRollout"))
    val expectedHash = fixture.getJSONObject("expected").getJSONObject("full").getString("targetHash")
    val routes = java.util.Collections.synchronizedList(mutableListOf<String>())
    val authorizationCount = java.util.concurrent.atomic.AtomicInteger()
    val client = clientWith { request ->
      val route = request.url.encodedPath
      routes.add(route)
      when {
        route.endsWith("publisher-lease.json") -> 200 to fixture.getJSONObject("lease").toString()
        route.endsWith("current.json") -> 200 to fixture.getJSONObject("platforms").getJSONObject("android")
          .getJSONObject("manifest").toString()
        route.endsWith("authorize") && authorizationCount.incrementAndGet() == 1 ->
          200 to JSONObject().put("action", "INSTALL").put("mode", "full").put("target", JSONObject()
            .put("bundleHash", expectedHash).put("runtimeVersion", fixture.getJSONObject("identity").getString("runtimeVersion"))
            .put("manifestUrl", "https://cdn.example.test/unused")
            .put("downloadUrl", "https://cdn.example.test/expired")).toString()
        route.endsWith("authorize") -> 200 to """{"action":"NOOP","reason":"CURRENT_BUNDLE_NEWER"}"""
        route.endsWith("expired") -> 403 to "{}"
        else -> throw AssertionError("Unexpected origin resolve")
      }
    }
    val work = Executors.newFixedThreadPool(2)
    try {
      val engine = delivery(fixture, root, client, work, null, 0)
      val decision = engine.resolve(reportHeartbeat = false)!!
      assertEquals("CURRENT_BUNDLE_NEWER", engine.download(decision).decision.getString("reason"))
      assertEquals(2, authorizationCount.get())
      assertEquals(1, routes.count { it.endsWith("expired") })
      assertEquals(0, routes.count { it.endsWith("/resolve") })
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `native delivery and bridge callers receive one install identity`() {
    val root = temp.newFolder("install-id")
    val work = Executors.newFixedThreadPool(2)
    try {
      val ids = List(2) { work.submit<String> { BundleDropOtaDelivery.readOrCreateInstallId(root) } }
      val first = ids.first().get()
      assertEquals(first, ids.last().get())
      assertEquals(first, File(root, "install-id.txt").readText())
      File(root, "install-id.txt").writeText("legacy-install-id")
      assertEquals("legacy-install-id", BundleDropOtaDelivery.readOrCreateInstallId(root))
    } finally {
      work.shutdownNow()
    }
  }

  @Test
  fun `verified lane rejects replay after a newer generation is durable`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val identity = fixture.getJSONObject("identity")
    val lane = BundleDropOtaLane(identity.getString("projectSlug"), identity.getString("channelName"),
      identity.getString("runtimeVersion"))
    val keys = fixture.getJSONObject("publicKeys")
    val lanes = fixture.getJSONObject("platforms").getJSONObject("android")
    val first = BundleDropOtaAuthority.verifyManifest(lanes.getJSONObject("manifest").toString(), lane, keys)
    val newer = BundleDropOtaAuthority.verifyManifest(lanes.getJSONObject("revoked").toString(), lane, keys)
    val root = temp.newFolder("generation")
    BundleDropOtaAuthority.recordManifest(root, lane, first) {}
    BundleDropOtaAuthority.recordManifest(root, lane, newer) {}
    val failure = assertThrows(BundleDropOtaAuthorityException::class.java) {
      BundleDropOtaAuthority.recordManifest(root, lane, first) {}
    }
    assertEquals("generation_regression", failure.code)
    assertEquals(newer.manifest.getLong("generation"), BundleDropOtaAuthority.previousGeneration(root, lane))
  }

  @Test
  fun `fenced verified manifest cannot publish revocations or replace a generation`() {
    val fixture = fixture("native-ota-delivery-parity-v1.json")
    val identity = fixture.getJSONObject("identity")
    val lane = BundleDropOtaLane(identity.getString("projectSlug"), identity.getString("channelName"),
      identity.getString("runtimeVersion"))
    val keys = fixture.getJSONObject("publicKeys")
    val lanes = fixture.getJSONObject("platforms").getJSONObject("android")
    val first = BundleDropOtaAuthority.verifyManifest(lanes.getJSONObject("manifest").toString(), lane, keys)
    val newer = BundleDropOtaAuthority.verifyManifest(lanes.getJSONObject("revoked").toString(), lane, keys)
    val root = temp.newFolder("fenced-generation")
    BundleDropOtaAuthority.recordManifest(root, lane, first) {}
    assertFalse(BundleDropOtaAuthority.recordManifest(root, lane, newer, commit = { false }) {
      throw AssertionError("Fenced revocations were published")
    })
    assertEquals(first.manifest.getLong("generation"), BundleDropOtaAuthority.previousGeneration(root, lane))
  }

  private fun delivery(
    fixture: JSONObject,
    root: File,
    client: OkHttpClient,
    work: java.util.concurrent.ExecutorService,
    currentHash: String?,
    currentVersion: Int,
    allowOrigin: () -> Boolean = { true },
    edgeChannel: String? = null,
    directory: Boolean = false,
    diagnostic: (JSONObject) -> Unit = {},
    generationRefreshBudgetMs: (() -> Long)? = null,
    monotonicMs: () -> Long = { TimeUnit.NANOSECONDS.toMillis(System.nanoTime()) },
  ): BundleDropOtaDelivery {
    val identity = fixture.getJSONObject("identity")
    val runtime = identity.getString("runtimeVersion")
    val channel = identity.getString("channelName")
    val config = JSONObject()
      .put("serverUrl", "https://api.example.test")
      .put("project", JSONObject().put("slug", identity.getString("projectSlug"))
        .put("apiKey", if (directory || edgeChannel != null) "fixture-key" else null))
      .put("runtimeDelivery", JSONObject().copyFieldsFrom(fixture, "manifestBaseUrl", "manifestAccessId", "publicKeys")
        .put("edgeAuthorizationChannel", edgeChannel)
        .put("edgeAuthorizationVersion", if (directory) 1 else null))
    val info = JSONObject().put("hash", currentHash ?: JSONObject.NULL).put("channelName", channel).put("platform", "android")
      .put("runtimeVersion", runtime).put("bundleVersion", currentVersion)
    return BundleDropOtaDelivery(root, config, channel, runtime, "staging",
      BundleDropStartupRecoveryController(root, "process", "binary", runtime), work, client, currentHash, info,
      canFallbackToOrigin = allowOrigin, onDiagnostic = diagnostic,
      now = { Instant.parse(fixture.getString("now")).toEpochMilli() },
      patchAlgorithms = { listOf("xdelta3-vcdiff", "asset-only-v1") },
      generationRefreshBudgetMs = generationRefreshBudgetMs, monotonicMs = monotonicMs)
  }

  private fun clientWith(serve: (Request) -> Pair<Int, String>): OkHttpClient =
    OkHttpClient.Builder().addInterceptor { chain ->
      val request = chain.request()
      val (code, body) = serve(request)
      Response.Builder().request(request).protocol(Protocol.HTTP_1_1).message("QA fixture")
        .code(code).body(body.toResponseBody()).build()
    }.build()

  private fun fixture(name: String): JSONObject {
    val here = File(System.getProperty("user.dir"))
    val input = listOf(File(here, "test-fixtures/$name"), File(here.parentFile, "test-fixtures/$name"))
      .first(File::exists)
    return JSONObject(input.readText())
  }
}
