import XCTest
import CryptoKit
@testable import BundleDropIOSCore

final class BundleDropNativeOtaTests: XCTestCase {
  private typealias Object = [String: Any]
  private let targetHash = String(repeating: "a", count: 64)
  private let policy = BundleDropStartupRecoveryPolicy(maxCrashCount: 3, healthCheckMode: "auto", healthyAfterSec: 0)
  private var root: URL!

  override func setUpWithError() throws {
    root = FileManager.default.temporaryDirectory.appendingPathComponent("BundleDropNativeOta-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try FileManager.default.removeItem(at: root)
  }

  func testAuthorizationUsesCanonicalPathOnlyForSupportedDirectoryServers() throws {
    let manifest = "https://manifest.example.test"
    let directory = BundleDropOtaConfiguration.Delivery(
      manifestBaseUrl: manifest, manifestAccessId: "fixture", publicKeys: [:], edgeAuthorizationVersion: 1
    )
    let legacy = BundleDropOtaConfiguration.Delivery(
      manifestBaseUrl: manifest, manifestAccessId: "fixture", publicKeys: [:], edgeAuthorizationChannel: "stable"
    )
    let staging = "https://api-staging.bundledrop.app"
    let confirmed = BundleDropOtaConfiguration.Delivery(
      manifestBaseUrl: manifest, manifestAccessId: "fixture", publicKeys: [:], edgeAuthorizationVersion: 1,
      directArtifactAuthorizationOrigin: staging
    )
    func url(_ server: String, _ delivery: BundleDropOtaConfiguration.Delivery?, _ path: String = "artifacts/authorize",
             slug: String = "demo-app") throws -> String {
      let config = BundleDropOtaConfiguration(
        serverUrl: server, project: .init(slug: slug, apiKey: "fixture"), rollback: policy, runtimeDelivery: delivery
      )
      return try BundleDropOtaHTTP.postURL(path, config: config).absoluteString
    }
    let production = "https://api.bundledrop.app"
    let custom = "https://custom.example.test/service"
    XCTAssertEqual(try url(staging + "/", directory), staging + "/projects/demo-app/ota/artifacts/authorize")
    XCTAssertEqual(try url(staging + "/", confirmed), staging + "/ota/artifacts/authorize/demo-app")
    XCTAssertEqual(try url(custom, confirmed), custom + "/projects/demo-app/ota/artifacts/authorize")
    XCTAssertEqual(try url(production, directory), production + "/ota/artifacts/authorize/demo-app")
    XCTAssertEqual(try url(production + "/", directory), production + "/ota/artifacts/authorize/demo-app")
    XCTAssertEqual(try url(production + ":443", directory), production + ":443/ota/artifacts/authorize/demo-app")
    XCTAssertEqual(try url(custom, directory), custom + "/projects/demo-app/ota/artifacts/authorize")
    XCTAssertEqual(try url(staging + ".example.test", directory),
                   staging + ".example.test/projects/demo-app/ota/artifacts/authorize")
    XCTAssertEqual(try url(production, legacy), production + "/projects/demo-app/ota/artifacts/authorize")
    XCTAssertEqual(try url(production, nil), production + "/projects/demo-app/ota/artifacts/authorize")
    XCTAssertEqual(try url(production, directory, slug: "demo/app"), production + "/projects/demo%2Fapp/ota/artifacts/authorize")
    for path in ["resolve", "manual/authorize", "patch/apply-failure", "active-install"] {
      XCTAssertEqual(try url(production, directory, path), production + "/projects/demo-app/ota/" + path)
    }
  }

  func testStartupArbitrationHasOneWinnerAndTreatsTheDeadlineAsLate() {
    let ready = BundleDropOtaLaunchRace(deadline: 1500, clock: { 1499 })
    XCTAssertTrue(ready.claimCompletion())
    XCTAssertFalse(ready.claimDeadline())
    XCTAssertFalse(ready.claimCompletion())

    let late = BundleDropOtaLaunchRace(deadline: 1500, clock: { 1500 })
    XCTAssertFalse(late.claimCompletion())
    XCTAssertTrue(late.claimDeadline())
    XCTAssertFalse(late.claimCompletion())

    let deadlineWins = BundleDropOtaLaunchRace(deadline: 1500, clock: { 1499 })
    XCTAssertTrue(deadlineWins.claimDeadline())
    XCTAssertFalse(deadlineWins.claimCompletion())
  }

  func testDeadlineBootsEmbeddedWithoutWaitingForLocalProofOrMutatingRecovery() throws {
    let current = root.appendingPathComponent("current.json")
    let ledger = root.appendingPathComponent("recovery-ledger.json")
    let pending = root.appendingPathComponent("native-ota-scope.json")
    for file in [current, ledger, pending] { try Data("before".utf8).write(to: file) }

    var now: UInt64 = 1499
    let race = BundleDropOtaLaunchRace(deadline: 1500, clock: { now })
    let proof = BundleDropOtaStartupVerificationSlot<String>(clock: { now })
    now = 1500
    guard case .embedded = race.selectDeadline(using: proof) else {
      return XCTFail("Deadline should select embedded even while proof is unavailable.")
    }

    now = 1600
    XCTAssertFalse(race.prepareWhileOpen {
      for file in [current, ledger, pending] { try? Data("mutated".utf8).write(to: file) }
      proof.record("verified late")
      return true
    })
    XCTAssertFalse(race.claimCompletion())
    for file in [current, ledger, pending] {
      XCTAssertEqual(try Data(contentsOf: file), Data("before".utf8))
    }
  }

  func testDeadlineCanUseCompleteReadyLocalProofAndCannotRunTwice() {
    var now: UInt64 = 1499
    let race = BundleDropOtaLaunchRace(deadline: 1500, clock: { now })
    let proof = BundleDropOtaStartupVerificationSlot<String>(clock: { now })
    XCTAssertTrue(race.prepareWhileOpen {
      proof.record("eligible local")
      return true
    })
    now = 1500
    guard case .verified(let exitProof) = race.selectDeadline(using: proof) else {
      return XCTFail("The deadline should preserve an already-verified local bundle.")
    }
    XCTAssertEqual(exitProof, "eligible local")
    guard case .lost = race.selectDeadline(using: proof) else {
      return XCTFail("A duplicate deadline must leave the selected bundle alone.")
    }
  }

  func testPendingVerificationCannotDelayOrWinAfterItsDeadline() {
    let pointer = BundleDropOtaPointer(hash: targetHash, bundleURL: root.appendingPathComponent("main.jsbundle"), runtimeVersion: "1.0.0")
    let proof = BundleDropOtaPendingVerification(clock: { 1500 })
    XCTAssertNil(proof.ready(before: 1501))
    proof.record(pointer)
    XCTAssertNil(proof.ready(before: 1500))
    XCTAssertEqual(proof.ready(before: 1501)?.hash, targetHash)
  }

  func testExplicitOtaEnablementPersistsAndCanBeReenabled() throws {
    let key = "BundleDropNativeOtaTests-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
    defer { defaults.removePersistentDomain(forName: key) }
    let first = try scope()
    _ = try first.configureSession(channel: "develop", explicit: false, enabled: true)
    let initial = try first.sessionToken(channel: "develop")
    BundleDropLocatorCore.setOtaEnabled(false, userDefaults: defaults)
    try first.setEnabled(false)
    XCTAssertFalse(first.accepts(initial))
    XCTAssertFalse(BundleDropLocatorCore.isOtaEnabled(userDefaults: try XCTUnwrap(UserDefaults(suiteName: key))))
    BundleDropLocatorCore.setOtaEnabled(true, userDefaults: defaults)
    _ = try first.configureSession(channel: "develop", explicit: false, enabled: true)
    XCTAssertTrue(BundleDropLocatorCore.isOtaEnabled(userDefaults: defaults))
    XCTAssertNotEqual(try first.sessionToken(channel: "develop"), initial)
  }

  func testSharedStartupConfigurationDoesNotBorrowLegacyChannel() throws {
    let fixture = try readFixture("native-ota-startup-contract-v1")
    var input = try object(fixture["startupConfig"])
    let config = try startupConfig(input)
    XCTAssertEqual(config.channel, "develop")
    XCTAssertEqual(config.waitMs, 1500)
    XCTAssertEqual(config.options.policy, .onNextLaunch)
    input["channel"] = NSNull()
    input["defaultChannel"] = "legacy"
    XCTAssertNil(try startupConfig(input).channel)
    input["waitMs"] = -1
    XCTAssertThrowsError(try startupConfig(input))
    input["waitMs"] = 0
    input["schemaVersion"] = 9
    XCTAssertThrowsError(try startupConfig(input))
  }

  func testSwitchAwayAndBackFencesDownloadedAndInflightWorkAcrossProcesses() throws {
    let first = try scope()
    XCTAssertNil(try first.configureSession(channel: "develop", explicit: false, enabled: true))
    let initialToken = try first.sessionToken(channel: "develop")
    let candidate = pending(initialToken)
    try first.stage(candidate) {}
    XCTAssertEqual(try scope().pendingForColdLaunch(), candidate)
    try first.setSessionChannel("preview")
    try first.setSessionChannel("develop")
    XCTAssertFalse(first.accepts(initialToken))
    XCTAssertThrowsError(try first.stage(candidate) { XCTFail("Fenced stage wrote its candidate") })
    XCTAssertNil(try scope().pendingForColdLaunch())
    XCTAssertNotEqual(try first.sessionToken(channel: "develop").revision, initialToken.revision)
  }

  func testSavedOverrideSuspensionAndConflictingInitAreDistinctFromSessionChanges() throws {
    let first = try scope()
    try first.setOverride("preview")
    let preview = try XCTUnwrap(first.startupToken())
    XCTAssertEqual(preview.channel, "preview")
    XCTAssertEqual(try first.configureSession(channel: "develop", explicit: false, enabled: true), "preview")
    XCTAssertEqual(try first.sessionToken(channel: "preview"), preview)
    XCTAssertThrowsError(try first.sessionToken(channel: "other"))
    try first.setSessionChannel("other")
    XCTAssertEqual(try scope().startupToken()?.channel, "preview")
    XCTAssertFalse(first.accepts(preview))
    XCTAssertNil(try first.configureSession(channel: "develop", explicit: true, enabled: true))
    XCTAssertNil(try scope().startupToken())
    let token = try first.sessionToken(channel: "develop")
    XCTAssertFalse(try first.setOverride(nil))
    XCTAssertTrue(first.accepts(token))
    XCTAssertNil(try scope().startupToken())
    try first.setOverride("develop")
    XCTAssertEqual(try scope().startupToken()?.channel, "develop")
  }

  func testClearingOverrideRestoresBakedChannelAndFencesOldWork() throws {
    let first = try scope()
    let initial = try XCTUnwrap(first.startupToken())
    XCTAssertFalse(try first.setOverride(nil))
    XCTAssertEqual(first.startupToken(), initial)
    XCTAssertTrue(try first.setOverride("beta"))
    XCTAssertEqual(try first.configureSession(channel: "develop", explicit: false, enabled: true), "beta")
    let beta = try first.sessionToken(channel: "beta")
    let candidate = pending(beta)
    try first.stage(candidate) {}
    XCTAssertEqual(try scope().pendingForColdLaunch(), candidate)

    XCTAssertTrue(try first.setOverride(nil))
    let fresh = try scope()
    let cleared = try XCTUnwrap(fresh.startupToken())
    XCTAssertEqual(cleared.channel, "develop")
    XCTAssertEqual(cleared.revision, beta.revision + 1)
    XCTAssertEqual(try first.sessionToken(channel: "beta").revision, cleared.revision)
    XCTAssertFalse(first.accepts(beta))
    XCTAssertThrowsError(try first.stage(candidate) { XCTFail("Fenced stage wrote its candidate") })
    XCTAssertNil(fresh.pendingForColdLaunch())
    XCTAssertFalse(try fresh.setOverride(nil))
    XCTAssertEqual(fresh.startupToken(), cleared)
  }

  func testClearingOverrideWithoutBakedChannelRestoresOrdinaryUnconfiguredStartup() throws {
    let first = try scope(bakedChannel: nil)
    XCTAssertNil(first.startupToken())
    XCTAssertFalse(try first.setOverride(nil))
    XCTAssertTrue(try first.setOverride("beta"))
    XCTAssertEqual(try scope(bakedChannel: nil).startupToken()?.channel, "beta")
    XCTAssertTrue(try first.setOverride(nil))
    let fresh = try scope(bakedChannel: nil)
    XCTAssertNil(fresh.startupToken())
    XCTAssertFalse(try fresh.setOverride(nil))
    XCTAssertNil(try fresh.configureSession(channel: "js-default", explicit: false, enabled: true))
    XCTAssertEqual(try fresh.sessionToken(channel: "js-default").channel, "js-default")
  }

  func testColdLaunchRejectsOtherBinaryRuntimeAndManualStageUnlessApplyWasInterrupted() throws {
    let first = try scope()
    _ = try first.configureSession(channel: "develop", explicit: false, enabled: true)
    let token = try first.sessionToken(channel: "develop")
    let manual = pending(token, allowColdLaunch: false)
    try first.stage(manual) {}
    XCTAssertNil(try scope().pendingForColdLaunch())
    XCTAssertThrowsError(try first.activate(manual) {
      // A fresh reader observes the durable journal before activation exits.
      XCTAssertEqual(try scope().pendingForColdLaunch(), manual)
      XCTAssertNil(try scope(binary: "different").pendingForColdLaunch())
      XCTAssertNil(try scope(runtime: "incompatible").pendingForColdLaunch())
      throw BundleDropOtaError.unavailable
    })
    XCTAssertNil(try scope().pendingForColdLaunch())
    try first.activate(manual) {}
    XCTAssertNil(try scope().pendingForColdLaunch())
  }

  func testLateRollbackIsDurableAndFencedLikeAStagedInstall() throws {
    let first = try scope()
    let token = try XCTUnwrap(first.startupToken())
    let intent = BundleDropOtaPendingRollback(scope: token, currentHash: targetHash, generation: nil,
                                              laneKey: nil, forceEmbedded: true)
    try first.stageRollback(intent)
    XCTAssertEqual(try scope().rollbackForColdLaunch(), intent)
    try first.setOverride("other")
    try first.setOverride("develop")
    XCTAssertNil(try scope().rollbackForColdLaunch())
    XCTAssertThrowsError(try first.applyRollback(intent) { XCTFail("Stale rollback changed recovery") })
  }

  func testPendingCandidateSurvivesOnlyTheSameAuthorityDecision() throws {
    let first = try scope()
    let token = try XCTUnwrap(first.startupToken())
    let lane = "project/develop/ios/1.0.0"
    let candidate = pending(token, generation: 7, lane: lane)
    try first.stage(candidate) {}
    var decision: Object = ["action": "INSTALL", "hash": candidate.hash, "runtimeVersion": token.runtimeIdentity,
                            "runtimeDelivery": ["generation": 7]]
    XCTAssertTrue(candidate.isApproved(by: decision, lane: lane))
    XCTAssertFalse(candidate.isApproved(by: decision, lane: "other"))
    try first.retireSuperseded(candidate, decision: decision, lane: lane)
    XCTAssertEqual(first.pendingForColdLaunch(), candidate)
    for reason in ["EDGE_GENERATION_UNAVAILABLE", "EDGE_MANIFEST_UNAVAILABLE"] {
      try first.retireSuperseded(candidate, decision: ["action": "NOOP", "reason": reason], lane: lane)
      XCTAssertEqual(first.pendingForColdLaunch(), candidate)
    }

    decision["runtimeDelivery"] = ["generation": 8]
    try first.retireSuperseded(candidate, decision: decision, lane: lane)
    XCTAssertNil(first.pendingForColdLaunch())

    try first.stage(candidate) {}
    try first.retireSuperseded(candidate, decision: ["action": "NOOP", "reason": "PRIVATE_TARGETING_SCOPE_DENIED"], lane: lane)
    XCTAssertNil(first.pendingForColdLaunch())

    let replacement = pending(token)
    try first.stage(replacement) {}
    decision = ["action": "INSTALL", "hash": String(repeating: "f", count: 64), "runtimeVersion": token.runtimeIdentity]
    try first.retireSuperseded(candidate, decision: decision, lane: lane)
    XCTAssertEqual(first.pendingForColdLaunch(), replacement)
    try first.retireSuperseded(replacement, decision: decision, lane: lane)
    XCTAssertNil(first.pendingForColdLaunch())
  }

  func testSignedDeliveryParityAcrossBridgeAndPrefetchedStartup() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    for prefetched in [false, true] {
      for name in ["upToDate", "ineligible", "full", "patch", "assetOnly", "noDowngrade", "revoked", "targeted"] {
        let scenario = try object(fixture.expected[name])
        let current = scenario["currentHash"] as? String
        let currentVersion = BundleDropOtaJSON.integer(scenario["currentBundleVersion"])
        let context = fixture.context(current: current, version: currentVersion, inRollout: name != "ineligible")
        let input = try XCTUnwrap(fixture.lanes[["revoked", "targeted"].contains(name) ? name : "manifest"])
        let counter = RequestCounter()
        let client = try client(fixture, lane: input, counter: counter)
        let fetched = prefetched ? Task { try await client.fetchVerifiedLane(context.request, runtime: context.runtime, config: fixture.delivery) } : nil
        let diagnostics = BundleDropOtaDiagnostics(channel: context.request.channelName)
        let decision = try await client.resolve(context, heartbeat: false, canContinue: { true },
                                                diagnostic: diagnostics.record, prefetched: fetched)
        let wire = try XCTUnwrap(decision?.wire)
        XCTAssertEqual(wire["action"] as? String, scenario["action"] as? String ?? "NOOP", name)
        XCTAssertEqual(wire["reason"] as? String, scenario["reason"] as? String ?? (name == "targeted" ? "TARGETING_NOT_MATCHED" : nil), name)
        XCTAssertEqual(wire["mode"] as? String, scenario["mode"] as? String, name)
        XCTAssertEqual(wire["hash"] as? String, scenario["targetHash"] as? String, name)
        if wire["action"] as? String == "INSTALL" {
          let authorized = try await client.authorize(wire, context: context, canContinue: { true }, diagnostic: diagnostics.record)
          XCTAssertEqual(authorized?["hash"] as? String, wire["hash"] as? String, name)
          XCTAssertEqual((authorized?["patchSet"] as? Object)?["algorithm"] as? String,
                         scenario["algorithm"] as? String, name)
        }
        XCTAssertEqual(counter.count("lease"), 1, name)
        XCTAssertEqual(counter.count("manifest"), 1, name)
        XCTAssertEqual(counter.count("resolve"), BundleDropOtaJSON.integer(scenario["originResolve"]), name)
        XCTAssertEqual(counter.count("artifacts/authorize"), BundleDropOtaJSON.integer(scenario["authorize"]), name)
      }
    }
  }

  func testInvalidAndExpiredSignedAuthorityUseOneOriginFallback() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    for expired in [false, true] {
      let counter = RequestCounter()
      let client = try client(fixture, lane: XCTUnwrap(fixture.lanes["manifest"]), counter: counter,
                              invalidSignature: !expired, leaseExpired: expired)
      let context = fixture.context(current: targetHash)
      let diagnostics = BundleDropOtaDiagnostics(channel: context.request.channelName)
      let response = try await client.resolve(context, heartbeat: false, canContinue: { true }, diagnostic: diagnostics.record)
      XCTAssertEqual(response?.wire["action"] as? String, "NOOP")
      XCTAssertEqual(counter.count("resolve"), 1)
      XCTAssertEqual(counter.count("artifacts/authorize"), 0)
      XCTAssertEqual(diagnostics.events.first?["name"] as? String,
                     expired ? "authority_lease_expired" : "authority_lease_invalid_signature")
    }
  }

  func testPrivateTargetingPreservesWorkerDecisionsAndScopesAvailabilityFallback() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    let signedLane = Data([10]) + (try XCTUnwrap(fixture.lanes["privateTargeting"])) + Data([10])
    let envelopeHash = SHA256.hash(data: signedLane).map { String(format: "%02x", $0) }.joined()
    for scenario in ["match", "nonmatch", "rejected", "unavailable",
                     "legacy-install", "legacy-noop", "malformed-ack", "different-channel"] {
      let counter = RequestCounter()
      let context = fixture.context(current: nil, edgeChannel: scenario == "different-channel" ? "other" : fixture.channel,
                                    properties: ["group": scenario])
      let client = try client(fixture, lane: signedLane, counter: counter, privateResponse: { payload in
        XCTAssertEqual(payload["generation"] as? Int, 9)
        XCTAssertEqual(payload["privateTargetingBindingVersion"] as? Int, 1)
        XCTAssertEqual(payload["privateTargetingEnvelopeVersion"] as? Int, 1)
        XCTAssertEqual(payload["manifestEnvelopeSha256"] as? String, envelopeHash)
        XCTAssertEqual(payload["manifestAccessId"] as? String, fixture.delivery.manifestAccessId)
        XCTAssertEqual((payload["currentUserProperties"] as? Object)?["group"] as? String, scenario)
        XCTAssertNil(payload["targetHash"])
        if scenario == "rejected" { throw BundleDropOtaError.http(403) }
        if scenario == "unavailable" { throw BundleDropOtaError.http(503) }
        if scenario == "legacy-noop" { return ["action": "NOOP", "reason": "TARGETING_NOT_MATCHED"] }
        guard ["match", "legacy-install", "malformed-ack"].contains(scenario) else {
          return ["action": "NOOP", "reason": "TARGETING_NOT_MATCHED", "privateTargetingBindingVersion": 1,
                  "privateTargetingEnvelopeVersion": 1]
        }
        var response: Object = ["action": "INSTALL", "mode": "full", "target": [
          "bundleHash": String(repeating: "a", count: 64), "runtimeVersion": fixture.runtime,
          "manifestUrl": "https://cdn.example.test/manifest.json", "downloadUrl": "https://cdn.example.test/full.zip",
        ]]
        response["privateTargetingBindingVersion"] = 1
        if scenario == "match" { response["privateTargetingEnvelopeVersion"] = 1 }
        if scenario == "malformed-ack" { response["privateTargetingEnvelopeVersion"] = "1" }
        return response
      })
      let diagnostics = BundleDropOtaDiagnostics(channel: context.request.channelName)
      let result = try await client.resolve(context, heartbeat: false, canContinue: { true }, diagnostic: diagnostics.record)
      let wire = try XCTUnwrap(result?.wire)
      let edgeOnly = ["match", "nonmatch"].contains(scenario)
      XCTAssertEqual(wire["action"] as? String, scenario == "match" ? "INSTALL" : "NOOP", scenario)
      if scenario == "rejected" { XCTAssertEqual(wire["reason"] as? String, "PRIVATE_TARGETING_SCOPE_DENIED") }
      XCTAssertEqual(BundleDropOtaJSON.decisionGeneration(wire), 9, scenario)
      if scenario == "match" {
        XCTAssertEqual(wire["hash"] as? String, String(repeating: "a", count: 64))
        _ = try await client.authorize(wire, context: context, canContinue: { true }, diagnostic: diagnostics.record)
      }
      XCTAssertEqual(counter.count("artifacts/authorize"), scenario == "different-channel" ? 0 : 1, scenario)
      XCTAssertEqual(counter.count("resolve"), edgeOnly || scenario == "rejected" ? 0 : 1, scenario)
      if scenario == "unavailable" {
        XCTAssertTrue(diagnostics.events.contains { ($0["details"] as? Object)?["reason"] as? String == "private_targeting_edge_http_503" })
      }
    }
  }

  func testEnrolledAutomaticAuthorizationRefreshesARejectedGenerationAtMostOnce() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    let newHash = String(repeating: "6", count: 64)
    let cases: [(String, String, String, String?, [Int])] = [
      ("unchanged", "manifest", "NOOP", "EDGE_GENERATION_UNAVAILABLE", [7]),
      ("newer", "recoveryInstall", "INSTALL", nil, [7, 10]),
      ("fresh-noop", "recoveryNoop", "NOOP", "NO_PUBLISHED_BUNDLE", [7]),
      ("deadline", "recoveryInstall", "NOOP", "EDGE_GENERATION_UNAVAILABLE", [7]),
      ("second-stale", "recoveryInstall", "NOOP", "EDGE_GENERATION_UNAVAILABLE", [7, 10]),
      ("private-newer", "recoveryPrivate", "INSTALL", nil, [9, 10]),
      ("private-denied-after-refresh", "recoveryPrivate", "NOOP", "PRIVATE_TARGETING_SCOPE_DENIED", [9, 10]),
      ("private-to-local", "recoveryInstall", "INSTALL", nil, [9, 10]),
      ("private-revoked", "recoveryRevoked", "ROLLBACK", "CURRENT_REVOKED_NO_COMPATIBLE_TARGET", [9]),
      ("breaker", "recoveryInstall", "NOOP", "TARGETING_NOT_MATCHED", [7]),
    ]
    for (name, newerLane, action, reason, expectedGrants) in cases {
      let path = root.appendingPathComponent(name)
      try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
      let counter = RequestCounter()
      let oldLane = try XCTUnwrap(fixture.lanes[name.hasPrefix("private") ? "privateTargeting" : "manifest"])
      let freshLane = try XCTUnwrap(fixture.lanes[newerLane])
      let lease = try JSONSerialization.data(withJSONObject: fixture.lease)
      let context = fixture.context(current: name == "private-revoked" ? targetHash : nil, edgeChannel: fixture.channel)
      var grants: [Int] = []
      var monotonic: TimeInterval = 10
      let client = BundleDropOtaDelivery(root: path, documents: root, fetch: { url, _, _ in
        if url.hasSuffix("publisher-lease.json") {
          counter.record("lease")
          return lease
        }
        counter.record("manifest")
        if counter.count("manifest") == 1 { return oldLane }
        if name == "deadline" { monotonic += 1 }
        return freshLane
      }, post: { route, _, payload, _ in
        counter.record(route)
        if route == "resolve" {
          return try JSONSerialization.data(withJSONObject: ["action": "NOOP", "reason": "TARGETING_NOT_MATCHED", "scopedFallbackVersion": 1,
            "privateTargetingEnvelopeVersion": 1])
        }
        XCTAssertEqual(route, "artifacts/authorize")
        let generation = try XCTUnwrap(payload["generation"] as? Int)
        grants.append(generation)
        if payload["edgeResolve"] as? Bool == true {
          XCTAssertEqual(payload["privateTargetingBindingVersion"] as? Int, 1)
          XCTAssertEqual(payload["manifestAccessId"] as? String, fixture.delivery.manifestAccessId)
        } else {
          XCTAssertNil(payload["privateTargetingBindingVersion"])
          XCTAssertNil(payload["manifestAccessId"])
        }
        if name == "breaker" { throw BundleDropOtaError.clientAuthorityDisabled }
        if generation < 10 || name == "second-stale" { throw BundleDropOtaError.authorizationGenerationChanged }
        if name == "private-denied-after-refresh" { throw BundleDropOtaError.http(403) }
        if name == "private-newer" { XCTAssertEqual(payload["edgeResolve"] as? Bool, true) }
        else { XCTAssertEqual(payload["targetHash"] as? String, newHash) }
        var response: Object = ["action": "INSTALL", "mode": "full", "target": [
          "bundleHash": newHash, "runtimeVersion": fixture.runtime,
          "manifestUrl": "https://cdn.example.test/manifest.json", "downloadUrl": "https://cdn.example.test/full.zip",
        ]]
        if name == "private-newer" {
          response["privateTargetingBindingVersion"] = 1
          response["privateTargetingEnvelopeVersion"] = 1
        }
        return try JSONSerialization.data(withJSONObject: response)
      }, now: { fixture.now }, monotonicNow: { monotonic }, persistRevocations: { _ in })
      let diagnostics = BundleDropOtaDiagnostics(channel: context.request.channelName)
      let initial = try await client.resolve(context, heartbeat: false, canContinue: { true },
                                             diagnostic: diagnostics.record, generationRefreshBudget: { 1 })
      let checked = try XCTUnwrap(initial)
      var decision = checked.wire
      if decision["action"] as? String == "INSTALL" {
        let authorized = try await client.authorize(decision, context: context, canContinue: { true },
                                                     diagnostic: diagnostics.record, generationRefreshBudget: { 1 },
                                                     verifiedLeaseExpiresAt: checked.leaseExpiresAt)
        decision = try XCTUnwrap(authorized)
      }
      XCTAssertEqual(decision["action"] as? String, action, name)
      XCTAssertEqual(decision["reason"] as? String, reason, name)
      if action == "INSTALL" { XCTAssertEqual(decision["hash"] as? String, newHash, name) }
      XCTAssertEqual(grants, expectedGrants, name)
      XCTAssertEqual(counter.count("manifest"), name == "breaker" ? 1 : 2, name)
      XCTAssertEqual(counter.count("lease"), 1, name)
      XCTAssertEqual(counter.count("resolve"), name == "breaker" ? 1 : 0, name)
    }
  }

  func testScopedExactFallbackPreservesSignedTargetAndRequiresAcknowledgment() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    let lane = try XCTUnwrap(fixture.lanes["manifest"])
    let lease = try JSONSerialization.data(withJSONObject: fixture.lease)
    let patch = try object(fixture.expected["patch"])
    let hash = try XCTUnwrap(patch["targetHash"] as? String)
    let context = fixture.context(current: patch["currentHash"] as? String, version: 1, edgeChannel: fixture.channel)
    for scenario in ["full", "old-backend", "wrong-ack", "other-target", "wrong-key", "selection-changed", "stale-origin"] {
      let path = root.appendingPathComponent(scenario)
      try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
      let count = RequestCounter()
      let client = BundleDropOtaDelivery(root: path, documents: root, fetch: { url, _, _ in
        if url.hasSuffix("publisher-lease.json") { return lease }
        count.record("manifest")
        return lane
      }, post: { route, _, payload, _ in
        count.record(route)
        if route == "artifacts/authorize" {
          throw BundleDropOtaError.http(scenario == "selection-changed" ? 409 : 503)
        }
        XCTAssertEqual(route, "resolve")
        let scope = try XCTUnwrap(payload["scopedFallback"] as? Object)
        XCTAssertEqual(scope["version"] as? Int, 1)
        XCTAssertEqual(scope["manifestAccessId"] as? String, fixture.delivery.manifestAccessId)
        let exact = try XCTUnwrap(scope["exact"] as? Object)
        XCTAssertEqual(exact["generation"] as? Int, 7)
        XCTAssertEqual(exact["targetReleaseRef"] as? String, "release-2")
        XCTAssertEqual(exact["targetHash"] as? String, hash)
        if scenario == "wrong-key" { throw BundleDropOtaError.http(403) }
        if scenario == "stale-origin" { throw BundleDropOtaError.authorizationGenerationChanged }
        var response: Object = ["action": "INSTALL", "mode": "full", "target": [
          "bundleHash": scenario == "other-target" ? String(repeating: "6", count: 64) : hash,
          "runtimeVersion": fixture.runtime, "manifestUrl": "https://cdn.example.test/manifest.json",
          "downloadUrl": "https://cdn.example.test/full.zip",
        ]]
        if scenario != "old-backend" { response["scopedFallbackVersion"] = scenario == "wrong-ack" ? "1" as Any : 1 }
        return try JSONSerialization.data(withJSONObject: response)
      }, now: { fixture.now }, persistRevocations: { _ in })
      let initial = try await client.resolve(context, heartbeat: false, canContinue: { true }, diagnostic: { _, _, _ in })
      let decision = try XCTUnwrap(initial?.wire)
      XCTAssertEqual(decision["mode"] as? String, "patch")
      let result = try await client.authorize(decision, context: context, canContinue: { true }, diagnostic: { _, _, _ in },
                                              generationRefreshBudget: { 1 }, verifiedLeaseExpiresAt: initial?.leaseExpiresAt)
      XCTAssertEqual(result?["action"] as? String, scenario == "full" ? "INSTALL" : "NOOP", scenario)
      if scenario == "full" {
        XCTAssertEqual(result?["mode"] as? String, "full")
        XCTAssertEqual(result?["hash"] as? String, hash)
        XCTAssertEqual(BundleDropOtaJSON.decisionGeneration(try XCTUnwrap(result)), 7)
        XCTAssertEqual((result?["runtimeDelivery"] as? Object)?["fullBundleHash"] as? String,
                       (decision["runtimeDelivery"] as? Object)?["fullBundleHash"] as? String)
      }
      XCTAssertEqual(count.count("resolve"), scenario == "selection-changed" ? 0 : 1, scenario)
      XCTAssertEqual(count.count("manifest"), scenario == "stale-origin" ? 2 : 1, scenario)
    }
  }

  func testFirstSignedGenerationFencesEarlierScopedOriginDecision() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    let lane = try XCTUnwrap(fixture.lanes["recoveryNoop"])
    let lease = try JSONSerialization.data(withJSONObject: fixture.lease)
    let context = fixture.context(current: nil, directory: true)
    var missing = true
    let client = BundleDropOtaDelivery(root: root, documents: root, fetch: { url, _, _ in
      if url.hasSuffix("publisher-lease.json") { return lease }
      if missing { throw BundleDropOtaError.http(503) }
      return lane
    }, post: { route, _, _, _ in
      XCTAssertEqual(route, "resolve")
      return try JSONSerialization.data(withJSONObject: ["action": "INSTALL", "mode": "full", "scopedFallbackVersion": 1, "privateTargetingEnvelopeVersion": 1, "target": [
        "bundleHash": self.targetHash, "runtimeVersion": fixture.runtime, "manifestUrl": "https://cdn.example.test/manifest.json",
        "downloadUrl": "https://cdn.example.test/full.zip",
      ]])
    }, now: { fixture.now }, persistRevocations: { _ in })
    let result = try await client.resolve(context, heartbeat: false, canContinue: { true }, diagnostic: { _, _, _ in })
    let wire = try XCTUnwrap(result?.wire)
    XCTAssertEqual(BundleDropOtaJSON.decisionGeneration(wire), 0)
    XCTAssertNoThrow(try client.withGeneration(0, lane: context.laneKey) {})

    missing = false
    let newer = try await client.resolve(context, heartbeat: false, canContinue: { true }, diagnostic: { _, _, _ in })
    XCTAssertEqual(newer?.wire["action"] as? String, "NOOP")
    do {
      _ = try await client.authorize(wire, context: context, canContinue: { true }, diagnostic: { _, _, _ in })
      XCTFail("Superseded fallback must not start a transfer")
    } catch BundleDropOtaError.staleScope {}
    XCTAssertThrowsError(try client.withGeneration(0, lane: context.laneKey) {})
  }

  func testAuthoritative404UsesOneScopedLookupAndBoundsRecovery() async throws {
    let fixture = try DeliveryFixture(fixture: readFixture("native-ota-delivery-parity-v1"))
    let scenarios = try XCTUnwrap(readFixture("native-ota-directory-v1")["cases"] as? [Object])
    let signedNoop = try XCTUnwrap(fixture.lanes["recoveryNoop"])
    for scenario in scenarios {
      let name = try XCTUnwrap(scenario["name"] as? String)
      let path = root.appendingPathComponent(name)
      try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
      let count = RequestCounter()
      let lease = try JSONSerialization.data(withJSONObject: fixture.lease)
      let context = fixture.context(current: nil, directory: true)
      var monotonic: TimeInterval = 10
      let client = BundleDropOtaDelivery(root: path, documents: root, fetch: { url, _, allowRedirects in
        if url.hasSuffix("publisher-lease.json") {
          count.record("lease")
          return name == "invalid-lease" ? Data("{}".utf8) : lease
        }
        XCTAssertFalse(allowRedirects)
        count.record("manifest")
        let read = count.count("manifest")
        if name == "deadline" && read == 2 { monotonic += 1 }
        if name == "non-404" { throw BundleDropOtaError.http(503) }
        if name == "signed-hit" || name == "published-available" && read == 2 { return signedNoop }
        throw BundleDropOtaError.http(404)
      }, post: { route, _, payload, _ in
        if route == "resolve" {
          count.record("origin")
          let scope = try XCTUnwrap(payload["scopedFallback"] as? Object)
          XCTAssertEqual(scope["manifestAccessId"] as? String, fixture.delivery.manifestAccessId)
          XCTAssertNil(scope["exact"])
          return try JSONSerialization.data(withJSONObject: ["action": "NOOP", "reason": "TARGETING_NOT_MATCHED", "scopedFallbackVersion": 1,
            "privateTargetingEnvelopeVersion": 1])
        }
        XCTAssertEqual(route, "artifacts/authorize")
        count.record("lookup")
        XCTAssertEqual(payload["manifestAccessId"] as? String, fixture.delivery.manifestAccessId)
        XCTAssertEqual(payload["lookupVersion"] as? Int, 1)
        var echo = payload
        echo.removeValue(forKey: "manifestAccessId")
        echo["state"] = scenario["state"]
        if name == "scope-mismatch" { echo["channelName"] = "wrong-channel" }
        return try JSONSerialization.data(withJSONObject: echo)
      }, now: { fixture.now }, monotonicNow: { monotonic }, persistRevocations: { _ in })
      let budget: (() -> TimeInterval)? = name == "manual" ? nil : { 1 }
      let decision = try await client.resolve(context, heartbeat: false, canContinue: { true },
                                              diagnostic: { _, _, _ in }, generationRefreshBudget: budget)
      XCTAssertEqual(decision?.wire["reason"] as? String, scenario["decision"] as? String, name)
      for operation in ["manifest", "lookup", "origin"] {
        XCTAssertEqual(count.count(operation), scenario[operation] as? Int, name)
      }
      XCTAssertEqual(count.count("lease"), 1, name)
    }
  }

  private func scope(binary: String = "store-1", runtime: String = "1.0.0",
                     bakedChannel: String? = "develop") throws -> BundleDropOtaScope {
    try BundleDropOtaScope(root: root, bakedChannel: bakedChannel, binaryIdentity: binary, runtimeIdentity: runtime)
  }

  private func pending(_ token: BundleDropOtaScopeToken, allowColdLaunch: Bool = true,
                       generation: Int? = nil, lane: String? = nil) -> BundleDropOtaPending {
    BundleDropOtaPending(
      scope: token, hash: targetHash, generation: generation, laneKey: lane, targetExpiresAt: nil,
      bundleVersion: 3, version: "1.0.0", installedAt: "2026-08-17T00:00:00Z",
      policy: allowColdLaunch ? .onNextLaunch : .manual, allowColdLaunch: allowColdLaunch, rollback: policy
    )
  }

  private func readFixture(_ name: String) throws -> Object {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("test-fixtures/\(name).json")
    return try BundleDropOtaJSON.object(Data(contentsOf: file))
  }

  private func object(_ value: Any?) throws -> Object {
    try XCTUnwrap(value as? Object)
  }

  private func startupConfig(_ input: Object) throws -> BundleDropOtaStartupConfiguration {
    try JSONDecoder().decode(BundleDropOtaStartupConfiguration.self, from: JSONSerialization.data(withJSONObject: input))
  }

  private func client(_ fixture: DeliveryFixture, lane: Data, counter: RequestCounter,
                      invalidSignature: Bool = false, leaseExpired: Bool = false,
                      privateResponse: ((Object) throws -> Object)? = nil) throws -> BundleDropOtaDelivery {
    let path = root.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
    var lease = fixture.lease
    if invalidSignature {
      let signature = try XCTUnwrap(lease["signature"] as? String)
      lease["signature"] = (signature.first == "A" ? "B" : "A") + String(signature.dropFirst())
    }
    let signedLease = try JSONSerialization.data(withJSONObject: lease)
    return BundleDropOtaDelivery(
      root: path, documents: root,
      fetch: { url, _, _ in
        if url.hasSuffix("publisher-lease.json") {
          counter.record("lease")
          return signedLease
        }
        XCTAssertTrue(url.contains("/lanes/UUEgLyDOsg/ios/MS4yLjMrbmF0aXZlLzQy/current.json"), url)
        counter.record("manifest")
        return lane
      },
      post: { operation, config, payload, _ in
        counter.record(operation)
        guard operation == "artifacts/authorize" else {
          XCTAssertEqual(operation, "resolve")
          let scope = try XCTUnwrap(payload["scopedFallback"] as? Object)
          XCTAssertEqual(scope["manifestAccessId"] as? String, fixture.delivery.manifestAccessId)
          XCTAssertNil(scope["exact"])
          var response: Object = ["action": "NOOP", "reason": "TARGETING_NOT_MATCHED", "scopedFallbackVersion": 1,
            "privateTargetingEnvelopeVersion": 1]
          if privateResponse != nil {
            let binding = try XCTUnwrap(scope["privateTargeting"] as? Object)
            XCTAssertEqual(binding["version"] as? Int, 1)
            XCTAssertEqual(binding["generation"] as? Int, 9)
            XCTAssertEqual(binding["manifestEnvelopeSha256"] as? String,
                           SHA256.hash(data: lane).map { String(format: "%02x", $0) }.joined())
            response["privateTargetingEnvelopeVersion"] = 1
          }
          return try JSONSerialization.data(withJSONObject: response)
        }
        if payload["edgeResolve"] as? Bool == true {
          XCTAssertEqual(config.serverUrl, "https://api.example.test")
          XCTAssertEqual(config.project.apiKey, "fixture-key")
          return try JSONSerialization.data(withJSONObject: XCTUnwrap(privateResponse)(payload))
        }
        XCTAssertEqual(payload["generation"] as? Int, 7)
        XCTAssertEqual(payload["targetReleaseRef"] as? String, "release-2")
        let mode = try XCTUnwrap(payload["mode"] as? String)
        let target: Object = [
          "bundleHash": try XCTUnwrap(payload["targetHash"]), "manifestUrl": "https://cdn.example.test/manifest.json",
          "downloadUrl": "https://cdn.example.test/full.zip", "runtimeVersion": fixture.runtime,
        ]
        var response: Object = ["action": "INSTALL", "target": target, "mode": mode]
        if mode == "patch" {
          let xdelta = payload["patchArtifactRef"] as? String == "patch-xdelta"
          let patch: Object = [
            "algorithm": xdelta ? "xdelta3-vcdiff" : "asset-only-v1",
            "patchSetHash": String(repeating: xdelta ? "e" : "f", count: 64),
            "patchesUrl": "https://cdn.example.test/patch.zip",
          ]
          response["baseHash"] = payload["currentHash"]
          response["patchSet"] = xdelta ? patch : patch.merging([
            "assets": ["missingAssetsHash": String(repeating: "3", count: 64),
                       "missingAssetsUrl": "https://cdn.example.test/assets.zip"],
          ]) { _, new in new }
          response["fallback"] = ["mode": "full", "downloadUrl": "https://cdn.example.test/full.zip"]
        }
        return try JSONSerialization.data(withJSONObject: response)
      },
      now: { fixture.now.addingTimeInterval(leaseExpired ? 20 : 0) },
      persistRevocations: { _ in }
    )
  }

  private struct DeliveryFixture {
    let now: Date
    let delivery: BundleDropOtaConfiguration.Delivery
    let project: String
    let channel: String
    let runtime: String
    let installIds: [String: String]
    let lanes: [String: Data]
    let lease: Object
    let expected: Object

    init(fixture: Object) throws {
      let identity = try XCTUnwrap(fixture["identity"] as? Object)
      project = try XCTUnwrap(identity["projectSlug"] as? String)
      channel = try XCTUnwrap(identity["channelName"] as? String)
      runtime = try XCTUnwrap(identity["runtimeVersion"] as? String)
      now = try XCTUnwrap(BundleDropOtaManifest.date(fixture["now"]))
      installIds = try XCTUnwrap(fixture["installIds"] as? [String: String])
      expected = try XCTUnwrap(fixture["expected"] as? Object)
      lease = try XCTUnwrap(fixture["lease"] as? Object)
      let variants = try XCTUnwrap(fixture["platforms"] as? [String: Object])
      let ios = try XCTUnwrap(variants["ios"])
      lanes = try ios.mapValues { try JSONSerialization.data(withJSONObject: $0) }
      delivery = try JSONDecoder().decode(BundleDropOtaConfiguration.Delivery.self, from: JSONSerialization.data(withJSONObject: fixture))
    }

    func context(current: String?, version: Int? = nil, inRollout: Bool = true, edgeChannel: String? = nil, directory: Bool = false,
                 properties: Object = [:]) -> BundleDropOtaDelivery.Context {
      let trust = BundleDropOtaConfiguration.Delivery(manifestBaseUrl: delivery.manifestBaseUrl,
        manifestAccessId: delivery.manifestAccessId, publicKeys: delivery.publicKeys,
        edgeAuthorizationChannel: edgeChannel, edgeAuthorizationVersion: directory ? 1 : nil)
      let config = BundleDropOtaConfiguration(
        serverUrl: "https://api.example.test", project: .init(slug: project, apiKey: directory || edgeChannel != nil ? "fixture-key" : nil),
        rollback: .init(maxCrashCount: 3, healthCheckMode: "auto", healthyAfterSec: 0), runtimeDelivery: trust
      )
      return BundleDropOtaDelivery.Context(
        request: .init(config: config, channelName: channel, environment: "qa", policy: .onNextLaunch),
        runtime: runtime, hash: current, currentChannel: current == nil ? nil : channel, currentVersion: version,
        installId: installIds[inRollout ? "inRollout" : "outOfRollout"] ?? "", properties: properties, rejected: [],
        algorithms: ["xdelta3-vcdiff", "asset-only-v1"]
      )
    }
  }

  private final class RequestCounter {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]

    func record(_ operation: String) {
      lock.lock()
      defer { lock.unlock() }
      counts[operation, default: 0] += 1
    }

    func count(_ operation: String) -> Int {
      lock.lock()
      defer { lock.unlock() }
      return counts[operation, default: 0]
    }
  }
}
