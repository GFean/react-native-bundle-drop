import Foundation
import CoreFoundation

struct BundleDropOtaDeliveryError: Error {
  let code: String
  let diagnostic: String
}

enum BundleDropOtaManifest {
  typealias Object = [String: Any]

  private static let laneFields: Set<String> = [
    "schemaVersion", "type", "projectSlug", "channelName", "platform", "runtimeVersion", "generation",
    "generatedAt", "resolutionMode", "dynamicReason", "publishingMode", "rolloutAlgorithm",
    "revokedHashes", "releases", "publishedRollouts", "patchPolicy", "patchEdges", "candidateSetComplete",
  ]
  private static let releaseFields: Set<String> = [
    "releaseRef", "bundleHash", "bundleVersion", "version", "runtimeVersion", "manifestHash",
    "jsBundleHash", "fullBundleHash", "fullBundleSizeBytes", "available", "expiresAt",
  ]
  private static let edgeFields: Set<String> = [
    "baseHash", "targetHash", "algorithm", "patchSetHash", "patchArtifactRef",
    "patchSizeBytes", "fullBundleSizeBytes", "missingAssetsHash", "expiresAt",
  ]

  static func decodeSigned(_ data: Data, typ: String, config: BundleDropOtaConfiguration.Delivery,
                           authority: Bool = false) throws -> (Object, String) {
    let invalid = authority ? "authority_invalid" : "invalid_manifest"
    let invalidSignature = authority ? "authority_invalid_signature" : "invalid_signature"
    let unknownKey = authority ? "authority_unknown_key" : "unknown_key"
    let envelope = try BundleDropOtaJSON.object(data)
    guard Set(envelope.keys) == ["protected", "payload", "signature"],
          let headerValue = envelope["protected"] as? String, let headerData = decodeBase64(headerValue),
          let payloadValue = envelope["payload"] as? String, let payloadData = decodeBase64(payloadValue),
          let signature = envelope["signature"] as? String else { throw error(invalid) }
    let header = try BundleDropOtaJSON.object(headerData)
    guard Set(header.keys) == ["alg", "typ", "kid"], header["alg"] as? String == "ES256",
          header["typ"] as? String == typ,
          let keyId = BundleDropOtaJSON.nonEmpty(header["kid"]) else { throw error(invalid) }
    guard let key = config.publicKeys[keyId], key.kty == "EC", key.crv == "P-256",
          decodeBase64(key.x)?.count == 32, decodeBase64(key.y)?.count == 32 else {
      throw error(unknownKey)
    }
    guard decodeBase64(signature)?.count == 64,
          (try? BundleDropRuntimeCrypto.verifyEs256Signature(
            signingInput: "\(headerValue).\(payloadValue)", signatureBase64Url: signature,
            xBase64Url: key.x, yBase64Url: key.y
          )) == true else { throw error(invalidSignature) }
    return (try BundleDropOtaJSON.object(payloadData), BundleDropRuntimeCrypto.sha256String(payloadValue))
  }

  static func verifyLease(_ data: Data, config: BundleDropOtaConfiguration.Delivery, now: Date) throws -> Date {
    let (lease, _) = try decodeSigned(data, typ: "bundledrop-authority-lease+jws", config: config, authority: true)
    var keys: Set<String> = ["schemaVersion", "type", "manifestOrigin", "generatedAt", "expiresAt"]
    let schema = BundleDropOtaJSON.integer(lease["schemaVersion"])
    if schema == 2 { keys.insert("clientAuthority") }
    let authority = lease["clientAuthority"] as? String
    guard Set(lease.keys) == keys, schema == 1 || schema == 2,
          lease["type"] as? String == "publisher-lease",
          schema == 1 || authority == "enabled" || authority == "disabled",
          let origin = lease["manifestOrigin"] as? String,
          let generated = date(lease["generatedAt"]), let expires = date(lease["expiresAt"]),
          expires > generated, expires.timeIntervalSince(generated) <= 15,
          generated.timeIntervalSince(now) <= 5 else { throw error("authority_invalid") }
    guard let normalizedOrigin = normalizeOrigin(origin),
          normalizedOrigin == normalizeOrigin(config.manifestBaseUrl) else {
      throw error("authority_origin_mismatch")
    }
    guard expires > now else { throw error("authority_expired") }
    guard authority != "disabled" else { throw error("authority_disabled") }
    return expires
  }

  static func verifyLane(_ data: Data, config: BundleDropOtaConfiguration.Delivery,
                         project: String, channel: String, runtime: String) throws -> (Object, String) {
    let (lane, digest) = try decodeSigned(data, typ: "bundledrop-manifest+jws", config: config)
    guard Set(lane.keys).isSubset(of: laneFields),
          BundleDropOtaJSON.integer(lane["schemaVersion"]) == 3, lane["type"] as? String == "lane",
          let generation = BundleDropOtaJSON.integer(lane["generation"]), generation > 0,
          date(lane["generatedAt"]) != nil,
          let mode = lane["resolutionMode"] as? String, ["local", "dynamic"].contains(mode),
          let publishing = lane["publishingMode"] as? String, ["automatic", "managed"].contains(publishing),
          lane["rolloutAlgorithm"] as? String == "sha256-install-id-uint32be-mod100-v1",
          let complete = bool(lane["candidateSetComplete"]),
          let releases = lane["releases"] as? [Object], releases.count <= 21,
          let rollouts = lane["publishedRollouts"] as? [Object],
          let patches = lane["patchEdges"] as? [Object],
          let revoked = lane["revokedHashes"] as? [String], Set(revoked).count == revoked.count,
          revoked.allSatisfy({ BundleDropOtaJSON.hash($0) != nil }),
          let patchPolicy = lane["patchPolicy"] as? Object,
          Set(patchPolicy.keys) == ["enabled", "maxPatchToFullRatio"],
          bool(patchPolicy["enabled"]) != nil, bounded(patchPolicy["maxPatchToFullRatio"], upper: 1) != nil,
          lane["dynamicReason"] == nil || BundleDropOtaJSON.nonEmpty(lane["dynamicReason"]) != nil else {
      throw error("invalid_manifest")
    }
    guard lane["projectSlug"] as? String == project, lane["channelName"] as? String == channel,
          lane["platform"] as? String == "ios", lane["runtimeVersion"] as? String == runtime else {
      throw error("lane_mismatch")
    }
    if mode == "local" {
      guard complete, releases.allSatisfy({ bool($0["available"]) == true }) else { throw error("invalid_manifest") }
    } else if complete || !releases.isEmpty || !rollouts.isEmpty || !patches.isEmpty || lane["dynamicReason"] == nil {
      throw error("invalid_manifest")
    }
    try validateCandidates(releases: releases, rollouts: rollouts, patches: patches, runtime: runtime)
    return (lane, digest)
  }

  private static func validateCandidates(releases: [Object], rollouts: [Object],
                                         patches: [Object], runtime: String) throws {
    var refs = Set<String>()
    var sizes: [String: Int] = [:]
    for release in releases {
      guard Set(release.keys).isSubset(of: releaseFields),
            let ref = BundleDropOtaJSON.nonEmpty(release["releaseRef"]), refs.insert(ref).inserted,
            let hash = BundleDropOtaJSON.hash(release["bundleHash"]), sizes[hash] == nil,
            let size = BundleDropOtaJSON.integer(release["fullBundleSizeBytes"]), size > 0,
            BundleDropOtaJSON.integer(release["bundleVersion"]) != nil,
            release["runtimeVersion"] as? String == runtime,
            release["version"] == nil || BundleDropOtaJSON.nonEmpty(release["version"]) != nil,
            ["manifestHash", "jsBundleHash", "fullBundleHash"].allSatisfy({ BundleDropOtaJSON.hash(release[$0]) != nil }),
            isOptionalDate(release["expiresAt"]) else { throw error("invalid_manifest") }
      sizes[hash] = size
    }
    for rollout in rollouts {
      guard Set(rollout.keys) == ["releaseRef", "rolloutPercentage", "status"],
            let ref = BundleDropOtaJSON.nonEmpty(rollout["releaseRef"]), refs.remove(ref) != nil,
            let status = rollout["status"] as? String, ["active", "completed"].contains(status),
            bounded(rollout["rolloutPercentage"], upper: 100) != nil else { throw error("invalid_manifest") }
    }
    var edges = Set<[String]>()
    for patch in patches {
      guard Set(patch.keys).isSubset(of: edgeFields),
            let base = BundleDropOtaJSON.hash(patch["baseHash"]),
            let target = BundleDropOtaJSON.hash(patch["targetHash"]), let size = sizes[target],
            BundleDropOtaJSON.integer(patch["fullBundleSizeBytes"]) == size,
            let patchSize = BundleDropOtaJSON.integer(patch["patchSizeBytes"]), patchSize > 0,
            let algorithm = BundleDropOtaJSON.nonEmpty(patch["algorithm"]),
            edges.insert([base, target, algorithm]).inserted,
            BundleDropOtaJSON.hash(patch["patchSetHash"]) != nil,
            BundleDropOtaJSON.nonEmpty(patch["patchArtifactRef"]) != nil,
            patch["missingAssetsHash"] == nil || patch["missingAssetsHash"] is NSNull ||
              BundleDropOtaJSON.hash(patch["missingAssetsHash"]) != nil,
            isOptionalDate(patch["expiresAt"]) else { throw error("invalid_manifest") }
    }
  }

  static func error(_ code: String) -> BundleDropOtaDeliveryError {
    let names = [
      "invalid_manifest": "manifest_invalid",
      "authority_invalid": "authority_lease_invalid",
      "authority_invalid_signature": "authority_lease_invalid_signature",
      "authority_unknown_key": "authority_lease_unknown_key",
      "authority_origin_mismatch": "authority_lease_origin_mismatch",
      "authority_expired": "authority_lease_expired",
      "authority_disabled": "authority_lease_disabled",
    ]
    return BundleDropOtaDeliveryError(code: code, diagnostic: names[code] ?? code)
  }

  static func date(_ value: Any?) -> Date? {
    (value as? String).flatMap(BundleDropOtaJSON.date)
  }

  static func bool(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
  }

  private static func isOptionalDate(_ value: Any?) -> Bool {
    value == nil || value is NSNull || date(value) != nil
  }

  private static func bounded(_ value: Any?, upper: Double) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          (0...upper).contains(number.doubleValue) else { return nil }
    return number.doubleValue
  }

  private static func decodeBase64(_ value: String) -> Data? {
    guard !value.isEmpty, value.utf8.allSatisfy({
      (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
    }) else { return nil }
    var encoded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    encoded += String(repeating: "=", count: (4 - encoded.count % 4) % 4)
    return Data(base64Encoded: encoded)
  }

  private static func normalizeOrigin(_ value: String) -> String? {
    guard let url = URLComponents(string: value), url.scheme?.lowercased() == "https",
          url.user == nil, url.password == nil, url.path.isEmpty || url.path == "/",
          url.query == nil, url.fragment == nil,
          let host = url.host?.lowercased(), host.count <= 253,
          host.range(of: "^[a-z0-9.-]+$", options: .regularExpression) != nil else { return nil }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.allSatisfy({ !$0.isEmpty && $0.count <= 63 && $0.first != "-" && $0.last != "-" }) else { return nil }
    if labels.allSatisfy({ $0.allSatisfy(\.isNumber) }) {
      guard labels.count == 4, labels.allSatisfy({ Int($0).map { $0 <= 255 } == true }) else { return nil }
    }
    let port = url.port ?? 443
    guard (1...65_535).contains(port) else { return nil }
    return port == 443 ? "https://\(host)" : "https://\(host):\(port)"
  }
}
