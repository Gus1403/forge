import LocalAuthentication

enum Unlock {
    enum Outcome { case unlocked, refused }

    /// Face ID or Touch ID, with the device's passcode or password as its own fallback. A device without any of them
    /// has nothing to check, so it opens.
    static func ask(_ reason: String) async -> Outcome {
        let context = LAContext()
        var problem: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else {
            return problem?.code == LAError.passcodeNotSet.rawValue ? .unlocked : .refused
        }
        let passed = (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
        return passed ? .unlocked : .refused
    }

    static var symbol: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        switch context.biometryType {
        case .faceID: return "faceid"
        case .touchID: return "touchid"
        default: return "lock"
        }
    }
}
