/**
 * Foundation-only origin policy, also executed by the native security tests.
 */
export const MEDIA_PERMISSION_POLICY_SWIFT = String.raw`import Foundation

struct TypeFerryMediaPolicy {
    static func isTrusted(localURL: URL, requestURL: URL, isMainFrame: Bool) -> Bool {
        guard isMainFrame, requestURL.user == nil, requestURL.password == nil,
              let localScheme = localURL.scheme?.lowercased(), !localScheme.isEmpty,
              let requestScheme = requestURL.scheme?.lowercased(), localScheme == requestScheme,
              let localHost = localURL.host?.lowercased(), !localHost.isEmpty,
              let requestHost = requestURL.host?.lowercased(), localHost == requestHost,
              !localScheme.unicodeScalars.contains(where: { $0.value < 0x21 || $0.value > 0x7E }),
              !localHost.unicodeScalars.contains(where: { $0.value < 0x21 || $0.value > 0x7E })
        else { return false }
        return effectivePort(localURL) == effectivePort(requestURL)
    }

    private static func effectivePort(_ url: URL) -> Int? {
        if let port = url.port { return port }
        switch url.scheme?.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }
}
`
