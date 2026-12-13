/**
 * Foundation-only passkey input, RP ID, and concurrency policy executed by Swift tests.
 */
export const PASSKEY_POLICY_SWIFT = String.raw`// MARK: - TypeFerryPasskeyPolicy
import Foundation

enum TypeFerryPasskeyCeremonyKind: Equatable {
    case authenticate
    case register
}

struct TypeFerryPasskeyCeremonyToken: Equatable {
    let kind: TypeFerryPasskeyCeremonyKind
    let generation = UUID()
}

/// Ensures only one native passkey ceremony runs at a time and fences stale or
/// duplicate delegate callbacks.
final class TypeFerryPasskeyRequests {
    private let lock = NSLock()
    private var current: TypeFerryPasskeyCeremonyToken?
    private var finishing = false

    func begin(kind: TypeFerryPasskeyCeremonyKind) -> TypeFerryPasskeyCeremonyToken? {
        lock.lock()
        defer { lock.unlock() }
        guard current == nil else { return nil }

        let token = TypeFerryPasskeyCeremonyToken(kind: kind)
        current = token
        finishing = false
        return token
    }

    func currentToken() -> TypeFerryPasskeyCeremonyToken? {
        lock.lock()
        defer { lock.unlock() }
        return current
    }

    func allows(_ token: TypeFerryPasskeyCeremonyToken) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return current == token && !finishing
    }

    func finish(_ token: TypeFerryPasskeyCeremonyToken) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard current == token, !finishing else { return false }

        finishing = true
        return true
    }

    func release(_ token: TypeFerryPasskeyCeremonyToken) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard current == token, finishing else { return false }

        current = nil
        finishing = false
        return true
    }
}

enum TypeFerryPasskeyUserVerification: String, Equatable {
    case required
    case preferred
    case discouraged
}

struct TypeFerryPasskeyAuthenticationInput: Equatable {
    let rpId: String
    let challenge: Data
    let allowCredentials: [Data]
    let userVerification: TypeFerryPasskeyUserVerification
}

struct TypeFerryPasskeyRegistrationInput: Equatable {
    let rpId: String
    let challenge: Data
    let userId: Data
    let userName: String
    let excludeCredentials: [Data]
    let userVerification: TypeFerryPasskeyUserVerification
}

enum TypeFerryPasskeyPolicy {
    static let maximumChallengeBytes = 256
    static let maximumCredentialIdBytes = 1024
    static let maximumCredentialListCount = 64
    static let maximumUserIdBytes = 64
    static let maximumUserNameBytes = 256

    /// Folds only ASCII A-Z so Unicode lookalikes (such as U+212A Kelvin sign)
    /// never match ASCII hostnames or protocol tokens.
    static func asciiLowercased(_ value: String) -> String {
        var result = ""
        result.reserveCapacity(value.utf8.count)
        for scalar in value.unicodeScalars {
            if scalar.value >= 65 && scalar.value <= 90 {
                result.unicodeScalars.append(UnicodeScalar(scalar.value + 32)!)
            } else {
                result.unicodeScalars.append(scalar)
            }
        }
        return result
    }

    static func isAsciiHost(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= 253 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 48 && v <= 57) || (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || v == 45
                || v == 46
        }
    }

    /// Derives the single permitted WebAuthn RP ID from the configured HTTPS backend origin.
    static func configuredRpId(fromBackendOrigin origin: String?) -> String? {
        guard let origin, !origin.isEmpty, let url = URL(string: origin),
              let scheme = url.scheme, asciiLowercased(scheme) == "https",
              let host = url.host, isAsciiHost(host),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/"
        else { return nil }

        return asciiLowercased(host)
    }

    static func isAllowedRpId(_ rpId: String, backendOrigin: String?) -> Bool {
        guard let expected = configuredRpId(fromBackendOrigin: backendOrigin),
              isAsciiHost(rpId)
        else { return false }

        return asciiLowercased(rpId) == expected
    }

    static func encodeBase64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func decodeBase64URL(_ value: String, maxBytes: Int) -> Data? {
        guard !value.isEmpty, maxBytes > 0 else { return nil }
        let isValidAlphabet = value.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || (v >= 48 && v <= 57) || v == 45
                || v == 95
        }
        guard isValidAlphabet else { return nil }

        let remainder = value.count % 4
        guard remainder != 1 else { return nil }

        var standard = value
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        if remainder > 0 {
            standard.append(String(repeating: "=", count: 4 - remainder))
        }

        guard let decoded = Data(base64Encoded: standard),
              !decoded.isEmpty,
              decoded.count <= maxBytes
        else { return nil }

        return decoded
    }

    static func parseUserVerification(_ value: String?) -> TypeFerryPasskeyUserVerification? {
        guard let value else { return .preferred }
        return TypeFerryPasskeyUserVerification(rawValue: value)
    }

    static func decodeCredentialIds(_ values: [String]?) -> [Data]? {
        guard let values else { return [] }
        guard values.count <= maximumCredentialListCount else { return nil }

        var decoded: [Data] = []
        decoded.reserveCapacity(values.count)
        for id in values {
            guard let data = decodeBase64URL(id, maxBytes: maximumCredentialIdBytes) else {
                return nil
            }
            decoded.append(data)
        }
        return decoded
    }

    static func validateAuthentication(
        rpId: String?,
        challenge: String?,
        allowCredentials: [String]?,
        userVerification: String?,
        backendOrigin: String?
    ) -> TypeFerryPasskeyAuthenticationInput? {
        guard let rpId, isAllowedRpId(rpId, backendOrigin: backendOrigin),
              let challenge,
              let challengeData = decodeBase64URL(challenge, maxBytes: maximumChallengeBytes),
              let allowIds = decodeCredentialIds(allowCredentials),
              let verification = parseUserVerification(userVerification)
        else { return nil }

        return TypeFerryPasskeyAuthenticationInput(
            rpId: asciiLowercased(rpId),
            challenge: challengeData,
            allowCredentials: allowIds,
            userVerification: verification
        )
    }

    static func validateRegistration(
        rpId: String?,
        challenge: String?,
        userId: String?,
        userName: String?,
        excludeCredentials: [String]?,
        userVerification: String?,
        backendOrigin: String?
    ) -> TypeFerryPasskeyRegistrationInput? {
        guard let rpId, isAllowedRpId(rpId, backendOrigin: backendOrigin),
              let challenge,
              let challengeData = decodeBase64URL(challenge, maxBytes: maximumChallengeBytes),
              let userId,
              let userIdData = decodeBase64URL(userId, maxBytes: maximumUserIdBytes),
              let userName, !userName.isEmpty, userName.utf8.count <= maximumUserNameBytes,
              !userName.contains("\0"),
              let excludeIds = decodeCredentialIds(excludeCredentials),
              let verification = parseUserVerification(userVerification)
        else { return nil }

        return TypeFerryPasskeyRegistrationInput(
            rpId: asciiLowercased(rpId),
            challenge: challengeData,
            userId: userIdData,
            userName: userName,
            excludeCredentials: excludeIds,
            userVerification: verification
        )
    }

    static func makeAssertionCredential(
        credentialID: Data,
        clientDataJSON: Data,
        authenticatorData: Data,
        signature: Data,
        userHandle: Data?
    ) -> [String: Any] {
        let encodedId = encodeBase64URL(credentialID)
        var response: [String: Any] = [
            "clientDataJSON": encodeBase64URL(clientDataJSON),
            "authenticatorData": encodeBase64URL(authenticatorData),
            "signature": encodeBase64URL(signature),
        ]
        if let userHandle, !userHandle.isEmpty {
            response["userHandle"] = encodeBase64URL(userHandle)
        }

        return [
            "id": encodedId,
            "rawId": encodedId,
            "type": "public-key",
            "response": response,
            "clientExtensionResults": [String: Any](),
            "authenticatorAttachment": "platform",
        ]
    }

    static func makeRegistrationCredential(
        credentialID: Data,
        clientDataJSON: Data,
        attestationObject: Data
    ) -> [String: Any] {
        let encodedId = encodeBase64URL(credentialID)
        let response: [String: Any] = [
            "clientDataJSON": encodeBase64URL(clientDataJSON),
            "attestationObject": encodeBase64URL(attestationObject),
            "transports": ["internal"],
        ]

        return [
            "id": encodedId,
            "rawId": encodedId,
            "type": "public-key",
            "response": response,
            "clientExtensionResults": [String: Any](),
            "authenticatorAttachment": "platform",
        ]
    }
}
// MARK: - End TypeFerryPasskeyPolicy
`