import Foundation

enum BundleDropOtaDeadlineSelection<Proof> {
  case lost, embedded, verified(Proof)
}

/// Decides which completion owns the first runtime. Verification and storage
/// run outside this lock. Equality belongs to the deadline.
final class BundleDropOtaLaunchRace {
  private let lock = NSLock()
  private let deadline: UInt64
  private let clock: () -> UInt64
  private var completed = false

  init(deadline: UInt64, clock: @escaping () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }) {
    self.deadline = deadline
    self.clock = clock
  }

  func claimCompletion() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !completed, clock() < deadline else { return false }
    completed = true
    return true
  }

  func claimDeadline() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !completed else { return false }
    completed = true
    return true
  }

  // Only bounded metadata writes may run here. File verification stays off this lock.
  func prepareWhileOpen(_ prepare: () -> Bool) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !completed, clock() < deadline else { return false }
    return prepare()
  }

  func selectDeadline<Proof>(
    using localVerification: BundleDropOtaStartupVerificationSlot<Proof>
  ) -> BundleDropOtaDeadlineSelection<Proof> {
    guard claimDeadline() else { return .lost }
    guard let proof = localVerification.ready(before: deadline) else { return .embedded }
    return .verified(proof)
  }

  func verificationCutoff() -> UInt64 { min(deadline, clock()) }

  func remainingTime() -> TimeInterval {
    lock.lock()
    defer { lock.unlock() }
    let current = clock()
    return !completed && current < deadline ? TimeInterval(deadline - current) / 1_000_000_000 : 0
  }
}

final class BundleDropOtaStartupVerificationSlot<Proof> {
  private let lock = NSLock()
  private let clock: () -> UInt64
  private var verified: (proof: Proof, completedAt: UInt64)?

  init(clock: @escaping () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }) {
    self.clock = clock
  }

  func record(_ proof: Proof?) {
    lock.lock()
    defer { lock.unlock() }
    verified = proof.map { ($0, clock()) }
  }

  func ready(before deadline: UInt64) -> Proof? {
    lock.lock()
    defer { lock.unlock() }
    guard let verified, verified.completedAt < deadline else { return nil }
    return verified.proof
  }
}

typealias BundleDropOtaPendingVerification = BundleDropOtaStartupVerificationSlot<BundleDropOtaPointer>

final class BundleDropNativeOta {
  typealias Object = [String: Any]
  static let protocolVersion = 1
  static let progressNotification = Notification.Name("BundleDropNativeOtaProgress")
  static let shared: BundleDropNativeOta? = {
    let fm = FileManager.default
    guard let library = fm.urls(for: .libraryDirectory, in: .userDomainMask).first,
          let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first,
          let runtime = BundleDropLocatorCore.getRuntimeVersion() else { return nil }
    let config: BundleDropOtaStartupConfiguration?
    do {
      config = try BundleDropOtaStartupConfiguration.read()
    } catch {
      print("[BundleDrop] Invalid optional native OTA startup configuration. Using ordinary startup.")
      config = nil
    }
    do {
      return try BundleDropNativeOta(
        root: library.appendingPathComponent("bundle-drop", isDirectory: true), documents: docs,
        binary: BundleDropLocatorCore.getBinaryVersionKey(), runtime: runtime, config: config
      )
    } catch {
      print("[BundleDrop] Native OTA channel scope could not be opened.")
      return nil
    }
  }()

  private struct BridgeSession: Decodable {
    let channelName: String
    let explicitChannel: Bool
    let enabled: Bool
  }

  private struct Prepared {
    let pending: BundleDropOtaPending
    let archive: BundleDropPreparedOtaBundle
    let existingIsVerified: Bool
  }

  private struct CheckedDecision {
    let token: BundleDropOtaScopeToken
    let config: BundleDropOtaConfiguration
    let environment: String?
    let encoded: String
  }

  private enum StageOutcome {
    case terminal(Object, generation: Int? = nil)
    case prepared(Prepared)
  }

  private enum StartupState {
    case start, preparing, finished, ordinary
  }

  private let root: URL
  private let documents: URL
  private let runtime: String
  private let launchConfig: BundleDropOtaStartupConfiguration?
  private let scope: BundleDropOtaScope
  private let delivery: BundleDropOtaDelivery
  private let stateLock = NSLock()
  private let binaryPreparationLock = NSLock()
  private var startupBinaryPrepared = false
  private var launchRequiresBinaryPreparation = false
  private var launchStarted = false
  private var launchFinished = false
  private var startupLocalVerificationDeferred = false
  private var launchURL: URL?
  private var launchOwnedScope: BundleDropOtaScopeToken?
  private var launchRequest: BundleDropOtaRequest?
  private var launchRunning = false
  private var launchPhase = "checking"
  private var warnedHostGateMissing = false
  private var launchDiagnostics: [Object] = []
  private var launchTask: Task<Void, Never>?
  private var sessionConfigured = false
  private var completionBlocks: [() -> Void] = []
  private var checkedDecisions: [String: CheckedDecision] = [:]

  private init(root: URL, documents: URL, binary: String, runtime: String,
               config: BundleDropOtaStartupConfiguration?) throws {
    self.root = root
    self.documents = documents
    self.runtime = runtime
    launchConfig = config
    scope = try BundleDropOtaScope(root: root, bakedChannel: config?.channel, binaryIdentity: binary, runtimeIdentity: runtime)
    delivery = BundleDropOtaDelivery(root: root, documents: documents)
  }

  func prepareStartup(completion: @escaping () -> Void) {
    let token = scope.startupToken()
    let pending = launchConfig?.options.checkOnly == true ? nil : scope.pendingForColdLaunch()
    let rollback = scope.rollbackForColdLaunch()
    let network = startupRequest(for: token)
    let hasLocalOta = BundleDropOtaResolver.hasOtaState(bundleDropRoot: root, documentsDirectory: documents)
    let state: StartupState = locked {
      guard !launchFinished else { return .finished }
      if launchStarted {
        completionBlocks.append(completion)
        return .preparing
      }
      guard launchConfig?.options.enabled != false,
            hasLocalOta || pending != nil || rollback != nil || network != nil else {
        return .ordinary
      }
      completionBlocks.append(completion)
      launchStarted = true
      launchOwnedScope = network == nil ? nil : token
      launchRequest = network
      launchRunning = network != nil
      launchRequiresBinaryPreparation = network != nil
      return .start
    }
    guard state == .start else {
      if state == .finished || state == .ordinary { Self.main(completion) }
      return
    }

    let deadline = DispatchTime.now() + .milliseconds(network == nil ? 0 : launchConfig?.waitMs ?? 0)
    let race = BundleDropOtaLaunchRace(deadline: deadline.uptimeNanoseconds)
    if let request = network, let token {
      let localVerification = BundleDropOtaStartupVerificationSlot<BundleDropStartupVerification>()
      let local = Task.detached(priority: .userInitiated) { [self] () -> BundleDropStartupVerification? in
        guard race.prepareWhileOpen({ prepareStartupBinaryOnce() }),
              let proof = try? BundleDropStartupRecoveryAdapter.prepareStartupVerification() else { return nil }
        guard race.prepareWhileOpen({
          if let rollback { try? applyRollback(rollback, verification: proof) }
          BundleDropStartupRecoveryAdapter.reconcileBeforePreflight(verification: proof)
          localVerification.record(proof)
          return true
        }) else { return nil }
        return proof
      }
      let pendingVerification = BundleDropOtaPendingVerification()
      let pendingTask: Task<Void, Never>?
      if let pending {
        pendingTask = Task.detached(priority: .userInitiated) { [self] in
          pendingVerification.record(BundleDropOtaResolver.readBundle(
            hash: pending.hash, bundleDropRoot: root, expectedRuntimeVersion: runtime
          ))
        }
      } else {
        pendingTask = nil
      }
      DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: deadline) { [self] in
        switch race.selectDeadline(using: localVerification) {
        case .lost:
          return
        case .embedded:
          // Missing timely proof is not corruption. Leave the local recovery
          // ledger intact and do not arm a candidate for this process.
          BundleDropStartupRecoveryAdapter.clearCapturedSelection()
          completeLaunch(selected: nil, localVerificationDeferred: true)
        case .verified(let proof):
          let pointer = pendingVerification.ready(before: deadline.uptimeNanoseconds)
          finishLaunch(pending: pointer == nil ? nil : pending,
                       verification: Self.including(pointer, in: proof))
        }
      }
      let prefetched: Task<BundleDropOtaDelivery.VerifiedLane, Error>? = request.config.runtimeDelivery.map { config in
        Task.detached(priority: .userInitiated) { [self] in
          try await delivery.fetchVerifiedLane(request, runtime: runtime, config: config)
        }
      }
      let launchTask = Task.detached(priority: .userInitiated) { [self] in
        let verification = await local.value
        let currentHash: String?
        if let verification, !preparedStartupSelection().finished {
          currentHash = BundleDropStartupRecoveryAdapter.downloadedBundleURL(verification: verification)?
            .deletingLastPathComponent().lastPathComponent
        } else {
          await waitForLaunch()
          guard prepareStartupBinaryOnce() else {
            prefetched?.cancel()
            locked { launchRunning = false }
            emitProgress("idle", status: nil, request: request, source: "startup", diagnostics: nil)
            return
          }
          currentHash = BundleDropStartupRecoveryAdapter.capturedSelectedHash()
        }
        await runStartup(request, token: token, pending: pending, verification: verification, currentHash: currentHash,
                         pendingVerification: pendingVerification, pendingTask: pendingTask, race: race, prefetched: prefetched)
      }
      locked { self.launchTask = launchTask }
    } else {
      Task.detached(priority: .userInitiated) { [self] in
        BundleDropLocatorCore.prepareBinaryForOta(root: root, documents: documents)
        let proof = try? BundleDropStartupRecoveryAdapter.prepareStartupVerification()
        if let rollback { try? applyRollback(rollback, verification: proof) }
        BundleDropStartupRecoveryAdapter.reconcileBeforePreflight(verification: proof)
        let pointer = pending.flatMap {
          BundleDropOtaResolver.readBundle(hash: $0.hash, bundleDropRoot: root, expectedRuntimeVersion: runtime)
        }
        finishLaunch(pending: pointer == nil ? nil : pending, verification: Self.including(pointer, in: proof))
      }
    }
  }

  private func prepareStartupBinaryOnce() -> Bool {
    binaryPreparationLock.lock()
    defer { binaryPreparationLock.unlock() }
    if !startupBinaryPrepared {
      startupBinaryPrepared = BundleDropLocatorCore.prepareBinaryForOta(root: root, documents: documents)
    }
    return startupBinaryPrepared
  }

  func preparedStartupSelection() -> (finished: Bool, url: URL?) {
    locked { (launchFinished, launchURL) }
  }

  func launchedEmbeddedWhileVerifyingLocalBundle() -> Bool {
    locked { startupLocalVerificationDeferred }
  }

  func selectOrdinaryStartupIfNeeded() -> (finished: Bool, url: URL?) {
    let pending = launchConfig?.options.checkOnly == true ? nil : scope.pendingForColdLaunch()
    let rollback = scope.rollbackForColdLaunch()
    if startupRequest(for: scope.startupToken()) != nil {
      let shouldWarn = locked {
        guard !launchStarted, !warnedHostGateMissing else { return false }
        warnedHostGateMissing = true
        return true
      }
      if shouldWarn {
        print("[BundleDrop] The React Native host selected a bundle before the native OTA startup gate.")
      }
    }
    guard launchConfig?.options.enabled != false, pending != nil || rollback != nil else { return (false, nil) }
    let ownsSelection = locked {
      guard !launchStarted, !launchFinished else { return false }
      launchStarted = true
      return true
    }
    guard ownsSelection else { return preparedStartupSelection() }
    BundleDropLocatorCore.prepareBinaryForOta(root: root, documents: documents)
    let proof = try? BundleDropStartupRecoveryAdapter.prepareStartupVerification(additionalHash: pending?.hash)
    if let rollback { try? applyRollback(rollback, verification: proof) }
    BundleDropStartupRecoveryAdapter.reconcileBeforePreflight(verification: proof)
    finishLaunch(pending: pending, verification: proof)
    return preparedStartupSelection()
  }

  func replacePreparedStartupSelectionForReload(_ url: URL) {
    locked {
      if launchFinished {
        launchURL = BundleDropStartupRecoveryAdapter.capturedSelectedHash() == nil ? nil : url
      }
      startupLocalVerificationDeferred = false
      launchOwnedScope = nil
      launchRequest = nil
    }
  }

  func configureSession(_ json: String) throws -> String {
    let input = try JSONDecoder().decode(BridgeSession.self, from: Data(json.utf8))
    guard let channel = BundleDropOtaJSON.nonEmpty(input.channelName) else { throw BundleDropOtaError.invalidRequest }
    if input.enabled, locked({ launchRequiresBinaryPreparation }), !prepareStartupBinaryOnce() {
      throw BundleDropOtaError.unavailable
    }
    if !input.enabled { BundleDropLocatorCore.setOtaEnabled(false) }
    let startupChannel = try scope.configureSession(channel: channel, explicit: input.explicitChannel, enabled: input.enabled)
    if input.enabled { BundleDropLocatorCore.setOtaEnabled(true) }
    let activeChannel = input.explicitChannel ? channel : startupChannel ?? channel
    let activeScope = try? scope.sessionToken(channel: activeChannel)
    return try locked {
      let owned = input.enabled && activeScope != nil && launchOwnedScope == activeScope
      var response: Object = [
        "startupCheckOwned": owned, "startupPending": owned && launchRunning, "diagnostics": launchDiagnostics,
      ]
      if owned && launchRunning { response["startupPhase"] = launchPhase }
      sessionConfigured = true
      launchDiagnostics.removeAll()
      if startupLocalVerificationDeferred { response["startupLocalVerificationDeferred"] = true }
      response["startupChannel"] = startupChannel
      return try BundleDropOtaJSON.stringify(response)
    }
  }

  func setOverride(_ channel: String?) throws -> Bool {
    guard channel == nil || BundleDropOtaJSON.nonEmpty(channel) == channel else { throw BundleDropOtaError.invalidRequest }
    return try scope.setOverride(channel)
  }

  func setSessionChannel(_ channel: String) throws {
    guard BundleDropOtaJSON.nonEmpty(channel) == channel else { throw BundleDropOtaError.invalidRequest }
    try scope.setSessionChannel(channel)
  }

  func installId() throws -> String { try delivery.installId() }

  func setEnabled(_ enabled: Bool) throws { try scope.setEnabled(enabled) }

  func staged() throws -> String? {
    guard let pending = scope.pendingForSession(), pendingEligible(pending) else { return nil }
    let path = bundlePath(pending.hash)
    guard FileManager.default.fileExists(atPath: path.path) else { return nil }
    return try BundleDropOtaJSON.stringify(["bundlePath": path.path, "info": pending.info])
  }

  func activateStaged(_ hash: String) throws -> Bool {
    guard let pending = scope.pendingForSession(), pending.hash == hash, pendingEligible(pending) else { return false }
    let proof = try BundleDropStartupRecoveryAdapter.prepareStartupVerification(additionalHash: hash)
    try activate(pending, verification: proof)
    return true
  }

  func resolve(_ json: String) async throws -> String {
    let request = try JSONDecoder().decode(BundleDropOtaRequest.self, from: Data(json.utf8))
    let token = try scope.sessionToken(channel: request.channelName)
    let context = try bridgeContext(request)
    let observed = scope.pending(for: token)
    let diagnostics = BundleDropOtaDiagnostics(channel: request.channelName)
    let decision = try await delivery.resolve(
      context, heartbeat: true, canContinue: { self.scope.accepts(token) }, diagnostic: diagnostics.record,
      commitFence: { try self.scope.withCurrentScope(token, commit: $0) },
      generationRefreshBudget: request.automatic == true ? { 2 } : nil
    )?.wire
    guard scope.accepts(token) else { throw BundleDropOtaError.staleScope }
    if let decision {
      try retireSuperseded(observed, decision: decision, lane: context.laneKey)
      let encoded = try BundleDropOtaJSON.stringify(decision)
      locked {
        checkedDecisions[request.channelName] = CheckedDecision(
          token: token, config: request.config, environment: request.environment, encoded: encoded)
      }
    }
    return try BundleDropOtaJSON.stringify([
      "decision": decision.map { $0 as Any } ?? NSNull(), "scopeRevision": token.revision, "diagnostics": diagnostics.events,
    ])
  }

  func stage(_ json: String) async throws -> String {
    let data = Data(json.utf8)
    let request = try JSONDecoder().decode(BundleDropOtaRequest.self, from: data)
    let input = try BundleDropOtaJSON.object(data)
    let token = try scope.sessionToken(channel: request.channelName)
    let matchingStartup = locked {
      launchRunning && launchOwnedScope == token && launchRequest?.config == request.config &&
        launchRequest?.environment == request.environment ? launchTask : nil
    }
    if input["decision"] == nil, let startup = matchingStartup {
      await startup.value
      guard scope.accepts(token) else { throw BundleDropOtaError.staleScope }
      if let pending = scope.pending(for: token), pendingEligible(pending) {
        return try BundleDropOtaJSON.stringify([
          "result": ["status": "staged", "hash": pending.hash, "bundlePath": bundlePath(pending.hash).path],
          "diagnostics": [],
        ])
      }
    }
    let context = try bridgeContext(request)
    let diagnostics = BundleDropOtaDiagnostics(channel: request.channelName)
    let observed = input["decision"] == nil || request.scopeRevision != nil ? scope.pending(for: token) : nil
    let decision: Object?
    if let selected = input["decision"] as? Object, let revision = request.scopeRevision {
      let encoded = try BundleDropOtaJSON.stringify(selected)
      guard let checked = locked({ checkedDecisions[request.channelName] }),
            revision == token.revision, checked.token == token, checked.config == request.config,
            checked.environment == request.environment, checked.encoded == encoded else {
        throw BundleDropOtaError.staleScope
      }
      decision = selected
    } else if let selected = input["decision"] as? Object {
      guard request.config.runtimeDelivery == nil, selected["runtimeDelivery"] == nil,
            selected["privateTargetingGeneration"] == nil, selected["scopedOriginGeneration"] == nil,
            selected["action"] as? String == "INSTALL",
            selected["mode"] as? String == "full", selected["channelName"] as? String == request.channelName else {
        throw BundleDropOtaError.invalidRequest
      }
      decision = selected
    } else {
      decision = try await delivery.resolve(
        context, heartbeat: true, canContinue: { self.scope.accepts(token) }, diagnostic: diagnostics.record,
        commitFence: { try self.scope.withCurrentScope(token, commit: $0) }
      )?.wire
    }
    guard let decision else { throw BundleDropOtaError.resolveFailed }
    try retireSuperseded(observed, decision: decision, lane: context.laneKey)
    let outcome = try await prepareStage(decision, context: context, token: token, observed: observed,
                                         diagnostics: diagnostics, source: "bridge")
    let result: Object
    switch outcome {
    case .terminal(let response, _):
      result = response
    case .prepared(let prepared):
      defer { prepared.archive.removeTemporaryFiles() }
      try publish(prepared, currentHash: context.hash)
      result = ["status": "staged", "hash": prepared.pending.hash, "bundlePath": bundlePath(prepared.pending.hash).path]
    }
    return try BundleDropOtaJSON.stringify(["result": result, "diagnostics": diagnostics.events])
  }

  private func startupRequest(for token: BundleDropOtaScopeToken?) -> BundleDropOtaRequest? {
    guard let token, let config = launchConfig, config.waitMs > 0, config.options.enabled,
          config.options.policy != .manual, let environment = BundleDropOtaJSON.nonEmpty(config.options.environment) else { return nil }
    return BundleDropOtaRequest(config: config.config, channelName: token.channel, environment: environment,
                                policy: config.options.policy, allowColdLaunch: true, checkOnly: config.options.checkOnly)
  }

  private func bridgeContext(_ request: BundleDropOtaRequest) throws -> BundleDropOtaDelivery.Context {
    guard BundleDropLocatorCore.hasRuntimeIdentityForOta(), BundleDropLocatorCore.isOtaEnabled() else {
      throw BundleDropOtaError.unavailable
    }
    return try delivery.context(request, runtime: runtime, currentHash: BundleDropStartupRecoveryAdapter.capturedSelectedHash())
  }

  private func runStartup(
    _ request: BundleDropOtaRequest, token: BundleDropOtaScopeToken, pending: BundleDropOtaPending?,
    verification: BundleDropStartupVerification?, currentHash: String?,
    pendingVerification: BundleDropOtaPendingVerification,
    pendingTask: Task<Void, Never>?, race: BundleDropOtaLaunchRace,
    prefetched: Task<BundleDropOtaDelivery.VerifiedLane, Error>?
  ) async {
    let diagnostics = BundleDropOtaDiagnostics(channel: request.channelName)
    defer {
      let configured = locked {
        if !sessionConfigured { launchDiagnostics = Array((launchDiagnostics + diagnostics.events).suffix(32)) }
        launchRunning = false
        return sessionConfigured
      }
      emitProgress("idle", status: nil, request: request, source: "startup",
                   diagnostics: configured ? diagnostics.events : nil)
    }
    emitProgress("checking", status: "Checking for updates…", request: request, source: "startup")
    do {
      let context = try delivery.context(request, runtime: runtime, currentHash: currentHash)
      if let resolved = try await delivery.resolve(context, heartbeat: false, canContinue: { self.scope.accepts(token) },
                                                  diagnostic: diagnostics.record, prefetched: prefetched,
                                                  commitFence: { try self.scope.withCurrentScope(token, commit: $0) },
                                                  generationRefreshBudget: race.remainingTime) {
        let decision = resolved.wire
        try retireSuperseded(pending, decision: decision, lane: context.laneKey)
        let outcome: StageOutcome?
        let action = decision["action"] as? String
        if action == "INSTALL", launchConfig?.options.checkOnly != true {
          let approvedPending = pending.flatMap { candidate in
            candidate.isApproved(by: decision, lane: context.laneKey) && pendingEligible(candidate) ? candidate : nil
          }
          if approvedPending != nil { await pendingTask?.value }
          if let approvedPending, let pointer = pendingVerification.ready(before: UInt64.max), pendingEligible(approvedPending),
             scope.pending(for: token) == approvedPending ||
             BundleDropStartupRecoveryAdapter.capturedSelectedHash() == approvedPending.hash {
            if race.claimCompletion() {
              finishLaunch(pending: approvedPending, verification: Self.including(pointer, in: verification))
            }
            outcome = nil
          } else {
            outcome = try await prepareStage(decision, context: context, token: token, observed: pending,
                                             diagnostics: diagnostics, source: "startup",
                                             generationRefreshBudget: race.remainingTime,
                                             verifiedLeaseExpiresAt: resolved.leaseExpiresAt)
          }
        } else {
          outcome = .terminal(terminalResult(decision))
        }
        switch outcome {
        case nil:
          break
        case .prepared(let prepared):
          defer { prepared.archive.removeTemporaryFiles() }
          if race.claimCompletion() {
            finishLaunch(prepared: prepared, pending: nil, verification: verification, currentHash: context.hash)
          } else {
            await waitForLaunch()
            try publish(prepared, currentHash: BundleDropStartupRecoveryAdapter.capturedSelectedHash())
          }
        case .terminal(let result, let generation):
          if let reason = result["reason"] as? String,
             ["EDGE_MANIFEST_UNAVAILABLE", "EDGE_GENERATION_UNAVAILABLE"].contains(reason) {
            await finishLocalAfterCheckFailure(pending, pendingVerification: pendingVerification, pendingTask: pendingTask,
                                               verification: verification, race: race)
            break
          }
          let safeRollback = (result["reason"] as? String).map(Self.isAuthoritativeRevocation) == true
          var intent: BundleDropOtaPendingRollback?
          if result["status"] as? String == "rollback", let currentHash = context.hash,
             safeRollback || launchConfig?.options.checkOnly != true {
            let rollbackGeneration = generation ?? resolved.generation
            intent = BundleDropOtaPendingRollback(
              scope: token, currentHash: currentHash, generation: rollbackGeneration,
              laneKey: rollbackGeneration == nil ? nil : context.laneKey, forceEmbedded: safeRollback
            )
          }
          if race.claimCompletion() {
            if let intent {
              do {
                try stageRollback(intent)
                try applyRollback(intent, verification: verification)
              }
              catch { print("[BundleDrop] Startup rollback intent became unavailable.") }
            }
            finishLaunch(pending: nil, verification: verification)
          } else if let intent {
            await waitForLaunch()
            if BundleDropStartupRecoveryAdapter.capturedSelectedHash() == intent.currentHash {
              try stageRollback(intent)
            }
          }
        }
      } else {
        await finishLocalAfterCheckFailure(pending, pendingVerification: pendingVerification, pendingTask: pendingTask,
                                           verification: verification, race: race)
      }
    } catch {
      await finishLocalAfterCheckFailure(pending, pendingVerification: pendingVerification, pendingTask: pendingTask,
                                         verification: verification, race: race)
      if !scope.accepts(token) { return }
      print("[BundleDrop] Native startup OTA check finished without applying an update.")
    }
    await waitForLaunch()
    if request.config.runtimeDelivery != nil,
       scope.accepts(token),
       let active = try? delivery.context(request, runtime: runtime,
                                          currentHash: BundleDropStartupRecoveryAdapter.capturedSelectedHash()) {
      delivery.reportActiveInstall(active)
    }
  }

  private func finishLocalAfterCheckFailure(
    _ pending: BundleDropOtaPending?, pendingVerification: BundleDropOtaPendingVerification,
    pendingTask: Task<Void, Never>?, verification: BundleDropStartupVerification?, race: BundleDropOtaLaunchRace
  ) async {
    await pendingTask?.value
    guard race.claimCompletion() else { return }
    let pointer = pendingVerification.ready(before: race.verificationCutoff())
    finishLaunch(pending: pointer == nil ? nil : pending, verification: Self.including(pointer, in: verification))
  }

  private func finishLaunch(
    prepared: Prepared? = nil, pending: BundleDropOtaPending?, verification: BundleDropStartupVerification?,
    currentHash: String? = nil
  ) {
    var proof = verification
    do {
      if let prepared {
        try publish(prepared, currentHash: currentHash)
        let candidate = BundleDropOtaPointer(hash: prepared.pending.hash, bundleURL: bundlePath(prepared.pending.hash),
                                           runtimeVersion: runtime)
        proof = proof?.including(candidate)
        if let proof { try activate(prepared.pending, verification: proof) }
      } else if let pending, let proof, pendingEligible(pending) {
        try activate(pending, verification: proof)
      }
    } catch {
      print("[BundleDrop] Native startup candidate was unavailable. Selecting the eligible local bundle.")
    }
    let selected = BundleDropStartupRecoveryAdapter.selectStartupBundle(bundleDropRoot: root, verification: proof)
    completeLaunch(selected: selected)
  }

  private func completeLaunch(selected: URL?, localVerificationDeferred: Bool = false) {
    let callbacks = locked {
      launchURL = selected
      startupLocalVerificationDeferred = localVerificationDeferred
      launchFinished = true
      let values = completionBlocks
      completionBlocks.removeAll()
      return values
    }
    for callback in callbacks { Self.main(callback) }
  }

  private func waitForLaunch() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      let finished = locked {
        if launchFinished { return true }
        completionBlocks.append { continuation.resume() }
        return false
      }
      if finished { continuation.resume() }
    }
  }

  private func prepareStage(
    _ decision: Object, context: BundleDropOtaDelivery.Context, token: BundleDropOtaScopeToken,
    observed: BundleDropOtaPending?,
    diagnostics: BundleDropOtaDiagnostics, source: String,
    generationRefreshBudget: (() -> TimeInterval)? = nil, verifiedLeaseExpiresAt: Date? = nil
  ) async throws -> StageOutcome {
    guard decision["action"] as? String == "INSTALL" else { return .terminal(terminalResult(decision)) }
    let refreshBudget = generationRefreshBudget ?? (context.request.automatic == true ? { 2 } : nil)
    guard let authorized = try await delivery.authorize(decision, context: context, canContinue: { self.scope.accepts(token) },
                                                        diagnostic: diagnostics.record,
                                                        commitFence: { try self.scope.withCurrentScope(token, commit: $0) },
                                                        generationRefreshBudget: refreshBudget,
                                                        verifiedLeaseExpiresAt: verifiedLeaseExpiresAt)
    else { throw BundleDropOtaError.resolveFailed }
    try retireSuperseded(observed, decision: authorized, lane: context.laneKey)
    guard authorized["action"] as? String == "INSTALL" else {
      return .terminal(terminalResult(authorized), generation: BundleDropOtaJSON.decisionGeneration(authorized))
    }
    guard authorized["runtimeVersion"] as? String == runtime else { return .terminal(["status": "incompatible"]) }
    guard let hash = BundleDropOtaJSON.hash(authorized["hash"]) else { throw BundleDropOtaError.invalidResponse }
    if context.rejected.contains(hash) {
      return .terminal(["status": "upToDate", "reason": "BUNDLE_PREVIOUSLY_FAILED",
                        "skippedFailedBundle": true, "skippedHash": hash])
    }
    let request = context.request
    let progress: BundleDropOtaInstaller.Progress = { [self] status in
      emitProgress("downloading", status: status, request: request, source: source)
    }
    func download(_ target: Object, skipPatch: Bool) async throws -> BundleDropPreparedOtaBundle {
      try await BundleDropOtaInstaller.prepare(
        target, root: root, currentHash: context.hash, runtime: runtime, skipPatch: skipPatch,
        canContinue: { self.scope.accepts(token) },
        reportPatchFailure: { self.delivery.reportPatchFailure(target, context: context) },
        progress: progress
      )
    }
    let archive: BundleDropPreparedOtaBundle
    do {
      archive = try await download(authorized, skipPatch: false)
    } catch let transport as BundleDropOtaInstaller.TransportError
      where transport.authorizationRejected && decision["runtimeDelivery"] != nil &&
        (authorized["runtimeDelivery"] as? Object)?["generationRefreshAuthorized"] as? Bool != true {
      progress("Download authorization expired. Refreshing once…")
      guard let refreshed = try await delivery.authorize(decision, context: context, canContinue: { self.scope.accepts(token) },
                                                          diagnostic: diagnostics.record,
                                                          generationRefreshBudget: refreshBudget,
                                                          allowGenerationRefresh: false) else { throw transport }
      try retireSuperseded(observed, decision: refreshed, lane: context.laneKey)
      if refreshed["action"] as? String == "ROLLBACK" ||
        (refreshed["action"] as? String == "NOOP" &&
         ["CURRENT_BUNDLE_NEWER", "EDGE_GENERATION_UNAVAILABLE"].contains(refreshed["reason"] as? String ?? "")) {
        return .terminal(terminalResult(refreshed), generation: BundleDropOtaJSON.decisionGeneration(refreshed))
      }
      guard try sameSelection(decision, refreshed) else { throw BundleDropOtaError.invalidResponse }
      archive = try await download(refreshed, skipPatch: transport.source == .fullZip)
    }
    let signed = authorized["runtimeDelivery"] as? Object
    let generation = BundleDropOtaJSON.decisionGeneration(authorized)
    let pending = BundleDropOtaPending(
      scope: token, hash: hash, generation: generation,
      laneKey: generation == nil ? nil : context.laneKey, targetExpiresAt: signed?["targetExpiresAt"] as? String,
      bundleVersion: BundleDropOtaJSON.integer(authorized["bundleVersion"]) ?? BundleDropOtaJSON.integer(archive.metadata["bundleVersion"]),
      version: authorized["version"] as? String ?? archive.metadata["version"] as? String ?? archive.manifest["version"] as? String,
      installedAt: ISO8601DateFormatter().string(from: Date()), policy: request.policy ?? .manual,
      allowColdLaunch: request.allowColdLaunch ?? (request.policy != nil && request.policy != .manual),
      rollback: request.config.rollback
    )
    let cached = BundleDropOtaResolver.verifiedManifest(bundleDir: archive.destination, hash: hash, expectedRuntimeVersion: runtime)
    return .prepared(Prepared(pending: pending, archive: archive,
                              existingIsVerified: cached?["manifestHash"] as? String == archive.manifest["manifestHash"] as? String))
  }

  private func retireSuperseded(_ pending: BundleDropOtaPending?, decision: Object, lane: String) throws {
    guard let pending else { return }
    let generation = BundleDropOtaJSON.decisionGeneration(decision)
    try delivery.withGeneration(generation, lane: generation == nil ? nil : lane) {
      try scope.retireSuperseded(pending, decision: decision, lane: lane)
    }
  }

  private func publish(_ prepared: Prepared, currentHash: String?) throws {
    guard pendingEligible(prepared.pending) else { throw BundleDropOtaError.staleScope }
    try delivery.withGeneration(prepared.pending.generation, lane: prepared.pending.laneKey) {
      try scope.stage(prepared.pending) {
        guard targetIsUnexpired(prepared.pending) else { throw BundleDropOtaError.staleScope }
        try BundleDropOtaInstaller.publish(prepared.archive, existingIsVerified: prepared.existingIsVerified,
                                          currentHash: BundleDropStartupRecoveryAdapter.capturedSelectedHash() ?? currentHash)
      }
    }
  }

  private func activate(_ pending: BundleDropOtaPending, verification: BundleDropStartupVerification) throws {
    guard pendingEligible(pending) else { throw BundleDropOtaError.staleScope }
    try delivery.withGeneration(pending.generation, lane: pending.laneKey) {
      try scope.activate(pending) {
        guard targetIsUnexpired(pending) else { throw BundleDropOtaError.staleScope }
        try commitActivation(pending, verification: verification)
      }
    }
  }

  private func commitActivation(_ pending: BundleDropOtaPending, verification: BundleDropStartupVerification) throws {
    let url = documents.appendingPathComponent("bundle-info.json")
    var info = pending.info
    let previousData = try? BundleDropOtaJSON.read(url)
    if let previousData, let previous = try? BundleDropOtaJSON.object(previousData) {
      for key in ["lastInstalledReportedHash", "installedReportedHashes"] { info[key] = previous[key] }
    }
    try JSONSerialization.data(withJSONObject: info).write(to: url, options: .atomic)
    do {
      let policy = pending.rollback
      _ = try BundleDropStartupRecoveryAdapter.activateCandidate(
        hash: pending.hash, maxCrashCount: policy.maxCrashCount, healthCheckMode: policy.healthCheckMode,
        healthyAfterSec: policy.healthyAfterSec, verification: verification
      )
    } catch {
      if let previousData { try? previousData.write(to: url, options: .atomic) }
      else { try? FileManager.default.removeItem(at: url) }
      throw error
    }
  }

  private func stageRollback(_ rollback: BundleDropOtaPendingRollback) throws {
    try delivery.withGeneration(rollback.generation, lane: rollback.laneKey) { try scope.stageRollback(rollback) }
  }

  private func applyRollback(_ rollback: BundleDropOtaPendingRollback, verification: BundleDropStartupVerification?) throws {
    try delivery.withGeneration(rollback.generation, lane: rollback.laneKey) {
      try scope.applyRollback(rollback) {
        guard BundleDropOtaResolver.readPointerHash(named: "current.json", bundleDropRoot: root) == rollback.currentHash else {
          return
        }
        _ = try BundleDropStartupRecoveryAdapter.rollback(forceEmbedded: rollback.forceEmbedded, verification: verification)
      }
    }
  }

  private func pendingEligible(_ pending: BundleDropOtaPending) -> Bool {
    guard scope.accepts(pending.scope), BundleDropOtaJSON.hash(pending.hash) != nil,
          targetIsUnexpired(pending) else { return false }
    if let generation = pending.generation, let lane = pending.laneKey {
      return delivery.generationIsCurrent(generation, lane: lane)
    }
    return pending.generation == nil && pending.laneKey == nil
  }

  private func targetIsUnexpired(_ pending: BundleDropOtaPending) -> Bool {
    guard let expiresAt = pending.targetExpiresAt else { return true }
    return BundleDropOtaJSON.date(expiresAt).map { $0 > Date() } ?? false
  }

  private static func including(
    _ pointer: BundleDropOtaPointer?, in proof: BundleDropStartupVerification?
  ) -> BundleDropStartupVerification? {
    pointer.map { proof?.including($0) } ?? proof
  }

  private func terminalResult(_ decision: Object) -> Object {
    if decision["incompatible"] as? Bool == true { return ["status": "incompatible"] }
    var result: Object = ["status": decision["action"] as? String == "ROLLBACK" ? "rollback" : "upToDate"]
    for key in ["reason", "skippedHash", "skippedFailedBundle"] { result[key] = decision[key] }
    return result
  }

  private func sameSelection(_ before: Object, _ after: Object) throws -> Bool {
    guard after["action"] as? String == "INSTALL", before["hash"] as? String == after["hash"] as? String,
          before["runtimeVersion"] as? String == after["runtimeVersion"] as? String,
          let reference = before["runtimeDelivery"] as? Object, let refreshed = after["runtimeDelivery"] as? Object else { return false }
    return try BundleDropOtaJSON.stringify(reference) == BundleDropOtaJSON.stringify(refreshed)
  }

  private func bundlePath(_ hash: String) -> URL {
    root.appendingPathComponent("bundles").appendingPathComponent(hash).appendingPathComponent("main.jsbundle")
  }

  private func emitProgress(
    _ phase: String, status: String?, request: BundleDropOtaRequest, source: String, diagnostics: [Object]? = nil
  ) {
    if source == "startup", phase == "downloading" {
      locked { launchPhase = phase }
    }
    var body: Object = ["phase": phase, "channelName": request.channelName, "source": source]
    body["status"] = status
    body["diagnostics"] = diagnostics
    NotificationCenter.default.post(name: Self.progressNotification, object: nil, userInfo: body)
  }

  private func locked<T>(_ operation: () throws -> T) rethrows -> T {
    stateLock.lock()
    defer { stateLock.unlock() }
    return try operation()
  }

  private static func main(_ completion: @escaping () -> Void) {
    if Thread.isMainThread { completion() }
    else { DispatchQueue.main.async(execute: completion) }
  }

  private static func isAuthoritativeRevocation(_ reason: String) -> Bool {
    [
      "CURRENT_REVOKED_NO_COMPATIBLE_TARGET", "CURRENT_REVOKED_NO_SAFE_TARGET", "CURRENT_REVOKED_ORIGIN_UNAVAILABLE",
    ].contains(reason)
  }
}

final class BundleDropOtaDiagnostics {
  let channel: String
  private(set) var events: [[String: Any]] = []

  init(channel: String) { self.channel = channel }

  func record(_ name: String, _ reason: String?, _ status: Int?) {
    var details: [String: Any] = ["channelName": channel]
    details["reason"] = reason
    details["status"] = status
    events.append(["name": name, "details": details])
  }
}
