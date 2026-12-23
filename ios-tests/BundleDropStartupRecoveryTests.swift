import CryptoKit
import XCTest
@testable import BundleDropIOSCore

final class BundleDropStartupRecoveryTests: XCTestCase {
  func testPreverifiedStartupCommitsOneAttemptAndChecksLatestRecoveryAuthority() throws {
    let candidate = try makeBundle(contents: String(repeating: "native ota", count: 180))
    let controller = makeController(ids: ["native-startup-attempt"])
    let proof = controller.prepareStartupVerification(additionalHash: candidate.hash)
    try controller.withStartupVerification(proof) {
      _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
      let first = controller.selectStartupBundle()
      XCTAssertEqual(first.bundleURL, candidate.bundleURL)
      XCTAssertEqual(first.attemptId, "native-startup-attempt")
      XCTAssertEqual(controller.selectStartupBundle(), first)
    }
    XCTAssertEqual(try readLedger().activeAttempt?.unacknowledgedLaunchCount, 0)
    try controller.setRevokedHashes([candidate.hash])
    let recovered = controller.withStartupVerification(proof) { controller.selectStartupBundle() }
    XCTAssertNil(recovered.bundleURL)
    XCTAssertNil(recovered.attemptId)
  }

  func testPreflightReconcilesPriorCrashThresholdWithoutBeginningAnAttempt() throws {
    let stable = try makeBundle(contents: "healthy fallback")
    try establishNativeStable(stable.hash)
    let failed = try makeBundle(contents: "probationary OTA")
    let prior = makeController(ids: ["previous-attempt"])
    _ = try prior.activateCandidate(hash: failed.hash, maxCrashCount: 1, healthCheckMode: "manual", healthyAfterSec: 0)
    XCTAssertEqual(prior.selectStartupBundle().attemptId, "previous-attempt")
    let replacement = try makeBundle(contents: "early native update")
    let launch = makeController(ids: ["previous-crash-event", "first-attempt-in-new-process"])
    let proof = launch.prepareStartupVerification(additionalHash: replacement.hash)
    try launch.withStartupVerification(proof) {
      launch.reconcileBeforePreflight()
      let reconciled = try readLedger()
      XCTAssertEqual(reconciled.quarantinedHashes, [failed.hash])
      XCTAssertEqual(reconciled.pendingRecoveryEvents.first?.id, "previous-crash-event")
      XCTAssertEqual(reconciled.pendingRecoveryEvents.first?.crashCount, 1)
      XCTAssertNil(reconciled.activeAttempt)
      XCTAssertEqual(launch.passiveCurrentBundle(), stable.bundleURL)
      _ = try launch.activateCandidate(hash: replacement.hash, maxCrashCount: 1, healthCheckMode: "manual", healthyAfterSec: 0)
      let first = launch.selectStartupBundle()
      XCTAssertEqual(first.bundleURL, replacement.bundleURL)
      XCTAssertEqual(first.attemptId, "first-attempt-in-new-process")
    }
  }

  func testNativeInstallerReconstructsPatchAndVerifiesSameTargetZipFallback() async throws {
    let initial = try makeBundle(contents: "native OTA base")
    let next = try makeBundle(contents: "native OTA target")
    let bundle = next.bundleURL.deletingLastPathComponent()
    let zip = try archive(bundle)
    let patchDirectory = tempRoot.appendingPathComponent("patch")
    let replacement = patchDirectory.appendingPathComponent("files/full")
    try FileManager.default.createDirectory(at: replacement, withIntermediateDirectories: true)
    try FileManager.default.copyItem(at: next.bundleURL, to: replacement.appendingPathComponent("main.jsbundle"))
    try FileManager.default.copyItem(at: bundle.appendingPathComponent("bundle-manifest.json"),
                                     to: patchDirectory.appendingPathComponent("bundle-manifest.json"))
    let patch = try archive(patchDirectory)
    let manifest = try BundleDropOtaJSON.object(Data(contentsOf: bundle.appendingPathComponent("bundle-manifest.json")))
    let signed: [String: Any] = [
      "manifestHash": try XCTUnwrap(manifest["manifestHash"]), "jsBundleHash": try XCTUnwrap(manifest["jsBundleHash"]),
      "fullBundleHash": try BundleDropFileOps.sha256File(zip.path),
    ]
    let decision: [String: Any] = [
      "action": "INSTALL", "mode": "patch", "baseHash": initial.hash, "hash": next.hash,
      "runtimeVersion": runtimeVersion, "runtimeDelivery": signed,
      "patchSet": [
        "algorithm": "asset-only-v1", "patchSetHash": try BundleDropFileOps.sha256File(patch.path),
        "patchesUrl": "https://cdn.example.test/patch.zip",
      ],
      "fallback": ["mode": "full", "downloadUrl": "https://cdn.example.test/full.zip"],
    ]
    try FileManager.default.removeItem(at: bundle)
    let staleTarget = tempRoot.appendingPathComponent("bundles/_patch_target_\(next.hash)")
    let nativeOrphan = staleTarget.appendingPathComponent("native-\(UUID().uuidString)")
    let legacyWorkspace = staleTarget.appendingPathComponent("legacy-file")
    try FileManager.default.createDirectory(at: nativeOrphan, withIntermediateDirectories: true)
    try Data().write(to: legacyWorkspace)

    for patchRejected in [false, true] {
      var requests: [String] = []
      var reportedFailure = false
      var input = decision
      if patchRejected { input.removeValue(forKey: "runtimeDelivery") }
      let output = try await BundleDropOtaInstaller.prepare(
        input, root: tempRoot, currentHash: initial.hash, runtime: runtimeVersion, skipPatch: false,
        canContinue: { true }, reportPatchFailure: { reportedFailure = true }, progress: { _ in },
        download: { url, destination in
          requests.append(url)
          try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
          if url.hasSuffix("patch.zip"), patchRejected { throw BundleDropOtaError.http(403) }
          try FileManager.default.copyItem(at: url.hasSuffix("patch.zip") ? patch : zip, to: destination)
        }
      )
      defer { output.removeTemporaryFiles() }
      XCTAssertEqual(output.manifest["bundleHash"] as? String, next.hash)
      XCTAssertEqual(try String(contentsOf: output.source.appendingPathComponent("main.jsbundle")), "native OTA target")
      XCTAssertEqual(reportedFailure, patchRejected)
      XCTAssertEqual(requests, patchRejected
                     ? ["https://cdn.example.test/patch.zip", "https://cdn.example.test/full.zip"]
                     : ["https://cdn.example.test/patch.zip"])
      XCTAssertFalse(FileManager.default.fileExists(atPath: nativeOrphan.path))
      XCTAssertTrue(FileManager.default.fileExists(atPath: legacyWorkspace.path))
    }

    do {
      _ = try await BundleDropOtaInstaller.prepare(
        decision, root: tempRoot, currentHash: initial.hash, runtime: runtimeVersion, skipPatch: false,
        canContinue: { true }, reportPatchFailure: { XCTFail("Managed authorization failures need a refresh") },
        progress: { _ in }, download: { url, _ in
          XCTAssertEqual(url, "https://cdn.example.test/patch.zip")
          throw BundleDropOtaError.http(401)
        }
      )
      XCTFail("Accepted an unauthorized managed patch")
    } catch let error as BundleDropOtaInstaller.TransportError {
      XCTAssertTrue(error.authorizationRejected)
      XCTAssertEqual(error.source, .patchZip)
    }
  }

  func testNativeInstallerReconstructsXdeltaIntoPrivateWorkspace() async throws {
    let root = tempRoot.appendingPathComponent("bundle-drop")
    let targetText = "Bundle Drop xdelta target fixture\nline two\n"
    let base = try makeBundle(contents: "Bundle Drop xdelta base fixture\nline one\n", bundleRoot: root)
    let target = try makeBundle(contents: targetText, bundleRoot: root)
    let targetDirectory = target.bundleURL.deletingLastPathComponent()
    let patchDirectory = tempRoot.appendingPathComponent("delta")
    let deltaFiles = patchDirectory.appendingPathComponent("files/xdelta")
    try FileManager.default.createDirectory(at: deltaFiles, withIntermediateDirectories: true)
    let delta = Data([
      0xd6, 0xc3, 0xc4, 0x00, 0x04, 0x15, 0x74, 0x61, 0x72, 0x67, 0x65, 0x74,
      0x2e, 0x74, 0x78, 0x74, 0x2f, 0x2f, 0x62, 0x61, 0x73, 0x65, 0x2e, 0x74,
      0x78, 0x74, 0x2f, 0x05, 0x25, 0x00, 0x1a, 0x2b, 0x00, 0x0a, 0x05, 0x02,
      0x5d, 0x5e, 0x0f, 0xb6, 0x74, 0x61, 0x72, 0x67, 0x65, 0x74, 0x74, 0x77,
      0x6f, 0x0a, 0x13, 0x13, 0x07, 0x1e, 0x05, 0x00, 0x17,
    ])
    try delta.write(to: deltaFiles.appendingPathComponent("main.jsbundle.vcdiff"))
    let manifest = targetDirectory.appendingPathComponent("bundle-manifest.json")
    try FileManager.default.copyItem(at: manifest, to: patchDirectory.appendingPathComponent("bundle-manifest.json"))
    let zip = try archive(patchDirectory)
    try FileManager.default.removeItem(at: targetDirectory)

    let decision: [String: Any] = [
      "action": "INSTALL", "mode": "patch", "baseHash": base.hash, "hash": target.hash,
      "runtimeVersion": runtimeVersion, "patchSet": [
        "algorithm": "xdelta3-vcdiff", "patchSetHash": try BundleDropFileOps.sha256File(zip.path),
        "patchesUrl": "https://cdn.example.test/patch.zip",
      ],
    ]
    let output = try await BundleDropOtaInstaller.prepare(
      decision, root: root, currentHash: base.hash, runtime: runtimeVersion, skipPatch: false,
      canContinue: { true }, reportPatchFailure: { XCTFail("The xdelta patch should not need a fallback") },
      progress: { _ in }, download: { url, destination in
        XCTAssertTrue(url.hasSuffix("patch.zip"))
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.copyItem(at: zip, to: destination)
      }
    )
    defer { output.removeTemporaryFiles() }
    XCTAssertEqual(try String(contentsOf: output.source.appendingPathComponent("main.jsbundle")), targetText)
    XCTAssertEqual(output.manifest["bundleHash"] as? String, target.hash)
  }

  func testFullFallbackFinishesWhilePatchFailureReportIsPending() async throws {
    let stable = try makeBundle(contents: "healthy fallback")
    try establishNativeStable(stable.hash)
    let next = try makeBundle(contents: "new full target")
    let target = next.bundleURL.deletingLastPathComponent()
    let zip = try archive(target)
    try FileManager.default.removeItem(at: target)

    let patchURL = "https://cdn.example.test/patch.zip"
    let fullURL = "https://cdn.example.test/full.zip"
    let decision: [String: Any] = [
      "action": "INSTALL", "mode": "patch", "baseHash": stable.hash, "hash": next.hash,
      "runtimeVersion": runtimeVersion,
      "patchSet": [
        "algorithm": "asset-only-v1", "patchSetHash": String(repeating: "a", count: 64), "patchesUrl": patchURL,
      ],
      "fallback": ["mode": "full", "downloadUrl": fullURL],
    ]
    let config = BundleDropOtaConfiguration(
      serverUrl: "https://api.example.test", project: .init(slug: "demo", apiKey: "fixture"),
      rollback: .init(maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0), runtimeDelivery: nil
    )
    let context = BundleDropOtaDelivery.Context(
      request: .init(config: config, channelName: "stable", environment: nil, policy: .immediate),
      runtime: runtimeVersion, hash: stable.hash, currentChannel: nil, currentVersion: nil,
      installId: "report-test", properties: [:], rejected: [], algorithms: ["asset-only-v1"]
    )

    let scenarios: [(reportError: URLError.Code?, failFull: Bool)] = [
      (nil, false), (.cannotConnectToHost, false), (.timedOut, false), (.timedOut, true),
    ]
    for scenario in scenarios {
      let started = expectation(description: "One bounded report for the failed patch")
      started.assertForOverFulfill = true
      let returned = expectation(description: "The report returned")
      let (hold, release) = AsyncStream<Void>.makeStream()
      defer { release.finish() }
      let delivery = BundleDropOtaDelivery(root: tempRoot, documents: tempRoot, post: { path, _, body, timeout in
        XCTAssertEqual(path, "patch/apply-failure")
        XCTAssertEqual(timeout, 1.5)
        XCTAssertEqual(body["targetHash"] as? String, next.hash)
        XCTAssertEqual(body["baseHash"] as? String, stable.hash)
        started.fulfill()
        for await _ in hold {}
        defer { returned.fulfill() }
        if let error = scenario.reportError { throw URLError(error) }
        return Data()
      })
      var requests: [String] = []
      do {
        let result = try await BundleDropOtaInstaller.prepare(
          decision, root: tempRoot, currentHash: stable.hash, runtime: runtimeVersion, skipPatch: false,
          canContinue: { true }, reportPatchFailure: { delivery.reportPatchFailure(decision, context: context) },
          progress: { _ in }, download: { url, destination in
            requests.append(url)
            if url == patchURL { throw BundleDropOtaError.http(500) }
            XCTAssertEqual(url, fullURL)
            await self.fulfillment(of: [started], timeout: 2)
            if scenario.failFull { throw BundleDropOtaError.http(503) }
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: zip, to: destination)
          }
        )
        defer { result.removeTemporaryFiles() }
        XCTAssertFalse(scenario.failFull)
        XCTAssertEqual(result.manifest["bundleHash"] as? String, next.hash)
      } catch let error as BundleDropOtaInstaller.TransportError {
        XCTAssertTrue(scenario.failFull)
        XCTAssertEqual(error.source, .fullZip)
        XCTAssertEqual(makeController().passiveCurrentBundle(), stable.bundleURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
      }
      XCTAssertEqual(requests, [patchURL, fullURL])
      release.finish()
      await fulfillment(of: [returned], timeout: 2)
    }
  }

  func testNativeInstallerMaterializesAndVerifiesContentAddressedAssets() async throws {
    let asset = "assets/icon.png"
    let base = try makeBundle(contents: "unchanged JS")
    let target = try makeBundle(contents: "unchanged JS", assets: [asset: "new asset"])
    let bundle = target.bundleURL.deletingLastPathComponent()
    let patchDirectory = tempRoot.appendingPathComponent("asset-patch")
    let assetsDirectory = tempRoot.appendingPathComponent("external-assets")
    try FileManager.default.createDirectory(at: patchDirectory, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: assetsDirectory.appendingPathComponent("assets"), withIntermediateDirectories: true)
    try FileManager.default.copyItem(at: bundle.appendingPathComponent("bundle-manifest.json"),
                                     to: patchDirectory.appendingPathComponent("bundle-manifest.json"))
    try FileManager.default.copyItem(at: bundle.appendingPathComponent(asset), to: assetsDirectory.appendingPathComponent(asset))
    let patch = try archive(patchDirectory)
    let assets = try archive(assetsDirectory)
    try FileManager.default.removeItem(at: bundle)
    let decision: [String: Any] = [
      "action": "INSTALL", "mode": "patch", "baseHash": base.hash, "hash": target.hash,
      "runtimeVersion": runtimeVersion, "patchSet": [
        "algorithm": "asset-only-v1", "patchSetHash": try BundleDropFileOps.sha256File(patch.path),
        "patchesUrl": "https://cdn.example.test/patch.zip", "assets": [
          "missingAssetsUrl": "https://cdn.example.test/assets.zip",
          "missingAssetsHash": try BundleDropFileOps.sha256File(assets.path),
        ],
      ],
    ]
    for rejected in [false, true] {
      var requests: [String] = []
      do {
        let output = try await BundleDropOtaInstaller.prepare(
          decision, root: tempRoot, currentHash: base.hash, runtime: runtimeVersion, skipPatch: false,
          canContinue: { true }, reportPatchFailure: { XCTFail("Unexpected patch fallback") }, progress: { _ in },
          download: { url, destination in
            requests.append(url)
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            if url.hasSuffix("assets.zip"), rejected { throw BundleDropOtaError.http(403) }
            try FileManager.default.copyItem(at: url.hasSuffix("patch.zip") ? patch : assets, to: destination)
          }
        )
        defer { output.removeTemporaryFiles() }
        XCTAssertFalse(rejected)
        XCTAssertEqual(try String(contentsOf: output.source.appendingPathComponent(asset)), "new asset")
        XCTAssertEqual(try String(contentsOf: output.source.appendingPathComponent("main.jsbundle")), "unchanged JS")
      } catch let error as BundleDropOtaInstaller.TransportError {
        XCTAssertTrue(rejected)
        XCTAssertEqual(error.source, .assets)
      }
      XCTAssertEqual(requests, ["https://cdn.example.test/patch.zip", "https://cdn.example.test/assets.zip"])
    }
  }

  private func archive(_ directory: URL) throws -> URL {
    let output = tempRoot.appendingPathComponent("\(UUID().uuidString).zip")
    let command = Process()
    command.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
    command.currentDirectoryURL = directory
    command.arguments = ["-q", "-r", output.path, "."]
    try command.run()
    command.waitUntilExit()
    XCTAssertEqual(command.terminationStatus, 0)
    return output
  }

  func testRuntimeOwnedContentPreservesManualHealthAndRejectsStaleAutoCallbacks() throws {
    for mode in ["auto", "manual"] {
      let candidate = try makeBundle(contents: String(repeating: mode, count: 256))
      let controller = makeController()
      _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: mode, healthyAfterSec: 0)
      let old = controller.selectStartupBundle()
      let current = try XCTUnwrap(controller.prepareReload(embeddedBundleURL: nil)).selection
      let bindings = BundleDropStartupContentBindings()
      let center = NotificationCenter()
      let root = NSObject()
      bindings.capture(hash: current.attemptHash, attemptId: current.attemptId, bundleURL: current.bundleURL)
      let observer = try XCTUnwrap(bindings.observeRuntimeContent(
        bundleURL: try XCTUnwrap(current.bundleURL), notificationCenter: center,
        ownsRoot: { $0 === root }, contentAppeared: { binding in
          if controller.markContentAppeared(hash: binding.hash, attemptId: binding.attemptId) != nil {
            XCTAssertTrue(controller.markHealthy(hash: binding.hash, attemptId: binding.attemptId))
          }
        }
      ))
      defer { center.removeObserver(observer) }
      XCTAssertNil(controller.markContentAppeared(hash: candidate.hash, attemptId: try XCTUnwrap(old.attemptId)))
      XCTAssertFalse(controller.markHealthy(hash: candidate.hash, attemptId: try XCTUnwrap(old.attemptId)))
      center.post(name: Notification.Name("RCTContentDidAppearNotification"), object: root)
      if mode == "auto" {
        XCTAssertEqual(try readLedger().phase, .stable)
      } else {
        XCTAssertEqual(try readLedger().phase, .launching)
        XCTAssertFalse(try XCTUnwrap(readLedger().activeAttempt).contentAppeared)
        XCTAssertTrue(controller.markHealthy(hash: candidate.hash, attemptId: try XCTUnwrap(current.attemptId)))
      }
    }
  }

  func testEmbeddedReloadRequiresCommittedRollbackAndIsConsumedOnce() throws {
    let controller = makeController()
    let embedded = tempRoot.appendingPathComponent("embedded/main.jsbundle")
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: embedded))
    let candidate = try makeBundle(contents: String(repeating: "candidate", count: 256))
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    let attempt = controller.selectStartupBundle()
    let result = try controller.rollback(forceEmbedded: true)
    XCTAssertTrue(result.rolledBack)
    XCTAssertTrue(result.toEmbedded)
    // A missing bundled resource does not consume a valid permit.
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: nil))
    let reload = try XCTUnwrap(controller.prepareReload(embeddedBundleURL: embedded))
    XCTAssertEqual(reload.url, embedded)
    XCTAssertNil(reload.selection.bundleURL)
    BundleDropStartupRecoveryAdapter.captureStartupSelection(reload.selection)
    XCTAssertNil(BundleDropStartupRecoveryAdapter.capturedSelectedHash())
    XCTAssertNil(BundleDropStartupRecoveryAdapter.capturedAttempt().attemptId)
    XCTAssertFalse(controller.markHealthy(hash: candidate.hash, attemptId: try XCTUnwrap(attempt.attemptId)))
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: embedded))
  }

  func testIdempotentRollbackPreservesOnlyExistingEmbeddedReloadPermit() throws {
    let controller = makeController()
    let embedded = tempRoot.appendingPathComponent("embedded/main.jsbundle")
    XCTAssertFalse(try controller.rollback(forceEmbedded: true).rolledBack)
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: embedded))
    let candidate = try makeBundle(contents: "candidate")
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    XCTAssertTrue(try controller.rollback(forceEmbedded: true).rolledBack)
    XCTAssertFalse(try controller.rollback(forceEmbedded: true).rolledBack)
    XCTAssertEqual(controller.prepareReload(embeddedBundleURL: embedded)?.url, embedded)
  }

  func testEmbeddedReloadPermitDoesNotSurviveSupersedingStateOrProcess() throws {
    let controller = makeController()
    let embedded = tempRoot.appendingPathComponent("embedded/main.jsbundle")
    let first = try makeBundle(contents: "first")
    _ = try controller.activateCandidate(hash: first.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    _ = try controller.rollback(forceEmbedded: true)
    XCTAssertNil(makeController().prepareReload(embeddedBundleURL: embedded))
    let second = try makeBundle(contents: String(repeating: "second", count: 256))
    _ = try controller.activateCandidate(hash: second.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    try FileManager.default.removeItem(at: second.bundleURL)
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: embedded))
  }

  func testEmbeddedReloadRejectsChangedAuthorityAndUnexpectedCurrentPointer() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController()
    let embedded = tempRoot.appendingPathComponent("embedded/main.jsbundle")
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    _ = try controller.rollback(forceEmbedded: true)
    try controller.setRevokedHashes([candidate.hash])
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: embedded))
    _ = try controller.activateCandidate(hash: try makeBundle(contents: "other").hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    _ = try controller.rollback(forceEmbedded: true)
    try "{}".write(to: tempRoot.appendingPathComponent("current.json"), atomically: true, encoding: .utf8)
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: embedded))
  }

  func testReloadRetainsOtaSizeValidationAndStartsFreshAttemptWithoutCrashCharge() throws {
    let controller = makeController()
    let tiny = try makeBundle(contents: "tiny")
    _ = try controller.activateCandidate(hash: tiny.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: nil))
    XCTAssertEqual(try readLedger().phase, .armed)
    let candidate = try makeBundle(contents: String(repeating: "valid", count: 256))
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    let initial = controller.selectStartupBundle()
    let reload = try XCTUnwrap(controller.prepareReload(embeddedBundleURL: nil))
    XCTAssertEqual(reload.url, candidate.bundleURL)
    XCTAssertNotEqual(reload.selection.attemptId, initial.attemptId)
    XCTAssertEqual(try readLedger().activeAttempt?.unacknowledgedLaunchCount, 0)
  }

  func testPreviousRollbackStillReloadsVerifiedOta() throws {
    let stable = try makeBundle(contents: String(repeating: "stable", count: 256))
    try establishNativeStable(stable.hash)
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController()
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    XCTAssertFalse(try controller.rollback(forceEmbedded: false).toEmbedded)
    XCTAssertEqual(controller.prepareReload(embeddedBundleURL: nil)?.url, stable.bundleURL)
  }

  func testFailedRollbackDoesNotAuthorizeEmbeddedReload() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(failpoint: { if $0 == "afterRollbackPrepared" { throw TestError.interrupted } })
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    XCTAssertThrowsError(try controller.rollback(forceEmbedded: true))
    XCTAssertNil(controller.prepareReload(embeddedBundleURL: tempRoot.appendingPathComponent("embedded/main.jsbundle")))
  }

  func testRollbackReloadUsesCommittedEmbeddedDestinationAfterPreviousChanges() throws {
    let stable = try makeBundle(contents: String(repeating: "stable", count: 256))
    try establishNativeStable(stable.hash)
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(failpoint: { point in
      if point == "afterRollbackPrepared" {
        try "tampered".write(to: stable.bundleURL, atomically: true, encoding: .utf8)
      }
    })
    _ = try controller.activateCandidate(hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0)
    let result = try controller.rollback(forceEmbedded: false)
    XCTAssertTrue(result.toEmbedded)
    XCTAssertNil(result.hash)
    XCTAssertEqual(try readLedger().phase, .idle)
    let embedded = tempRoot.appendingPathComponent("embedded/main.jsbundle")
    XCTAssertEqual(controller.prepareReload(embeddedBundleURL: embedded)?.url, embedded)
  }

  func testActivationRejectsInvalidPolicyInsteadOfClampingIt() throws {
    let candidate = try makeBundle(contents: "invalid-policy")
    let controller = makeController()

    for maxCrashCount in [-1, Int(Int32.max) + 1] {
      XCTAssertThrowsError(try controller.activateCandidate(
        hash: candidate.hash,
        maxCrashCount: maxCrashCount,
        healthCheckMode: "auto",
        healthyAfterSec: 0
      ))
    }
    for healthyAfterSec in [-1.0, Double.infinity, Double.nan] {
      XCTAssertThrowsError(try controller.activateCandidate(
        hash: candidate.hash,
        maxCrashCount: 1,
        healthCheckMode: "auto",
        healthyAfterSec: healthyAfterSec
      ))
    }
  }

  private var tempRoot: URL!
  private let runtimeVersion = "1.0.0"

  override func setUpWithError() throws {
    tempRoot = FileManager.default.temporaryDirectory
      .appendingPathComponent("BundleDropStartupRecoveryTests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempRoot {
      try? FileManager.default.removeItem(at: tempRoot)
    }
    tempRoot = nil
  }

  func testActivationArmsLedgerBeforePublishingCurrentPointer() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    var observedFailpoints: [String] = []
    let controller = makeController(failpoint: { name in
      observedFailpoints.append(name)
      if name == "afterCandidateArmed" { throw TestError.interrupted }
    })

    XCTAssertThrowsError(try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    ))

    XCTAssertEqual(readPointer("current.json")?.hash, stable.hash)
    let ledger = try readLedger()
    XCTAssertEqual(ledger.phase, .armed)
    XCTAssertEqual(ledger.candidateHash, candidate.hash)
    XCTAssertEqual(ledger.stableHash, stable.hash)
    XCTAssertTrue(observedFailpoints.contains("afterLedgerWrite"))
    XCTAssertTrue(observedFailpoints.contains("afterCandidateArmed"))

    let nextLaunch = makeController().selectStartupBundle()
    XCTAssertEqual(nextLaunch.bundleURL, stable.bundleURL)
    XCTAssertEqual(try readLedger().phase, .stable)
    XCTAssertNil(try readLedger().candidateHash)
  }

  func testCandidateVerificationFailpointPrecedesAnyArmSideEffect() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(failpoint: { name in
      if name == "afterCandidateVerified" { throw TestError.interrupted }
    })

    XCTAssertThrowsError(try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    ))

    XCTAssertNil(readPointer("current.json"))
    XCTAssertFalse(FileManager.default.fileExists(
      atPath: tempRoot.appendingPathComponent("recovery-ledger.json").path
    ))
  }

  func testCrashLoopReusesAttemptWithinProcessThenRecoversPreviousBundle() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let controller = makeController(ids: ["attempt-1"], processToken: "process-1")
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )

    let first = controller.selectStartupBundle()
    XCTAssertEqual(first.attemptId, "attempt-1")
    let revisionAfterFirstLaunch = try readLedger().revision

    let sameProcess = controller.selectStartupBundle()
    XCTAssertEqual(sameProcess, first)
    XCTAssertEqual(try readLedger().revision, revisionAfterFirstLaunch)

    let secondLaunch = makeController(
      ids: ["attempt-2"],
      processToken: "process-2"
    ).selectStartupBundle()
    XCTAssertEqual(secondLaunch.attemptId, "attempt-2")
    XCTAssertEqual(try readLedger().activeAttempt?.unacknowledgedLaunchCount, 1)

    let recovered = makeController(
      ids: ["event-1"],
      processToken: "process-3"
    ).selectStartupBundle()
    XCTAssertEqual(recovered.bundleURL, stable.bundleURL)
    XCTAssertNil(recovered.attemptId)
    XCTAssertEqual(readPointer("current.json")?.hash, stable.hash)

    let ledger = try readLedger()
    XCTAssertEqual(ledger.phase, .recovered)
    XCTAssertEqual(ledger.quarantinedHashes, [candidate.hash])
    XCTAssertEqual(ledger.pendingRecoveryEvents, [
      BundleDropStartupRecoveryEvent(
        id: "event-1",
        failedHash: candidate.hash,
        recoveryTarget: "previous",
        recoveredHash: stable.hash,
        crashCount: 2,
        reason: "crash_loop",
        failedAt: 1_700_000_000
      ),
    ])

    let recoveredRevision = ledger.revision
    _ = try controller.activateCandidate(
      hash: stable.hash,
      maxCrashCount: 3,
      healthCheckMode: "manual",
      healthyAfterSec: 5
    )
    XCTAssertEqual(try readLedger().revision, recoveredRevision)
    XCTAssertEqual(try readLedger().phase, .recovered)
    XCTAssertNil(controller.selectStartupBundle().attemptId)
  }

  func testActivationReservesTheFirstAttemptIdBeforePublishingCandidate() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["reserved-at-activation"])

    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )

    let armed = try readLedger()
    XCTAssertEqual(armed.phase, .armed)
    XCTAssertEqual(armed.runtimeIdentity, runtimeVersion)
    XCTAssertEqual(armed.binaryIdentity, "binary-1")
    XCTAssertEqual(armed.reservedAttemptId, "reserved-at-activation")
    XCTAssertNil(armed.activeAttempt)

    let firstLaunch = makeController(ids: ["must-not-be-used"]).selectStartupBundle()
    XCTAssertEqual(firstLaunch.attemptId, "reserved-at-activation")
    XCTAssertNil(try readLedger().reservedAttemptId)
    XCTAssertEqual(try readLedger().activeAttempt?.attemptId, "reserved-at-activation")
  }

  func testMissingCurrentPointerDiscardsUnpublishedArmWithoutAttempt() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["reserved-at-activation"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    try BundleDropOtaResolver.deletePointer(
      named: "current.json",
      bundleDropRoot: tempRoot
    )

    let selection = controller.selectStartupBundle()

    XCTAssertNil(selection.bundleURL)
    XCTAssertNil(selection.attemptId)
    let ledger = try readLedger()
    XCTAssertEqual(ledger.phase, .idle)
    XCTAssertNil(ledger.candidateHash)
    XCTAssertNil(ledger.reservedAttemptId)
    XCTAssertNil(ledger.activeAttempt)
  }

  func testStartupFinalizesPendingEmbeddedRecoveryAfterPointerDeletion() throws {
    let candidate = try makeBundle(contents: "candidate")
    let firstLaunch = makeController(
      ids: ["attempt-1"],
      processToken: "process-1"
    )
    _ = try firstLaunch.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = firstLaunch.selectStartupBundle()
    let interrupted = makeController(
      ids: ["event-1"],
      processToken: "process-2",
      failpoint: { name in
        if name == "afterRecoveryCurrentDelete" { throw TestError.interrupted }
      }
    )
    XCTAssertNil(interrupted.selectStartupBundle().bundleURL)
    XCTAssertNil(readPointer("current.json"))
    XCTAssertEqual(try readLedger().pendingTransition?.kind, "recovery")

    let nextLaunch = makeController().selectStartupBundle()

    XCTAssertNil(nextLaunch.bundleURL)
    XCTAssertNil(try readLedger().pendingTransition)
    XCTAssertEqual(try readLedger().pendingRecoveryEvents.map(\.id), ["event-1"])
  }

  func testManualHealthRequiresExactAttemptAndPreservesPreviousProof() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let controller = makeController(ids: ["attempt-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 30
    )
    let attempt = controller.selectStartupBundle()

    let revisionBeforeContent = try readLedger().revision
    XCTAssertNil(controller.markContentAppeared(hash: candidate.hash, attemptId: attempt.attemptId!))
    XCTAssertEqual(try readLedger().revision, revisionBeforeContent)
    XCTAssertFalse(try XCTUnwrap(readLedger().activeAttempt).contentAppeared)
    XCTAssertFalse(controller.markHealthy(hash: stable.hash, attemptId: attempt.attemptId!))
    XCTAssertFalse(controller.markHealthy(hash: candidate.hash, attemptId: "wrong-attempt"))
    XCTAssertTrue(controller.markHealthy(hash: candidate.hash, attemptId: attempt.attemptId!))

    let ledger = try readLedger()
    XCTAssertEqual(ledger.phase, .stable)
    XCTAssertEqual(ledger.stableHash, candidate.hash)
    XCTAssertEqual(ledger.previousStableHash, stable.hash)
    XCTAssertNil(ledger.activeAttempt)
  }

  func testAutoContentAppearanceReturnsConfiguredHealthDelay() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["attempt-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 12.5
    )
    let attempt = controller.selectStartupBundle()

    XCTAssertEqual(
      controller.markContentAppeared(hash: candidate.hash, attemptId: attempt.attemptId!),
      12.5
    )
    let revisionAfterContent = try readLedger().revision
    XCTAssertTrue(try XCTUnwrap(readLedger().activeAttempt).contentAppeared)
    XCTAssertNil(controller.markContentAppeared(hash: candidate.hash, attemptId: attempt.attemptId!))
    XCTAssertEqual(try readLedger().revision, revisionAfterContent)
  }

  func testZeroCrashLimitDisablesAutomaticRecovery() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController()
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 0,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )

    for _ in 0..<6 {
      XCTAssertEqual(controller.selectStartupBundle().bundleURL, candidate.bundleURL)
    }

    let ledger = try readLedger()
    XCTAssertEqual(ledger.phase, .armed)
    XCTAssertNil(ledger.activeAttempt)
    XCTAssertTrue(ledger.quarantinedHashes.isEmpty)
    XCTAssertTrue(ledger.pendingRecoveryEvents.isEmpty)
  }

  func testHealthyMarkIsIdempotentOnlyForExactStableAttempt() throws {
    let first = try makeBundle(contents: "first")
    let second = try makeBundle(contents: "second")
    let controller = makeController(ids: ["first-attempt", "second-attempt"])
    _ = try controller.activateCandidate(
      hash: first.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    let firstLaunch = controller.selectStartupBundle()
    XCTAssertTrue(controller.markHealthy(hash: first.hash, attemptId: firstLaunch.attemptId!))
    let stableRevision = try readLedger().revision

    XCTAssertTrue(controller.markHealthy(hash: first.hash, attemptId: firstLaunch.attemptId!))
    XCTAssertEqual(try readLedger().revision, stableRevision)
    XCTAssertFalse(controller.markHealthy(hash: first.hash, attemptId: "different-attempt"))

    _ = try controller.activateCandidate(
      hash: second.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    XCTAssertFalse(controller.markHealthy(hash: first.hash, attemptId: firstLaunch.attemptId!))
    XCTAssertFalse(controller.markHealthy(hash: second.hash, attemptId: firstLaunch.attemptId!))
    XCTAssertNil(try readLedger().lastHealthyAttemptId)
  }

  func testHealthyMarkRevalidatesFilesRevocationAndBinaryIdentity() throws {
    let missing = try makeBundle(contents: "missing")
    let controller = makeController(ids: ["missing-attempt", "revoked-attempt", "identity-attempt"])
    _ = try controller.activateCandidate(
      hash: missing.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    let missingAttempt = controller.selectStartupBundle()
    try FileManager.default.removeItem(at: missing.bundleURL)
    XCTAssertFalse(controller.markHealthy(hash: missing.hash, attemptId: missingAttempt.attemptId!))

    let revoked = try makeBundle(contents: "revoked")
    _ = try controller.activateCandidate(
      hash: revoked.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    let revokedAttempt = controller.selectStartupBundle()
    try controller.setRevokedHashes([revoked.hash])
    XCTAssertFalse(controller.markHealthy(hash: revoked.hash, attemptId: revokedAttempt.attemptId!))

    try controller.setRevokedHashes([])
    let identity = try makeBundle(contents: "identity")
    _ = try controller.activateCandidate(
      hash: identity.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    let identityAttempt = controller.selectStartupBundle()
    XCTAssertFalse(
      makeController(binaryIdentity: "binary-2")
        .markHealthy(hash: identity.hash, attemptId: identityAttempt.attemptId!)
    )
  }

  func testRepeatedRevocationSetIsAnAcceptedNoop() throws {
    let controller = makeController()
    _ = try controller.snapshot()
    let initialRevision = try readLedger().revision

    try controller.setRevokedHashes([])

    XCTAssertEqual(try readLedger().revision, initialRevision)
  }

  func testAdapterCapturesSelectedHashIndependentlyOfAttemptIdentity() {
    let stableHash = String(repeating: "a", count: 64)
    let stableURL = tempRoot
      .appendingPathComponent("bundles/\(stableHash)")
      .appendingPathComponent("main.jsbundle")
    BundleDropStartupRecoveryAdapter.captureStartupSelection(BundleDropStartupSelection(
      bundleURL: stableURL,
      attemptHash: nil,
      attemptId: nil
    ))

    XCTAssertEqual(BundleDropStartupRecoveryAdapter.capturedSelectedHash(), stableHash)
    XCTAssertNil(BundleDropStartupRecoveryAdapter.capturedAttempt().attemptId)

    BundleDropStartupRecoveryAdapter.clearCapturedSelection()
    XCTAssertNil(BundleDropStartupRecoveryAdapter.capturedSelectedHash())
  }

  func testSameProcessReloadStartsNewAttemptWithoutChargingCrash() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["attempt-1", "attempt-reload"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = controller.selectStartupBundle()

    let reload = controller.selectStartupBundle(beginReload: true)

    XCTAssertEqual(reload.attemptId, "attempt-reload")
    XCTAssertEqual(try readLedger().activeAttempt?.unacknowledgedLaunchCount, 0)
    XCTAssertTrue(try readLedger().pendingRecoveryEvents.isEmpty)
  }

  func testSameProcessResolutionReusesAttemptWithoutVolatileAdapterState() throws {
    let candidate = try makeBundle(contents: "candidate")
    let firstController = makeController(ids: ["attempt-1"], processToken: "same-process")
    _ = try firstController.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    let first = firstController.selectStartupBundle()
    let revision = try readLedger().revision

    // A new controller mirrors losing the adapter's volatile capture while the
    // native process itself is still alive.
    let repeated = makeController(processToken: "same-process").selectStartupBundle()

    XCTAssertEqual(repeated, first)
    XCTAssertEqual(try readLedger().revision, revision)
    XCTAssertEqual(try readLedger().activeAttempt?.unacknowledgedLaunchCount, 0)
  }

  func testContentRootRemainsBoundToItsOriginalReloadAttempt() {
    final class TestRoot {}
    let bindings = BundleDropStartupContentBindings()
    let oldRoot = TestRoot()
    let newRoot = TestRoot()
    let oldHash = String(repeating: "a", count: 64)
    let newHash = String(repeating: "b", count: 64)
    let oldURL = URL(fileURLWithPath: "/tmp/bundle-old/main.jsbundle")
    let newURL = URL(fileURLWithPath: "/tmp/bundle-new/main.jsbundle")
    let unrelatedURL = URL(fileURLWithPath: "/tmp/unrelated/main.jsbundle")

    bindings.capture(hash: oldHash, attemptId: "attempt-old", bundleURL: oldURL)
    bindings.runtimeDidLoad(bundleURL: oldURL)
    let oldBinding = bindings.binding(for: oldRoot)
    bindings.capture(hash: newHash, attemptId: "attempt-new", bundleURL: newURL)

    XCTAssertEqual(bindings.binding(for: oldRoot), oldBinding)
    XCTAssertNil(bindings.binding(for: newRoot))
    bindings.runtimeDidLoad(bundleURL: unrelatedURL)
    XCTAssertNil(bindings.binding(for: newRoot))
    bindings.runtimeDidLoad(bundleURL: newURL)
    XCTAssertEqual(bindings.binding(for: newRoot), .init(
      generation: 2,
      hash: newHash,
      attemptId: "attempt-new",
      bundlePath: newURL.path
    ))
    XCTAssertEqual(bindings.binding(for: oldRoot), .init(
      generation: 2,
      hash: newHash,
      attemptId: "attempt-new",
      bundlePath: newURL.path
    ))
  }

  func testRuntimeLoadUsesTheBridgeBundleURLAndRejectsUnrelatedProviders() {
    final class TestBridge: NSObject {
      @objc let bundleURL: URL

      init(bundleURL: URL) {
        self.bundleURL = bundleURL
      }
    }
    let selectedURL = URL(fileURLWithPath: "/tmp/selected/main.jsbundle")
    let bridge = TestBridge(bundleURL: selectedURL)
    let notification = Notification(
      name: Notification.Name("RCTJavaScriptDidLoadNotification"),
      object: NSObject(),
      userInfo: ["bridge": bridge]
    )

    XCTAssertEqual(BundleDropStartupRecoveryAdapter.bundleURL(from: notification), selectedURL)
    XCTAssertNil(BundleDropStartupRecoveryAdapter.bundleURL(from: Notification(
      name: Notification.Name("RCTJavaScriptDidLoadNotification"),
      object: NSObject()
    )))
  }

  func testRuntimeLoadReadsBundleURLImplementedByAProxyThatDeniesRespondsCheck() {
    final class ProxyLikeBridge: NSObject {
      @objc let bundleURL: URL

      init(bundleURL: URL) {
        self.bundleURL = bundleURL
      }

      override func responds(to selector: Selector!) -> Bool {
        selector == NSSelectorFromString("bundleURL") ? false : super.responds(to: selector)
      }
    }
    let selectedURL = URL(fileURLWithPath: "/tmp/selected/main.jsbundle")
    let notification = Notification(
      name: Notification.Name("RCTJavaScriptDidLoadNotification"),
      userInfo: ["bridge": ProxyLikeBridge(bundleURL: selectedURL)]
    )

    XCTAssertEqual(BundleDropStartupRecoveryAdapter.bundleURL(from: notification), selectedURL)
  }

  func testLaunchPersistedFailpointLeavesDurableUnfinishedAttempt() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(
      ids: ["attempt-1"],
      failpoint: { name in
        if name == "afterLaunchPersisted" { throw TestError.interrupted }
      }
    )
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )

    XCTAssertNil(controller.selectStartupBundle().bundleURL)
    XCTAssertEqual(try readLedger().phase, .launching)
    XCTAssertEqual(try readLedger().activeAttempt?.attemptId, "attempt-1")
  }

  func testHealthCommitFailpointCanRetryAsIdempotentSuccess() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(
      ids: ["attempt-1"],
      failpoint: { name in
        if name == "afterHealthCommitted" { throw TestError.interrupted }
      }
    )
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    let attempt = controller.selectStartupBundle()

    XCTAssertFalse(controller.markHealthy(hash: candidate.hash, attemptId: attempt.attemptId!))
    XCTAssertEqual(try readLedger().phase, .stable)
    XCTAssertTrue(controller.markHealthy(hash: candidate.hash, attemptId: attempt.attemptId!))
  }

  func testRollbackUsesLedgerProvenPreviousWithoutCrashTelemetry() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let controller = makeController(ids: ["attempt-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = controller.selectStartupBundle()

    let result = try controller.rollback(forceEmbedded: false)

    XCTAssertEqual(result, BundleDropStartupRollbackResult(
      rolledBack: true,
      toEmbedded: false,
      hash: stable.hash
    ))
    XCTAssertEqual(readPointer("current.json")?.hash, stable.hash)
    let ledger = try readLedger()
    XCTAssertTrue(ledger.quarantinedHashes.isEmpty)
    XCTAssertTrue(ledger.pendingRecoveryEvents.isEmpty)
  }

  func testForcedRollbackSelectsEmbeddedWithoutCrashTelemetry() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["attempt-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = controller.selectStartupBundle()

    let result = try controller.rollback(forceEmbedded: true)

    XCTAssertEqual(result, BundleDropStartupRollbackResult(
      rolledBack: true,
      toEmbedded: true,
      hash: nil
    ))
    XCTAssertNil(readPointer("current.json"))
    XCTAssertTrue(try readLedger().pendingRecoveryEvents.isEmpty)
  }

  func testRevokedCandidateFallsBackButIsNotQuarantined() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let controller = makeController(ids: ["event-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    try controller.setRevokedHashes([candidate.hash])

    let selection = controller.selectStartupBundle()

    XCTAssertEqual(selection.bundleURL, stable.bundleURL)
    XCTAssertFalse(try readLedger().quarantinedHashes.contains(candidate.hash))
    XCTAssertTrue(try readLedger().pendingRecoveryEvents.isEmpty)
    XCTAssertThrowsError(try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )) { error in
      XCTAssertEqual(error as? BundleDropStartupRecoveryError, .candidateIneligible)
    }
  }

  func testLegacyFailedHashesAreImportedAsQuarantined() throws {
    let candidate = try makeBundle(contents: "candidate")
    try writeJson(
      [
        "failedBundles": [candidate.hash: ["attempts": 3]],
        "lastGoodHash": candidate.hash,
        "candidateHash": candidate.hash,
        "candidateCommitted": true,
      ],
      to: tempRoot.appendingPathComponent("state.json")
    )
    let controller = makeController()

    let snapshot = try controller.snapshot()

    XCTAssertEqual(snapshot["quarantinedHashes"] as? [String], [candidate.hash])
    XCTAssertNil(snapshot["stableHash"])
    XCTAssertThrowsError(try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    ))
  }

  func testLegacyFailureImportKeepsOnlyTwentyNewestHashesOnce() throws {
    var failedBundles: [String: Any] = [:]
    let hashes = (1...25).map { String(format: "%064x", $0) }
    for (index, hash) in hashes.enumerated() {
      if index >= 6 {
        failedBundles[hash] = ["failedAt": index + 1]
      } else if index.isMultiple(of: 2) {
        failedBundles[hash] = ["failedAt": "invalid"]
      } else {
        failedBundles[hash] = [:]
      }
    }
    try writeJson(
      ["failedBundles": failedBundles],
      to: tempRoot.appendingPathComponent("state.json")
    )
    let controller = makeController()

    _ = try controller.snapshot()

    let imported = try readLedger()
    XCTAssertEqual(imported.quarantinedHashes.count, 20)
    XCTAssertTrue(imported.quarantinedHashes.contains(hashes[0]))
    XCTAssertTrue(Set(hashes[6...24]).isSubset(of: Set(imported.quarantinedHashes)))
    XCTAssertFalse(imported.quarantinedHashes.contains(hashes[1]))
    XCTAssertEqual(imported.legacyFailuresImported, true)

    let revisionAfterImport = imported.revision
    let laterHash = String(repeating: "f", count: 64)
    failedBundles[laterHash] = ["failedAt": 9_999_999]
    try writeJson(
      ["failedBundles": failedBundles],
      to: tempRoot.appendingPathComponent("state.json")
    )
    _ = try controller.snapshot()

    XCTAssertEqual(try readLedger().revision, revisionAfterImport)
    XCTAssertFalse(try readLedger().quarantinedHashes.contains(laterHash))
  }

  func testPassiveLookupRequiresAnEligibleLedgerWithoutMutatingIt() throws {
    let candidate = try makeBundle(contents: "candidate")
    try BundleDropOtaResolver.writePointer(
      named: "current.json",
      hash: candidate.hash,
      bundleDropRoot: tempRoot
    )
    let controller = makeController()

    XCTAssertNil(controller.passiveCurrentBundle())
    XCTAssertFalse(FileManager.default.fileExists(
      atPath: tempRoot.appendingPathComponent("recovery-ledger.json").path
    ))

    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    XCTAssertEqual(controller.passiveCurrentBundle(), candidate.bundleURL)
    XCTAssertNil(makeController(binaryIdentity: "binary-2").passiveCurrentBundle())

    let ledgerURL = tempRoot.appendingPathComponent("recovery-ledger.json")
    let corrupt = Data("not-json".utf8)
    try corrupt.write(to: ledgerURL)
    XCTAssertNil(controller.passiveCurrentBundle())
    XCTAssertEqual(try Data(contentsOf: ledgerURL), corrupt)
  }

  func testCorruptLedgerFailsStartupClosedToEmbedded() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["attempt-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    try Data("{\"revision\":".utf8).write(
      to: tempRoot.appendingPathComponent("recovery-ledger.json")
    )

    let selection = makeController().selectStartupBundle()

    XCTAssertNil(selection.bundleURL)
    XCTAssertNil(selection.attemptId)
    XCTAssertNil(readPointer("current.json"))
    let repaired = try readLedger()
    XCTAssertEqual(repaired.phase, .recovered)
    XCTAssertEqual(repaired.quarantinedHashes, [candidate.hash])

    let healthy = try makeBundle(contents: "healthy-after-repair")
    let activation = try makeController(ids: ["healthy-attempt"]).activateCandidate(
      hash: healthy.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )
    XCTAssertEqual(activation.hash, healthy.hash)
    XCTAssertEqual(readPointer("current.json")?.hash, healthy.hash)
  }

  func testCorruptCurrentPointerFailsStartupClosedToEmbedded() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["attempt-1"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    try Data("{\"hash\":".utf8).write(to: tempRoot.appendingPathComponent("current.json"))

    let selection = controller.selectStartupBundle()

    XCTAssertNil(selection.bundleURL)
    XCTAssertNil(selection.attemptId)
    XCTAssertEqual(try readLedger().phase, .idle)
    XCTAssertNil(try readLedger().activeAttempt)
  }

  func testCorruptPreviousPointerRecoversToEmbeddedAndRecordsCrash() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let controller = makeController(ids: ["attempt-1"], processToken: "process-1")
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = controller.selectStartupBundle()
    try Data("not-json".utf8).write(to: tempRoot.appendingPathComponent("previous.json"))

    let recovery = makeController(
      ids: ["event-1"],
      processToken: "process-2"
    ).selectStartupBundle()

    XCTAssertNil(recovery.bundleURL)
    XCTAssertNil(readPointer("current.json"))
    let ledger = try readLedger()
    XCTAssertEqual(ledger.quarantinedHashes, [candidate.hash])
    XCTAssertEqual(ledger.pendingRecoveryEvents.first?.id, "event-1")
    XCTAssertEqual(ledger.pendingRecoveryEvents.first?.recoveryTarget, "embedded")
    XCTAssertNil(ledger.pendingRecoveryEvents.first?.recoveredHash)
  }

  func testCandidateFilesRemovedAfterActivationFailStartupClosedWithoutAttempt() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["reserved-but-not-launched"])
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    try FileManager.default.removeItem(at: candidate.bundleURL)

    let selection = controller.selectStartupBundle()

    XCTAssertNil(selection.bundleURL)
    XCTAssertNil(selection.attemptId)
    let ledger = try readLedger()
    XCTAssertEqual(ledger.phase, .idle)
    XCTAssertNil(ledger.activeAttempt)
    XCTAssertNil(ledger.reservedAttemptId)
    XCTAssertTrue(ledger.pendingRecoveryEvents.isEmpty)
    XCTAssertTrue(ledger.quarantinedHashes.isEmpty)
  }

  func testRuntimeMismatchIsRejectedDuringActivation() throws {
    let candidate = try makeBundle(contents: "candidate", runtimeVersion: "2.0.0")
    let controller = makeController()

    XCTAssertThrowsError(try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )) { error in
      XCTAssertEqual(error as? BundleDropStartupRecoveryError, .candidateUnavailable)
    }
  }

  func testMissingEmbeddedRuntimeIdentityRejectsActivation() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = BundleDropStartupRecoveryController(
      bundleDropRoot: tempRoot,
      expectedRuntimeVersion: nil,
      expectedBinaryIdentity: "binary-1"
    )

    XCTAssertThrowsError(try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )) { error in
      XCTAssertEqual(error as? BundleDropStartupRecoveryError, .candidateUnavailable)
    }
    XCTAssertNil(controller.selectStartupBundle().bundleURL)
    XCTAssertNil(controller.passiveCurrentBundle())
  }

  func testBinaryIdentityMismatchResetsLedgerAndPointers() throws {
    let candidate = try makeBundle(contents: "candidate")
    let firstBinary = makeController(ids: ["attempt-1"])
    _ = try firstBinary.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )

    let nextBinary = makeController(binaryIdentity: "binary-2")
    XCTAssertNil(nextBinary.selectStartupBundle().bundleURL)

    let ledger = try readLedger()
    XCTAssertEqual(ledger.binaryIdentity, "binary-2")
    XCTAssertEqual(ledger.runtimeIdentity, runtimeVersion)
    XCTAssertEqual(ledger.phase, .idle)
    XCTAssertNil(ledger.candidateHash)
    XCTAssertNil(readPointer("current.json"))
  }

  func testStaleLedgerWriterCannotOverwriteNewerRevision() throws {
    let candidate = try makeBundle(contents: "candidate")
    _ = try makeController().snapshot()
    let newerHash = String(repeating: "d", count: 64)
    let newerController = makeController()
    var injectedNewerWrite = false
    let staleController = makeController(
      ids: ["stale-attempt"],
      failpoint: { name in
        guard name == "beforeLedgerWrite", !injectedNewerWrite else { return }
        injectedNewerWrite = true
        _ = try newerController.setRevokedHashes([newerHash])
      }
    )

    XCTAssertThrowsError(try staleController.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )) { error in
      XCTAssertEqual(error as? BundleDropStartupRecoveryError, .staleLedger)
    }

    let ledger = try readLedger()
    XCTAssertEqual(ledger.revokedHashes, [newerHash])
    XCTAssertNil(ledger.candidateHash)
    XCTAssertNil(readPointer("current.json"))
  }

  func testLedgerWriteFailureFailsClosedWithoutExposingUntrackedCandidate() throws {
    let candidate = try makeBundle(contents: "candidate")
    let setup = makeController(ids: ["unused"])
    _ = try setup.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    let failing = makeController(failpoint: { name in
      if name == "beforeLedgerWrite" { throw TestError.interrupted }
    })

    let selection = failing.selectStartupBundle()

    XCTAssertNil(selection.bundleURL)
    XCTAssertEqual(readPointer("current.json")?.hash, candidate.hash)
    XCTAssertEqual(try readLedger().phase, .armed)
  }

  func testRecoveryEventCanBeAcknowledgedExactlyOnce() throws {
    let candidate = try makeBundle(contents: "candidate")
    let controller = makeController(ids: ["attempt-1"], processToken: "process-1")
    _ = try controller.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = controller.selectStartupBundle()
    _ = makeController(ids: ["event-1"], processToken: "process-2").selectStartupBundle()

    XCTAssertTrue(try controller.acknowledgeRecovery(eventId: "event-1"))
    XCTAssertFalse(try controller.acknowledgeRecovery(eventId: "event-1"))
    XCTAssertTrue(try readLedger().pendingRecoveryEvents.isEmpty)
  }

  func testInterruptedRecoveryTransitionCompletesOnceOnNextLaunch() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let firstLaunch = makeController(
      ids: ["attempt-1"],
      processToken: "process-1"
    )
    _ = try firstLaunch.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = firstLaunch.selectStartupBundle()
    let interrupted = makeController(
      ids: ["event-1"],
      processToken: "process-2",
      failpoint: { name in
        if name == "afterRecoveryPrepared" { throw TestError.interrupted }
      }
    )

    XCTAssertNil(interrupted.selectStartupBundle().bundleURL)
    XCTAssertEqual(readPointer("current.json")?.hash, candidate.hash)
    XCTAssertEqual(try readLedger().pendingTransition?.kind, "recovery")

    let recovered = makeController().selectStartupBundle()
    XCTAssertEqual(recovered.bundleURL, stable.bundleURL)
    XCTAssertEqual(readPointer("current.json")?.hash, stable.hash)
    XCTAssertNil(try readLedger().pendingTransition)
    XCTAssertEqual(try readLedger().pendingRecoveryEvents.map(\.id), ["event-1"])
  }

  func testInterruptedRecoveryDowngradesUnavailablePreviousToEmbedded() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let firstLaunch = makeController(
      ids: ["attempt-1"],
      processToken: "process-1"
    )
    _ = try firstLaunch.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 1,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    _ = firstLaunch.selectStartupBundle()
    let interrupted = makeController(
      ids: ["event-1"],
      processToken: "process-2",
      failpoint: { name in
        if name == "afterRecoveryPrepared" { throw TestError.interrupted }
      }
    )
    _ = interrupted.selectStartupBundle()
    try FileManager.default.removeItem(at: stable.bundleURL)

    let recovered = makeController(processToken: "process-3").selectStartupBundle()

    XCTAssertNil(recovered.bundleURL)
    XCTAssertNil(readPointer("current.json"))
    XCTAssertNil(readPointer("previous.json"))
    let ledger = try readLedger()
    XCTAssertNil(ledger.pendingTransition)
    XCTAssertNil(ledger.stableHash)
    XCTAssertEqual(ledger.quarantinedHashes, [candidate.hash])
    XCTAssertEqual(ledger.pendingRecoveryEvents.map(\.id), ["event-1"])
    XCTAssertEqual(ledger.pendingRecoveryEvents.first?.recoveryTarget, "embedded")
    XCTAssertNil(ledger.pendingRecoveryEvents.first?.recoveredHash)
  }

  func testInterruptedRollbackTransitionCompletesWithoutCrashEvent() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let interrupted = makeController(
      ids: ["attempt-1"],
      failpoint: { name in
        if name == "afterRollbackPrepared" { throw TestError.interrupted }
      }
    )
    _ = try interrupted.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )

    XCTAssertThrowsError(try interrupted.rollback(forceEmbedded: false))
    XCTAssertEqual(readPointer("current.json")?.hash, candidate.hash)
    XCTAssertEqual(try readLedger().pendingTransition?.kind, "rollback")

    let recovered = makeController().selectStartupBundle()
    XCTAssertEqual(recovered.bundleURL, stable.bundleURL)
    XCTAssertNil(try readLedger().pendingTransition)
    XCTAssertTrue(try readLedger().pendingRecoveryEvents.isEmpty)
    XCTAssertTrue(try readLedger().quarantinedHashes.isEmpty)
  }

  func testInterruptedRollbackDowngradesUnavailablePreviousToEmbedded() throws {
    let stable = try makeBundle(contents: "stable")
    let candidate = try makeBundle(contents: "candidate")
    try establishNativeStable(stable.hash)
    let interrupted = makeController(failpoint: { name in
      if name == "afterRollbackPrepared" { throw TestError.interrupted }
    })
    _ = try interrupted.activateCandidate(
      hash: candidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "manual",
      healthyAfterSec: 0
    )

    XCTAssertThrowsError(try interrupted.rollback(forceEmbedded: false))
    try FileManager.default.removeItem(at: stable.bundleURL)

    let recovered = makeController().selectStartupBundle()

    XCTAssertNil(recovered.bundleURL)
    XCTAssertNil(readPointer("current.json"))
    XCTAssertNil(readPointer("previous.json"))
    let ledger = try readLedger()
    XCTAssertNil(ledger.pendingTransition)
    XCTAssertNil(ledger.stableHash)
    XCTAssertTrue(ledger.pendingRecoveryEvents.isEmpty)
    XCTAssertTrue(ledger.quarantinedHashes.isEmpty)
  }

  func testActivationCompletesInterruptedEmbeddedRollbackFirst() throws {
    let firstCandidate = try makeBundle(contents: "first")
    let nextCandidate = try makeBundle(contents: "next")
    let interrupted = makeController(
      ids: ["attempt-1"],
      failpoint: { name in
        if name == "afterRollbackCurrentDelete" { throw TestError.interrupted }
      }
    )
    _ = try interrupted.activateCandidate(
      hash: firstCandidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    XCTAssertThrowsError(try interrupted.rollback(forceEmbedded: true))
    XCTAssertNil(readPointer("current.json"))
    XCTAssertEqual(try readLedger().pendingTransition?.kind, "rollback")

    _ = try makeController(ids: ["next-attempt"]).activateCandidate(
      hash: nextCandidate.hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )

    XCTAssertEqual(readPointer("current.json")?.hash, nextCandidate.hash)
    XCTAssertNil(try readLedger().pendingTransition)
    XCTAssertEqual(try readLedger().reservedAttemptId, "next-attempt")
  }

  func testExplicitRollbackRevalidatesFallbackAtActivationTime() throws {
    for change in ["missing", "tampered", "runtime", "revoked", "quarantined"] {
      let stable = try makeBundle(contents: "stable-\(change)")
      let candidate = try makeBundle(contents: "candidate-\(change)")
      try establishNativeStable(stable.hash)
      let controller = makeController()
      _ = try controller.activateCandidate(
        hash: candidate.hash, maxCrashCount: 2, healthCheckMode: "manual", healthyAfterSec: 0
      )
      XCTAssertEqual(readPointer("current.json")?.hash, candidate.hash)
      // Recheck at explicit apply, after an app-controlled staging interval.
      switch change {
      case "missing":
        try FileManager.default.removeItem(at: stable.bundleURL)
      case "tampered":
        try "changed".write(to: stable.bundleURL, atomically: true, encoding: .utf8)
      case "runtime":
        let manifest = stable.bundleURL.deletingLastPathComponent().appendingPathComponent("bundle-manifest.json")
        let contents = try String(contentsOf: manifest, encoding: .utf8)
        try contents.replacingOccurrences(of: runtimeVersion, with: "other-runtime")
          .write(to: manifest, atomically: true, encoding: .utf8)
      case "revoked":
        try controller.setRevokedHashes([stable.hash])
      default:
        var ledger = try readLedger()
        ledger.quarantinedHashes.append(stable.hash)
        try JSONEncoder().encode(ledger).write(to: tempRoot.appendingPathComponent("recovery-ledger.json"))
      }
      let result = try controller.rollback(forceEmbedded: false)
      XCTAssertTrue(result.rolledBack, change)
      XCTAssertTrue(result.toEmbedded, change)
      XCTAssertNil(result.hash, change)
      XCTAssertNil(readPointer("current.json"), change)
      XCTAssertTrue(try readLedger().pendingRecoveryEvents.isEmpty, change)
    }
  }

  private enum TestError: Error {
    case interrupted
  }

  private struct TestBundle {
    let hash: String
    let bundleURL: URL
  }

  private struct ManifestFile {
    let path: String
    let role: String
    let sha256: String
    let size: Int
  }

  private func makeController(
    ids: [String] = [],
    binaryIdentity: String = "binary-1",
    processToken: String = UUID().uuidString,
    failpoint: BundleDropStartupRecoveryController.Failpoint? = nil
  ) -> BundleDropStartupRecoveryController {
    var remainingIds = ids
    return BundleDropStartupRecoveryController(
      bundleDropRoot: tempRoot,
      expectedRuntimeVersion: runtimeVersion,
      expectedBinaryIdentity: binaryIdentity,
      processToken: processToken,
      now: { 1_700_000_000 },
      makeId: { remainingIds.isEmpty ? UUID().uuidString : remainingIds.removeFirst() },
      failpoint: failpoint
    )
  }

  private func makeBundle(
    contents: String, runtimeVersion: String? = nil, bundleRoot: URL? = nil, assets: [String: String] = [:]
  ) throws -> TestBundle {
    let files = [
      ManifestFile(
        path: "main.jsbundle",
        role: "jsbundle",
        sha256: sha256(contents),
        size: contents.utf8.count
      ),
      ManifestFile(
        path: "metadata-ios.json",
        role: "metadata",
        sha256: sha256("{}"),
        size: 2
      ),
    ] + assets.map { path, content in
      ManifestFile(path: path, role: "asset", sha256: sha256(content), size: content.utf8.count)
    }
    let canonicalFiles = files.sorted { $0.path.utf8.lexicographicallyPrecedes($1.path.utf8) }
    let fileJson = canonicalFiles.map(fileJson).joined(separator: ",")
    let bundleHash = sha256("{\"files\":[\(fileJson)],\"manifestVersion\":1}")
    let bundleDirectory = (bundleRoot ?? tempRoot).appendingPathComponent("bundles/\(bundleHash)", isDirectory: true)
    try FileManager.default.createDirectory(at: bundleDirectory, withIntermediateDirectories: true)
    try contents.write(
      to: bundleDirectory.appendingPathComponent("main.jsbundle"),
      atomically: true,
      encoding: .utf8
    )
    try "{}".write(
      to: bundleDirectory.appendingPathComponent("metadata-ios.json"),
      atomically: true,
      encoding: .utf8
    )
    for (path, content) in assets {
      let asset = bundleDirectory.appendingPathComponent(path)
      try FileManager.default.createDirectory(at: asset.deletingLastPathComponent(), withIntermediateDirectories: true)
      try content.write(to: asset, atomically: true, encoding: .utf8)
    }
    let actualRuntime = runtimeVersion ?? self.runtimeVersion
    let jsHash = files[0].sha256
    let manifestHashFields = [
      "\"bundleHash\":\(jsonString(bundleHash))",
      "\"files\":[\(fileJson)]",
      "\"jsBundleHash\":\(jsonString(jsHash))",
      "\"manifestVersion\":1",
      "\"platform\":\(jsonString("ios"))",
      "\"runtimeVersion\":\(jsonString(actualRuntime))",
      "\"version\":\(jsonString("1.0.0"))",
    ].joined(separator: ",")
    let manifestHash = sha256("{\(manifestHashFields)}")
    let manifest = "{\"manifestVersion\":1,\"bundleHash\":\(jsonString(bundleHash)),\"jsBundleHash\":\(jsonString(jsHash)),\"platform\":\(jsonString("ios")),\"runtimeVersion\":\(jsonString(actualRuntime)),\"version\":\(jsonString("1.0.0")),\"manifestHash\":\(jsonString(manifestHash)),\"files\":[\(fileJson)]}"
    try manifest.write(
      to: bundleDirectory.appendingPathComponent("bundle-manifest.json"),
      atomically: true,
      encoding: .utf8
    )
    return TestBundle(
      hash: bundleHash,
      bundleURL: bundleDirectory.appendingPathComponent("main.jsbundle")
    )
  }

  private func establishNativeStable(_ hash: String) throws {
    let controller = makeController(ids: ["stable-attempt"])
    _ = try controller.activateCandidate(
      hash: hash,
      maxCrashCount: 2,
      healthCheckMode: "auto",
      healthyAfterSec: 0
    )
    let attempt = controller.selectStartupBundle()
    XCTAssertTrue(controller.markHealthy(hash: hash, attemptId: try XCTUnwrap(attempt.attemptId)))
  }

  private func readPointer(_ name: String) -> BundleDropOtaPointer? {
    BundleDropOtaResolver.readPointer(
      named: name,
      bundleDropRoot: tempRoot,
      expectedRuntimeVersion: runtimeVersion
    )
  }

  private func readLedger() throws -> BundleDropStartupRecoveryLedger {
    try JSONDecoder().decode(
      BundleDropStartupRecoveryLedger.self,
      from: Data(contentsOf: tempRoot.appendingPathComponent("recovery-ledger.json"))
    )
  }

  private func fileJson(_ file: ManifestFile) -> String {
    "{\"path\":\(jsonString(file.path)),\"role\":\(jsonString(file.role)),\"sha256\":\(jsonString(file.sha256)),\"size\":\(file.size)}"
  }

  private func jsonString(_ value: String) -> String {
    let data = try! JSONSerialization.data(withJSONObject: [value])
    return String(data: data, encoding: .utf8)!
      .dropFirst()
      .dropLast()
      .replacingOccurrences(of: "\\/", with: "/")
  }

  private func sha256(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  private func writeJson(_ object: Any, to url: URL) throws {
    let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    try data.write(to: url, options: .atomic)
  }
}
