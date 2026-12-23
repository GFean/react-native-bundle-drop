import Foundation
import React
import UIKit

@objc(BundleDropModule)
final class BundleDropModule: RCTEventEmitter {

  private var startupContentObserver: NSObjectProtocol?
  private var otaProgressObserver: NSObjectProtocol?

  deinit {
    if let startupContentObserver { NotificationCenter.default.removeObserver(startupContentObserver) }
    if let otaProgressObserver { NotificationCenter.default.removeObserver(otaProgressObserver) }
  }

  override func supportedEvents() -> [String] { ["BundleDropOtaProgress"] }

  override func startObserving() {
    otaProgressObserver = NotificationCenter.default.addObserver(
      forName: BundleDropNativeOta.progressNotification, object: nil, queue: .main
    ) { [weak self] event in
      self?.sendEvent(withName: "BundleDropOtaProgress", body: event.userInfo)
    }
  }

  override func stopObserving() {
    if let otaProgressObserver { NotificationCenter.default.removeObserver(otaProgressObserver) }
    otaProgressObserver = nil
  }

  private func observeStartupContentIfNeeded() {
    guard startupContentObserver == nil,
          let bridge,
          let url = BundleDropStartupRecoveryAdapter.bundleURL(from: bridge),
          let viewRegistry = bridge.uiManager else { return }
    startupContentObserver = BundleDropStartupRecoveryAdapter.observeRuntimeContent(
      bundleURL: url,
      currentContentRoot: { [weak viewRegistry] in
        guard let viewRegistry else { return nil }
        return BundleDropReactContent.currentRoot(in: viewRegistry)
      },
      ownsRoot: { [weak viewRegistry] root in
        guard let viewRegistry else { return false }
        return BundleDropReactContent.ownsRoot(root, in: viewRegistry)
      }
    )
  }

  private static var isReloading = false
  private static let fm = FileManager.default
  private static let fileOpsQueue = DispatchQueue(label: "com.bundledrop.file-ops", qos: .userInitiated)

  private func runFileOperation(
    errorCode: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock,
    operation: @escaping () throws -> Any?
  ) {
    Self.fileOpsQueue.async {
      do {
        resolve(try operation())
      } catch {
        reject(errorCode, error.localizedDescription, error)
      }
    }
  }

  private func runOtaOperation(
    errorCode: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock,
    operation: @escaping (BundleDropNativeOta) async throws -> Any?
  ) {
    Task.detached(priority: .userInitiated) {
      do {
        guard let ota = BundleDropNativeOta.shared else { throw BundleDropOtaError.unavailable }
        resolve(try await operation(ota))
      } catch is BundleDropOtaInstaller.TransportError {
        reject("DOWNLOAD_FAILED", "Bundle Drop could not download the OTA artifact.", nil)
      } catch BundleDropOtaError.resolveFailed {
        reject("RESOLVE_FAILED", "Bundle Drop could not resolve an OTA update.", nil)
      } catch {
        let message = (error as? BundleDropOtaError)?.localizedDescription ?? "Bundle Drop native OTA operation failed."
        reject(errorCode, message, nil)
      }
    }
  }

  @objc func configureOtaSession(
    _ json: String, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "ERR_OTA_SESSION", resolve: resolve, reject: reject) { try $0.configureSession(json) }
  }

  @objc func setStartupChannelOverride(
    _ channel: String?, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "ERR_OTA_CHANNEL", resolve: resolve, reject: reject) {
      try $0.setOverride(channel)
    }
  }

  @objc func setOtaSessionChannel(
    _ channel: String, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "ERR_OTA_CHANNEL", resolve: resolve, reject: reject) {
      try $0.setSessionChannel(channel)
      return nil
    }
  }

  @objc func resolveOtaUpdate(
    _ json: String, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "RESOLVE_FAILED", resolve: resolve, reject: reject) { try await $0.resolve(json) }
  }

  @objc func stageOtaUpdate(
    _ json: String, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "INSTALL_FAILED", resolve: resolve, reject: reject) { try await $0.stage(json) }
  }

  @objc func getStagedOtaUpdate(
    _ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "ERR_OTA_STAGE_STATE", resolve: resolve, reject: reject) { try $0.staged() }
  }

  @objc func getOtaInstallId(
    _ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "ERR_OTA_INSTALL_ID", resolve: resolve, reject: reject) { try $0.installId() }
  }

  @objc func activateStagedOtaUpdate(
    _ hash: String, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock
  ) {
    runOtaOperation(errorCode: "APPLY_FAILED", resolve: resolve, reject: reject) { try $0.activateStaged(hash) }
  }

  // MARK: - OTA bundle path

  @objc
  func getDownloadedBundlePath(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    if BundleDropNativeOta.shared?.launchedEmbeddedWhileVerifyingLocalBundle() == true {
      resolve(nil)
      return
    }
    if let url = BundleDropStartupRecoveryAdapter.downloadedBundleURL() {
      print("📦 Found downloaded bundle at: \(url.path)")
      resolve(url.path)
      return
    }
    print("📦 No downloaded bundle found.")
    resolve(nil)
  }

  @objc
  func activateStartupCandidate(
    _ hash: String,
    maxCrashCount: NSNumber,
    healthCheckMode: String,
    healthyAfterSec: NSNumber,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_STARTUP_RECOVERY_ACTIVATE", resolve: resolve, reject: reject) {
      let crashCount = maxCrashCount.doubleValue
      let healthDelay = healthyAfterSec.doubleValue
      guard crashCount.isFinite,
            crashCount >= 0,
            crashCount.rounded(.towardZero) == crashCount,
            crashCount <= Double(Int32.max),
            healthDelay.isFinite,
            healthDelay >= 0 else {
        throw BundleDropStartupRecoveryError.invalidPolicy
      }
      let result = try BundleDropStartupRecoveryAdapter.activateCandidate(
        hash: hash,
        maxCrashCount: Int(crashCount),
        healthCheckMode: healthCheckMode,
        healthyAfterSec: healthDelay
      )
      return ["hash": result.hash, "bundlePath": result.bundleURL.path]
    }
  }

  @objc
  func markStartupHealthy(
    _ hash: String,
    attemptId: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_STARTUP_RECOVERY_HEALTH", resolve: resolve, reject: reject) {
      BundleDropStartupRecoveryAdapter.markHealthy(hash: hash, attemptId: attemptId)
    }
  }

  @objc
  func getStartupRecoveryState(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_STARTUP_RECOVERY_STATE", resolve: resolve, reject: reject) {
      try BundleDropStartupRecoveryAdapter.snapshot()
    }
  }

  @objc
  func setStartupRecoveryRevokedHashes(
    _ hashes: [String],
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_STARTUP_RECOVERY_REVOKE", resolve: resolve, reject: reject) {
      try BundleDropStartupRecoveryAdapter.setRevokedHashes(hashes)
    }
  }

  @objc
  func acknowledgeStartupRecovery(
    _ eventId: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_STARTUP_RECOVERY_ACK", resolve: resolve, reject: reject) {
      try BundleDropStartupRecoveryAdapter.acknowledgeRecovery(eventId: eventId)
    }
  }

  @objc
  func rollbackStartupBundle(
    _ forceEmbedded: Bool,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_STARTUP_RECOVERY_ROLLBACK", resolve: resolve, reject: reject) {
      let result = try BundleDropStartupRecoveryAdapter.rollback(forceEmbedded: forceEmbedded)
      var response: [String: Any] = [
        "rolledBack": result.rolledBack,
        "toEmbedded": result.toEmbedded,
      ]
      if let hash = result.hash {
        response["hash"] = hash
      }
      return response
    }
  }

  @objc
  func setOtaEnabled(
    _ enabled: Bool,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    BundleDropLocatorCore.setOtaEnabled(enabled)
    runFileOperation(errorCode: "ERR_OTA_ENABLED", resolve: resolve, reject: reject) {
      try BundleDropNativeOta.shared?.setEnabled(enabled)
      return nil
    }
  }

  @objc
  func restartReactNative() {
    DispatchQueue.main.async {
      if Self.isReloading {
        print("🔁 Restart already in progress - ignoring.")
        return
      }

      Self.isReloading = true
      Self.fileOpsQueue.async {
        let proof = try? BundleDropStartupRecoveryAdapter.prepareStartupVerification()
        let url = BundleDropStartupRecoveryAdapter.beginReload(verification: proof)
        DispatchQueue.main.async {
          guard let url else {
            Self.isReloading = false
            print("⚠️ No validated reload target; skipping restart.")
            return
          }
          BundleDropNativeOta.shared?.replacePreparedStartupSelectionForReload(url)
          print("🔄 Restarting RN from \(url.path)")
          RCTReloadCommandSetBundleURL(url)
          RCTTriggerReloadCommandListeners("bundle-drop-restart")

          DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
            Self.isReloading = false
          }
        }
      }
    }
  }

  // MARK: - Constants

  @objc
  func constantsToExport() -> [String: Any] {
    observeStartupContentIfNeeded()
    let fm = FileManager.default
    let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first?.path ?? ""
    let lib = fm.urls(for: .libraryDirectory, in: .userDomainMask).first?.path ?? ""
    let attempt = BundleDropStartupRecoveryAdapter.capturedAttempt()
    return [
      "DocumentDirectoryPath": docs,
      "LibraryDirectoryPath": lib,
      "startupRecoveryProtocolVersion": BundleDropStartupRecoveryAdapter.protocolVersion,
      "nativeOtaProtocolVersion": BundleDropNativeOta.protocolVersion,
      "nativeRuntimeVersion": BundleDropLocatorCore.getRuntimeVersion() ?? NSNull(),
      "startupRecoverySelectedHash": BundleDropStartupRecoveryAdapter.capturedSelectedHash() ?? NSNull(),
      "startupRecoveryAttemptHash": attempt.hash ?? NSNull(),
      "startupRecoveryAttemptId": attempt.attemptId ?? NSNull(),
    ]
  }

  // MARK: - FS primitives (replaces react-native-fs dependency)

  @objc
  func fsExists(
    _ path: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(Self.fm.fileExists(atPath: path))
  }

  @objc
  func fsReadFile(
    _ path: String,
    encoding: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    guard Self.fm.fileExists(atPath: path) else {
      reject("ENOENT", "File not found: \(path)", nil)
      return
    }
    do {
      let fileURL = URL(fileURLWithPath: path)
      if encoding == "base64" {
        let data = try Data(contentsOf: fileURL)
        resolve(data.base64EncodedString())
      } else {
        let text = try String(contentsOf: fileURL, encoding: .utf8)
        resolve(text)
      }
    } catch {
      reject("ERR_READ", error.localizedDescription, error)
    }
  }

  @objc
  func fsWriteFile(
    _ path: String,
    content: String,
    encoding: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      let dir = (path as NSString).deletingLastPathComponent
      if !Self.fm.fileExists(atPath: dir) {
        try Self.fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
      }
      let fileURL = URL(fileURLWithPath: path)
      if encoding == "base64" {
        guard let data = Data(base64Encoded: content) else {
          reject("ERR_WRITE", "Invalid base64 data", nil)
          return
        }
        try data.write(to: fileURL)
      } else {
        try content.write(to: fileURL, atomically: true, encoding: .utf8)
      }
      resolve(nil)
    } catch {
      reject("ERR_WRITE", error.localizedDescription, error)
    }
  }

  @objc
  func fsMkdir(
    _ path: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      if !Self.fm.fileExists(atPath: path) {
        try Self.fm.createDirectory(atPath: path, withIntermediateDirectories: true)
      }
      resolve(nil)
    } catch {
      reject("ERR_MKDIR", error.localizedDescription, error)
    }
  }

  @objc
  func fsUnlink(
    _ path: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      try BundleDropFileOps.unlinkPath(path)
      resolve(nil)
    } catch {
      reject("ERR_UNLINK", error.localizedDescription, error)
    }
  }

  @objc
  func fsReadDir(
    _ path: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      let items = try Self.fm.contentsOfDirectory(atPath: path)
      resolve(items)
    } catch {
      reject("ERR_READDIR", error.localizedDescription, error)
    }
  }

  @objc
  func fsMoveFile(
    _ src: String,
    dest: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_MOVE", resolve: resolve, reject: reject) {
      try BundleDropFileOps.moveFile(srcPath: src, destPath: dest)
      return nil
    }
  }

  @objc
  func fsCopyFile(
    _ src: String,
    dest: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_COPY", resolve: resolve, reject: reject) {
      try BundleDropFileOps.copyFile(srcPath: src, destPath: dest)
      return nil
    }
  }

  @objc
  func fsSha256File(
    _ path: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_SHA256", resolve: resolve, reject: reject) {
      try BundleDropFileOps.sha256File(path)
    }
  }

  @objc
  func fsSha256String(
    _ value: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(BundleDropRuntimeCrypto.sha256String(value))
  }

  @objc
  func fsVerifyEs256Signature(
    _ signingInput: String,
    signatureBase64Url: String,
    xBase64Url: String,
    yBase64Url: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      resolve(try BundleDropRuntimeCrypto.verifyEs256Signature(
        signingInput: signingInput,
        signatureBase64Url: signatureBase64Url,
        xBase64Url: xBase64Url,
        yBase64Url: yBase64Url
      ))
    } catch {
      reject("ERR_ES256_VERIFY", error.localizedDescription, error)
    }
  }

  @objc
  func fsFileSize(
    _ path: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      resolve(try BundleDropFileOps.fileSize(path))
    } catch {
      reject("ERR_FILE_SIZE", error.localizedDescription, error)
    }
  }

  @objc
  func fsApplyXdelta(
    _ basePath: String,
    patchPath: String,
    outputPath: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_XDELTA", resolve: resolve, reject: reject) {
      try BundleDropFileOps.applyXdelta(
        basePath: basePath,
        patchPath: patchPath,
        outputPath: outputPath
      )
      return nil
    }
  }

  @objc
  func fsVerifyBundleFiles(
    _ bundleDir: String,
    manifestPath: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_VERIFY_BUNDLE", resolve: resolve, reject: reject) {
      try BundleDropBundleVerifier.verifyBundleFiles(
        bundleDir: URL(fileURLWithPath: bundleDir),
        manifestURL: URL(fileURLWithPath: manifestPath)
      )
      return ["verified": true]
    }
  }

  @objc
  func fsSupportsXdelta(
    _ resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(BundleDropFileOps.supportsXdelta())
  }

  @objc
  func fsUnzip(
    _ zipPath: String,
    destPath: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    runFileOperation(errorCode: "ERR_UNZIP", resolve: resolve, reject: reject) {
      let filenames = try BundleDropZipExtractor.extractZip(atPath: zipPath,
                                                            toDirectory: destPath)
      return filenames ?? []
    }
  }

  @objc
  func fsDownloadFile(
    _ url: String,
    destPath: String,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let config = URLSessionConfiguration.default
    config.timeoutIntervalForRequest = 30
    config.timeoutIntervalForResource = 300

    BundleDropFileOps.downloadToFile(
      urlString: url,
      destPath: destPath,
      configuration: config
    ) { result in
      switch result {
      case .success:
        resolve(nil)
      case .failure(let error):
        reject("ERR_DOWNLOAD", error.localizedDescription, error)
      }
    }
  }

  @objc
  func fsDownloadFileBounded(
    _ url: String,
    destPath: String,
    maxBytes: NSNumber,
    timeoutMs: NSNumber,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let maxByteCount = maxBytes.int64Value
    let timeoutSeconds = timeoutMs.doubleValue / 1000
    guard maxByteCount > 0, timeoutSeconds > 0 else {
      reject("ERR_DOWNLOAD_NETWORK", "Invalid bounded download limits", nil)
      return
    }

    let config = URLSessionConfiguration.default
    config.timeoutIntervalForRequest = timeoutSeconds
    config.timeoutIntervalForResource = timeoutSeconds
    BundleDropFileOps.downloadToFile(
      urlString: url,
      destPath: destPath,
      maxBytes: maxByteCount,
      configuration: config
    ) { result in
      switch result {
      case .success:
        resolve(nil)
      case .failure(let error):
        let message = error.localizedDescription
        let errorCode: String
        if (error as? URLError)?.code == .timedOut {
          errorCode = "ERR_DOWNLOAD_TIMEOUT"
        } else if message.hasPrefix("Download exceeds ") {
          errorCode = "ERR_DOWNLOAD_TOO_LARGE"
        } else if message.range(of: #"^HTTP \d{3}(?:\b|:)"#, options: .regularExpression) != nil {
          errorCode = "ERR_DOWNLOAD_HTTP"
        } else {
          errorCode = "ERR_DOWNLOAD_NETWORK"
        }
        reject(errorCode, message, error)
      }
    }
  }
}
