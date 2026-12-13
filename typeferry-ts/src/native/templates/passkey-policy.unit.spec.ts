import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { PASSKEY_POLICY_SWIFT } from './passkey-policy'

describe.runIf(process.platform === 'darwin')('native passkey policy and race fence', () => {
  it('wraps template with exact extraction markers and validates RP ID, base64url, payloads, and concurrency', async () => {
    const lines = PASSKEY_POLICY_SWIFT.trimEnd().split('\n')

    expect(lines[0]).toBe('// MARK: - TypeFerryPasskeyPolicy')
    expect(lines[lines.length - 1]).toBe('// MARK: - End TypeFerryPasskeyPolicy')

    const directory = await mkdtemp(join(tmpdir(), 'typeferry-passkey-policy-'))
    const file = join(directory, 'main.swift')
    const source =
      PASSKEY_POLICY_SWIFT +
      String.raw`
precondition(TypeFerryPasskeyPolicy.configuredRpId(fromBackendOrigin: "https://example.com") == "example.com")
precondition(TypeFerryPasskeyPolicy.configuredRpId(fromBackendOrigin: "HTTPS://Example.COM/") == "example.com")
precondition(TypeFerryPasskeyPolicy.configuredRpId(fromBackendOrigin: "http://example.com") == nil)
precondition(TypeFerryPasskeyPolicy.configuredRpId(fromBackendOrigin: "https://example.com/path") == nil)
precondition(TypeFerryPasskeyPolicy.isAllowedRpId("example.com", backendOrigin: "https://example.com"))
precondition(TypeFerryPasskeyPolicy.isAllowedRpId("EXAMPLE.COM", backendOrigin: "https://example.com"))
precondition(!TypeFerryPasskeyPolicy.isAllowedRpId("evil.example", backendOrigin: "https://example.com"))
precondition(!TypeFerryPasskeyPolicy.isAllowedRpId("sub.example.com", backendOrigin: "https://example.com"))
precondition(!TypeFerryPasskeyPolicy.isAllowedRpId("example.\u{212A}om", backendOrigin: "https://example.kom"))

let sampleBytes = Data([0x00, 0xfb, 0xff, 0x10, 0x3e, 0x7f, 0x80, 0xfe])
let encoded = TypeFerryPasskeyPolicy.encodeBase64URL(sampleBytes)
precondition(!encoded.contains("+") && !encoded.contains("/") && !encoded.contains("="))
precondition(TypeFerryPasskeyPolicy.decodeBase64URL(encoded, maxBytes: 32) == sampleBytes)
precondition(TypeFerryPasskeyPolicy.decodeBase64URL("", maxBytes: 32) == nil)
precondition(TypeFerryPasskeyPolicy.decodeBase64URL("abc=", maxBytes: 32) == nil)
precondition(TypeFerryPasskeyPolicy.decodeBase64URL("ab+cd", maxBytes: 32) == nil)
precondition(TypeFerryPasskeyPolicy.decodeBase64URL("a", maxBytes: 32) == nil)
precondition(TypeFerryPasskeyPolicy.decodeBase64URL(encoded, maxBytes: 4) == nil)

let challenge = TypeFerryPasskeyPolicy.encodeBase64URL(Data(repeating: 0xAB, count: 32))
let userId = TypeFerryPasskeyPolicy.encodeBase64URL(Data("user-123".utf8))
let credId = TypeFerryPasskeyPolicy.encodeBase64URL(Data(repeating: 0x42, count: 16))

let authInput = TypeFerryPasskeyPolicy.validateAuthentication(
    rpId: "example.com",
    challenge: challenge,
    allowCredentials: [credId],
    userVerification: "required",
    backendOrigin: "https://example.com"
)
precondition(authInput != nil)
precondition(authInput?.rpId == "example.com")
precondition(authInput?.allowCredentials.count == 1)
precondition(authInput?.userVerification == .required)

precondition(
    TypeFerryPasskeyPolicy.validateAuthentication(
        rpId: "evil.example",
        challenge: challenge,
        allowCredentials: nil,
        userVerification: nil,
        backendOrigin: "https://example.com"
    ) == nil)

precondition(
    TypeFerryPasskeyPolicy.validateAuthentication(
        rpId: "example.com",
        challenge: challenge,
        allowCredentials: Array(repeating: credId, count: TypeFerryPasskeyPolicy.maximumCredentialListCount + 1),
        userVerification: nil,
        backendOrigin: "https://example.com"
    ) == nil)

let regInput = TypeFerryPasskeyPolicy.validateRegistration(
    rpId: "example.com",
    challenge: challenge,
    userId: userId,
    userName: "learner@example.com",
    excludeCredentials: [credId],
    userVerification: "preferred",
    backendOrigin: "https://example.com"
)
precondition(regInput != nil)
precondition(regInput?.userName == "learner@example.com")
precondition(regInput?.excludeCredentials.count == 1)

precondition(
    TypeFerryPasskeyPolicy.validateRegistration(
        rpId: "example.com",
        challenge: challenge,
        userId: userId,
        userName: "",
        excludeCredentials: nil,
        userVerification: nil,
        backendOrigin: "https://example.com"
    ) == nil)

let assertion = TypeFerryPasskeyPolicy.makeAssertionCredential(
    credentialID: Data(repeating: 0x11, count: 16),
    clientDataJSON: Data("{\"type\":\"webauthn.get\",\"origin\":\"https://example.com\"}".utf8),
    authenticatorData: Data(repeating: 0x22, count: 37),
    signature: Data(repeating: 0x33, count: 64),
    userHandle: Data("user-123".utf8)
)
precondition(assertion["type"] as? String == "public-key")
precondition(assertion["id"] as? String == assertion["rawId"] as? String)
precondition(assertion["authenticatorAttachment"] as? String == "platform")
let assertionResponse = assertion["response"] as? [String: Any]
precondition(assertionResponse?["clientDataJSON"] is String)
precondition(assertionResponse?["authenticatorData"] is String)
precondition(assertionResponse?["signature"] is String)
precondition(assertionResponse?["userHandle"] as? String == userId)

let assertionWithoutHandle = TypeFerryPasskeyPolicy.makeAssertionCredential(
    credentialID: Data(repeating: 0x11, count: 16),
    clientDataJSON: Data("{}".utf8),
    authenticatorData: Data(repeating: 0x22, count: 37),
    signature: Data(repeating: 0x33, count: 64),
    userHandle: Data()
)
precondition((assertionWithoutHandle["response"] as? [String: Any])?["userHandle"] == nil)

let registration = TypeFerryPasskeyPolicy.makeRegistrationCredential(
    credentialID: Data(repeating: 0x44, count: 16),
    clientDataJSON: Data("{\"type\":\"webauthn.create\",\"origin\":\"https://example.com\"}".utf8),
    attestationObject: Data(repeating: 0x55, count: 48)
)
precondition(registration["type"] as? String == "public-key")
let registrationResponse = registration["response"] as? [String: Any]
precondition(registrationResponse?["attestationObject"] is String)
precondition(registrationResponse?["transports"] as? [String] == ["internal"])

let requests = TypeFerryPasskeyRequests()
let first = requests.begin(kind: .authenticate)!
precondition(requests.allows(first))
precondition(requests.begin(kind: .register) == nil)
precondition(!requests.release(first))

final class WinnerCounter {
    private let lock = NSLock()
    private var count = 0

    func increment() {
        lock.lock()
        count += 1
        lock.unlock()
    }

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
}

let winners = WinnerCounter()
DispatchQueue.concurrentPerform(iterations: 8) { _ in
    if requests.finish(first) { winners.increment() }
}
precondition(winners.value == 1)
precondition(!requests.allows(first))
precondition(requests.release(first))
precondition(!requests.release(first))

let second = requests.begin(kind: .register)!
precondition(second != first)
precondition(!requests.allows(first))
precondition(requests.allows(second))
precondition(requests.finish(second))
precondition(requests.release(second))
`

    try {
      await writeFile(file, source)
      execFileSync('swift', [file], { timeout: 30_000, stdio: 'pipe' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 40_000)
})
