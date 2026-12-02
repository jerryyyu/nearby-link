import CommonCrypto
import Foundation
import Security

/// The session key: PBKDF2-HMAC-SHA256 over the code with the session's
/// random salt. A short code behind a fast KDF falls to an offline search of
/// one recorded handshake, so the derivation is deliberately slow, and the
/// per-session salt makes every session's key different.
public enum NearbyKey {
    public static let saltBytes = 16
    public static let keyBytes = 32
    /// The alphabet of the engine's own random names (service instances,
    /// peer and device ids): 32 symbols, so masking a byte is unbiased.
    static let idAlphabet = Array("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")

    /// The key for `code` (upper-cased first) and `salt`, or nil if the
    /// system call fails.
    public static func derive(code: String, salt: Data, iterations: UInt32) -> Data? {
        let password = Array(code.uppercased().utf8).map { Int8(bitPattern: $0) }
        let saltBytes = [UInt8](salt)
        var key = [UInt8](repeating: 0, count: keyBytes)
        let status = CCKeyDerivationPBKDF(
            CCPBKDFAlgorithm(kCCPBKDF2), password, password.count, saltBytes, saltBytes.count,
            CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), iterations, &key, key.count)
        return status == Int32(kCCSuccess) ? Data(key) : nil
    }

    public static func randomBytes(_ n: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: n)
        let ok = SecRandomCopyBytes(kSecRandomDefault, n, &bytes)
        precondition(ok == errSecSuccess, "no system randomness")
        return Data(bytes)
    }

    /// `n` random symbols of the 32-symbol id alphabet.
    public static func randomName(_ n: Int) -> String {
        String(randomBytes(n).map { idAlphabet[Int($0 & 31)] })
    }

    /// A fresh code of `config`'s format, uniform over its alphabet (bytes
    /// above the largest multiple of the alphabet's size are rejected).
    public static func newCode(_ config: NearbyLinkConfig) -> String {
        let symbols = Array(config.codeAlphabet)
        let limit = 256 - (256 % symbols.count)
        var out = ""
        while out.count < config.codeLength {
            for b in randomBytes(16) where Int(b) < limit && out.count < config.codeLength {
                out.append(symbols[Int(b) % symbols.count])
            }
        }
        return out
    }
}
