import Foundation
import XCTest
@testable import NearbyLinkCore

final class KeyDerivationQueueTests: XCTestCase {
    /// The key is derived off the engine's queue: a host's slow derivation
    /// does not hold up the engine's other calls (or a live link's frames).
    func testHostKeyDerivationDoesNotBlockTheEngine() throws {
        var c = NearbyLinkConfig()
        c.kdfIterations = 2_000_000
        c.serviceType = "_nl-kdf-\(Int.random(in: 100...999))._tcp"
        let started = Date()
        _ = NearbyKey.derive(code: "ABCDEF", salt: Data(0..<16), iterations: c.kdfIterations)
        let deriveTime = Date().timeIntervalSince(started)
        if deriveTime < 0.1 { throw XCTSkip("derivation too fast here (\(deriveTime) s) to tell") }

        let engine = NearbyLinkEngine(config: c, hooks: NearbyLinkHooks { _, _ in })
        var hosted = false
        let asked = Date()
        engine.host(code: "ABCDEF") { _ in hosted = true }
        var answeredAt: Date?
        engine.close(peer: "nobody") { answeredAt = Date() }
        let end = Date().addingTimeInterval(deriveTime * 3 + 2)
        while answeredAt == nil && Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        let waited = try XCTUnwrap(answeredAt).timeIntervalSince(asked)
        XCTAssertLessThan(waited, deriveTime / 2, "the engine waited \(waited) s behind a \(deriveTime) s derivation")
        engine.stop()
        let stopEnd = Date().addingTimeInterval(deriveTime * 3 + 2)
        while !hosted && Date() < stopEnd { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        XCTAssertTrue(hosted)
    }
}

final class ReviewConfigTests: XCTestCase {
    func testBoundsTheKeyDerivationCost() {
        var c = NearbyLinkConfig()
        c.kdfIterations = 2_000_000
        XCTAssertNoThrow(try c.validated())
        c.kdfIterations = 2_000_001
        XCTAssertThrowsError(try c.validated())
        c.kdfIterations = 9_999
        XCTAssertThrowsError(try c.validated())
    }

    func testAlphabetIsPrintableNonSpaceASCII() {
        for bad in ["ABC\u{1}D", "ABC\u{7F}", "ABC D", "ABCÉ"] {
            var c = NearbyLinkConfig()
            c.codeAlphabet = bad
            XCTAssertThrowsError(try c.validated(), bad.debugDescription)
        }
        var c = NearbyLinkConfig()
        c.codeAlphabet = "!#$%&*+-="
        XCTAssertNoThrow(try c.validated())
    }

    func testNormalizationTrimsLikeTheTypeScript() {
        var c = NearbyLinkConfig()
        c.codeLength = 5
        XCTAssertEqual(c.normalized("  k7q2m\n"), "K7Q2M")
    }
}

final class JoinOrderTests: XCTestCase {
    private struct R { let name: String; let salt: String? }

    /// Popped from the end: the host the last link went to, matched by its
    /// salt (it outlives the instance name), is tried first.
    func testTheLastHostIsTriedFirstEvenUnderANewName() {
        let items = [R(name: "real", salt: "S1"), R(name: "f1", salt: "x"), R(name: "f2", salt: "y")]
        let order = JoinPlan.ordered(items, name: { $0.name }, salt: { $0.salt },
                                     preferName: "old-name", preferSalt: "S1", shuffle: { _ in })
        XCTAssertEqual(order.last?.name, "real")
    }

    /// The rest are shuffled, so hosts advertised after the real one cannot
    /// always be tried ahead of it.
    func testTheRestAreShuffledNotNewestFirst() {
        let items = (0..<9).map { R(name: "h\($0)", salt: nil) }
        let order = JoinPlan.ordered(items, name: { $0.name }, salt: { $0.salt },
                                     preferName: nil, preferSalt: nil, shuffle: { $0.reverse() })
        XCTAssertEqual(order.map { $0.name }, (0..<9).reversed().map { "h\($0)" })
        var seen = Set<String>()
        for _ in 0..<50 {
            let o = JoinPlan.ordered(items, name: { $0.name }, salt: { $0.salt }, preferName: nil, preferSalt: nil)
            seen.insert(o.last!.name)
        }
        XCTAssertGreaterThan(seen.count, 1)
    }

    /// A look stops starting tries only at its deadline: a run of hosts that
    /// fail fast cannot end it while others are still untried.
    func testALookKeepsTryingUntilItsDeadline() {
        XCTAssertTrue(JoinPlan.mayStartTry(now: 5, deadline: 12, inFlight: 0, maxInFlight: 4))
        XCTAssertFalse(JoinPlan.mayStartTry(now: 5, deadline: 12, inFlight: 4, maxInFlight: 4))
        XCTAssertFalse(JoinPlan.mayStartTry(now: 12, deadline: 12, inFlight: 0, maxInFlight: 4))
    }
}

final class MonotonicTests: XCTestCase {
    func testMonotonicTimeAdvances() {
        let a = MonotonicClock.now()
        Thread.sleep(forTimeInterval: 0.02)
        XCTAssertGreaterThan(MonotonicClock.now() - a, 0.015)
    }
}

final class MigrationRetryTests: XCTestCase {
    func testFailedHandoversRetryUpToTheCapAndThenStop() {
        var m = Migration()
        m.linkUp(peerToPeer: true, hostOffWifi: true)
        for attempt in 1..<Migration.maxFailedEndpoints {
            XCTAssertTrue(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true), "attempt \(attempt)")
            XCTAssertTrue(m.done)
            XCTAssertTrue(m.attemptFailed(), "should re-arm after failure \(attempt)")
            XCTAssertFalse(m.done)
        }
        XCTAssertTrue(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true))
        XCTAssertFalse(m.attemptFailed(), "must stop once maxFailedEndpoints is reached")
        XCTAssertTrue(m.done)
        XCTAssertFalse(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true))

        // a fresh Wi-Fi link resets the budget
        m.linkUp(peerToPeer: false)
        XCTAssertEqual(m.failedEndpoints, 0)
        XCTAssertFalse(m.done)
    }

    func testBrowseSelectionSkipsFailedEndpointPicksNewAndStopsAtCap() {
        struct Sighting: Equatable {
            let id: String
            let name: String
            let salt: String
            let p2p: Bool
        }
        var m = Migration()
        m.linkUp(peerToPeer: true, hostOffWifi: true)
        var tried: Set<String> = []
        let pick: ([Sighting]) -> Sighting? = { items in
            m.selectWifiMove(
                from: items,
                endpoint: { $0.id },
                name: { $0.name },
                salt: { $0.salt },
                isPeerToPeer: { $0.p2p },
                linkedName: "host",
                linkedSalt: "S1",
                peerToPeer: true,
                wifiUp: true,
                tried: &tried
            )
        }

        let e1 = Sighting(id: "e1", name: "spoof-1", salt: "S1", p2p: false)
        let e2 = Sighting(id: "e2", name: "real", salt: "S1", p2p: false)
        let p2pOnly = Sighting(id: "p2p", name: "host", salt: "S1", p2p: true)
        let wrongSalt = Sighting(id: "other", name: "other", salt: "S2", p2p: false)

        // First sighting: ignores P2P and wrong-salt items, picks e1, marks it tried and arms move.
        XCTAssertEqual(pick([p2pOnly, wrongSalt, e1]), e1)
        XCTAssertTrue(m.done)
        XCTAssertEqual(tried, ["e1"])

        // While e1's move is in flight, no second move starts.
        XCTAssertNil(pick([e1, e2]))

        // After e1 fails: presenting e1 alone triggers no repeat handshake; presenting [e1, e2] picks e2 once.
        XCTAssertTrue(m.attemptFailed())
        XCTAssertNil(pick([e1]))
        XCTAssertEqual(pick([e1, e2]), e2)
        XCTAssertTrue(m.done)
        XCTAssertEqual(tried, ["e1", "e2"])

        // Exhaust the remaining cap (failures 2, 3, 4); a 5th distinct endpoint is suppressed.
        XCTAssertTrue(m.attemptFailed())
        let e3 = Sighting(id: "e3", name: "spoof-3", salt: "S1", p2p: false)
        XCTAssertEqual(pick([e1, e2, e3]), e3)
        XCTAssertTrue(m.attemptFailed())
        let e4 = Sighting(id: "e4", name: "spoof-4", salt: "S1", p2p: false)
        XCTAssertEqual(pick([e1, e2, e3, e4]), e4)
        XCTAssertFalse(m.attemptFailed())
        XCTAssertTrue(m.done)
        let e5 = Sighting(id: "e5", name: "real-late", salt: "S1", p2p: false)
        XCTAssertNil(pick([e5]))
    }
}
