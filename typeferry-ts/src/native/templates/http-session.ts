/**
 * Same-origin native transport, with a private cookie jar persisted in Keychain.
 */
export const HTTP_SESSION_SWIFT = String.raw`import Foundation

final class TypeFerryHTTPSession: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate {
    static let maximumResponseBytes = 16 * 1024 * 1024
    static let maximumDownloadBytes = 128 * 1024 * 1024

    private struct PendingRequest {
        let session: URLSession
        let generation: Int
        var response: HTTPURLResponse?
        var data = Data()
        let completion: (Result<(Data, HTTPURLResponse), Error>) -> Void
    }

    private struct PendingDownload {
        let session: URLSession
        let generation: Int
        let completion: (Result<URL, Error>) -> Void
    }

    let backendURL: URL
    let maxResponseBytes: Int
    let maxDownloadBytes: Int
    private let cookieAccount: String
    private var session: URLSession!
    private let cookieLock = NSLock()
    private var generation = 0
    private var pendingRequests: [Int: PendingRequest] = [:]
    private var pendingDownloads: [Int: PendingDownload] = [:]

    init(
        backendURL: URL,
        maxResponseBytes: Int = TypeFerryHTTPSession.maximumResponseBytes,
        maxDownloadBytes: Int = TypeFerryHTTPSession.maximumDownloadBytes
    ) throws {
        self.backendURL = backendURL
        self.maxResponseBytes = maxResponseBytes
        self.maxDownloadBytes = maxDownloadBytes
        cookieAccount = "cookies:" + backendURL.absoluteString
        super.init()

        let configuration = Self.makeConfiguration()
        if let data = try TypeFerryKeychain.read(cookieAccount),
           let rows = try PropertyListSerialization.propertyList(from: data, format: nil) as? [[String: Any]] {
            for row in rows {
                let properties = Dictionary(uniqueKeysWithValues: row.map { (HTTPCookiePropertyKey($0.key), $0.value) })
                if let cookie = HTTPCookie(properties: properties),
                   cookie.expiresDate.map({ $0 > Date() }) ?? true {
                    configuration.httpCookieStorage?.setCookie(cookie)
                }
            }
        }
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func accepts(_ url: URL) -> Bool {
        TypeFerryMediaPolicy.isTrusted(localURL: backendURL, requestURL: url, isMainFrame: true)
    }

    func request(_ request: URLRequest, completion: @escaping (Result<(Data, HTTPURLResponse), Error>) -> Void) {
        guard let url = request.url, accepts(url) else { completion(.failure(Self.failure("Untrusted backend URL."))); return }
        let (requestSession, requestGeneration) = snapshot()
        let task = requestSession.dataTask(with: request)
        cookieLock.lock()
        pendingRequests[task.taskIdentifier] = PendingRequest(
            session: requestSession,
            generation: requestGeneration,
            response: nil,
            completion: completion
        )
        cookieLock.unlock()
        task.resume()
    }

    func download(_ request: URLRequest, completion: @escaping (Result<URL, Error>) -> Void) {
        guard let url = request.url, accepts(url) else { completion(.failure(Self.failure("Untrusted download URL."))); return }
        let (requestSession, requestGeneration) = snapshot()
        let task = requestSession.downloadTask(with: request)
        cookieLock.lock()
        pendingDownloads[task.taskIdentifier] = PendingDownload(
            session: requestSession,
            generation: requestGeneration,
            completion: completion
        )
        cookieLock.unlock()
        task.resume()
    }

    func clearCookies() throws {
        cookieLock.lock()
        let previous = session
        generation += 1
        // A fresh cookie jar prevents in-flight Set-Cookie from resurrecting logout.
        session = URLSession(configuration: Self.makeConfiguration(), delegate: self, delegateQueue: nil)
        cookieLock.unlock()
        previous?.invalidateAndCancel()
        try TypeFerryKeychain.delete(cookieAccount)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let url = request.url, accepts(url) else { completionHandler(nil); return }
        completionHandler(request)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let httpResponse = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        if response.expectedContentLength > Int64(maxResponseBytes) {
            failRequest(taskIdentifier: dataTask.taskIdentifier, error: Self.failure("The backend response exceeded the byte limit."))
            dataTask.cancel()
            completionHandler(.cancel)
            return
        }
        cookieLock.lock()
        if var state = pendingRequests[dataTask.taskIdentifier] {
            state.response = httpResponse
            pendingRequests[dataTask.taskIdentifier] = state
        }
        cookieLock.unlock()
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        cookieLock.lock()
        guard var state = pendingRequests[dataTask.taskIdentifier] else { cookieLock.unlock(); return }
        if state.data.count + data.count > maxResponseBytes {
            pendingRequests.removeValue(forKey: dataTask.taskIdentifier)
            cookieLock.unlock()
            dataTask.cancel()
            state.completion(.failure(Self.failure("The backend response exceeded the byte limit.")))
            return
        }
        state.data.append(data)
        pendingRequests[dataTask.taskIdentifier] = state
        cookieLock.unlock()
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > Int64(maxDownloadBytes) || totalBytesExpectedToWrite > Int64(maxDownloadBytes) {
            failDownload(taskIdentifier: downloadTask.taskIdentifier, error: Self.failure("The download exceeded the byte limit."))
            downloadTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        cookieLock.lock()
        guard let state = pendingDownloads.removeValue(forKey: downloadTask.taskIdentifier) else {
            cookieLock.unlock()
            try? FileManager.default.removeItem(at: location)
            return
        }
        cookieLock.unlock()
        guard let response = downloadTask.response as? HTTPURLResponse,
              (200..<300).contains(response.statusCode) else {
            try? FileManager.default.removeItem(at: location)
            state.completion(.failure(Self.failure("The download failed.")))
            return
        }
        do {
            let fileSize = (try? FileManager.default.attributesOfItem(atPath: location.path)[.size] as? NSNumber)?.int64Value ?? 0
            guard fileSize <= Int64(maxDownloadBytes) else {
                try? FileManager.default.removeItem(at: location)
                state.completion(.failure(Self.failure("The download exceeded the byte limit.")))
                return
            }
            try persistCookies(session: state.session, generation: state.generation)
            let retained = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.moveItem(at: location, to: retained)
            state.completion(.success(retained))
        } catch {
            try? FileManager.default.removeItem(at: location)
            state.completion(.failure(error))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if task is URLSessionDownloadTask {
            cookieLock.lock()
            let pending = pendingDownloads.removeValue(forKey: task.taskIdentifier)
            cookieLock.unlock()
            if let pending = pending {
                pending.completion(.failure(error ?? Self.failure("The download failed.")))
            }
            return
        }
        cookieLock.lock()
        guard let state = pendingRequests.removeValue(forKey: task.taskIdentifier) else {
            cookieLock.unlock()
            return
        }
        cookieLock.unlock()
        if let error = error {
            state.completion(.failure(error))
            return
        }
        guard let response = state.response else {
            state.completion(.failure(Self.failure("The backend returned no response.")))
            return
        }
        do {
            try persistCookies(session: state.session, generation: state.generation)
            state.completion(.success((state.data, response)))
        } catch {
            state.completion(.failure(error))
        }
    }

    private func failRequest(taskIdentifier: Int, error: Error) {
        cookieLock.lock()
        let state = pendingRequests.removeValue(forKey: taskIdentifier)
        cookieLock.unlock()
        state?.completion(.failure(error))
    }

    private func failDownload(taskIdentifier: Int, error: Error) {
        cookieLock.lock()
        let state = pendingDownloads.removeValue(forKey: taskIdentifier)
        cookieLock.unlock()
        state?.completion(.failure(error))
    }

    private func snapshot() -> (URLSession, Int) {
        cookieLock.lock()
        defer { cookieLock.unlock() }
        return (session, generation)
    }

    private static func makeConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = true
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 300
        return configuration
    }

    private func persistCookies(session: URLSession, generation: Int) throws {
        cookieLock.lock()
        defer { cookieLock.unlock() }
        guard generation == self.generation else { throw Self.failure("The native session was cleared.") }
        let rows = (session.configuration.httpCookieStorage?.cookies ?? []).compactMap { cookie -> [String: Any]? in
            guard let properties = cookie.properties else { return nil }
            return Dictionary(uniqueKeysWithValues: properties.map { ($0.key.rawValue, $0.value) })
        }
        let data = try PropertyListSerialization.data(fromPropertyList: rows, format: .binary, options: 0)
        try TypeFerryKeychain.write(cookieAccount, data: data)
    }

    static func failure(_ message: String) -> NSError {
        NSError(domain: "TypeFerryNative", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    static func validateHeader(name: String, value: String) -> Bool {
        let lower = name.lowercased()
        let forbidden: Set<String> = [
            "cookie", "host", "origin", "referer", "content-length",
            "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
            "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
        ]
        if lower.isEmpty || name.utf8.count > 256 || forbidden.contains(lower)
            || lower.hasPrefix("sec-") || lower.hasPrefix("proxy-") {
            return false
        }
        let tokenPunctuation = Set("!#$%&'*+-.^_|~".unicodeScalars)
        let validName = name.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || scalar.value == 0x60
                || tokenPunctuation.contains(scalar)
        }
        let validValue = !value.unicodeScalars.contains { scalar in
            (scalar.value < 0x20 && scalar.value != 0x09) || scalar.value == 0x7F
        }
        return validName && validValue
    }
}
`
