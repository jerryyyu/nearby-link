import Foundation

// The engine's decisions that need no radio, kept pure so they are tested
// on any machine.

/// When a host's listener is made again. One that is waiting (made while
/// the Local Network alert was up, or before the network was there) has
/// nothing that wakes it, so it is made again after a backoff that doubles
/// from `first` to `max`; one that fails before it was ever up is retried
/// `failRetries` times (any number while the permission is the cause)
/// before the host's call rejects; one that fails after it was up was
/// stopped by the system, and is advertised again on the app's return.
public struct ListenerRetry {
    public static let first: TimeInterval = 1
    public static let max: TimeInterval = 8
    public static let failRetries = 3
    public enum OnFailed: Equatable { case lost, retry, reject }

    public private(set) var delay = first
    public private(set) var failures = 0

    public init() {}

    /// The wait before the next listener, doubling each time.
    public mutating func nextDelay() -> TimeInterval {
        let d = delay
        delay = min(delay * 2, Self.max)
        return d
    }

    public mutating func ready() {
        delay = Self.first
        failures = 0
    }

    public mutating func failed(wasUp: Bool, policyDenied: Bool) -> OnFailed {
        if wasUp { return .lost }
        failures += 1
        return policyDenied || failures <= Self.failRetries ? .retry : .reject
    }
}

/// How a joiner looks for its host. A resume looks for a short time and the
/// page starts the next look at once, so a network that comes back is
/// noticed within seconds; a first look keeps the longer search. The host
/// the last link went to is tried first, the rest in random order, and a
/// look starts tries until its deadline, however many fail: anyone on the
/// network can advertise hosts of the service type, and a run of them must
/// not crowd out the real one.
public enum JoinPlan {
    public static let findTimeout: TimeInterval = 12
    public static let resumeFindTimeout: TimeInterval = 4

    public static func findTimeout(resuming: Bool) -> TimeInterval {
        resuming ? resumeFindTimeout : findTimeout
    }

    /// The candidates in try order for a stack popped from its end: the last
    /// host's (by its salt, which outlives its instance name, or else by its
    /// name) last, so it is tried first; the rest shuffled.
    public static func ordered<T>(_ items: [T], name: (T) -> String?, salt: (T) -> String?,
                                  preferName: String?, preferSalt: String?,
                                  shuffle: (inout [T]) -> Void = { $0.shuffle() }) -> [T] {
        var rest: [T] = []
        var preferred: [T] = []
        for item in items {
            let isLast: Bool
            if let want = preferSalt, let have = salt(item) { isLast = have == want } else { isLast = preferName != nil && name(item) == preferName }
            if isLast { preferred.append(item) } else { rest.append(item) }
        }
        shuffle(&rest)
        return rest + preferred
    }

    /// Whether a look starts another try: before its deadline, with a slot
    /// free (a try is in flight from its key derivation to its handshake).
    public static func mayStartTry(now: TimeInterval, deadline: TimeInterval, inFlight: Int, maxInFlight: Int) -> Bool {
        now < deadline && inFlight < maxInFlight
    }
}

/// Which interface a link runs on. Peer-to-peer Wi-Fi (AWDL, "awdl0", and
/// its low-latency companion "llw0") hops channels and answers far slower
/// than the access point's Wi-Fi; with Wi-Fi off it is the only way to the
/// host. While the access point's Wi-Fi is up a look leaves peer-to-peer out
/// of both the browse and the connection, and allows it only when no host is
/// found over Wi-Fi within `wifiFirstSeconds`; with no Wi-Fi network
/// peer-to-peer is the way, from the start.
public enum LinkPath {
    public static let wifiFirstSeconds: TimeInterval = 2

    public static func isPeerToPeer(_ interfaceName: String?) -> Bool {
        guard let name = interfaceName else { return false }
        return name.hasPrefix("awdl") || name.hasPrefix("llw")
    }

    /// Whether the device has joined a Wi-Fi network: the path is usable
    /// over a Wi-Fi interface that is not peer-to-peer, with a gateway.
    public static func wifiJoined(satisfied: Bool, wifiInterfaces: [String], gateways: Int) -> Bool {
        satisfied && gateways > 0 && wifiInterfaces.contains { !isPeerToPeer($0) }
    }

    /// Whether the joiner keeps browsing once linked: on a peer-to-peer link
    /// with no Wi-Fi network, where the AWDL data path stays up only while
    /// the device still has Bonjour interest in the host. On Wi-Fi the
    /// browse stops, as it makes the radio hop to the peer-to-peer channel.
    public static func keepBrowsing(peerToPeer: Bool, wifiUp: Bool) -> Bool {
        peerToPeer && !wifiUp
    }

    /// Whether a look's browse and connections may use peer-to-peer.
    public static func includePeerToPeer(wifiUp: Bool, fellBack: Bool) -> Bool {
        !wifiUp || fellBack
    }
}

/// Moving a host link off peer-to-peer: once a link on AWDL sees the host
/// over the access point's Wi-Fi, it is remade there, once; it may move
/// again only after a link has come up over Wi-Fi, or after a link made by
/// a look that never tried Wi-Fi, so a host reachable only peer-to-peer is
/// never chased in a loop.
public struct Migration {
    /// The pause between Wi-Fi looks for a host still reached peer-to-peer.
    public static let lookAgainSeconds: TimeInterval = 10
    /// How long one Wi-Fi look for the host runs.
    public static let lookSeconds: TimeInterval = 20
    /// Distinct Wi-Fi endpoints tried after failed handovers on one
    /// peer-to-peer link before staying peer-to-peer: one spoofed
    /// advertisement cannot block a move to the real host, while a flood of
    /// them still cannot drive a handshake loop.
    public static let maxFailedEndpoints = 4
    public private(set) var done = false
    public private(set) var failedEndpoints = 0

    public init() {}

    /// `hostOffWifi`: the look that made this link found no host over Wi-Fi
    /// at all, or never tried Wi-Fi, so a later sight of it there is news,
    /// not the loop this guards against.
    public mutating func linkUp(peerToPeer: Bool, hostOffWifi: Bool = false) {
        if !peerToPeer || hostOffWifi {
            done = false
            failedEndpoints = 0
        }
    }

    public mutating func shouldMove(peerToPeer: Bool, wifiUp: Bool, hostSeenOverWifi: Bool) -> Bool {
        guard peerToPeer, wifiUp, hostSeenOverWifi, !done else { return false }
        done = true
        return true
    }

    /// A Wi-Fi handover attempt to one endpoint did not authenticate. Re-arms
    /// migration while under `maxFailedEndpoints` so another distinct endpoint
    /// can be tried; once the budget is spent, `done` stays true.
    @discardableResult
    public mutating func attemptFailed() -> Bool {
        failedEndpoints += 1
        if failedEndpoints < Self.maxFailedEndpoints {
            done = false
            return true
        }
        done = true
        return false
    }

    /// Selects the next untried Wi-Fi candidate matching the linked host and
    /// transitions migration state (`shouldMove`) in one step, recording the
    /// selected endpoint in `tried` so it is not retried after a failure.
    public mutating func selectWifiMove<Item, Endpoint: Hashable>(
        from items: [Item],
        endpoint: (Item) -> Endpoint,
        name: (Item) -> String?,
        salt: (Item) -> String?,
        isPeerToPeer: (Item) -> Bool,
        linkedName: String?,
        linkedSalt: String?,
        peerToPeer: Bool,
        wifiUp: Bool,
        tried: inout Set<Endpoint>
    ) -> Item? {
        let found = items.first { item in
            !tried.contains(endpoint(item))
                && Self.sameHost(name: name(item), salt: salt(item), linkedName: linkedName, linkedSalt: linkedSalt)
                && !isPeerToPeer(item)
        }
        guard shouldMove(peerToPeer: peerToPeer, wifiUp: wifiUp, hostSeenOverWifi: found != nil),
              let result = found else { return nil }
        tried.insert(endpoint(result))
        return result
    }

    /// Whether a timer's browser is the Wi-Fi browse still running: one
    /// already ended (released, so nil) is not, though nil === nil.
    public static func isCurrentBrowse(_ browser: AnyObject?, _ current: AnyObject?) -> Bool {
        guard let browser = browser else { return false }
        return current === browser
    }

    /// Whether a browse result is the host the link went to. The host
    /// advertises under a new instance name each time its listener is made
    /// again but keeps its salt, so the salt names the session; the name is
    /// the fallback when either salt is unknown.
    public static func sameHost(name: String?, salt: String?, linkedName: String?, linkedSalt: String?) -> Bool {
        if let salt = salt, let linkedSalt = linkedSalt { return salt == linkedSalt }
        return linkedName == nil || name == linkedName
    }
}

/// The device's network path, as NWPathMonitor reports it: `update` says
/// whether this report is a regain (satisfied after unsatisfied), when the
/// look must start over on fresh endpoints.
public struct PathWatch {
    public private(set) var satisfied: Bool?

    public init() {}

    public mutating func update(_ now: Bool) -> Bool {
        let regained = now && satisfied == false
        satisfied = now
        return regained
    }
}

/// Moving a host link off peer-to-peer, make before break: a link to the
/// host over Wi-Fi is made while the peer-to-peer one still carries, and
/// only once it is ready is the old one dropped. The page's resume, which
/// that drop starts, takes the ready link at once instead of looking from
/// scratch, if it comes within `keepSeconds` for the same code; an untaken
/// one is cancelled.
public enum Handover {
    public static let keepSeconds: TimeInterval = 3

    public static func adoptable(age: TimeInterval, code: String, joinCode: String) -> Bool {
        !code.isEmpty && code == joinCode && age >= 0 && age <= keepSeconds
    }
}

/// Why the screen must stay awake, by name: the link's own reason and any
/// the app adds. The idle timer is the system's again only when none holds.
public struct AwakeReasons: Equatable {
    public private(set) var reasons: Set<String> = []
    public init() {}
    public mutating func set(_ reason: String, _ on: Bool) {
        if on { reasons.insert(reason) } else { reasons.remove(reason) }
    }
    public var any: Bool { !reasons.isEmpty }
}

/// Seconds on a clock that only moves forward and keeps counting while the
/// device sleeps, for the engine's spacing, deadlines and away times: a
/// wall-clock step (a network time update, the user changing the time)
/// must not stretch or skip them.
public enum MonotonicClock {
    public static func now() -> TimeInterval {
        TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC)) / 1e9
    }
}
