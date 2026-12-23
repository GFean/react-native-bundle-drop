import Foundation

struct BundleDropOtaScopeToken: Codable, Equatable {
  let binaryIdentity: String
  let runtimeIdentity: String
  let channel: String
  let revision: Int
}

struct BundleDropOtaPending: Codable, Equatable {
  let scope: BundleDropOtaScopeToken
  let hash: String
  let generation: Int?
  let laneKey: String?
  let targetExpiresAt: String?
  let bundleVersion: Int?
  let version: String?
  let installedAt: String
  let policy: BundleDropOtaPolicy
  let allowColdLaunch: Bool
  let rollback: BundleDropStartupRecoveryPolicy

  func isApproved(by decision: [String: Any], lane: String) -> Bool {
    guard decision["action"] as? String == "INSTALL", decision["hash"] as? String == hash,
          decision["runtimeVersion"] as? String == scope.runtimeIdentity else { return false }
    guard let expectedGeneration = BundleDropOtaJSON.decisionGeneration(decision) else {
      return generation == nil && laneKey == nil
    }
    return laneKey == lane && generation == expectedGeneration
  }

  var info: [String: Any] {
    var info: [String: Any] = [
      "hash": hash, "installedAt": installedAt, "channelName": scope.channel,
      "platform": "ios", "pendingApply": true, "runtimeVersion": scope.runtimeIdentity,
    ]
    if let bundleVersion { info["bundleVersion"] = bundleVersion }
    if let version { info["version"] = version }
    return info
  }
}

struct BundleDropOtaPendingRollback: Codable, Equatable {
  let scope: BundleDropOtaScopeToken
  let currentHash: String
  let generation: Int?
  let laneKey: String?
  let forceEmbedded: Bool
}

final class BundleDropOtaScope {
  private enum Confirmation: String, Codable {
    case baked, override, suspended
  }

  private struct State: Codable {
    let schemaVersion: Int
    var revision: Int
    var confirmation: Confirmation
    var channel: String?
    var pending: BundleDropOtaPending?
    var rollback: BundleDropOtaPendingRollback?
    var activating: Bool?
  }

  private let lock = NSLock()
  private let url: URL
  private let bakedChannel: String?
  private let binaryIdentity: String
  private let runtimeIdentity: String
  private var sessionChannel: String?
  private var sessionEnabled = true
  private var state: State

  init(root: URL, bakedChannel: String?, binaryIdentity: String, runtimeIdentity: String) throws {
    url = root.appendingPathComponent("native-ota-scope.json")
    self.bakedChannel = bakedChannel
    self.binaryIdentity = binaryIdentity
    self.runtimeIdentity = runtimeIdentity
    do {
      state = try JSONDecoder().decode(State.self, from: BundleDropOtaJSON.read(url))
      guard state.schemaVersion == 1, state.revision >= 0, state.revision < Int.max,
            (state.confirmation == .override) == (state.channel != nil),
            state.channel == nil || BundleDropOtaJSON.nonEmpty(state.channel) == state.channel else {
        throw BundleDropOtaError.invalidConfiguration
      }
    } catch where BundleDropOtaJSON.isMissingFile(error) {
      state = State(schemaVersion: 1, revision: 0, confirmation: .baked)
    }
  }

  func startupToken() -> BundleDropOtaScopeToken? {
    synchronized { startupChannel.map(makeToken) }
  }

  func configureSession(channel: String, explicit: Bool, enabled: Bool) throws -> String? {
    try synchronized {
      let launchChannel = startupChannel
      var next = state
      let effective = !explicit && state.confirmation == .override ? launchChannel ?? channel : channel
      if let launchChannel, effective != launchChannel {
        next.confirmation = .suspended
        next.channel = nil
      }
      let changesScope = next.confirmation != state.confirmation ||
        (sessionChannel != nil && sessionChannel != effective)
      if changesScope || (!enabled && (sessionEnabled || state.pending != nil || state.rollback != nil)) {
        try invalidate(&next)
      }
      sessionChannel = effective
      sessionEnabled = enabled
      return next.confirmation == .override ? launchChannel : nil
    }
  }

  func setSessionChannel(_ channel: String) throws {
    try synchronized {
      guard channel != (sessionChannel ?? startupChannel) else { return }
      var next = state
      try invalidate(&next)
      sessionChannel = channel
    }
  }

  func setEnabled(_ enabled: Bool) throws {
    try synchronized {
      if !enabled && sessionEnabled {
        var next = state
        sessionEnabled = false
        try invalidate(&next)
      } else {
        sessionEnabled = enabled
      }
    }
  }

  @discardableResult
  func setOverride(_ channel: String?) throws -> Bool {
    try synchronized {
      guard state.channel != channel else { return false }
      var next = state
      next.confirmation = channel == nil ? .baked : .override
      next.channel = channel
      try invalidate(&next)
      return true
    }
  }

  func sessionToken(channel: String) throws -> BundleDropOtaScopeToken {
    try synchronized {
      guard sessionEnabled, sessionChannel == channel else { throw BundleDropOtaError.staleScope }
      return makeToken(channel)
    }
  }

  func pending(for token: BundleDropOtaScopeToken?) -> BundleDropOtaPending? {
    synchronized {
      guard let pending = state.pending, let token,
            pending.scope == token, isCurrent(token) else { return nil }
      return pending
    }
  }

  func pendingForColdLaunch() -> BundleDropOtaPending? {
    synchronized {
      guard let pending = state.pending, (pending.allowColdLaunch || state.activating == true), isCurrent(pending.scope),
            state.confirmation != .suspended,
            startupChannel == nil || startupChannel == pending.scope.channel else { return nil }
      return pending
    }
  }

  func rollbackForColdLaunch() -> BundleDropOtaPendingRollback? {
    synchronized {
      guard let rollback = state.rollback, isCurrent(rollback.scope), startupChannel == rollback.scope.channel else { return nil }
      return rollback
    }
  }

  func pendingForSession() -> BundleDropOtaPending? {
    synchronized {
      guard let pending = state.pending, isCurrent(pending.scope),
            sessionChannel == pending.scope.channel else { return nil }
      return pending
    }
  }

  func accepts(_ token: BundleDropOtaScopeToken) -> Bool {
    synchronized { isCurrent(token) }
  }

  func withCurrentScope(_ token: BundleDropOtaScopeToken, commit: () throws -> Void) throws {
    try synchronized {
      guard isCurrent(token) else { throw BundleDropOtaError.staleScope }
      try commit()
    }
  }

  func retireSuperseded(_ pending: BundleDropOtaPending?, decision: [String: Any], lane: String) throws {
    guard let pending, pending.allowColdLaunch, let action = decision["action"] as? String,
          ["INSTALL", "NOOP", "ROLLBACK"].contains(action), !pending.isApproved(by: decision, lane: lane) else { return }
    let reason = decision["reason"] as? String
    guard reason != "EDGE_GENERATION_UNAVAILABLE", reason != "EDGE_MANIFEST_UNAVAILABLE" else { return }
    try synchronized {
      guard state.pending == pending, isCurrent(pending.scope), state.activating != true else { return }
      var next = state
      next.pending = nil
      try save(next)
    }
  }

  func stage(_ pending: BundleDropOtaPending, commit: () throws -> Void) throws {
    try synchronized {
      guard isCurrent(pending.scope) else { throw BundleDropOtaError.staleScope }
      try commit()
      var next = state
      next.pending = pending
      next.rollback = nil
      next.activating = nil
      try save(next)
    }
  }

  func stageRollback(_ rollback: BundleDropOtaPendingRollback) throws {
    try synchronized {
      guard isCurrent(rollback.scope) else { throw BundleDropOtaError.staleScope }
      var next = state
      next.rollback = rollback
      next.pending = nil
      next.activating = nil
      try save(next)
    }
  }

  func applyRollback(_ rollback: BundleDropOtaPendingRollback, commit: () throws -> Void) throws {
    try synchronized {
      guard isCurrent(rollback.scope), state.rollback == rollback else { throw BundleDropOtaError.staleScope }
      try commit()
      var next = state
      next.rollback = nil
      try save(next)
    }
  }

  func activate(_ pending: BundleDropOtaPending, commit: () throws -> Void) throws {
    try synchronized {
      guard isCurrent(pending.scope), state.pending == pending else { throw BundleDropOtaError.staleScope }
      var begun = state
      begun.activating = true
      if state.activating != true { try save(begun) }
      do {
        try commit()
      } catch {
        var rejected = state
        rejected.activating = nil
        try? save(rejected)
        throw error
      }
      var next = state
      next.pending = nil
      next.activating = nil
      do {
        try save(next)
      } catch {
        // The activation is already committed. Replay its journal on the next
        // launch if the final clear could not be persisted.
        state = next
      }
    }
  }

  private var startupChannel: String? {
    switch state.confirmation {
    case .baked: return bakedChannel
    case .override: return state.channel
    case .suspended: return nil
    }
  }

  private func makeToken(_ channel: String) -> BundleDropOtaScopeToken {
    BundleDropOtaScopeToken(binaryIdentity: binaryIdentity, runtimeIdentity: runtimeIdentity,
                           channel: channel, revision: state.revision)
  }

  private func isCurrent(_ token: BundleDropOtaScopeToken) -> Bool {
    sessionEnabled && token == makeToken(token.channel)
  }

  private func invalidate(_ next: inout State) throws {
    guard next.revision < Int.max - 1 else { throw BundleDropOtaError.unavailable }
    next.revision += 1
    next.pending = nil
    next.rollback = nil
    next.activating = nil
    try save(next)
  }

  private func save(_ next: State) throws {
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONEncoder().encode(next).write(to: url, options: .atomic)
    state = next
  }

  private func synchronized<T>(_ operation: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try operation()
  }
}
