import Foundation
import XCTest
@testable import NearbyLinkCore

final class KeyTests: XCTestCase {
    private let salt = Data(0..<16)

    func testKeyIsStandardPBKDF2HMACSHA256() {
        // known answers from an independent PBKDF2 implementation
        XCTAssertEqual(NearbyKey.derive(code: "K7Q2M", salt: salt, iterations: 150_000)?.hex,
                       "451cefc621a3c5f0eeb1d90f8328e4567d1a715f3ba541625a11356839ad39be")
        XCTAssertEqual(NearbyKey.derive(code: "k7q2mx", salt: salt, iterations: 10_000)?.hex,
                       "cc49d5bacdd5ac88318b05de7579880de67a2ceab445c0918252b9fc22809278")
    }

    func testSaltMakesKeysDiffer() {
        let other = Data(repeating: 7, count: 16)
        XCTAssertNotEqual(NearbyKey.derive(code: "ABCDEF", salt: salt, iterations: 10_000),
                          NearbyKey.derive(code: "ABCDEF", salt: other, iterations: 10_000))
    }

    func testRandomNamesUseTheIdAlphabet() {
        let name = NearbyKey.randomName(64)
        XCTAssertEqual(name.count, 64)
        XCTAssertTrue(name.allSatisfy { NearbyKey.idAlphabet.contains($0) })
    }

    func testNewCodesMatchTheConfiguredFormat() {
        var config = NearbyLinkConfig()
        config.codeAlphabet = "XYZ"
        config.codeLength = 9
        for _ in 0..<50 {
            let code = NearbyKey.newCode(config)
            XCTAssertNotNil(config.normalized(code))
        }
        XCTAssertNotNil(NearbyLinkConfig().normalized(NearbyKey.newCode(NearbyLinkConfig())))
    }
}

final class ConfigTests: XCTestCase {
    func testDefaultsAreValid() throws {
        let c = try NearbyLinkConfig().validated()
        XCTAssertEqual(c.serviceType, "_nearby-link._tcp")
        XCTAssertEqual(c.codeBits, 30, accuracy: 1e-9)
    }

    func testRejectsBadServiceTypes() {
        for bad in ["nearby._tcp", "_nearby._udp", "_._tcp", "_way-too-long-a-name._tcp", "_bad_name._tcp", "_-x._tcp"] {
            var c = NearbyLinkConfig()
            c.serviceType = bad
            XCTAssertThrowsError(try c.validated(), bad)
        }
    }

    func testRejectsWeakOrMalformedFormats() {
        var c = NearbyLinkConfig()
        c.codeAlphabet = "AAB"
        XCTAssertThrowsError(try c.validated())
        c = NearbyLinkConfig()
        c.codeAlphabet = "abc"
        XCTAssertThrowsError(try c.validated())
        c = NearbyLinkConfig()
        c.codeLength = 3
        XCTAssertThrowsError(try c.validated())
        c = NearbyLinkConfig()
        c.kdfIterations = 1000
        XCTAssertThrowsError(try c.validated())
    }

    func testNormalizesCase() {
        var c = NearbyLinkConfig()
        c.codeLength = 5
        XCTAssertEqual(c.normalized("k7q2m"), "K7Q2M")
        XCTAssertNil(c.normalized("K7Q2O"))
        XCTAssertNil(c.normalized("K7Q2MM"))
    }
}

final class PolicyTests: XCTestCase {
    func testListenerRetryBacksOffAndRejectsAfterThreeFailures() {
        var r = ListenerRetry()
        XCTAssertEqual([r.nextDelay(), r.nextDelay(), r.nextDelay(), r.nextDelay(), r.nextDelay()], [1, 2, 4, 8, 8])
        r.ready()
        XCTAssertEqual(r.nextDelay(), 1)
        XCTAssertEqual(r.failed(wasUp: true, policyDenied: false), .lost)
        XCTAssertEqual((0..<3).map { _ in r.failed(wasUp: false, policyDenied: false) }, [.retry, .retry, .retry])
        XCTAssertEqual(r.failed(wasUp: false, policyDenied: false), .reject)
        XCTAssertEqual(r.failed(wasUp: false, policyDenied: true), .retry)
    }

    func testJoinPlanTriesTheLastHostFirst() {
        let order = JoinPlan.ordered(["a", "b", "c"], name: { $0 }, salt: { _ in nil },
                                     preferName: "a", preferSalt: nil, shuffle: { _ in })
        XCTAssertEqual(order.popLastCopy(), "a")
        XCTAssertEqual(order, ["b", "c", "a"])
        XCTAssertEqual(JoinPlan.findTimeout(resuming: true), 4)
        XCTAssertEqual(JoinPlan.findTimeout(resuming: false), 12)
    }

    func testLinkPath() {
        XCTAssertTrue(LinkPath.isPeerToPeer("awdl0"))
        XCTAssertTrue(LinkPath.isPeerToPeer("llw0"))
        XCTAssertFalse(LinkPath.isPeerToPeer("en0"))
        XCTAssertFalse(LinkPath.isPeerToPeer(nil))
        XCTAssertTrue(LinkPath.wifiJoined(satisfied: true, wifiInterfaces: ["en0", "awdl0"], gateways: 1))
        XCTAssertFalse(LinkPath.wifiJoined(satisfied: true, wifiInterfaces: ["awdl0"], gateways: 1))
        XCTAssertFalse(LinkPath.wifiJoined(satisfied: true, wifiInterfaces: ["en0"], gateways: 0))
        XCTAssertTrue(LinkPath.keepBrowsing(peerToPeer: true, wifiUp: false))
        XCTAssertFalse(LinkPath.keepBrowsing(peerToPeer: true, wifiUp: true))
        XCTAssertTrue(LinkPath.includePeerToPeer(wifiUp: false, fellBack: false))
        XCTAssertFalse(LinkPath.includePeerToPeer(wifiUp: true, fellBack: false))
        XCTAssertTrue(LinkPath.includePeerToPeer(wifiUp: true, fellBack: true))
    }

    func testMigrationMovesOnceUntilAWifiLink() {
        var m = Migration()
        m.linkUp(peerToPeer: true)
        XCTAssertTrue(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true))
        XCTAssertFalse(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true))
        m.linkUp(peerToPeer: true)
        XCTAssertFalse(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true))
        m.linkUp(peerToPeer: true, hostOffWifi: true)
        XCTAssertTrue(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: true))
        m.linkUp(peerToPeer: false)
        XCTAssertFalse(m.shouldMove(peerToPeer: true, wifiUp: false, hostSeenOverWifi: true))
        XCTAssertFalse(m.shouldMove(peerToPeer: true, wifiUp: true, hostSeenOverWifi: false))
    }

    func testSameHostPrefersTheSalt() {
        XCTAssertTrue(Migration.sameHost(name: "B", salt: "s", linkedName: "A", linkedSalt: "s"))
        XCTAssertFalse(Migration.sameHost(name: "A", salt: "t", linkedName: "A", linkedSalt: "s"))
        XCTAssertTrue(Migration.sameHost(name: "A", salt: nil, linkedName: "A", linkedSalt: "s"))
        XCTAssertTrue(Migration.sameHost(name: "A", salt: nil, linkedName: nil, linkedSalt: nil))
        let b = NSObject()
        XCTAssertFalse(Migration.isCurrentBrowse(nil, nil))
        XCTAssertTrue(Migration.isCurrentBrowse(b, b))
    }

    func testPathWatchReportsRegains() {
        var p = PathWatch()
        XCTAssertFalse(p.update(true))
        XCTAssertFalse(p.update(false))
        XCTAssertTrue(p.update(true))
        XCTAssertFalse(p.update(true))
    }

    func testHandoverAdoption() {
        XCTAssertTrue(Handover.adoptable(age: 1, code: "ABCDEF", joinCode: "ABCDEF"))
        XCTAssertFalse(Handover.adoptable(age: 4, code: "ABCDEF", joinCode: "ABCDEF"))
        XCTAssertFalse(Handover.adoptable(age: 1, code: "ABCDEF", joinCode: "ABCDEG"))
        XCTAssertFalse(Handover.adoptable(age: 1, code: "", joinCode: ""))
    }

    func testAwakeReasons() {
        var a = AwakeReasons()
        a.set("link", true)
        a.set("app", true)
        a.set("link", false)
        XCTAssertTrue(a.any)
        a.set("app", false)
        XCTAssertFalse(a.any)
    }

    func testInboundGate() {
        let c = NearbyLinkConfig()
        XCTAssertNil(InboundGate.refusal(pending: 0, connected: 0, pendingFromAddress: 0, addressFailedRecently: false, config: c))
        XCTAssertEqual(InboundGate.refusal(pending: 4, connected: 0, pendingFromAddress: 0, addressFailedRecently: false, config: c), "pending")
        XCTAssertEqual(InboundGate.refusal(pending: 0, connected: 9, pendingFromAddress: 0, addressFailedRecently: false, config: c), "connected")
        XCTAssertEqual(InboundGate.refusal(pending: 2, connected: 0, pendingFromAddress: 2, addressFailedRecently: false, config: c), "address")
        XCTAssertEqual(InboundGate.refusal(pending: 0, connected: 0, pendingFromAddress: 0, addressFailedRecently: true, config: c), "spacing")
    }
}

private extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

private extension Array {
    func popLastCopy() -> Element? { last }
}
