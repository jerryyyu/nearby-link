import Foundation

/// The link's fixed parameters. Both ends of a link must agree on every
/// field marked "wire": a host and a joiner that differ in any of them do
/// not find or cannot authenticate each other. They come from the app (the
/// Capacitor config, `plugins.NearbyLink`), never from the page.
public struct NearbyLinkConfig: Equatable {
    /// Wire: the Bonjour service type. It must also be listed under
    /// NSBonjourServices in the app's Info.plist, or iOS refuses to browse
    /// or advertise it (with no prompt).
    public var serviceType = "_nearby-link._tcp"
    /// Wire: the TLS pre-shared key identity.
    public var pskIdentity = "nearby-link-v1"
    /// Wire: the protocol version advertised in the TXT record (`v`). A
    /// joiner tries only hosts with its own version and reports `version`
    /// when every host it saw had another.
    public var protocolVersion = 1
    /// Wire: the symbols a code may use, printable ASCII other than space
    /// and lower case (codes are trimmed and upper-cased first).
    public var codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    /// Wire: the code's length.
    public var codeLength = 6
    /// Wire: PBKDF2-HMAC-SHA256 iterations for the key, 10,000 to
    /// 2,000,000 (a joiner derives one key per host it tries).
    public var kdfIterations: UInt32 = 150_000
    public static let kdfIterationRange: ClosedRange<UInt32> = 10_000...2_000_000
    /// Wire: the largest WebSocket message either end accepts, in bytes.
    public var maxMessageBytes = 16 * 1024
    /// A host away from the app longer than this ends its session.
    public var hostWindowSeconds: TimeInterval = 60
    /// Links the host keeps up at once.
    public var maxConnected = 9
    /// Handshakes in flight at once (host side).
    public var maxPending = 4
    /// Handshakes in flight from one remote address.
    public var maxPendingPerAddress = 2
    /// Send the engine's own log lines to the page as `debugLog` events.
    public var debugLog = false
    /// Keep the screen from locking while a session is live.
    public var keepScreenAwake = true

    public init() {}

    public enum Invalid: Error, Equatable, CustomStringConvertible {
        case serviceType, pskIdentity, protocolVersion, codeAlphabet, codeLength, kdfIterations, maxMessageBytes, limits
        public var description: String { "invalid NearbyLink config: \(self)" }
    }

    /// The config, or the first field that is out of bounds.
    public func validated() throws -> NearbyLinkConfig {
        // RFC 6763: "_" + 1-15 letters, digits and hyphens, then "._tcp"
        let name = serviceType.hasSuffix("._tcp") ? String(serviceType.dropLast(5)) : ""
        let label = name.hasPrefix("_") ? name.dropFirst() : ""
        guard (1...15).contains(label.count),
              label.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }),
              label.first != "-", label.last != "-" else { throw Invalid.serviceType }
        guard !pskIdentity.isEmpty, pskIdentity.utf8.count <= 128 else { throw Invalid.pskIdentity }
        guard (0...9999).contains(protocolVersion) else { throw Invalid.protocolVersion }
        let symbols = Array(codeAlphabet)
        guard (2...256).contains(symbols.count), Set(symbols).count == symbols.count,
              symbols.allSatisfy({ ch in
                  ch.unicodeScalars.count == 1 && (0x21...0x7E).contains(ch.unicodeScalars.first!.value) && !ch.isLowercase
              }) else { throw Invalid.codeAlphabet }
        guard (4...32).contains(codeLength) else { throw Invalid.codeLength }
        guard Self.kdfIterationRange.contains(kdfIterations) else { throw Invalid.kdfIterations }
        guard (1024...(1 << 20)).contains(maxMessageBytes) else { throw Invalid.maxMessageBytes }
        guard hostWindowSeconds > 0, maxConnected > 0, maxPending > 0, maxPendingPerAddress > 0 else { throw Invalid.limits }
        return self
    }

    /// Bits of guessing a code takes.
    public var codeBits: Double { Double(codeLength) * log2(Double(Array(codeAlphabet).count)) }

    /// The code as the key sees it (trimmed and upper-cased, as the
    /// TypeScript normalizeCode does), or nil when it is not a code of this
    /// format.
    public func normalized(_ code: String) -> String? {
        let up = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let symbols = Set(codeAlphabet)
        guard up.count == codeLength, up.allSatisfy({ symbols.contains($0) }) else { return nil }
        return up
    }
}
