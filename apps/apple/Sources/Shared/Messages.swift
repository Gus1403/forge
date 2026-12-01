import Foundation
import ForgeCore

extension Error {
    /// What to tell the person, in the app's language.
    var forgeMessage: String {
        switch self {
        case let error as ForgeError: return error.text
        case is PairingLink.Failure: return String(localized: "That is not a Forge pairing link.")
        case let error as KeychainError: return String(localized: "The keychain did not answer (\(Int(error.status))).")
        case let error as MacHost.Failure: return error.message.isEmpty ? String(localized: "launchctl refused.") : error.message
        default: return localizedDescription
        }
    }
}

private extension ForgeError {
    var text: String {
        switch self {
        case .unpaired: return String(localized: "This device is no longer paired.")
        case .codeRejected: return String(localized: "The code is wrong, used or expired. Make a new one in Forge.")
        case .tooManyAttempts: return String(localized: "Too many attempts. Wait a minute.")
        case .badResponse: return String(localized: "Forge answered something unexpected.")
        case .unreachable: return String(localized: "Forge cannot be reached.")
        case .fileTooLarge: return String(localized: "Files can be up to 2 GB.")
        case .notAFile: return String(localized: "Folders cannot be sent. Compress it first.")
        case .server(_, "draft in composer"): return String(localized: "The thread has an unsent draft in its terminal. Open it first.")
        case .server(_, "screen blocked"): return String(localized: "The thread is waiting on a dialog. Open it first.")
        case .server(507, _): return String(localized: "Forge has no room for more files.")
        case .server(404, _): return String(localized: "The thread is not running.")
        case .server(let status, let reason): return reason.isEmpty ? String(localized: "Forge refused (\(status)).") : String(localized: "Forge refused: \(reason)")
        }
    }
}
