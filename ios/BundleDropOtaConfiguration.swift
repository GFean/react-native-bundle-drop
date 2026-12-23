import Foundation
import CoreFoundation

struct BundleDropOtaConfiguration: Codable, Equatable {
  struct Project: Codable, Equatable {
    let slug: String
    let apiKey: String?
  }

  struct Delivery: Codable, Equatable {
    struct PublicKey: Codable, Equatable {
      let kty: String
      let crv: String
      let x: String
      let y: String
    }

    let manifestBaseUrl: String
    let manifestAccessId: String
    let publicKeys: [String: PublicKey]
    let edgeAuthorizationChannel: String?
    let edgeAuthorizationVersion: Int?
    let directArtifactAuthorizationOrigin: String?

    init(manifestBaseUrl: String, manifestAccessId: String, publicKeys: [String: PublicKey],
         edgeAuthorizationChannel: String? = nil, edgeAuthorizationVersion: Int? = nil,
         directArtifactAuthorizationOrigin: String? = nil) {
      self.manifestBaseUrl = manifestBaseUrl
      self.manifestAccessId = manifestAccessId
      self.publicKeys = publicKeys
      self.edgeAuthorizationChannel = edgeAuthorizationChannel
      self.edgeAuthorizationVersion = edgeAuthorizationVersion
      self.directArtifactAuthorizationOrigin = directArtifactAuthorizationOrigin
    }
  }

  let serverUrl: String
  let project: Project
  let rollback: BundleDropStartupRecoveryPolicy
  let runtimeDelivery: Delivery?

  func validate() throws {
    _ = try BundleDropFileOps.validateHttpUrl(serverUrl)
    guard !project.slug.isEmpty,
          (0...Int(Int32.max)).contains(rollback.maxCrashCount),
          ["auto", "manual"].contains(rollback.healthCheckMode),
          rollback.healthyAfterSec.isFinite, rollback.healthyAfterSec >= 0 else {
      throw BundleDropOtaError.invalidConfiguration
    }
  }
}

enum BundleDropOtaPolicy: String, Codable {
  case manual
  case immediate
  case onNextLaunch = "on-next-launch"
}

struct BundleDropOtaStartupConfiguration: Decodable {
  struct Options: Decodable {
    let environment: String?
    let policy: BundleDropOtaPolicy
    let enabled: Bool
    let checkOnly: Bool
  }

  let schemaVersion: Int
  let channel: String?
  let waitMs: Int
  let options: Options
  let config: BundleDropOtaConfiguration

  private enum CodingKeys: String, CodingKey {
    case schemaVersion, channel, waitMs, options
  }

  init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: CodingKeys.self)
    schemaVersion = try fields.decode(Int.self, forKey: .schemaVersion)
    channel = try fields.decodeIfPresent(String.self, forKey: .channel)
    waitMs = try fields.decode(Int.self, forKey: .waitMs)
    options = try fields.decode(Options.self, forKey: .options)
    config = try BundleDropOtaConfiguration(from: decoder)
    guard schemaVersion == 1, (0...Int(Int32.max)).contains(waitMs),
          channel == nil || BundleDropOtaJSON.nonEmpty(channel) == channel else {
      throw BundleDropOtaError.invalidConfiguration
    }
    try config.validate()
  }

  static func read(bundle: Bundle = .main) throws -> Self? {
    guard let url = bundle.url(forResource: "bundle-drop-startup-config", withExtension: "json") else {
      return nil
    }
    let data = try BundleDropOtaJSON.read(url, limit: 64 * 1024)
    return try JSONDecoder().decode(Self.self, from: data)
  }
}

struct BundleDropOtaRequest: Decodable {
  let config: BundleDropOtaConfiguration
  let channelName: String
  let environment: String?
  let policy: BundleDropOtaPolicy?
  let scopeRevision: Int?
  let allowColdLaunch: Bool?
  let automatic: Bool?
  let checkOnly: Bool?

  init(config: BundleDropOtaConfiguration, channelName: String, environment: String?,
       policy: BundleDropOtaPolicy?, scopeRevision: Int? = nil, allowColdLaunch: Bool? = nil,
       automatic: Bool? = nil, checkOnly: Bool? = nil) {
    self.config = config
    self.channelName = channelName
    self.environment = environment
    self.policy = policy
    self.scopeRevision = scopeRevision
    self.allowColdLaunch = allowColdLaunch
    self.automatic = automatic
    self.checkOnly = checkOnly
  }
}

enum BundleDropOtaError: LocalizedError {
  case invalidConfiguration, invalidRequest, invalidResponse, invalidArtifact, staleScope, unavailable
  case resolveFailed
  case authorizationGenerationChanged
  case clientAuthorityDisabled
  case authorizationRejected
  case http(Int)

  var errorDescription: String? {
    switch self {
    case .invalidConfiguration: return "Bundle Drop native startup settings are invalid."
    case .invalidRequest: return "Bundle Drop received an invalid native OTA operation."
    case .invalidResponse: return "Bundle Drop received an invalid OTA decision."
    case .invalidArtifact: return "Bundle Drop could not verify the OTA artifact."
    case .staleScope: return "Bundle Drop discarded the OTA result after the channel changed."
    case .unavailable: return "Bundle Drop native OTA is unavailable for this binary."
    case .resolveFailed: return "Bundle Drop could not resolve an OTA update."
    case .authorizationGenerationChanged: return "Bundle Drop artifact authorization rejected the manifest generation."
    case .clientAuthorityDisabled: return "Bundle Drop client authority is temporarily disabled."
    case .authorizationRejected: return "Bundle Drop authorization rejected the signed selection."
    case .http(let status): return "Bundle Drop OTA request failed with HTTP \(status)."
    }
  }
}

enum BundleDropOtaJSON {
  static func decisionGeneration(_ decision: [String: Any]) -> Int? {
    let signed = decision["runtimeDelivery"] as? [String: Any]
    return integer(signed?["generation"]) ?? integer(decision["privateTargetingGeneration"]) ??
      integer(decision["scopedOriginGeneration"])
  }

  static func object(_ data: Data) throws -> [String: Any] {
    guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw BundleDropOtaError.invalidResponse
    }
    return object
  }

  static func stringify(_ object: [String: Any]) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
  }

  static func read(_ url: URL, limit: Int = 1024 * 1024) throws -> Data {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let data: Data
    if #available(iOS 13.4, macOS 10.15.4, *) {
      data = try file.read(upToCount: limit + 1) ?? Data()
    } else {
      data = file.readData(ofLength: limit + 1)
    }
    guard data.count <= limit else { throw BundleDropOtaError.invalidResponse }
    return data
  }

  static func isMissingFile(_ error: Error) -> Bool {
    guard let error = error as? CocoaError else { return false }
    return error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile
  }

  static func nonEmpty(_ value: Any?) -> String? {
    guard let value = value as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  static func hash(_ value: Any?) -> String? {
    guard let hash = value as? String, hash.utf8.count == 64,
          hash.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
    return hash
  }

  static func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue >= 0, number.doubleValue <= 9_007_199_254_740_991,
          number.doubleValue.rounded(.towardZero) == number.doubleValue else { return nil }
    return number.intValue
  }

  static func segment(_ value: String) -> String {
    let unescaped = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
    return value.addingPercentEncoding(withAllowedCharacters: unescaped) ?? ""
  }

  static func date(_ string: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions.insert(.withFractionalSeconds)
    if let date = formatter.date(from: string) { return date }
    formatter.formatOptions.remove(.withFractionalSeconds)
    return formatter.date(from: string)
  }
}
