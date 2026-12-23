import Foundation

enum BundleDropOtaHTTP {
  static func artifact(_ url: String, to destination: URL) async throws {
    try await transfer(
      URLRequest(url: BundleDropFileOps.validateHttpUrl(url)), to: destination,
      maxBytes: BundleDropFileOps.defaultMaxDownloadBytes, timeout: 300
    )
  }

  static func get(_ url: String, _ timeout: TimeInterval, _ allowRedirects: Bool) async throws -> Data {
    var request = URLRequest(url: try BundleDropFileOps.validateHttpUrl(url))
    request.setValue("application/jose+json, application/json", forHTTPHeaderField: "Accept")
    return try await response(request, timeout: timeout, allowRedirects: allowRedirects)
  }

  static func post(_ path: String, config: BundleDropOtaConfiguration, payload: [String: Any],
                   timeout: TimeInterval = 15) async throws -> Data {
    var request = URLRequest(url: try postURL(path, config: config))
    request.httpMethod = "POST"
    request.httpBody = try JSONSerialization.data(withJSONObject: payload)
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(config.project.apiKey, forHTTPHeaderField: "x-api-key")
    return try await response(request, timeout: timeout, allowRedirects: false,
                              captureConflictBody: path == "artifacts/authorize" || payload["scopedFallback"] != nil)
  }

  static func postURL(_ path: String, config: BundleDropOtaConfiguration) throws -> URL {
    let server = config.serverUrl.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
    let slug = config.project.slug
    let segment = BundleDropOtaJSON.segment(slug)
    if path == "artifacts/authorize", config.runtimeDelivery?.edgeAuthorizationVersion == 1,
       slug.range(of: #"\A[a-z0-9]+(?:-[a-z0-9]+)*\z"#, options: .regularExpression) != nil {
      let origin = server.lowercased()
      if origin == "https://api.bundledrop.app" || origin == "https://api.bundledrop.app:443" ||
         origin.hasPrefix("https://") && server == config.runtimeDelivery?.directArtifactAuthorizationOrigin {
        return try BundleDropFileOps.validateHttpUrl("\(server)/ota/artifacts/authorize/\(segment)")
      }
    }
    return try BundleDropFileOps.validateHttpUrl("\(server)/projects/\(segment)/ota/\(path)")
  }

  private static func response(_ request: URLRequest, timeout: TimeInterval, allowRedirects: Bool,
                               captureConflictBody: Bool = false) async throws -> Data {
    let destination = FileManager.default.temporaryDirectory.appendingPathComponent("bundle-drop-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: destination) }
    try await transfer(request, to: destination, maxBytes: 1024 * 1024,
                       timeout: timeout, allowRedirects: allowRedirects, captureConflictBody: captureConflictBody)
    return try BundleDropOtaJSON.read(destination)
  }

  private static func transfer(_ request: URLRequest, to destination: URL, maxBytes: Int64,
                               timeout: TimeInterval, allowRedirects: Bool = true,
                               captureConflictBody: Bool = false) async throws {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = min(timeout, 30)
    config.timeoutIntervalForResource = timeout
    do {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        BundleDropFileOps.downloadToFile(
          request: request, destPath: destination.path, maxBytes: maxBytes,
          configuration: config, allowRedirects: allowRedirects, captureConflictBody: captureConflictBody
        ) { result in continuation.resume(with: result) }
      }
    } catch let error as NSError where error.domain == "BundleDropHTTP" {
      if let data = error.userInfo["BundleDropHTTPBody"] as? Data, let body = try? BundleDropOtaJSON.object(data) {
        if body["error"] as? String == "STALE_MANIFEST", body["reason"] as? String == "generation_changed" {
          throw BundleDropOtaError.authorizationGenerationChanged
        }
        if body["error"] as? String == "CLIENT_AUTHORITY_DISABLED", body["reason"] as? String == "global_circuit_breaker" {
          throw BundleDropOtaError.clientAuthorityDisabled
        }
      }
      throw BundleDropOtaError.http(error.code)
    }
  }
}
