import AppKit
import Carbon.HIToolbox

/// A key with its modifiers, as Carbon registers it.
struct HotKey: Codable, Equatable {
    var code: UInt32
    var modifiers: UInt32
    /// The key's own letter or name, for showing it.
    var key: String

    static let standard = HotKey(code: UInt32(kVK_ANSI_F), modifiers: UInt32(optionKey | cmdKey), key: "F")

    var label: String {
        var text = ""
        if modifiers & UInt32(controlKey) != 0 { text += "⌃" }
        if modifiers & UInt32(optionKey) != 0 { text += "⌥" }
        if modifiers & UInt32(shiftKey) != 0 { text += "⇧" }
        if modifiers & UInt32(cmdKey) != 0 { text += "⌘" }
        return text + key
    }

    /// nil without ⌘, ⌥ or ⌃: a bare key would be taken from every app.
    init?(event: NSEvent) {
        var flags: UInt32 = 0
        if event.modifierFlags.contains(.control) { flags |= UInt32(controlKey) }
        if event.modifierFlags.contains(.option) { flags |= UInt32(optionKey) }
        if event.modifierFlags.contains(.command) { flags |= UInt32(cmdKey) }
        guard flags != 0 else { return nil }
        if event.modifierFlags.contains(.shift) { flags |= UInt32(shiftKey) }
        let plain = event.characters(byApplyingModifiers: [])?.uppercased() ?? ""
        let names = [kVK_Space: "Space", kVK_Return: "↩", kVK_Tab: "⇥", kVK_LeftArrow: "←", kVK_RightArrow: "→", kVK_UpArrow: "↑", kVK_DownArrow: "↓"]
        let name = names[Int(event.keyCode)] ?? plain
        guard let first = name.unicodeScalars.first, first.value >= 0x20, !(0xF700...0xF8FF).contains(first.value) else { return nil }
        self.init(code: UInt32(event.keyCode), modifiers: flags, key: name)
    }

    init(code: UInt32, modifiers: UInt32, key: String) { self.code = code; self.modifiers = modifiers; self.key = key }
}

/// Registers one shortcut for the whole Mac. No accessibility permission is needed.
@MainActor
final class HotKeyCenter: ObservableObject {
    @Published private(set) var current: HotKey?
    /// Another app has the shortcut.
    @Published private(set) var taken = false
    var pressed: () -> Void = {}
    private var reference: EventHotKeyRef?
    private var handler: EventHandlerRef?

    func start() {
        guard !ForgeEnvironment.isDemo else { current = .standard; return }
        let defaults = ForgeEnvironment.defaults
        if defaults.bool(forKey: "hotKeyOff") { return }
        let saved = defaults.data(forKey: "hotKey").flatMap { try? JSONDecoder().decode(HotKey.self, from: $0) }
        register(saved ?? .standard)
    }

    /// nil turns it off.
    func set(_ key: HotKey?) {
        ForgeEnvironment.defaults.set(key == nil, forKey: "hotKeyOff")
        if let key { ForgeEnvironment.defaults.set(try? JSONEncoder().encode(key), forKey: "hotKey") }
        register(key)
    }

    private func register(_ key: HotKey?) {
        if let reference { UnregisterEventHotKey(reference) }
        reference = nil
        taken = false
        current = key
        guard let key else { return }
        install()
        let id = EventHotKeyID(signature: OSType(0x46524745), id: 1) // "FRGE"
        taken = RegisterEventHotKey(key.code, key.modifiers, id, GetApplicationEventTarget(), 0, &reference) != noErr
    }

    private func install() {
        guard handler == nil else { return }
        var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, context in
            guard let context else { return OSStatus(eventNotHandledErr) }
            let center = Unmanaged<HotKeyCenter>.fromOpaque(context).takeUnretainedValue()
            DispatchQueue.main.async { center.pressed() }
            return noErr
        }, 1, &kind, Unmanaged.passUnretained(self).toOpaque(), &handler)
    }
}
