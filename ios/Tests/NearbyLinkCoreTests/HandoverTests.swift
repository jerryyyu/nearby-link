import Foundation
import Network
import XCTest
@testable import NearbyLinkCore

/// A move of a working host link to Wi-Fi that cannot be made keeps the
/// link: someone on the Wi-Fi network who echoes the host's public salt, but
/// does not hold the code, must not be able to end it. Runs on loopback
/// TCP, with no Bonjour.
final class HandoverTests: XCTestCase {
    private final class Box {
        private var events: [(String, [String: Any])] = []
        private let lock = NSLock()
        func add(_ e: String, _ d: [String: Any]) { lock.lock(); events.append((e, d)); lock.unlock() }
        func any(_ match: (String, [String: Any]) -> Bool) -> Bool {
            lock.lock(); defer { lock.unlock() }
            return events.contains { match($0.0, $0.1) }
        }
    }

    private func wait(_ timeout: TimeInterval, _ cond: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while !cond() && Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
        return cond()
    }

    private func engine(_ box: Box) -> NearbyLinkEngine {
        var c = NearbyLinkConfig()
        c.kdfIterations = 10_000
        c.debugLog = true
        return NearbyLinkEngine(config: c, hooks: NearbyLinkHooks { box.add($0, $1) })
    }

    private let disconnected: (String, [String: Any]) -> Bool = { e, d in e == "peer" && d["state"] as? String == "disconnected" }

    func testABadSaltKeepsThePeerToPeerLink() {
        let box = Box()
        let joiner = engine(box)
        let old = NWConnection(host: "127.0.0.1", port: 9, using: .tcp)
        joiner.testHostLink(code: "ABCDEF", connection: old)
        joiner.testHandover(to: .hostPort(host: "127.0.0.1", port: 9), salt: "not base64 at all")
        _ = wait(1) { box.any(disconnected) }
        XCTAssertFalse(box.any(disconnected))
        XCTAssertTrue(joiner.testHasHostLink)
        joiner.stop()
    }

    func testAFailedHandshakeKeepsThePeerToPeerLink() throws {
        // a listener that echoes the salt but holds another key
        let rogueKey = NearbyKey.randomBytes(NearbyKey.keyBytes)
        let config = NearbyLinkConfig()
        let rogue = try NWListener(using: NearbyLinkEngine.parameters(psk: rogueKey, identity: config.pskIdentity,
                                                                      maxMessageBytes: config.maxMessageBytes))
        let queue = DispatchQueue(label: "rogue")
        var port: NWEndpoint.Port?
        rogue.stateUpdateHandler = { if case .ready = $0 { port = rogue.port } }
        rogue.newConnectionHandler = { $0.start(queue: queue) }
        rogue.start(queue: queue)
        XCTAssertTrue(wait(5) { port != nil }, "rogue listener")
        defer { rogue.cancel() }

        let box = Box()
        let joiner = engine(box)
        let old = NWConnection(host: "127.0.0.1", port: 9, using: .tcp)
        joiner.testHostLink(code: "ABCDEF", connection: old)
        let salt = NearbyKey.randomBytes(NearbyKey.saltBytes).base64EncodedString()
        joiner.testHandover(to: .hostPort(host: "127.0.0.1", port: port!), salt: salt)
        let settled = wait(10) {
            box.any(disconnected) || box.any { e, d in e == "debugLog" && (d["text"] as? String)?.contains("not made") == true }
        }
        XCTAssertTrue(settled, "the handover attempt never ended")
        XCTAssertFalse(box.any(disconnected))
        XCTAssertTrue(joiner.testHasHostLink)
        joiner.stop()
    }
}
