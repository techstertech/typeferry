/**
 * Native iOS Passkey bridge plugin pinned to the configured HTTPS backend origin.
 */
export const PASSKEY_PLUGIN_SWIFT = String.raw`import AuthenticationServices
import Capacitor
import UIKit
import WebKit

private enum TypeFerryPasskeyCeremonyOutcome {
    case authenticated([String: Any])
    case registered([String: Any])
    case cancelled
    case failed(String)
}

private final class TypeFerryPasskeyPendingCeremony {
    let token: TypeFerryPasskeyCeremonyToken
    let document: UUID
    let call: CAPPluginCall
    var controller: ASAuthorizationController?

    init(token: TypeFerryPasskeyCeremonyToken, document: UUID, call: CAPPluginCall) {
        self.token = token
        self.document = document
        self.call = call
    }
}

@objc(TypeFerryPasskeyPlugin)
public final class TypeFerryPasskeyPlugin: CAPPlugin, CAPBridgedPlugin,
    ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding
{
    public let identifier = "TypeFerryPasskeyPlugin"
    public let jsName = "TypeFerryPasskey"
    public let pluginMethods: [CAPPluginMethod] = ["isAvailable", "authenticate", "register"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private let requests = TypeFerryPasskeyRequests()
    private var pending: TypeFerryPasskeyPendingCeremony?
    private var document = UUID()
    private var observers: [NSObjectProtocol] = []

    public override func load() {
        observers.append(
            NotificationCenter.default.addObserver(
                forName: .capacitorDecidePolicyForNavigationAction, object: nil, queue: .main
            ) { [weak self] notification in
                guard let self, let navigation = notification.object as? WKNavigationAction,
                      navigation.sourceFrame.webView === self.webView,
                      navigation.targetFrame?.isMainFrame == true
                else { return }

                self.document = UUID()
                if let active = self.pending {
                    self.finish(active, outcome: .cancelled)
                }
            })
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    @objc public func isAvailable(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.trustedWebView() else {
                call.resolve(["available": false])
                return
            }
            if #available(iOS 16.0, *), self.configuredRpId() != nil {
                call.resolve(["available": true])
            } else {
                call.resolve(["available": false])
            }
        }
    }

    @objc public func authenticate(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.trustedWebView() else {
                call.reject("Passkey sign-in requires the local application.")
                return
            }
            guard #available(iOS 16.0, *) else {
                call.reject("Passkeys require iOS 16 or later.")
                return
            }
            guard UIApplication.shared.applicationState == .active else {
                call.reject("Bring the app to the foreground before signing in with a passkey.")
                return
            }

            let allowCredentials = call.getArray("allowCredentials")?.compactMap { $0 as? String }
            guard let input = TypeFerryPasskeyPolicy.validateAuthentication(
                rpId: call.getString("rpId"),
                challenge: call.getString("challenge"),
                allowCredentials: allowCredentials,
                userVerification: call.getString("userVerification"),
                backendOrigin: self.configuredBackendOrigin()
            ) else {
                call.reject("Invalid passkey authentication request.")
                return
            }

            guard let token = self.requests.begin(kind: .authenticate) else {
                call.reject("A passkey prompt is already active.")
                return
            }

            let ceremony = TypeFerryPasskeyPendingCeremony(token: token, document: self.document, call: call)
            self.pending = ceremony

            let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: input.rpId)
            let request = provider.createCredentialAssertionRequest(challenge: input.challenge)
            request.userVerificationPreference = self.toAppleUserVerification(input.userVerification)
            if !input.allowCredentials.isEmpty {
                request.allowedCredentials = input.allowCredentials.map {
                    ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0)
                }
            }

            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            ceremony.controller = controller
            controller.performRequests()
        }
    }

    @objc public func register(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.trustedWebView() else {
                call.reject("Passkey registration requires the local application.")
                return
            }
            guard #available(iOS 16.0, *) else {
                call.reject("Passkeys require iOS 16 or later.")
                return
            }
            guard UIApplication.shared.applicationState == .active else {
                call.reject("Bring the app to the foreground before adding a passkey.")
                return
            }

            let excludeCredentials = call.getArray("excludeCredentials")?.compactMap { $0 as? String }
            guard let input = TypeFerryPasskeyPolicy.validateRegistration(
                rpId: call.getString("rpId"),
                challenge: call.getString("challenge"),
                userId: call.getString("userId"),
                userName: call.getString("userName"),
                excludeCredentials: excludeCredentials,
                userVerification: call.getString("userVerification"),
                backendOrigin: self.configuredBackendOrigin()
            ) else {
                call.reject("Invalid passkey registration request.")
                return
            }

            guard let token = self.requests.begin(kind: .register) else {
                call.reject("A passkey prompt is already active.")
                return
            }

            let ceremony = TypeFerryPasskeyPendingCeremony(token: token, document: self.document, call: call)
            self.pending = ceremony

            let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: input.rpId)
            let request = provider.createCredentialRegistrationRequest(
                challenge: input.challenge,
                name: input.userName,
                userID: input.userId
            )
            request.userVerificationPreference = self.toAppleUserVerification(input.userVerification)
            if #available(iOS 17.4, *), !input.excludeCredentials.isEmpty {
                request.excludedCredentials = input.excludeCredentials.map {
                    ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0)
                }
            }

            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            ceremony.controller = controller
            controller.performRequests()
        }
    }

    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }

    public func authorizationController(
        controller: ASAuthorizationController,
        didCompleteWithAuthorization authorization: ASAuthorization
    ) {
        DispatchQueue.main.async {
            guard let ceremony = self.pending, ceremony.controller === controller,
                  self.requests.allows(ceremony.token)
            else { return }

            switch ceremony.token.kind {
            case .authenticate:
                guard let assertion = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion else {
                    self.finish(ceremony, outcome: .failed("Unexpected passkey authentication response."))
                    return
                }

                let payload = TypeFerryPasskeyPolicy.makeAssertionCredential(
                    credentialID: assertion.credentialID,
                    clientDataJSON: assertion.rawClientDataJSON,
                    authenticatorData: assertion.rawAuthenticatorData,
                    signature: assertion.signature,
                    userHandle: assertion.userID
                )
                self.finish(ceremony, outcome: .authenticated(payload))

            case .register:
                guard let registration = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration,
                      let attestationObject = registration.rawAttestationObject
                else {
                    self.finish(ceremony, outcome: .failed("Unexpected passkey registration response."))
                    return
                }

                let payload = TypeFerryPasskeyPolicy.makeRegistrationCredential(
                    credentialID: registration.credentialID,
                    clientDataJSON: registration.rawClientDataJSON,
                    attestationObject: attestationObject
                )
                self.finish(ceremony, outcome: .registered(payload))
            }
        }
    }

    public func authorizationController(
        controller: ASAuthorizationController,
        didCompleteWithError error: Error
    ) {
        DispatchQueue.main.async {
            guard let ceremony = self.pending, ceremony.controller === controller,
                  self.requests.allows(ceremony.token)
            else { return }

            if let authError = error as? ASAuthorizationError, authError.code == .canceled {
                self.finish(ceremony, outcome: .cancelled)
                return
            }

            let fallback =
                ceremony.token.kind == .authenticate
                ? "Passkey sign-in could not complete. Try again or use another method."
                : "Passkey registration could not complete. Try again."
            self.finish(ceremony, outcome: .failed(fallback))
        }
    }

    private func configuredBackendOrigin() -> String? {
        bridge?.config.getPluginConfig("TypeFerryNative").getString("backendOrigin")
    }

    private func configuredRpId() -> String? {
        TypeFerryPasskeyPolicy.configuredRpId(fromBackendOrigin: configuredBackendOrigin())
    }

    private func trustedWebView() -> Bool {
        guard let current = webView?.url, let local = bridge?.config.localURL else { return false }
        return TypeFerryMediaPolicy.isTrusted(localURL: local, requestURL: current, isMainFrame: true)
    }

    private func toAppleUserVerification(
        _ preference: TypeFerryPasskeyUserVerification
    ) -> ASAuthorizationPublicKeyCredentialUserVerificationPreference {
        switch preference {
        case .required: return .required
        case .preferred: return .preferred
        case .discouraged: return .discouraged
        }
    }

    private func finish(_ ceremony: TypeFerryPasskeyPendingCeremony, outcome: TypeFerryPasskeyCeremonyOutcome) {
        guard pending === ceremony, requests.finish(ceremony.token) else { return }

        let mayReturnResult = ceremony.document == document && trustedWebView()
        pending = nil
        ceremony.controller = nil
        _ = requests.release(ceremony.token)

        switch mayReturnResult ? outcome : .cancelled {
        case .authenticated(let credential):
            ceremony.call.resolve(["status": "authenticated", "credential": credential])
        case .registered(let credential):
            ceremony.call.resolve(["status": "registered", "credential": credential])
        case .cancelled:
            ceremony.call.resolve(["status": "cancelled"])
        case .failed(let message):
            ceremony.call.reject(message)
        }
    }
}
`