import Foundation
import XCTest
@testable import NearbyLinkCore

/// Two engines on this machine, over real Bonjour, TLS-PSK and WebSocket.
/// Needs a network interface with multicast DNS; set NEARBY_LINK_SKIP_LOOPBACK=1
/// to skip it where there is none.
final class LoopbackTests: XCTestCase {
    private final class Box {
        var events: [(String, [String: Any])] = []
        let lock = NSLock()
        func add(_ e: String, _ d: [String: Any]) { lock.lock(); events.append((e, d)); lock.unlock() }
        func first(_ match: @escaping (String, [String: Any]) -> Bool) -> [String: Any]? {
            lock.lock(); defer { lock.unlock() }
            return events.first(where: { match($0.0, $0.1) })?.1
        }
    }

    private func config() -> NearbyLinkConfig {
        var c = NearbyLinkConfig()
        // a type of its own per run, so other machines' sessions never interfere
        c.serviceType = "_nl-test-\(Int.random(in: 100...999))._tcp"
        c.kdfIterations = 10_000
        return c
    }

    private func wait(_ what: String, timeout: TimeInterval = 20, _ cond: () -> Bool) {
        let end = Date().addingTimeInterval(timeout)
        while !cond() && Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertTrue(cond(), "timed out waiting for \(what)")
    }

    func testHostAndJoinExchangeFramesOnlyWithTheRightCode() throws {
        if ProcessInfo.processInfo.environment["NEARBY_LINK_SKIP_LOOPBACK"] == "1" { throw XCTSkip("loopback skipped") }
        let c = config()
        let hostBox = Box(), joinBox = Box(), wrongBox = Box()
        let host = NearbyLinkEngine(config: c, hooks: NearbyLinkHooks { hostBox.add($0, $1) })
        let joiner = NearbyLinkEngine(config: c, hooks: NearbyLinkHooks { joinBox.add($0, $1) })
        let wrong = NearbyLinkEngine(config: c, hooks: NearbyLinkHooks { wrongBox.add($0, $1) })
        let code = NearbyKey.newCode(c)
        var hosted: NearbyLinkError?? = .none
        host.host(code: code) { hosted = .some($0) }
        wait("the listener") { hosted != nil }
        guard case .some(nil) = hosted else { return XCTFail("host failed: \(String(describing: hosted))") }

        // a joiner with another code finds the host but cannot finish the handshake
        var otherCode = NearbyKey.newCode(c)
        while otherCode == code { otherCode = NearbyKey.newCode(c) }
        wrong.join(code: otherCode, resume: false) { _ in }
        wait("the wrong code's notFound", timeout: 30) { wrongBox.first { e, d in e == "state" && d["state"] as? String == "notFound" } != nil }
        XCTAssertNil(wrongBox.first { e, _ in e == "peer" })
        XCTAssertNil(hostBox.first { e, d in e == "peer" && d["state"] as? String == "connected" })

        // the right code links, and frames cross both ways, in order
        joiner.join(code: code.lowercased(), resume: false) { XCTAssertNil($0) }
        wait("the host link") { joinBox.first { e, d in e == "peer" && d["state"] as? String == "connected" } != nil }
        let up = hostBox.first { e, d in e == "peer" && d["state"] as? String == "connected" }
        let peer = try XCTUnwrap(up?["peer"] as? String)
        XCTAssertNotNil(up?["device"] as? String)
        for i in 0..<5 { joiner.send(peer: "host", text: "{\"n\":\(i)}") { XCTAssertNil($0) } }
        wait("five frames") { hostBox.events.filter { $0.0 == "message" }.count == 5 }
        XCTAssertEqual(hostBox.events.filter { $0.0 == "message" }.compactMap { $0.1["text"] as? String },
                       (0..<5).map { "{\"n\":\($0)}" })
        host.send(peer: peer, text: "{\"ok\":true}") { XCTAssertNil($0) }
        wait("the answer") { joinBox.first { e, _ in e == "message" } != nil }
        XCTAssertEqual(joinBox.first { e, _ in e == "message" }?["text"] as? String, "{\"ok\":true}")

        // over the size limit is refused before it leaves
        var big: NearbyLinkError?
        joiner.send(peer: "host", text: String(repeating: "x", count: c.maxMessageBytes + 1)) { big = $0 }
        wait("the refusal") { big != nil }
        XCTAssertEqual(big?.code, .tooLarge)

        // the host ending the link reaches the joiner
        host.close(peer: peer)
        wait("the drop") { joinBox.first { e, d in e == "peer" && d["state"] as? String == "disconnected" } != nil }
        host.stop()
        joiner.stop()
        wrong.stop()
    }
}
