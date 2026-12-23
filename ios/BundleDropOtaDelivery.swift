import Foundation
import CryptoKit

final class BundleDropOtaDelivery {
  private static let privateTargetingBindingVersion = 1
  private static let privateTargetingEnvelopeVersion = 1
  private static let privateTargetingScopeDenied = "PRIVATE_TARGETING_SCOPE_DENIED"

  typealias Object = [String: Any]
  typealias Diagnostic = (String, String?, Int?) -> Void
  typealias VerifiedLane = (manifest: Object, digest: String, leaseExpiresAt: Date, envelopeSha256: String)
  typealias Fetch = (String, TimeInterval, Bool) async throws -> Data
  typealias Post = (String, BundleDropOtaConfiguration, Object, TimeInterval) async throws -> Data
  typealias CommitFence = (() throws -> Void) throws -> Void

  private struct PrivateTargetingManifest {
    let generation: Int
    let envelopeSha256: String
    let leaseExpiresAt: Date
  }

  struct Decision {
    let wire: Object
    let generation: Int?
    var leaseExpiresAt: Date? = nil
  }

  struct Context {
    let request: BundleDropOtaRequest
    let runtime: String
    let hash: String?
    let currentChannel: String?
    let currentVersion: Int?
    let installId: String
    let properties: Object
    let rejected: [String]
    let algorithms: [String]

    var enrolledForGenerationRecovery: Bool {
      (request.config.runtimeDelivery?.edgeAuthorizationVersion == 1 ||
       request.config.runtimeDelivery?.edgeAuthorizationChannel == request.channelName) &&
        BundleDropOtaJSON.nonEmpty(request.config.project.apiKey) != nil
    }

    var laneKey: String {
      [request.config.project.slug, request.channelName, "ios", runtime]
        .map(BundleDropOtaJSON.segment).joined(separator: "/")
    }

    var transport: Object {
      ["manifestVersion": 1, "patchAlgorithms": algorithms, "supportsContentAddressedAssets": true]
    }

    var identity: Object {
      var result: Object = [
        "channelName": request.channelName, "platform": "ios", "runtimeVersion": runtime,
        "currentHash": hash.map { $0 as Any } ?? NSNull(), "rejectedHashes": rejected,
        "installId": installId, "transport": transport,
      ]
      if let currentChannel { result["currentChannelName"] = currentChannel }
      return result
    }
  }

  private struct LaneState: Codable {
    let highestGeneration: Int
    let payloadSha256: String
    let revokedHashes: [String]
    let verifiedAt: String
  }

  private struct MissingCurrentManifest: Error {
    let leaseExpiresAt: Date?
  }

  private struct DeliveryState: Codable {
    var schemaVersion = 1
    var lanes: [String: LaneState] = [:]
  }

  private struct HeartbeatState: Codable {
    var schemaVersion = 1
    var reportedAt: [String: Int64] = [:]
    var fingerprints: [String: String] = [:]
  }

  private let root: URL
  private let documents: URL
  private let fetch: Fetch
  private let post: Post
  private let now: () -> Date
  private let monotonicNow: () -> TimeInterval
  private let persistRevocations: ([String]) throws -> Void
  private let lock = NSLock()
  private var activeHeartbeats = Set<String>()
  private lazy var algorithms = BundleDropFileOps.supportsXdelta()
    ? ["xdelta3-vcdiff", "asset-only-v1"] : ["asset-only-v1"]

  init(
    root: URL, documents: URL, fetch: @escaping Fetch = BundleDropOtaHTTP.get,
    post: @escaping Post = BundleDropOtaHTTP.post, now: @escaping () -> Date = Date.init,
    monotonicNow: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    persistRevocations: @escaping ([String]) throws -> Void = { hashes in
      _ = try BundleDropStartupRecoveryAdapter.setRevokedHashes(hashes)
    }
  ) {
    self.root = root
    self.documents = documents
    self.fetch = fetch
    self.post = post
    self.now = now
    self.monotonicNow = monotonicNow
    self.persistRevocations = persistRevocations
  }

  func context(_ request: BundleDropOtaRequest, runtime: String, currentHash: String?) throws -> Context {
    try request.config.validate()
    guard BundleDropOtaJSON.nonEmpty(request.channelName) == request.channelName else {
      throw BundleDropOtaError.invalidRequest
    }
    let info = (try? Self.readObject(documents.appendingPathComponent("bundle-info.json"))) ?? [:]
    let matches = currentHash != nil && info["hash"] as? String == currentHash &&
      info["platform"] as? String == "ios" && info["runtimeVersion"] as? String == runtime
    let currentChannel = matches ? BundleDropOtaJSON.nonEmpty(info["channelName"]) : nil
    let state = try BundleDropStartupRecoveryAdapter.snapshot()
    let properties = (try? Self.readObject(root.appendingPathComponent("user-properties.json")))?
      .first(where: { $0.key == "properties" })?.value as? Object ?? [:]
    var normalized: Object = [:]
    for (rawKey, value) in properties {
      guard let key = BundleDropOtaJSON.nonEmpty(rawKey), key.utf16.count <= 128,
            !key.hasPrefix("$"), !key.contains("."), !key.contains("\0"),
            !["__proto__", "constructor", "prototype"].contains(key),
            value is String || value is NSNumber else { continue }
      normalized[key] = value
    }
    return try locked {
      Context(request: request, runtime: runtime, hash: currentHash, currentChannel: currentChannel,
              currentVersion: currentChannel == request.channelName ? BundleDropOtaJSON.integer(info["bundleVersion"]) : nil,
              installId: try readOrCreateInstallId(), properties: normalized,
              rejected: state["quarantinedHashes"] as? [String] ?? [], algorithms: algorithms)
    }
  }

  func resolve(
    _ context: Context, heartbeat: Bool, canContinue: () -> Bool, diagnostic: Diagnostic,
    prefetched: Task<VerifiedLane, Error>? = nil, commitFence: CommitFence = { try $0() },
    generationRefreshBudget: (() -> TimeInterval)? = nil
  ) async throws -> Decision? {
    guard canContinue() else { throw BundleDropOtaError.staleScope }
    let channel = context.request.channelName
    guard let delivery = context.request.config.runtimeDelivery else {
      return (try? await origin(context, heartbeat: false)).map { Decision(wire: $0, generation: nil) }
    }
    if heartbeat { reportActiveInstall(context) }
    var generation: Int?
    var privateManifest: PrivateTargetingManifest?
    var recoveryBudget: (() -> TimeInterval)?
    do {
      let response: VerifiedLane
      do {
        if let prefetched {
          response = try await prefetched.value
        } else {
          response = try await fetchVerifiedLane(context.request, runtime: context.runtime, config: delivery)
        }
      } catch let missing as MissingCurrentManifest {
        guard let budget = generationRefreshBudget, delivery.edgeAuthorizationVersion == 1 else {
          throw BundleDropOtaDeliveryError(code: "http_error", diagnostic: "manifest_http_error")
        }
        guard canContinue() else { throw BundleDropOtaError.staleScope }
        if let revoked = knownRevocationGeneration(context) {
          return Decision(wire: Self.rollback(channel, "CURRENT_REVOKED_ORIGIN_UNAVAILABLE"), generation: revoked)
        }
        guard let lease = missing.leaseExpiresAt else { return missingManifestResult(context, "unknown", diagnostic) }
        let cutoff = monotonicNow() + min(2, budget())
        func remaining() -> TimeInterval { min(cutoff - monotonicNow(), budget()) }
        recoveryBudget = remaining
        let state = await lookupMissingManifest(context, delivery, lease, remaining())
        guard canContinue() else { throw BundleDropOtaError.staleScope }
        guard state == "published" else { return missingManifestResult(context, state, diagnostic) }
        let timeout = remaining()
        guard timeout > 0, lease > now() else { return missingManifestResult(context, "unknown", diagnostic) }
        do {
          response = try await fetchVerifiedLane(context.request, runtime: context.runtime, config: delivery,
                                                timeout: timeout, verifiedLeaseExpiresAt: lease)
        } catch let reread as MissingCurrentManifest where reread.leaseExpiresAt.map({ $0 > now() }) == true {
          guard canContinue() else { throw BundleDropOtaError.staleScope }
          let recoveryTimeout = remaining()
          guard recoveryTimeout > 0 else { return missingManifestResult(context, "unknown", diagnostic) }
          diagnostic("origin_fallback", "published_manifest_missing", nil)
          let recovered = try await scopedOrigin(context, timeout: recoveryTimeout, canContinue: canContinue)
          guard remaining() > 0, let recovered else { return missingManifestResult(context, "unknown", diagnostic) }
          return recovered
        } catch {
          try Task.checkCancellation()
          guard canContinue() else { throw BundleDropOtaError.staleScope }
          return missingManifestResult(context, "unknown", diagnostic)
        }
      }
      guard canContinue() else { throw BundleDropOtaError.staleScope }
      let manifest = response.manifest
      if manifest["dynamicReason"] as? String == "private_targeting",
         let verifiedGeneration = BundleDropOtaJSON.integer(manifest["generation"]) {
        privateManifest = PrivateTargetingManifest(generation: verifiedGeneration, envelopeSha256: response.envelopeSha256,
                                                   leaseExpiresAt: response.leaseExpiresAt)
      }
      try recordLane(manifest, digest: response.digest, context: context, commitFence: commitFence)
      generation = BundleDropOtaJSON.integer(manifest["generation"])
      diagnostic("manifest_hit", nil, nil)
      if manifest["resolutionMode"] as? String == "local" {
        let selected = Self.resolveLane(manifest, context: context, now: now())
        guard let remaining = recoveryBudget, context.request.checkOnly != true,
              var signed = selected["runtimeDelivery"] as? Object else {
          return Decision(wire: selected, generation: generation, leaseExpiresAt: response.leaseExpiresAt)
        }
        let timeout = remaining()
        guard timeout > 0 else { return missingManifestResult(context, "unknown", diagnostic) }
        var authorized = try await authorizeExact(selected, signed: signed, context: context, timeout: timeout)
        guard canContinue(), let generation, generationIsCurrent(generation, lane: context.laneKey) else {
          throw BundleDropOtaError.staleScope
        }
        guard remaining() > 0 else { return missingManifestResult(context, "unknown", diagnostic) }
        if authorized["action"] as? String == "INSTALL" {
          signed["generationRefreshAuthorized"] = true
          authorized["runtimeDelivery"] = signed
        }
        return Decision(wire: authorized, generation: generation, leaseExpiresAt: response.leaseExpiresAt)
      }
      let reason = manifest["dynamicReason"] as? String ?? "unspecified"
      diagnostic("dynamic_manifest", reason, nil)
      if let binding = privateManifest, context.enrolledForGenerationRecovery {
        let generation = binding.generation
        do {
          let timeout = min(2, recoveryBudget?() ?? 2)
          guard timeout > 0 else { return missingManifestResult(context, "unknown", diagnostic) }
          let decision = try await resolvePrivateTargeting(context, manifest: manifest, binding: binding,
                                                           canContinue: canContinue, timeout: timeout)
          guard (recoveryBudget?() ?? 1) > 0 else { return missingManifestResult(context, "unknown", diagnostic) }
          diagnostic("private_targeting_edge_hit", decision["action"] as? String, nil)
          return Decision(wire: decision, generation: generation)
        } catch {
          try Task.checkCancellation()
          guard canContinue(), generationIsCurrent(generation, lane: context.laneKey) else {
            throw BundleDropOtaError.staleScope
          }
          if case BundleDropOtaError.authorizationGenerationChanged = error {
            if recoveryBudget != nil { return missingManifestResult(context, "unknown", diagnostic) }
            if let generationRefreshBudget, context.enrolledForGenerationRecovery {
              return try await refreshGeneration(context, staleGeneration: generation,
                                                 verifiedLeaseExpiresAt: response.leaseExpiresAt,
                                                 canContinue: canContinue, diagnostic: diagnostic,
                                                 commitFence: commitFence, budget: generationRefreshBudget)
            }
            return deferGeneration(context, diagnostic: diagnostic)
          } else if !Self.allowsOriginFallback(error) {
            if case BundleDropOtaError.http(let status) = error {
              diagnostic("private_targeting_edge_rejected", nil, status)
              if status == 403 { return privateTargetingDenied(context, generation: generation) }
            }
            return authorizationUnavailable(context)
          } else if case BundleDropOtaError.http(let status) = error {
            diagnostic("origin_fallback", "private_targeting_edge_http_\(status)", status)
          } else {
            diagnostic("origin_fallback", "private_targeting_edge_invalid_or_unavailable", nil)
          }
        }
      } else {
        diagnostic("origin_fallback", "dynamic:\(reason)", nil)
      }
    } catch BundleDropOtaError.staleScope {
      throw BundleDropOtaError.staleScope
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      guard canContinue() else { throw BundleDropOtaError.staleScope }
      let failure = error as? BundleDropOtaDeliveryError
      diagnostic(failure?.diagnostic ?? "manifest_invalid", nil, nil)
      if privateManifest != nil { return deferGeneration(context, diagnostic: diagnostic) }
      if recoveryBudget != nil { return missingManifestResult(context, "unknown", diagnostic) }
      diagnostic("origin_fallback", failure?.code ?? "manifest_error", nil)
    }
    guard canContinue() else { throw BundleDropOtaError.staleScope }
    do {
      if let remaining = recoveryBudget {
        let timeout = remaining()
        guard timeout > 0 else { return missingManifestResult(context, "unknown", diagnostic) }
        let decision = try await scopedOrigin(context, generation: generation, privateManifest: privateManifest,
                                              timeout: timeout, canContinue: canContinue)
        guard remaining() > 0, let decision else { return missingManifestResult(context, "unknown", diagnostic) }
        return decision
      }
      return try await scopedOrigin(context, generation: generation, privateManifest: privateManifest, canContinue: canContinue)
    } catch BundleDropOtaError.authorizationGenerationChanged {
      if let binding = privateManifest, recoveryBudget == nil, let budget = generationRefreshBudget,
         context.enrolledForGenerationRecovery {
        return try await refreshGeneration(context, staleGeneration: binding.generation,
                                           verifiedLeaseExpiresAt: binding.leaseExpiresAt,
                                           canContinue: canContinue, diagnostic: diagnostic,
                                           commitFence: commitFence, budget: budget)
      }
      return deferGeneration(context, diagnostic: diagnostic)
    }
  }

  private func resolvePrivateTargeting(_ context: Context, manifest: Object, binding: PrivateTargetingManifest,
                                       canContinue: () -> Bool, timeout: TimeInterval = 2) async throws -> Object {
    try Task.checkCancellation()
    let generation = binding.generation
    guard let trust = context.request.config.runtimeDelivery else { throw BundleDropOtaError.invalidResponse }
    guard canContinue(), generationIsCurrent(generation, lane: context.laneKey) else {
      throw BundleDropOtaError.staleScope
    }
    var payload = context.identity
    payload["edgeResolve"] = true
    payload["generation"] = generation
    payload["privateTargetingBindingVersion"] = Self.privateTargetingBindingVersion
    payload["privateTargetingEnvelopeVersion"] = Self.privateTargetingEnvelopeVersion
    payload["manifestEnvelopeSha256"] = binding.envelopeSha256
    payload["manifestAccessId"] = trust.manifestAccessId
    payload["currentUserProperties"] = context.properties
    let body = try await post("artifacts/authorize", context.request.config, payload, timeout)
    guard canContinue(), generationIsCurrent(generation, lane: context.laneKey) else {
      throw BundleDropOtaError.staleScope
    }
    let response = try BundleDropOtaJSON.object(body)
    guard BundleDropOtaJSON.integer(response["privateTargetingBindingVersion"]) == Self.privateTargetingBindingVersion,
          BundleDropOtaJSON.integer(response["privateTargetingEnvelopeVersion"]) == Self.privateTargetingEnvelopeVersion else {
      throw BundleDropOtaError.invalidResponse
    }
    var decision = try Self.mapDecision(response, context: context)
    if decision["action"] as? String == "INSTALL" {
      let revoked = Set(manifest["revokedHashes"] as? [String] ?? [])
      guard let hash = BundleDropOtaJSON.hash(decision["hash"]), !revoked.contains(hash),
            decision["runtimeVersion"] as? String == context.runtime else {
        throw BundleDropOtaError.invalidResponse
      }
      if decision["mode"] as? String == "patch" {
        guard let base = context.hash, !revoked.contains(base), !context.rejected.contains(base),
              decision["baseHash"] as? String == base,
              let algorithm = (decision["patchSet"] as? Object)?["algorithm"] as? String,
              context.algorithms.contains(algorithm) else { throw BundleDropOtaError.invalidResponse }
      }
    }
    decision["privateTargetingGeneration"] = generation
    return decision
  }

  func authorize(_ decision: Object, context: Context, canContinue: () -> Bool,
                 diagnostic: Diagnostic, commitFence: CommitFence = { try $0() },
                 generationRefreshBudget: (() -> TimeInterval)? = nil, verifiedLeaseExpiresAt: Date? = nil,
                 allowGenerationRefresh: Bool = true) async throws -> Object? {
    guard canContinue() else { throw BundleDropOtaError.staleScope }
    if let generation = BundleDropOtaJSON.integer(decision["privateTargetingGeneration"]) ??
         BundleDropOtaJSON.integer(decision["scopedOriginGeneration"]),
       !generationIsCurrent(generation, lane: context.laneKey) {
      throw BundleDropOtaError.staleScope
    }
    guard let signed = decision["runtimeDelivery"] as? Object else { return decision }
    do {
      return try await authorizeExact(decision, signed: signed, context: context, timeout: 15)
    } catch BundleDropOtaError.staleScope {
      throw BundleDropOtaError.staleScope
    } catch {
      try Task.checkCancellation()
      guard canContinue() else { throw BundleDropOtaError.staleScope }
      guard let generation = BundleDropOtaJSON.integer(signed["generation"]) else { throw BundleDropOtaError.invalidResponse }
      func refreshOrDefer() async throws -> Object {
        guard allowGenerationRefresh, let generationRefreshBudget, context.enrolledForGenerationRecovery else {
          return deferGeneration(context, diagnostic: diagnostic).wire
        }
        return try await refreshGeneration(context, staleGeneration: generation,
                                           verifiedLeaseExpiresAt: verifiedLeaseExpiresAt,
                                           canContinue: canContinue, diagnostic: diagnostic,
                                           commitFence: commitFence, budget: generationRefreshBudget).wire
      }
      if case BundleDropOtaError.authorizationGenerationChanged = error { return try await refreshOrDefer() }
      guard Self.allowsOriginFallback(error) else {
        diagnostic("edge_authorization_rejected", nil, nil)
        return authorizationUnavailable(context).wire
      }
      guard generationIsCurrent(generation, lane: context.laneKey) else { throw BundleDropOtaError.staleScope }
      diagnostic("origin_fallback", "artifact_authorization_failed", nil)
      let result: Object
      do {
        result = try await origin(context, heartbeat: true, selected: decision)
      } catch BundleDropOtaError.authorizationGenerationChanged {
        return try await refreshOrDefer()
      } catch {
        try Task.checkCancellation()
        guard canContinue() else { throw BundleDropOtaError.staleScope }
        return authorizationUnavailable(context).wire
      }
      guard canContinue(), generationIsCurrent(generation, lane: context.laneKey) else { throw BundleDropOtaError.staleScope }
      if result["action"] as? String == "ROLLBACK" {
        return result.merging(["privateTargetingGeneration": generation]) { _, current in current }
      }
      if result["action"] as? String == "NOOP", let revoked = localRollback(context) {
        return revoked.wire
      }
      return result
    }
  }

  private func authorizeExact(_ decision: Object, signed: Object, context: Context,
                              timeout: TimeInterval) async throws -> Object {
    guard let generation = BundleDropOtaJSON.integer(signed["generation"]),
          generationIsCurrent(generation, lane: context.laneKey),
          let hash = BundleDropOtaJSON.hash(decision["hash"]),
          let ref = BundleDropOtaJSON.nonEmpty(signed["targetReleaseRef"]),
          let mode = signed["selectedMode"] as? String, ["full", "patch"].contains(mode) else {
      throw BundleDropOtaError.staleScope
    }
    if signed["generationRefreshAuthorized"] as? Bool == true { return decision }
    var payload = context.identity
    payload["generation"] = generation
    payload["targetReleaseRef"] = ref
    payload["targetHash"] = hash
    payload["mode"] = mode
    payload["patchArtifactRef"] = signed["patchArtifactRef"] ?? NSNull()
    let body = try await post("artifacts/authorize", context.request.config, payload, timeout)
    let response = try Self.mapDecision(BundleDropOtaJSON.object(body), context: context)
    guard response["action"] as? String == "INSTALL" else { return response }
    guard response["hash"] as? String == hash, response["runtimeVersion"] as? String == context.runtime else {
      throw BundleDropOtaError.authorizationRejected
    }
    if response["mode"] as? String == "patch" {
      let set = response["patchSet"] as? Object
      let assets = set?["assets"] as? Object
      guard mode == "patch", response["baseHash"] as? String == signed["baseHash"] as? String,
            set?["algorithm"] as? String == signed["patchAlgorithm"] as? String,
            set?["patchSetHash"] as? String == signed["patchSetHash"] as? String,
            assets?["missingAssetsHash"] as? String == signed["missingAssetsHash"] as? String else {
        throw BundleDropOtaError.authorizationRejected
      }
    }
    return response.merging(["runtimeDelivery": signed]) { _, current in current }
  }

  private func refreshGeneration(_ context: Context, staleGeneration: Int, verifiedLeaseExpiresAt: Date?,
                                 canContinue: () -> Bool, diagnostic: Diagnostic, commitFence: CommitFence,
                                 budget: () -> TimeInterval) async throws -> Decision {
    let deadline = monotonicNow() + min(2, budget())
    func remaining() -> TimeInterval { min(deadline - monotonicNow(), budget()) }
    func deferred() -> Decision { deferGeneration(context, diagnostic: diagnostic) }
    guard canContinue() else { throw BundleDropOtaError.staleScope }
    let timeout = remaining()
    guard timeout > 0, let trust = context.request.config.runtimeDelivery else { return deferred() }
    diagnostic("edge_generation_refresh", nil, nil)
    do {
      let verified = try await fetchVerifiedLane(context.request, runtime: context.runtime, config: trust,
                                                 timeout: timeout, verifiedLeaseExpiresAt: verifiedLeaseExpiresAt)
      guard canContinue() else { throw BundleDropOtaError.staleScope }
      let manifest = verified.manifest
      try recordLane(manifest, digest: verified.digest, context: context, commitFence: commitFence)
      guard let generation = BundleDropOtaJSON.integer(manifest["generation"]), generation > staleGeneration,
            remaining() > 0 else { return deferred() }
      var decision: Object
      if manifest["resolutionMode"] as? String == "local" {
        let selected = Self.resolveLane(manifest, context: context, now: now())
        if context.request.checkOnly != true, var signed = selected["runtimeDelivery"] as? Object {
          let authorizationBudget = remaining()
          guard canContinue(), authorizationBudget > 0 else { return deferred() }
          decision = try await authorizeExact(selected, signed: signed, context: context, timeout: authorizationBudget)
          if decision["action"] as? String == "INSTALL" {
            signed["generationRefreshAuthorized"] = true
            decision["runtimeDelivery"] = signed
          }
        } else {
          decision = selected
        }
      } else if manifest["dynamicReason"] as? String == "private_targeting" {
        let authorizationBudget = remaining()
        guard authorizationBudget > 0 else { return deferred() }
        do {
          let binding = PrivateTargetingManifest(generation: generation, envelopeSha256: verified.envelopeSha256,
                                                 leaseExpiresAt: verified.leaseExpiresAt)
          decision = try await resolvePrivateTargeting(context, manifest: manifest, binding: binding,
                                                      canContinue: canContinue, timeout: authorizationBudget)
        } catch BundleDropOtaError.http(403) {
          try Task.checkCancellation()
          guard canContinue(), generationIsCurrent(generation, lane: context.laneKey) else {
            throw BundleDropOtaError.staleScope
          }
          diagnostic("private_targeting_edge_rejected", nil, 403)
          return privateTargetingDenied(context, generation: generation)
        }
      } else {
        return deferred()
      }
      guard canContinue(), generationIsCurrent(generation, lane: context.laneKey) else {
        throw BundleDropOtaError.staleScope
      }
      guard remaining() > 0 else { return deferred() }
      if decision["action"] as? String == "ROLLBACK" { decision["privateTargetingGeneration"] = generation }
      diagnostic("edge_generation_recovered", decision["action"] as? String, nil)
      return Decision(wire: decision, generation: generation)
    } catch BundleDropOtaError.staleScope {
      throw BundleDropOtaError.staleScope
    } catch {
      try Task.checkCancellation()
      guard canContinue() else { throw BundleDropOtaError.staleScope }
      return deferred()
    }
  }

  private func deferGeneration(_ context: Context, diagnostic: Diagnostic) -> Decision {
    diagnostic("edge_generation_deferred", nil, nil)
    let channel = context.request.channelName
    if let generation = knownRevocationGeneration(context) {
      var rollback = Self.rollback(channel, "CURRENT_REVOKED_ORIGIN_UNAVAILABLE")
      rollback["privateTargetingGeneration"] = generation
      return Decision(wire: rollback, generation: generation)
    }
    return Decision(wire: Self.noop(channel, "EDGE_GENERATION_UNAVAILABLE"), generation: nil)
  }

  private func lookupMissingManifest(_ context: Context, _ trust: BundleDropOtaConfiguration.Delivery,
                                     _ lease: Date, _ timeout: TimeInterval) async -> String {
    let scope: Object = ["lookupVersion": 1, "manifestAccessId": trust.manifestAccessId,
                         "channelName": context.request.channelName, "platform": "ios", "runtimeVersion": context.runtime]
    guard URLComponents(string: context.request.config.serverUrl)?.scheme?.lowercased() == "https",
          timeout > 0, lease > now(),
          let data = try? await post("artifacts/authorize", context.request.config, scope, timeout), lease > now(),
          let result = try? BundleDropOtaJSON.object(data), BundleDropOtaJSON.integer(result["lookupVersion"]) == 1,
          ["channelName", "platform", "runtimeVersion"].allSatisfy({
            result[$0] as? String == scope[$0] as? String
          }) else { return "unknown" }
    return result["state"] as? String ?? "unknown"
  }

  private func missingManifestResult(_ context: Context, _ state: String, _ diagnostic: Diagnostic) -> Decision {
    let channel = context.request.channelName
    if let generation = knownRevocationGeneration(context) {
      return Decision(wire: Self.rollback(channel, "CURRENT_REVOKED_ORIGIN_UNAVAILABLE"), generation: generation)
    }
    diagnostic("edge_manifest_missing", ["unpublished", "invalid_channel", "publishing"].contains(state) ? state : "unknown", nil)
    if state == "invalid_channel" { diagnostic("edge_invalid_channel", nil, nil) }
    let reason = state == "unpublished" ? "NO_PUBLISHED_BUNDLE" :
      state == "invalid_channel" ? "INVALID_CHANNEL" : "EDGE_MANIFEST_UNAVAILABLE"
    return Decision(wire: Self.noop(channel, reason), generation: nil)
  }

  func generationIsCurrent(_ generation: Int, lane: String) -> Bool {
    (try? originGeneration(lane)) == generation
  }

  func withGeneration<T>(_ generation: Int?, lane: String?, commit: () throws -> T) throws -> T {
    guard let generation, let lane else {
      guard generation == nil && lane == nil else { throw BundleDropOtaError.staleScope }
      return try commit()
    }
    return try locked {
      guard try (readState().lanes[lane]?.highestGeneration ?? 0) == generation else { throw BundleDropOtaError.staleScope }
      return try commit()
    }
  }

  func reportPatchFailure(_ decision: Object, context: Context) {
    guard let patch = decision["patchSet"] as? Object,
          let algorithm = patch["algorithm"] as? String,
          let target = BundleDropOtaJSON.hash(decision["hash"]) else { return }
    var payload: Object = [
      "platform": "ios", "runtimeVersion": context.runtime, "installId": context.installId,
      "targetHash": target, "algorithm": algorithm, "reason": "patch_install_failed",
    ]
    payload["baseHash"] = decision["baseHash"]
    let config = context.request.config
    Task { [post, payload] in
      _ = try? await post("patch/apply-failure", config, payload, 1.5)
    }
  }

  func reportActiveInstall(_ context: Context) {
    let key = context.laneKey + "/" + BundleDropOtaJSON.segment(context.installId)
    guard locked({ activeHeartbeats.insert(key).inserted }) else { return }
    Task {
      defer { _ = locked { activeHeartbeats.remove(key) } }
      let currentHash: Any = context.hash.map { $0 as Any } ?? NSNull()
      let environment: Any = context.request.environment.map { $0 as Any } ?? NSNull()
      let properties: Any = context.properties.isEmpty ? NSNull() : context.properties
      guard let hashJson = try? Self.jsonValue(currentHash), let environmentJson = try? Self.jsonValue(environment),
            let propertiesJson = try? Self.jsonValue(properties) else { return }
      let fingerprint = BundleDropRuntimeCrypto.sha256String(
        "{\"currentHash\":\(hashJson),\"environment\":\(environmentJson),\"userProperties\":\(propertiesJson)}"
      )
      let url = root.appendingPathComponent("runtime-delivery-heartbeats.json")
      let now = Int64(self.now().timeIntervalSince1970 * 1000)
      let state = locked { readHeartbeatState(url) }
      if let reported = state.reportedAt[key], reported >= 0, reported <= now,
         state.fingerprints[key] == fingerprint, now - reported < 7 * 86_400_000 { return }
      var payload: Object = [
        "channelName": context.request.channelName, "platform": "ios", "runtimeVersion": context.runtime,
        "installId": context.installId, "currentHash": currentHash,
      ]
      payload["environment"] = context.request.environment
      if !context.properties.isEmpty { payload["userProperties"] = context.properties }
      do {
        _ = try await post("active-install", context.request.config, payload, 3)
        try locked {
          var updated = readHeartbeatState(url)
          updated.reportedAt[key] = now
          updated.fingerprints[key] = fingerprint
          try JSONEncoder().encode(updated).write(to: url, options: .atomic)
        }
      } catch {
        // Heartbeats never block the launch or install path.
      }
    }
  }

  private static func jsonValue(_ value: Any) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys, .withoutEscapingSlashes]),
           as: UTF8.self)
  }

  private static func allowsOriginFallback(_ error: Error) -> Bool {
    switch error {
    case BundleDropOtaError.authorizationRejected: return false
    case BundleDropOtaError.http(let status): return status == 404 || status == 408 || (500...599).contains(status)
    default: return true
    }
  }

  private func localRollback(_ context: Context) -> Decision? {
    guard let generation = knownRevocationGeneration(context) else { return nil }
    var rollback = Self.rollback(context.request.channelName, "CURRENT_REVOKED_ORIGIN_UNAVAILABLE")
    rollback["privateTargetingGeneration"] = generation
    return Decision(wire: rollback, generation: generation)
  }

  private func authorizationUnavailable(_ context: Context) -> Decision {
    localRollback(context) ?? Decision(wire: Self.noop(context.request.channelName, "EDGE_MANIFEST_UNAVAILABLE"), generation: nil)
  }

  private func privateTargetingDenied(_ context: Context, generation: Int) -> Decision {
    if let rollback = localRollback(context) { return rollback }
    var wire = Self.noop(context.request.channelName, Self.privateTargetingScopeDenied)
    wire["privateTargetingGeneration"] = generation
    return Decision(wire: wire, generation: generation)
  }

  private func originGeneration(_ lane: String) throws -> Int {
    // Zero records that the origin decided before the first verified signed generation.
    try locked { try readState().lanes[lane]?.highestGeneration ?? 0 }
  }

  private func scopedOrigin(_ context: Context, generation: Int? = nil, privateManifest: PrivateTargetingManifest? = nil,
                            timeout: TimeInterval = 15,
                            canContinue: () -> Bool) async throws -> Decision? {
    let expected = try generation ?? originGeneration(context.laneKey)
    guard canContinue(), generationIsCurrent(expected, lane: context.laneKey) else { throw BundleDropOtaError.staleScope }
    var decision: Object?
    do {
      decision = try await origin(context, heartbeat: true, timeout: timeout, privateManifest: privateManifest)
    } catch BundleDropOtaError.authorizationGenerationChanged where privateManifest != nil {
      try Task.checkCancellation()
      guard canContinue(), generationIsCurrent(expected, lane: context.laneKey) else { throw BundleDropOtaError.staleScope }
      throw BundleDropOtaError.authorizationGenerationChanged
    } catch BundleDropOtaError.http(403) where privateManifest != nil {
      try Task.checkCancellation()
      guard canContinue(), generationIsCurrent(expected, lane: context.laneKey) else { throw BundleDropOtaError.staleScope }
      return privateTargetingDenied(context, generation: expected)
    } catch {
      decision = nil
    }
    try Task.checkCancellation()
    guard canContinue(), generationIsCurrent(expected, lane: context.laneKey) else { throw BundleDropOtaError.staleScope }
    let action = decision?["action"] as? String
    if let rollback = localRollback(context), action != "INSTALL" { return rollback }
    if privateManifest != nil || action == "INSTALL" || action == "ROLLBACK" { decision?["scopedOriginGeneration"] = expected }
    return decision.map { Decision(wire: $0, generation: expected) }
  }

  private func origin(_ context: Context, heartbeat: Bool, timeout: TimeInterval = 15,
                      selected: Object? = nil, privateManifest: PrivateTargetingManifest? = nil) async throws -> Object {
    var request = context.identity
    request["environment"] = context.request.environment.map { $0 as Any } ?? NSNull()
    request["currentUserProperties"] = context.properties
    if heartbeat {
      request["transport"] = context.transport.merging(["activeInstallHeartbeatVersion": 1]) { _, current in current }
    }
    let signed = selected?["runtimeDelivery"] as? Object
    if let delivery = context.request.config.runtimeDelivery {
      var scope: Object = ["version": 1, "manifestAccessId": delivery.manifestAccessId]
      request["rejectedHashes"] = Array(context.rejected.prefix(20))
      if let selected, let signed {
        guard let generation = BundleDropOtaJSON.integer(signed["generation"]),
              let release = signed["targetReleaseRef"] as? String, let hash = BundleDropOtaJSON.hash(selected["hash"]) else {
          throw BundleDropOtaError.invalidResponse
        }
        scope["exact"] = ["generation": generation, "targetReleaseRef": release, "targetHash": hash]
      }
      if let privateManifest {
        scope["privateTargeting"] = ["version": Self.privateTargetingEnvelopeVersion, "generation": privateManifest.generation,
                                     "manifestEnvelopeSha256": privateManifest.envelopeSha256]
      } else if signed == nil {
        scope["requirePrivateEnvelopeVersion"] = Self.privateTargetingEnvelopeVersion
      }
      request["scopedFallback"] = scope
    }
    let body = try await post("resolve", context.request.config, request, timeout)
    let response = try BundleDropOtaJSON.object(body)
    if context.request.config.runtimeDelivery != nil,
       BundleDropOtaJSON.integer(response["scopedFallbackVersion"]) != 1 { throw BundleDropOtaError.invalidResponse }
    if context.request.config.runtimeDelivery != nil, signed == nil,
       BundleDropOtaJSON.integer(response["privateTargetingEnvelopeVersion"]) != Self.privateTargetingEnvelopeVersion {
      throw BundleDropOtaError.invalidResponse
    }
    if context.request.config.runtimeDelivery != nil, response["action"] as? String == "INSTALL" {
      guard let target = response["target"] as? Object, target["runtimeVersion"] as? String == context.runtime,
            let hash = BundleDropOtaJSON.hash(target["bundleHash"]), knownRevocationGeneration(context, hash: hash) == nil else {
        throw BundleDropOtaError.invalidResponse
      }
      if let selected, response["mode"] as? String != "full" || hash != selected["hash"] as? String {
        throw BundleDropOtaError.invalidResponse
      }
    }
    var decision = try Self.mapDecision(response, context: context)
    if let signed, decision["action"] as? String == "INSTALL" {
      decision["runtimeDelivery"] = signed
    }
    return decision
  }

  func fetchVerifiedLane(
    _ request: BundleDropOtaRequest, runtime: String, config: BundleDropOtaConfiguration.Delivery,
    timeout: TimeInterval = 5, verifiedLeaseExpiresAt: Date? = nil
  ) async throws -> VerifiedLane {
    let base = config.manifestBaseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let manifestURL = base + "/v2/" + BundleDropOtaJSON.segment(config.manifestAccessId) +
      "/lanes/" + Self.base64Url(request.channelName) + "/ios/" + Self.base64Url(runtime) + "/current.json"
    let directoryEnabled = config.edgeAuthorizationVersion == 1
    let reuse = verifiedLeaseExpiresAt.map { $0.timeIntervalSince(now()) > timeout } ?? false
    async let leaseResponse = reuse ? nil : fetchSigned(base + "/v2/_authority/publisher-lease.json", authority: true, timeout: timeout)
    async let manifestResponse = fetchSigned(manifestURL, authority: false, timeout: timeout, retainNotFound: directoryEnabled)
    func validatedLease(_ lease: Data?) throws -> Date {
      if reuse, let expiresAt = verifiedLeaseExpiresAt, expiresAt > now() { return expiresAt }
      guard let lease else { throw BundleDropOtaManifest.error("authority_expired") }
      do {
        return try BundleDropOtaManifest.verifyLease(lease, config: config, now: now())
      } catch let failure as BundleDropOtaDeliveryError {
        throw failure
      } catch {
        throw BundleDropOtaManifest.error("authority_invalid")
      }
    }
    let manifest: Data
    let expiresAt: Date
    if directoryEnabled {
      do {
        manifest = try await manifestResponse
      } catch BundleDropOtaError.http(404) {
        throw MissingCurrentManifest(leaseExpiresAt: try? validatedLease(await leaseResponse))
      }
      expiresAt = try validatedLease(await leaseResponse)
    } else {
      let lease = try await leaseResponse
      manifest = try await manifestResponse
      expiresAt = try validatedLease(lease)
    }
    let (lane, digest) = try BundleDropOtaManifest.verifyLane(
      manifest, config: config, project: request.config.project.slug,
      channel: request.channelName, runtime: runtime
    )
    let envelopeSha256 = SHA256.hash(data: manifest).map { String(format: "%02x", $0) }.joined()
    return (lane, digest, expiresAt, envelopeSha256)
  }

  private func fetchSigned(_ url: String, authority: Bool, timeout: TimeInterval,
                           retainNotFound: Bool = false) async throws -> Data {
    let prefix = authority ? "authority_lease_" : "manifest_"
    let reasonPrefix = authority ? "authority_" : ""
    do {
      return try await fetch(url, timeout, !retainNotFound)
    } catch BundleDropOtaError.http(404) where retainNotFound {
      throw BundleDropOtaError.http(404)
    } catch {
      let kind: String
      switch error {
      case BundleDropOtaError.http: kind = "http_error"
      case let urlError as URLError where urlError.code == .timedOut: kind = "timeout"
      case let error as NSError where error.localizedDescription.hasPrefix("Download exceeds "): kind = "body_too_large"
      default: kind = "network_error"
      }
      throw BundleDropOtaDeliveryError(code: reasonPrefix + kind,
                                      diagnostic: prefix + (kind == "body_too_large" ? "too_large" : kind))
    }
  }

  static func resolveLane(_ lane: Object, context: Context, now: Date) -> Object {
    let releases = lane["releases"] as? [Object] ?? []
    let revoked = Set(lane["revokedHashes"] as? [String] ?? [])
    let rejected = Set(context.rejected)
    let currentRevoked = context.hash.map(revoked.contains) ?? false
    let safe = releases.filter { release in
      guard let hash = release["bundleHash"] as? String else { return false }
      return !rejected.contains(hash) && !revoked.contains(hash) &&
        (BundleDropOtaManifest.date(release["expiresAt"]).map { $0 > now } ?? true)
    }
    let channel = context.request.channelName
    var selected: Object?
    var reason = "NO_COMPATIBLE_BUNDLE"
    let managed = lane["publishingMode"] as? String == "managed"
    if managed {
      reason = "NO_PUBLISHED_BUNDLE"
      let index = Dictionary(uniqueKeysWithValues: safe.compactMap { release in
        (release["releaseRef"] as? String).map { ($0, release) }
      })
      let digest = BundleDropRuntimeCrypto.sha256String(context.installId)
      let bucket = Double((UInt32(digest.prefix(8), radix: 16) ?? 0) % 100)
      for rollout in lane["publishedRollouts"] as? [Object] ?? [] {
        guard let ref = rollout["releaseRef"] as? String, let release = index[ref],
              let percentage = rollout["rolloutPercentage"] as? Double else { continue }
        if bucket < percentage {
          selected = release
          break
        }
        reason = "ROLLOUT_NOT_ELIGIBLE"
      }
    } else {
      selected = safe.first
    }
    guard let release = selected, let hash = release["bundleHash"] as? String else {
      return currentRevoked ? rollback(channel, "CURRENT_REVOKED_NO_COMPATIBLE_TARGET")
        : noop(channel, reason, localRuntime: context.runtime)
    }
    if hash == context.hash { return noop(channel, "UP_TO_DATE", localRuntime: context.runtime) }
    if managed, let current = context.hash, !currentRevoked, !rejected.contains(current),
       context.currentChannel == channel, let version = context.currentVersion,
       let offeredVersion = BundleDropOtaJSON.integer(release["bundleVersion"]), version > offeredVersion {
      return noop(channel, "CURRENT_BUNDLE_NEWER", localRuntime: context.runtime)
    }
    var patch: Object?
    let policy = lane["patchPolicy"] as? Object
    if let current = context.hash, !currentRevoked, !rejected.contains(current),
       BundleDropOtaManifest.bool(policy?["enabled"]) == true,
       let ratio = policy?["maxPatchToFullRatio"] as? Double {
      patch = (lane["patchEdges"] as? [Object])?.first { edge in
        guard let algorithm = edge["algorithm"] as? String, context.algorithms.contains(algorithm),
              let patchBytes = edge["patchSizeBytes"] as? Double, let fullBytes = edge["fullBundleSizeBytes"] as? Double else { return false }
        return edge["baseHash"] as? String == current && edge["targetHash"] as? String == hash &&
          patchBytes <= fullBytes * ratio && (BundleDropOtaManifest.date(edge["expiresAt"]).map { $0 > now } ?? true)
      }
    }
    let mode = patch == nil ? "full" : "patch"
    var signed: Object = ["selectedMode": mode]
    signed["generation"] = lane["generation"]
    signed["targetReleaseRef"] = release["releaseRef"]
    for key in ["manifestHash", "jsBundleHash", "fullBundleHash"] { signed[key] = release[key] }
    signed["targetExpiresAt"] = release["expiresAt"] as? String
    for key in ["baseHash", "patchSetHash", "patchArtifactRef", "missingAssetsHash"] { signed[key] = patch?[key] }
    signed["patchAlgorithm"] = patch?["algorithm"]
    var result: Object = [
      "action": "INSTALL", "upToDate": false, "channelName": channel, "hash": hash,
      "bundleHash": hash, "runtimeVersion": context.runtime, "mode": mode, "runtimeDelivery": signed,
    ]
    for key in ["bundleVersion", "version"] { result[key] = release[key] }
    result["baseHash"] = patch?["baseHash"]
    return result
  }

  private static func mapDecision(_ response: Object, context: Context) throws -> Object {
    let channel = context.request.channelName
    switch response["action"] as? String {
    case "NOOP":
      var result = noop(channel, response["reason"] as? String)
      for key in ["requestedRuntimeVersion", "latestRuntimeVersionOnChannel"] { result[key] = response[key] as? String }
      return result
    case "ROLLBACK":
      return rollback(channel, response["reason"] as? String)
    case "INSTALL":
      guard let target = response["target"] as? Object, let hash = BundleDropOtaJSON.hash(target["bundleHash"]),
            let mode = response["mode"] as? String, ["full", "patch"].contains(mode),
            let manifestURL = BundleDropOtaJSON.nonEmpty(target["manifestUrl"]),
            let runtime = BundleDropOtaJSON.nonEmpty(target["runtimeVersion"]) else { throw BundleDropOtaError.invalidResponse }
      if context.rejected.contains(hash) {
        return ["action": "NOOP", "upToDate": false, "channelName": channel, "reason": "BUNDLE_PREVIOUSLY_FAILED",
                "skippedFailedBundle": true, "skippedHash": hash]
      }
      var result: Object = [
        "action": "INSTALL", "upToDate": false, "mode": mode, "channelName": channel,
        "hash": hash, "bundleHash": hash, "manifestUrl": manifestURL, "runtimeVersion": runtime,
      ]
      result["bundleVersion"] = BundleDropOtaJSON.integer(target["bundleVersion"])
      result["version"] = target["version"] as? String
      result["downloadUrl"] = BundleDropOtaJSON.nonEmpty(target["downloadUrl"])
      if mode == "patch" {
        guard let base = BundleDropOtaJSON.hash(response["baseHash"]), let patch = response["patchSet"] as? Object,
              BundleDropOtaJSON.hash(patch["patchSetHash"]) != nil, BundleDropOtaJSON.nonEmpty(patch["algorithm"]) != nil,
              BundleDropOtaJSON.nonEmpty(patch["patchesUrl"]) != nil,
              let fallback = response["fallback"] as? Object, fallback["mode"] as? String == "full",
              BundleDropOtaJSON.nonEmpty(fallback["downloadUrl"]) != nil else { throw BundleDropOtaError.invalidResponse }
        result["baseHash"] = base
        result["patchSet"] = patch
        result["fallback"] = fallback
      } else if result["downloadUrl"] == nil {
        throw BundleDropOtaError.invalidResponse
      }
      return result
    default:
      throw BundleDropOtaError.invalidResponse
    }
  }

  private static func noop(_ channel: String, _ reason: String?, localRuntime: String? = nil) -> Object {
    let incompatible = reason == "NO_COMPATIBLE_BUNDLE"
    var decision: Object = ["action": "NOOP", "channelName": channel,
                            "upToDate": localRuntime == nil ? !incompatible : ["UP_TO_DATE", "CURRENT_BUNDLE_NEWER"].contains(reason ?? "")]
    decision["reason"] = reason
    decision["runtimeVersion"] = localRuntime
    if incompatible {
      decision["incompatible"] = true
      decision["requestedRuntimeVersion"] = localRuntime
    }
    return decision
  }

  private static func rollback(_ channel: String, _ reason: String?) -> Object {
    var decision: Object = ["action": "ROLLBACK", "channelName": channel]
    decision["reason"] = reason
    return decision
  }

  private func recordLane(_ lane: Object, digest: String, context: Context, commitFence: CommitFence) throws {
    try locked {
      guard let generation = BundleDropOtaJSON.integer(lane["generation"]),
            let revoked = lane["revokedHashes"] as? [String] else { throw BundleDropOtaError.invalidResponse }
      var state = try readState()
      if let prior = state.lanes[context.laneKey] {
        guard prior.highestGeneration <= generation else { throw BundleDropOtaManifest.error("generation_regression") }
        guard prior.highestGeneration != generation || prior.payloadSha256 == digest else {
          throw BundleDropOtaManifest.error("generation_equivocation")
        }
      }
      state.lanes[context.laneKey] = LaneState(highestGeneration: generation, payloadSha256: digest,
                                             revokedHashes: revoked, verifiedAt: ISO8601DateFormatter().string(from: now()))
      let identity = context.laneKey.split(separator: "/")
      let runtimeRevoked = state.lanes.filter { key, _ in
        let lane = key.split(separator: "/")
        return lane.count == 4 && lane[0] == identity[0] && lane[2] == identity[2] && lane[3] == identity[3]
      }.values.flatMap(\.revokedHashes)
      try commitFence {
        try persistRevocations(Array(Set(runtimeRevoked)).sorted())
        try JSONEncoder().encode(state).write(to: root.appendingPathComponent("runtime-delivery-state.json"), options: .atomic)
      }
    }
  }

  private func readState() throws -> DeliveryState {
    let url = root.appendingPathComponent("runtime-delivery-state.json")
    let state: DeliveryState
    do {
      state = try JSONDecoder().decode(DeliveryState.self, from: BundleDropOtaJSON.read(url))
    } catch where BundleDropOtaJSON.isMissingFile(error) {
      return DeliveryState()
    }
    guard state.schemaVersion == 1, state.lanes.allSatisfy({ key, value in
      !key.isEmpty && value.highestGeneration > 0 && BundleDropOtaJSON.hash(value.payloadSha256) != nil &&
        BundleDropOtaJSON.date(value.verifiedAt) != nil &&
        Set(value.revokedHashes).count == value.revokedHashes.count &&
        value.revokedHashes.allSatisfy { BundleDropOtaJSON.hash($0) != nil }
    }) else { throw BundleDropOtaError.invalidResponse }
    return state
  }

  private func knownRevocationGeneration(_ context: Context, hash targetHash: String? = nil) -> Int? {
    guard let hash = targetHash ?? context.hash else { return nil }
    return locked {
      guard let lane = try? readState().lanes[context.laneKey], lane.revokedHashes.contains(hash) else { return nil }
      return lane.highestGeneration
    }
  }

  private func readHeartbeatState(_ url: URL) -> HeartbeatState {
    guard let data = try? BundleDropOtaJSON.read(url),
          let state = try? JSONDecoder().decode(HeartbeatState.self, from: data),
          state.schemaVersion == 1 else { return HeartbeatState() }
    return state
  }

  func installId() throws -> String {
    try locked { try readOrCreateInstallId() }
  }

  private func readOrCreateInstallId() throws -> String {
    let url = root.appendingPathComponent("install-id.txt")
    do {
      let data = try BundleDropOtaJSON.read(url, limit: 4096)
      if let id = BundleDropOtaJSON.nonEmpty(String(data: data, encoding: .utf8)) { return id }
    } catch where BundleDropOtaJSON.isMissingFile(error) {}
    let id = UUID().uuidString.lowercased()
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try Data(id.utf8).write(to: url, options: .atomic)
    return id
  }

  private static func base64Url(_ value: String) -> String {
    Data(value.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
  }

  private func locked<T>(_ operation: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try operation()
  }

  private static func readObject(_ url: URL) throws -> Object {
    try BundleDropOtaJSON.object(BundleDropOtaJSON.read(url))
  }
}
