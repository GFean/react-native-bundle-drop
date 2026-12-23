import Foundation

#if canImport(BundleDropZipExtractorObjC)
import BundleDropZipExtractorObjC
#endif

struct BundleDropPreparedOtaBundle {
  let work: URL
  let source: URL
  let destination: URL
  let manifest: [String: Any]
  let metadata: [String: Any]

  func removeTemporaryFiles() {
    try? FileManager.default.removeItem(at: work)
    // Remove the parent only if this private directory was the last user.
    let parent = work.deletingLastPathComponent()
    if (try? FileManager.default.contentsOfDirectory(atPath: parent.path).isEmpty) == true {
      // rmdir is atomic and will fail if another transfer just created a child.
      _ = rmdir(parent.path)
    }
  }
}

enum BundleDropOtaInstaller {
  typealias Object = [String: Any]
  typealias Progress = (String) -> Void
  typealias Download = (String, URL) async throws -> Void

  struct TransportError: Error {
    let failure: Error
    let source: Source

    enum Source {
      case patchZip, manifest, assets, fullZip
    }

    var authorizationRejected: Bool {
      guard case BundleDropOtaError.http(let status) = failure else { return false }
      return status == 401 || status == 403
    }
  }

  private static let manifestName = "bundle-manifest.json"
  private static let cleanupLock = NSLock()
  private static var cleanedRoots = Set<String>()

  static func prepare(
    _ decision: Object, root: URL, currentHash: String?, runtime: String, skipPatch: Bool,
    canContinue: () -> Bool, reportPatchFailure: () -> Void,
    progress: Progress, download: Download = BundleDropOtaHTTP.artifact
  ) async throws -> BundleDropPreparedOtaBundle {
    guard let hash = BundleDropOtaJSON.hash(decision["hash"]), decision["runtimeVersion"] as? String == runtime else {
      throw BundleDropOtaError.invalidArtifact
    }
    let bundles = root.appendingPathComponent("bundles", isDirectory: true)
    cleanInterruptedTransfers(in: bundles)
    let parent = bundles.appendingPathComponent("_patch_target_\(hash)", isDirectory: true)
    let work = parent.appendingPathComponent("native-\(UUID().uuidString)", isDirectory: true)
    let target = work.appendingPathComponent("target", isDirectory: true)
    let destination = bundles.appendingPathComponent(hash, isDirectory: true)
    let signed = decision["runtimeDelivery"] as? Object
    let patch = decision["patchSet"] as? Object
    let patchMode = decision["mode"] as? String == "patch"
    let fallback = decision["fallback"] as? Object
    let fm = FileManager.default
    var keep = false
    defer { if !keep { try? fm.removeItem(at: work) } }
    if patchMode, !skipPatch, let patch, let algorithm = patch["algorithm"] as? String,
       ["xdelta3-vcdiff", "asset-only-v1"].contains(algorithm) {
      do {
        guard canContinue() else { throw BundleDropOtaError.staleScope }
        progress("Downloading patch set…")
        try await reconstruct(
          decision: decision, patch: patch, algorithm: algorithm, currentHash: currentHash,
          bundles: bundles, work: work, target: target, runtime: runtime, download: download
        )
        let prepared = try verify(target: target, work: work, destination: destination, hash: hash, runtime: runtime, signed: signed)
        progress("Patch reconstructed and verified")
        keep = true
        return prepared
      } catch BundleDropOtaError.staleScope {
        throw BundleDropOtaError.staleScope
      } catch {
        if let transport = error as? TransportError, transport.authorizationRejected,
           signed != nil || transport.source != .patchZip || fallback?["mode"] as? String != "full" {
          throw transport
        }
        guard canContinue() else { throw BundleDropOtaError.staleScope }
        reportPatchFailure()
        progress("Patch install failed. Downloading the full bundle.")
        try? fm.removeItem(at: target)
      }
    }
    guard canContinue() else { throw BundleDropOtaError.staleScope }
    guard let zipURL = BundleDropOtaJSON.nonEmpty(patchMode ? fallback?["downloadUrl"] : decision["downloadUrl"]) else {
      throw BundleDropOtaError.invalidResponse
    }
    progress("Downloading full bundle ZIP…")
    let zip = work.appendingPathComponent("full.zip")
    try await transfer(zipURL, to: zip, source: .fullZip, download: download)
    if let archiveHash = BundleDropOtaJSON.hash(signed?["fullBundleHash"]),
       try BundleDropFileOps.sha256File(zip.path) != archiveHash { throw BundleDropOtaError.invalidArtifact }
    try extract(zip: zip, to: target)
    let prepared = try verify(target: target, work: work, destination: destination, hash: hash, runtime: runtime, signed: signed)
    keep = true
    return prepared
  }

  static func publish(_ prepared: BundleDropPreparedOtaBundle, existingIsVerified: Bool,
                      currentHash: String?) throws {
    let fm = FileManager.default
    if existingIsVerified, fm.fileExists(atPath: prepared.destination.appendingPathComponent("main.jsbundle").path) { return }
    if fm.fileExists(atPath: prepared.destination.path) {
      let root = prepared.destination.deletingLastPathComponent().deletingLastPathComponent()
      let pointerHash = BundleDropOtaResolver.readPointerHash(named: "current.json", bundleDropRoot: root)
      let destinationHash = prepared.destination.lastPathComponent
      guard currentHash != destinationHash, pointerHash != destinationHash else { throw BundleDropOtaError.invalidArtifact }
      _ = try fm.replaceItemAt(prepared.destination, withItemAt: prepared.source)
    } else {
      try fm.moveItem(at: prepared.source, to: prepared.destination)
    }
  }

  private static func reconstruct(
    decision: Object, patch: Object, algorithm: String, currentHash: String?,
    bundles: URL, work: URL, target: URL, runtime: String, download: Download
  ) async throws {
    guard let baseHash = BundleDropOtaJSON.hash(decision["baseHash"]), baseHash == currentHash,
          let patchURL = BundleDropOtaJSON.nonEmpty(patch["patchesUrl"]),
          let patchHash = BundleDropOtaJSON.hash(patch["patchSetHash"]) else { throw BundleDropOtaError.invalidArtifact }
    let base = bundles.appendingPathComponent(baseHash, isDirectory: true)
    let patchDir = work.appendingPathComponent("patch", isDirectory: true)
    let zip = work.appendingPathComponent("patch.zip")
    try await transfer(patchURL, to: zip, source: .patchZip, download: download)
    guard try BundleDropFileOps.sha256File(zip.path) == patchHash else { throw BundleDropOtaError.invalidArtifact }
    try extract(zip: zip, to: patchDir)
    let manifestFile = patchDir.appendingPathComponent(manifestName)
    if !FileManager.default.fileExists(atPath: manifestFile.path) {
      guard let url = BundleDropOtaJSON.nonEmpty(decision["manifestUrl"]) else { throw BundleDropOtaError.invalidArtifact }
      try await transfer(url, to: manifestFile, source: .manifest, download: download)
    }
    let missingAssets = patch["assets"] as? Object
    if let missingUrl = BundleDropOtaJSON.nonEmpty(missingAssets?["missingAssetsUrl"]) {
      guard let expected = BundleDropOtaJSON.hash(missingAssets?["missingAssetsHash"]) else { throw BundleDropOtaError.invalidArtifact }
      let assetsZip = work.appendingPathComponent("assets.zip")
      try await transfer(missingUrl, to: assetsZip, source: .assets, download: download)
      guard try BundleDropFileOps.sha256File(assetsZip.path) == expected else { throw BundleDropOtaError.invalidArtifact }
      try extract(zip: assetsZip, to: patchDir.appendingPathComponent("missing-assets", isDirectory: true))
    } else if BundleDropOtaJSON.hash(missingAssets?["missingAssetsHash"]) != nil {
      throw BundleDropOtaError.invalidArtifact
    }
    let manifest = try BundleDropOtaJSON.object(BundleDropOtaJSON.read(manifestFile, limit: 8 * 1024 * 1024))
    guard let files = manifest["files"] as? [Object],
          let baseManifest = BundleDropOtaResolver.verifiedManifest(bundleDir: base, hash: baseHash, expectedRuntimeVersion: runtime),
          let baseFiles = baseManifest["files"] as? [Object] else { throw BundleDropOtaError.invalidArtifact }
    let baseIndex = Dictionary(uniqueKeysWithValues: baseFiles.compactMap { file in
      (file["path"] as? String).map { ($0, file) }
    })
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
    var copied = Set<String>()
    for file in files {
      guard let path = file["path"] as? String, BundleDropBundleVerifier.isSafeManifestPath(path),
            path != manifestName, copied.insert(path).inserted else { throw BundleDropOtaError.invalidArtifact }
      let output = target.appendingPathComponent(path)
      let sources = [patchDir.appendingPathComponent("files/full/\(path)"),
                     patchDir.appendingPathComponent("missing-assets/\(path)")]
      let delta = patchDir.appendingPathComponent("files/xdelta/\(path).vcdiff")
      let baseFile = base.appendingPathComponent(path)
      if let full = sources.first(where: { FileManager.default.fileExists(atPath: $0.path) }) {
        try BundleDropFileOps.copyFile(srcPath: full.path, destPath: output.path)
      } else if algorithm == "xdelta3-vcdiff", FileManager.default.fileExists(atPath: delta.path) {
        try BundleDropFileOps.applyXdelta(basePath: baseFile.path, patchPath: delta.path, outputPath: output.path)
      } else if let prior = baseIndex[path], prior["sha256"] as? String == file["sha256"] as? String,
                BundleDropOtaJSON.integer(prior["size"]) == BundleDropOtaJSON.integer(file["size"]) {
        try BundleDropFileOps.copyFile(srcPath: baseFile.path, destPath: output.path)
      } else {
        throw BundleDropOtaError.invalidArtifact
      }
    }
    try FileManager.default.copyItem(at: manifestFile, to: target.appendingPathComponent(manifestName))
  }

  private static func verify(target: URL, work: URL, destination: URL, hash: String, runtime: String,
                             signed: Object?) throws -> BundleDropPreparedOtaBundle {
    guard let manifest = BundleDropOtaResolver.verifiedManifest(bundleDir: target, hash: hash, expectedRuntimeVersion: runtime),
          signed == nil || (manifest["manifestHash"] as? String == BundleDropOtaJSON.hash(signed?["manifestHash"]) &&
            manifest["jsBundleHash"] as? String == BundleDropOtaJSON.hash(signed?["jsBundleHash"])) else {
      throw BundleDropOtaError.invalidArtifact
    }
    let metadata = (try? BundleDropOtaJSON.object(BundleDropOtaJSON.read(target.appendingPathComponent("metadata-ios.json")))) ?? [:]
    return BundleDropPreparedOtaBundle(work: work, source: target, destination: destination,
                                       manifest: manifest, metadata: metadata)
  }

  private static func transfer(_ url: String, to destination: URL, source: TransportError.Source,
                               download: Download) async throws {
    do { try await download(url, destination) }
    catch { throw TransportError(failure: error, source: source) }
  }

  private static func extract(zip: URL, to destination: URL) throws {
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
    _ = try BundleDropZipExtractor.extractZip(atPath: zip.path, toDirectory: destination.path)
  }

  private static func cleanInterruptedTransfers(in bundles: URL) {
    cleanupLock.lock()
    defer { cleanupLock.unlock() }
    guard cleanedRoots.insert(bundles.path).inserted else { return }
    let fm = FileManager.default
    let candidates = (try? fm.contentsOfDirectory(at: bundles, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey])) ?? []
    for candidate in candidates {
      let name = candidate.lastPathComponent
      guard name.hasPrefix("_patch_target_"),
            BundleDropOtaJSON.hash(String(name.dropFirst("_patch_target_".count))) != nil,
            let values = try? candidate.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
            values.isDirectory == true, values.isSymbolicLink != true,
            let children = try? fm.contentsOfDirectory(at: candidate, includingPropertiesForKeys: nil) else { continue }
      for child in children where child.lastPathComponent.hasPrefix("native-") {
        if UUID(uuidString: String(child.lastPathComponent.dropFirst("native-".count))) != nil {
          try? fm.removeItem(at: child)
        }
      }
      _ = rmdir(candidate.path)
    }
  }
}
