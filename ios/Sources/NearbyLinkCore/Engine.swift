import Foundation
import Network
import Security

/// Why a call failed; `code` is what the page sees.
public struct NearbyLinkError: Error, CustomStringConvertible {
    public enum Code: String { case invalid, failed, stopped, tooLarge, noPeer, unavailable }
    public let code: Code
    public let message: String
    public init(_ code: Code, _ message: String) {
        self.code = code
        self.message = message
    }
    public var description: String { "\(code.rawValue): \(message)" }
}

/// What the engine needs from its host app. Every hook is called on the
/// engine's queue; the app hops to the main thread itself where it must.
public struct NearbyLinkHooks {
    /// An event for the page: "peer", "message", "state", "path",
    /// "refused" or "debugLog".
    public var emit: (_ event: String, _ data: [String: Any]) -> Void
    /// A session started (true) or ended (false): keep the screen awake.
    public var setLive: (Bool) -> Void = { _ in }
    /// The host left the app: ask the system for background time.
    public var beginBackgroundTask: () -> Void = {}
    /// The background time is no longer needed.
    public var endBackgroundTask: () -> Void = {}
    /// Opens the app's page in Settings.
    public var openSettings: () -> Void = {}

    public init(emit: @escaping (_ event: String, _ data: [String: Any]) -> Void) {
        self.emit = emit
    }
}

/// One device's nearby link: a hosted session that up to `maxConnected`
/// others join with its code, or a join. One session at a time.
///
/// Every link is TCP + TLS 1.2 with a pre-shared key derived from the code
/// (NearbyKey) + WebSocket text frames of at most `maxMessageBytes`. A
/// device without the code cannot finish the handshake. The page's
/// interface is a trust boundary: it takes a code and text only, never a
/// host, port or service type, and events carry opaque random peer and
/// device ids, never device names or addresses. All state lives on `queue`.
public final class NearbyLinkEngine {
    /// Frames this small (pings, pongs, keepalives) get no log line.
    static let quietFrameBytes = 32
    /// An inbound link must finish its handshake this soon.
    static let handshakeTimeout: TimeInterval = 5
    /// Each host the joiner tries gets this long; several are tried at once.
    static let joinHandshakeTimeout: TimeInterval = 3
    static let maxParallelTries = 4
    /// Once every host found has refused the code, a wrong code is reported
    /// after this pause unless another host appears.
    static let allFailedGrace: TimeInterval = 1
    /// After a failed handshake, that address waits this long before its
    /// next one, so each address tests at most one guess at the code per
    /// second. Other addresses are not held up by it.
    static let failedHandshakeSpacing: TimeInterval = 1

    private final class Link {
        let peer: String
        let connection: NWConnection
        /// The remote address (host side only), never sent to the page.
        let remote: String
        var ready = false
        init(peer: String, connection: NWConnection, remote: String = "") {
            self.peer = peer
            self.connection = connection
            self.remote = remote
        }
    }

    public let config: NearbyLinkConfig
    private let hooks: NearbyLinkHooks
    private let queue = DispatchQueue(label: "nearby-link.engine")
    /// Key derivations run here, never on `queue`: each is deliberately slow
    /// (tens to hundreds of milliseconds), and anyone on the network can
    /// advertise hosts that make a joiner derive one.
    private static let kdfQueue = DispatchQueue(label: "nearby-link.kdf", qos: .userInitiated, attributes: .concurrent)
    private var listener: NWListener?
    private var browser: NWBrowser?
    private var links: [String: Link] = [:]
    private var session = 0
    private var hostCompletion: ((NearbyLinkError?) -> Void)?
    /// When each remote address last failed a handshake (host side), in
    /// MonotonicClock time.
    private var failedAt: [String: TimeInterval] = [:]
    /// An opaque id per remote address for this session, so the page can
    /// tell two links from one device apart from two devices.
    private var deviceIds: [String: String] = [:]
    // host side: the session's key and salt, kept so the same session can
    // be advertised again after the system stops the listener
    private var hostSalt: Data?
    private var hostPsk: Data?
    private var needsReadvertise = false
    /// The current listener has reported ready (host side).
    private var listenerReady = false
    private var listenerRetry = ListenerRetry()
    private var listenerRetryArmed = false
    private var backgroundedAt: TimeInterval?
    // join side
    private var joinCode = ""
    private var candidates: [NWBrowser.Result] = []
    private var tried: Set<NWEndpoint> = []
    private var tries = 0
    private var attempts: [Link] = []
    /// Tries whose key is still being derived (they count against
    /// `maxParallelTries` with `attempts`).
    private var deriving = 0
    /// Bumped by every new look, so a derivation for an earlier one is dropped.
    private var look = 0
    private var findDeadline = TimeInterval.infinity
    private var candidateArrivals = 0
    /// A host answered with another protocol version (and none with this one).
    private var sawOtherVersion = false
    // permission mapping
    private var appActive = true
    private var lastBecameActive = -TimeInterval.infinity
    private var policyDenied = false
    /// Once a session reports "denied", it reports no "notFound".
    private var deniedReported = false
    private var live = false
    /// This join is a resume: short looks (JoinPlan).
    private var resuming = false
    /// The service name of the host the last link went to, across sessions.
    private var lastHostName: String?
    /// The salt in that host's TXT record, which outlives its name.
    private var lastHostSalt: String?
    private let pathMonitor = NWPathMonitor()
    private var pathWatch = PathWatch()
    /// The device has joined a Wi-Fi network, from the latest path report.
    private var wifiUp = false
    /// This look found nothing over Wi-Fi in time and allows peer-to-peer.
    private var fellBack = false
    /// This look fell back to peer-to-peer having found no host over Wi-Fi.
    private var fellBackUnseen = false
    /// The host link runs over peer-to-peer Wi-Fi.
    private var hostOverP2P = false
    private var migration = Migration()
    /// Wi-Fi endpoints already tried for a move on the current peer-to-peer
    /// host link, so a failed or spoofed endpoint is never retried.
    private var triedWifiEndpoints: Set<NWEndpoint> = []
    /// While the host link is on peer-to-peer and Wi-Fi is up: a short
    /// Wi-Fi-only browse for the same host.
    private var wifiBrowser: NWBrowser?
    /// The Wi-Fi link to the host being made while the peer-to-peer one
    /// still carries (Handover).
    private var handoverTry: Link?
    /// Bumped by every move started or cancelled, so a derivation for an
    /// earlier one is dropped.
    private var handoverSeq = 0
    /// That link, ready, waiting for the page's resume to take it. It
    /// outlives reset(): the page stops the old join before it resumes.
    private var handover: (link: Link, at: TimeInterval, code: String, name: String?, salt: String)?

    private var lookP2P: Bool { LinkPath.includePeerToPeer(wifiUp: wifiUp, fellBack: fellBack) }
    private var lookTime: TimeInterval { JoinPlan.findTimeout(resuming: resuming) }
    private var hosting: Bool { hostPsk != nil }

    public init(config: NearbyLinkConfig, hooks: NearbyLinkHooks) {
        self.config = config
        self.hooks = hooks
        pathMonitor.pathUpdateHandler = { [weak self] path in
            // on `queue`, as every other callback. The monitor reports every
            // interface change (peer-to-peer Wi-Fi comes and goes while a
            // link runs over it): only a change of whether the network is
            // usable, or of the access point's Wi-Fi, is acted on
            guard let self = self else { return }
            let satisfied = path.status == .satisfied
            let wifi = LinkPath.wifiJoined(
                satisfied: satisfied,
                wifiInterfaces: path.availableInterfaces.filter { $0.type == .wifi }.map { $0.name },
                gateways: path.gateways.count)
            guard satisfied != self.pathWatch.satisfied || wifi != self.wifiUp else { return }
            let regained = self.pathWatch.update(satisfied)
            self.wifiUp = wifi
            let names = path.availableInterfaces.map { $0.name }.joined(separator: ",")
            self.debug("path \(path.status) [\(names)] gateways \(path.gateways.count) Wi-Fi joined \(wifi)\(regained ? " (regained)" : "")")
            self.hooks.emit("path", ["satisfied": satisfied])
            if regained { self.lookAgainOnNewPath() }
            self.watchForWifiHost()
        }
        pathMonitor.start(queue: queue)
    }

    deinit {
        pathMonitor.cancel()
    }

    private func debug(_ text: @autoclosure () -> String) {
        guard config.debugLog else { return }
        hooks.emit("debugLog", ["text": text()])
    }

    // MARK: app lifecycle (call from the app's notifications)

    public func appWillResignActive() {
        queue.async {
            self.appActive = false
            self.joinPaused()
        }
    }

    public func appDidBecomeActive() {
        queue.async {
            self.appActive = true
            self.lastBecameActive = MonotonicClock.now()
            self.reportDenied()
            self.hostReturned()
            self.listenerCheck()
            self.joinResumed()
        }
    }

    public func appWillEnterForeground() {
        queue.async { self.hostReturned() }
    }

    public func appDidEnterBackground() {
        queue.async { self.hostLeft() }
    }

    // MARK: calls

    /// Advertise a session keyed by `code`; `done` runs (on the queue) once
    /// the listener is ready, or with the error that stopped it.
    public func host(code raw: String, done: @escaping (NearbyLinkError?) -> Void) {
        guard let code = config.normalized(raw) else { return done(NearbyLinkError(.invalid, "not a code of the configured format")) }
        queue.async { [self] in
            self.reset()
            self.cancelHandover()
            let session = self.session
            let salt = NearbyKey.randomBytes(NearbyKey.saltBytes)
            // settled by the listener, a failure, or the next reset (a stop
            // or another session while the key is still being derived)
            self.hostCompletion = done
            self.setLive(true)
            self.deriveKey(code: code, salt: salt) { psk in
                guard self.session == session else { return }
                guard let psk = psk else {
                    self.hostCompletion = nil
                    self.reset()
                    return done(NearbyLinkError(.failed, "key derivation failed"))
                }
                self.hostSalt = salt
                self.hostPsk = psk
                do {
                    try self.startListener(psk: psk, salt: salt)
                } catch {
                    self.hostCompletion = nil
                    self.reset()
                    done(NearbyLinkError(.failed, self.detail(error)))
                }
            }
        }
    }

    /// Start looking for the session keyed by `code`. `done` runs once the
    /// look has started; the link is up at the "peer" event for "host".
    public func join(code raw: String, resume: Bool, done: @escaping (NearbyLinkError?) -> Void) {
        guard let code = config.normalized(raw) else { return done(NearbyLinkError(.invalid, "not a code of the configured format")) }
        queue.async { [self] in
            self.reset()
            self.joinCode = code
            self.resuming = resume
            self.fellBack = false
            self.fellBackUnseen = false
            self.debug("join (\(resume ? "resume, \(JoinPlan.resumeFindTimeout) s look" : "first look"))")
            self.setLive(true)
            if resume && self.adoptHandover(code: code) { return done(nil) }
            self.startBrowse()
            self.fallBackToPeerToPeerSoon()
            done(nil)
        }
    }

    /// One text frame to `peer` ("host" on the join side).
    public func send(peer: String, text: String, done: @escaping (NearbyLinkError?) -> Void) {
        let data = Data(text.utf8)
        guard data.count <= config.maxMessageBytes else {
            return done(NearbyLinkError(.tooLarge, "message over \(config.maxMessageBytes) bytes"))
        }
        queue.async {
            guard let link = self.links[peer], link.ready else {
                self.debug("send \(peer) refused: no ready link")
                return done(NearbyLinkError(.noPeer, "no such peer"))
            }
            let meta = NWProtocolWebSocket.Metadata(opcode: .text)
            let context = NWConnection.ContentContext(identifier: "text", metadata: [meta])
            let started = DispatchTime.now().uptimeNanoseconds
            link.connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { error in
                if data.count > Self.quietFrameBytes || error != nil {
                    let ms = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6
                    self.debug("send \(peer) \(data.count) B \(error.map { "error \($0)" } ?? "ok") \(String(format: "%.0f", ms)) ms")
                }
                done(error.map { NearbyLinkError(.failed, self.detail($0)) })
            })
        }
    }

    public func close(peer: String, done: @escaping () -> Void = {}) {
        queue.async {
            self.drop(peer)
            done()
        }
    }

    public func stop(done: @escaping () -> Void = {}) {
        queue.async {
            self.reset()
            done()
        }
    }

    public func openSettings() {
        hooks.openSettings()
    }

    // MARK: Wi-Fi migration (join side)

    /// The host link runs over peer-to-peer while the access point's Wi-Fi
    /// is up: a Wi-Fi-only browse looks for the same host for
    /// `Migration.lookSeconds`, and again every `Migration.lookAgainSeconds`
    /// while the link stays on peer-to-peer. Once it is seen there, up to
    /// `Migration.maxFailedEndpoints` distinct Wi-Fi endpoints are tried
    /// make-before-break before staying peer-to-peer.
    private func watchForWifiHost() {
        guard links["host"] != nil, hostOverP2P, wifiUp, wifiBrowser == nil, !migration.done else { return }
        let params = NWParameters.tcp
        params.includePeerToPeer = false
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: config.serviceType, domain: nil), using: params)
        let session = self.session
        let name = lastHostName
        let salt = lastHostSalt
        debug("host link is peer-to-peer while Wi-Fi is up: looking for the host over Wi-Fi")
        browser.browseResultsChangedHandler = { [weak self, weak browser] results, _ in
            guard let self = self, self.session == session, self.wifiBrowser === browser else { return }
            guard let result = self.migration.selectWifiMove(
                from: Array(results),
                endpoint: { $0.endpoint },
                name: { Self.serviceName($0.endpoint) },
                salt: { Self.salt($0) },
                isPeerToPeer: { $0.interfaces.contains { LinkPath.isPeerToPeer($0.name) } },
                linkedName: name,
                linkedSalt: salt,
                peerToPeer: self.hostOverP2P,
                wifiUp: self.wifiUp,
                tried: &self.triedWifiEndpoints
            ) else { return }
            self.stopWifiBrowse()
            self.startHandover(to: result.endpoint, salt: Self.salt(result), name: Self.serviceName(result.endpoint))
        }
        wifiBrowser = browser
        browser.start(queue: queue)
        queue.asyncAfter(deadline: .now() + Migration.lookSeconds) { [weak self, weak browser] in
            guard let self = self, Migration.isCurrentBrowse(browser, self.wifiBrowser) else { return }
            self.debug("host not seen over Wi-Fi: staying peer-to-peer for now")
            self.stopWifiBrowse()
            let link = self.links["host"]
            self.queue.asyncAfter(deadline: .now() + Migration.lookAgainSeconds) { [weak self] in
                guard let self = self, self.session == session, let link = link, self.links["host"] === link else { return }
                self.watchForWifiHost()
            }
        }
    }

    /// Make the host's Wi-Fi link while the peer-to-peer one still carries;
    /// only once its handshake has finished (so the far end holds the code)
    /// is the old link dropped, and the page's resume takes the new one
    /// (join). If it cannot be made, the working peer-to-peer link stays:
    /// anyone on the Wi-Fi network can advertise the host's public salt, and
    /// a sighting that does not authenticate must not end a link that does.
    private func startHandover(to endpoint: NWEndpoint, salt: String?, name: String?) {
        guard let hostLink = links["host"] else { return }
        guard let saltText = salt, let saltData = Data(base64Encoded: saltText),
              saltData.count == NearbyKey.saltBytes else {
            handoverAttemptFailed(for: hostLink, reason: "no usable salt")
            return
        }
        handoverSeq += 1
        let seq = handoverSeq, session = self.session, code = joinCode
        if let old = handoverTry {
            old.connection.stateUpdateHandler = nil
            old.connection.cancel()
            handoverTry = nil
        }
        deriveKey(code: code, salt: saltData) { [weak self] psk in
            guard let self = self, self.session == session, self.handoverSeq == seq, self.links["host"] === hostLink else { return }
            guard let psk = psk else {
                return self.handoverAttemptFailed(for: hostLink, reason: "no key")
            }
            self.connectHandover(to: endpoint, psk: psk, hostLink: hostLink, code: code, name: name, salt: saltText)
        }
    }

    /// A handover attempt failed before authenticating: keep the live
    /// peer-to-peer link and, while within the retry cap, keep watching for
    /// another distinct Wi-Fi endpoint.
    private func handoverAttemptFailed(for hostLink: Link, reason: String?) {
        guard links["host"] === hostLink else { return }
        let suffix = reason.map { " (\($0))" } ?? ""
        if migration.attemptFailed() {
            debug("Wi-Fi link to the host not made\(suffix): staying peer-to-peer")
            watchForWifiHost()
        } else {
            debug("Wi-Fi link to the host not made\(suffix): staying peer-to-peer (retry limit reached)")
        }
    }

    private func connectHandover(to endpoint: NWEndpoint, psk: Data, hostLink: Link, code: String, name: String?, salt saltText: String) {
        let params = parameters(psk: psk)
        params.includePeerToPeer = false
        let connection = NWConnection(to: endpoint, using: params)
        let link = Link(peer: "host", connection: connection)
        handoverTry = link
        debug("moving the host link off peer-to-peer: making the Wi-Fi link first")
        connection.stateUpdateHandler = { [weak self, weak link] state in
            guard let self = self, let link = link else { return }
            switch state {
            case .ready:
                guard self.handoverTry === link, let old = self.links["host"], old === hostLink else {
                    return connection.cancel()
                }
                self.handoverTry = nil
                link.ready = true
                self.handover = (link, MonotonicClock.now(), code, name, saltText)
                self.debug("Wi-Fi link to the host ready: dropping the peer-to-peer one")
                self.drop("host")
                self.queue.asyncAfter(deadline: .now() + Handover.keepSeconds) { [weak self, weak link] in
                    guard let self = self, let link = link, self.handover?.link === link else { return }
                    self.debug("Wi-Fi link to the host not taken in \(Handover.keepSeconds) s: cancelled")
                    self.handover = nil
                    link.connection.stateUpdateHandler = nil
                    link.connection.cancel()
                }
            case .failed, .cancelled:
                if self.handoverTry === link {
                    self.handoverTry = nil
                    self.handoverAttemptFailed(for: hostLink, reason: nil)
                } else if self.handover?.link === link {
                    self.handover = nil
                } else if self.links["host"] === link {
                    self.drop("host")
                }
            default:
                break
            }
        }
        startWithTimeout(link, Self.joinHandshakeTimeout)
    }

    /// The page's resume on the same code takes the ready Wi-Fi link: it is
    /// the host link now, reported as a link that has come up.
    private func adoptHandover(code: String) -> Bool {
        guard let h = handover,
              Handover.adoptable(age: MonotonicClock.now() - h.at, code: h.code, joinCode: code) else {
            cancelHandover()
            return false
        }
        handover = nil
        let link = h.link
        links["host"] = link
        lastHostName = h.name
        lastHostSalt = h.salt
        let via = link.connection.currentPath?.availableInterfaces.first
        hostOverP2P = LinkPath.isPeerToPeer(via?.name)
        triedWifiEndpoints.removeAll()
        migration.linkUp(peerToPeer: hostOverP2P)
        debug("host link up via \(via?.name ?? "?") (the Wi-Fi link made before the move)")
        emitPeer("host", "connected", via: hostOverP2P ? "p2p" : "wifi")
        receive(link)
        watchForWifiHost()
        return true
    }

    private func cancelHandover() {
        handoverSeq += 1
        for link in [handoverTry, handover?.link].compactMap({ $0 }) {
            link.connection.stateUpdateHandler = nil
            link.connection.cancel()
        }
        handoverTry = nil
        handover = nil
    }

    private func stopWifiBrowse() {
        wifiBrowser?.browseResultsChangedHandler = nil
        wifiBrowser?.cancel()
        wifiBrowser = nil
    }

    /// No host found over Wi-Fi within LinkPath.wifiFirstSeconds: the look
    /// starts over allowing peer-to-peer.
    private func fallBackToPeerToPeerSoon() {
        guard !lookP2P else { return }
        let session = self.session
        queue.asyncAfter(deadline: .now() + LinkPath.wifiFirstSeconds) { [weak self] in
            guard let self = self, self.session == session, !self.fellBack, self.links["host"] == nil,
                  self.attempts.isEmpty, self.deriving == 0, !self.joinCode.isEmpty else { return }
            self.debug("no host over Wi-Fi in \(LinkPath.wifiFirstSeconds) s: allowing peer-to-peer")
            self.fellBack = true
            self.fellBackUnseen = self.candidateArrivals == 0
            self.lookAgainOnNewPath()
        }
    }

    /// The network came back during a look: endpoints found or tried on the
    /// old path are stale, so every try is cancelled and the look starts
    /// over with a new browser.
    private func lookAgainOnNewPath() {
        guard !joinCode.isEmpty, links["host"] == nil else { return }
        debug("look again on the new path")
        for link in attempts {
            link.connection.stateUpdateHandler = nil
            link.connection.cancel()
        }
        attempts = []
        deriving = 0
        browser?.stateUpdateHandler = nil
        browser?.browseResultsChangedHandler = nil
        browser?.cancel()
        browser = nil
        candidates = []
        tried = []
        tries = 0
        candidateArrivals = 0
        sawOtherVersion = false
        startBrowse()
    }

    // MARK: join

    /// A new browser for the current look, with the look's time from now.
    private func startBrowse() {
        look += 1
        findDeadline = MonotonicClock.now() + lookTime
        let params = NWParameters.tcp
        params.includePeerToPeer = lookP2P
        debug("browse: peer-to-peer \(lookP2P ? "allowed" : "off (Wi-Fi up)")")
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: config.serviceType, domain: nil), using: params)
        let session = self.session
        browser.stateUpdateHandler = { [weak self, weak browser] state in
            guard let self = self, self.session == session, self.browser === browser else { return }
            self.debug("browser \(state)")
            switch state {
            case .ready: self.policyDenied = false
            case .waiting(let error): self.report(error, failed: false)
            case .failed(let error): self.report(error, failed: true)
            default: break
            }
        }
        browser.browseResultsChangedHandler = { [weak self, weak browser] results, _ in
            guard let self = self, self.session == session, self.browser === browser else { return }
            self.debug("browse: \(results.count) result(s)")
            for result in results where !self.tried.contains(result.endpoint)
                && !self.candidates.contains(where: { $0.endpoint == result.endpoint }) {
                self.candidates.append(result)
                self.candidateArrivals += 1
            }
            self.tryNext()
        }
        self.browser = browser
        browser.start(queue: queue)
        let deadline = findDeadline
        queue.asyncAfter(deadline: .now() + lookTime) { [weak self] in
            guard let self = self, self.session == session, self.findDeadline == deadline else { return }
            self.checkNotFound()
        }
    }

    static func serviceName(_ endpoint: NWEndpoint) -> String? {
        if case .service(let name, _, _, _) = endpoint { return name }
        return nil
    }

    /// The salt in a result's TXT record, if it has one.
    static func salt(_ result: NWBrowser.Result) -> String? {
        if case .bonjour(let txt) = result.metadata { return txt["salt"] }
        return nil
    }

    /// Tries advertised hosts (JoinPlan: the last host first, the rest in
    /// random order) up to `maxParallelTries` at once, each for
    /// `joinHandshakeTimeout` once its key is derived; only the one whose key
    /// matches the code completes the handshake, and the rest are then
    /// cancelled. A host that stalls its handshake holds up only its own try,
    /// and tries start until the look's deadline, so hosts that fail fast
    /// cannot use the look up while the real one waits its turn.
    private func tryNext() {
        guard links["host"] == nil else { return }
        candidates = JoinPlan.ordered(candidates, name: { Self.serviceName($0.endpoint) }, salt: { Self.salt($0) },
                                      preferName: lastHostName, preferSalt: lastHostSalt)
        while JoinPlan.mayStartTry(now: MonotonicClock.now(), deadline: findDeadline,
                                   inFlight: attempts.count + deriving, maxInFlight: Self.maxParallelTries),
              let result = candidates.popLast() {
            tried.insert(result.endpoint)
            guard case .bonjour(let txt) = result.metadata else { continue }
            guard txt["v"] == "\(config.protocolVersion)" else {
                sawOtherVersion = true
                continue
            }
            guard let saltText = txt["salt"], let salt = Data(base64Encoded: saltText),
                  salt.count == NearbyKey.saltBytes else { continue }
            tries += 1
            deriving += 1
            let session = self.session, look = self.look, endpoint = result.endpoint
            deriveKey(code: joinCode, salt: salt) { [weak self] psk in
                guard let self = self, self.session == session, self.look == look else { return }
                self.deriving -= 1
                guard self.links["host"] == nil, let psk = psk else { return self.tryNext() }
                self.tryHost(endpoint, psk: psk, salt: saltText)
            }
        }
        if attempts.isEmpty && deriving == 0 { checkNotFound() }
    }

    /// The key for `code` and `salt`, derived on `kdfQueue`; `then` runs on
    /// `queue`, where the caller re-checks that its session still stands.
    private func deriveKey(code: String, salt: Data, then: @escaping (Data?) -> Void) {
        let iterations = config.kdfIterations
        Self.kdfQueue.async { [weak self] in
            let psk = NearbyKey.derive(code: code, salt: salt, iterations: iterations)
            self?.queue.async { then(psk) }
        }
    }

    private func tryHost(_ endpoint: NWEndpoint, psk: Data, salt: String) {
        let params = parameters(psk: psk)
        params.includePeerToPeer = lookP2P
        let connection = NWConnection(to: endpoint, using: params)
        let link = Link(peer: "host", connection: connection)
        attempts.append(link)
        connection.stateUpdateHandler = { [weak self, weak link] state in
            guard let self = self, let link = link else { return }
            self.debug("outbound try \(self.tries) \(state)")
            switch state {
            case .ready:
                guard self.attempts.contains(where: { $0 === link }), self.links["host"] == nil else {
                    return connection.cancel()
                }
                self.attempts.removeAll { $0 === link }
                // the other tries are hosts that are not this one
                for other in self.attempts {
                    other.connection.stateUpdateHandler = nil
                    other.connection.cancel()
                }
                self.attempts = []
                link.ready = true
                self.links["host"] = link
                self.lastHostName = Self.serviceName(endpoint)
                self.lastHostSalt = salt
                let via = connection.currentPath?.availableInterfaces.first
                self.hostOverP2P = LinkPath.isPeerToPeer(via?.name)
                self.triedWifiEndpoints.removeAll()
                // a look that did not fall back from Wi-Fi never tried it: the
                // link it made may move once Wi-Fi is back
                self.migration.linkUp(peerToPeer: self.hostOverP2P, hostOffWifi: self.fellBackUnseen || !self.fellBack)
                self.debug("host link up via \(via?.name ?? "?")\(self.hostOverP2P ? " peer-to-peer" : "")")
                if LinkPath.keepBrowsing(peerToPeer: self.hostOverP2P, wifiUp: self.wifiUp) {
                    self.debug("browse kept: peer-to-peer link with no Wi-Fi network")
                } else {
                    self.browser?.cancel()
                    self.browser = nil
                }
                self.emitPeer("host", "connected", via: self.hostOverP2P ? "p2p" : "wifi")
                self.receive(link)
                self.watchForWifiHost()
            case .waiting(let error):
                if Self.isPolicyDenied(error) { self.report(error, failed: false) }
            case .failed, .cancelled:
                if self.attempts.contains(where: { $0 === link }) {
                    self.attempts.removeAll { $0 === link }
                    self.tryNext()
                } else if self.links["host"] === link {
                    self.drop("host")
                }
            default:
                break
            }
        }
        startWithTimeout(link, Self.joinHandshakeTimeout)
    }

    /// The app left the foreground during a join, most often for the
    /// system's Local Network prompt: the page holds its look meanwhile.
    private func joinPaused() {
        guard joining else { return }
        emitState("waiting", detail: "prompt")
    }

    /// Back in the app during a join: the look's time starts over, so a slow
    /// answer to the prompt never reads as no host nearby.
    private func joinResumed() {
        guard joining else { return }
        findDeadline = MonotonicClock.now() + lookTime
        emitState("waiting", detail: "active")
        let session = self.session
        queue.asyncAfter(deadline: .now() + lookTime) { [weak self] in
            guard let self = self, self.session == session else { return }
            self.checkNotFound()
        }
        tryNext()
    }

    private var joining: Bool { !joinCode.isEmpty && browser != nil && links["host"] == nil }

    private func checkNotFound() {
        guard !deniedReported, links["host"] == nil, attempts.isEmpty, deriving == 0, browser != nil else { return }
        // while the prompt is up, or a denial is still settling, nothing is
        // reported; joinResumed starts the look's time over
        guard appActive, !policyDenied else { return }
        if MonotonicClock.now() >= findDeadline {
            return emitNotFound()
        }
        if allTriedFailed {
            // every host found refused the code: a wrong or stale code is
            // reported now unless another host appears within the grace
            let session = self.session, arrivals = candidateArrivals, tries = self.tries
            queue.asyncAfter(deadline: .now() + Self.allFailedGrace) { [weak self] in
                guard let self = self, self.session == session, self.candidateArrivals == arrivals,
                      self.tries == tries, self.allTriedFailed, !self.deniedReported else { return }
                self.emitNotFound()
            }
        }
    }

    private var allTriedFailed: Bool {
        (tries > 0 || sawOtherVersion) && candidates.isEmpty && attempts.isEmpty && deriving == 0 && links["host"] == nil && browser != nil
    }

    /// Not found; or, when the only hosts found run another protocol
    /// version, "version".
    private func emitNotFound() {
        guard !deniedReported else { return }
        browser?.cancel()
        browser = nil
        emitState(sawOtherVersion && tries == 0 ? "version" : "notFound")
    }

    // MARK: host

    /// Advertises the session under a new random instance name, with the
    /// version and salt in its TXT record; the session is unchanged, so
    /// existing links stay.
    private func startListener(psk: Data, salt: Data) throws {
        let listener = try NWListener(using: parameters(psk: psk))
        let txt = NWTXTRecord(["v": "\(config.protocolVersion)", "salt": salt.base64EncodedString()])
        listener.service = NWListener.Service(name: NearbyKey.randomName(8), type: config.serviceType, domain: nil, txtRecord: txt)
        let session = self.session
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            guard let self = self, self.session == session, let listener = listener, self.listener === listener else { return }
            self.listenerState(state)
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self = self, self.session == session else { return connection.cancel() }
            self.accept(connection)
        }
        needsReadvertise = false
        listenerReady = false
        self.listener = listener
        debug("listener start")
        listener.start(queue: queue)
    }

    private func listenerState(_ state: NWListener.State) {
        debug("listener \(state)")
        switch state {
        case .ready:
            policyDenied = false
            listenerReady = true
            listenerRetry.ready()
            hostCompletion?(nil)
            hostCompletion = nil
            emitState("ready")
        case .waiting(let error):
            // a listener made while the Local Network alert was up, or before
            // the network was there, can stay waiting with nothing to wake
            // it: it is made again until it is ready
            report(error, failed: false)
            retryListenerSoon()
        case .failed(let error):
            switch listenerRetry.failed(wasUp: hosting && hostCompletion == nil, policyDenied: Self.isPolicyDenied(error)) {
            case .lost: return listenerLost()
            case .retry:
                report(error, failed: false)
                return retryListenerSoon()
            case .reject: break
            }
            report(error, failed: true)
            hostCompletion?(NearbyLinkError(.failed, "\(error)"))
            hostCompletion = nil
        case .cancelled:
            if hosting && hostCompletion == nil { listenerLost() }
        default:
            break
        }
    }

    /// Makes the listener again after the current backoff, unless it is
    /// ready by then; the same key and salt, so the code still joins it.
    private func retryListenerSoon() {
        guard hosting, !listenerRetryArmed else { return }
        listenerRetryArmed = true
        let delay = listenerRetry.nextDelay()
        debug("listener retry in \(delay) s")
        let session = self.session
        queue.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.session == session else { return }
            self.listenerRetryArmed = false
            self.remakeListener()
        }
    }

    /// Back in the app (the Local Network alert has closed, say): a listener
    /// that is not ready is made again now.
    private func listenerCheck() {
        guard hosting, backgroundedAt == nil, !listenerReady, listener != nil else { return }
        debug("listener not ready on becoming active")
        remakeListener()
    }

    private func remakeListener() {
        guard hosting, !listenerReady, appActive, let psk = hostPsk, let salt = hostSalt else { return }
        if let old = listener {
            old.stateUpdateHandler = nil
            old.newConnectionHandler = nil
            old.cancel()
            listener = nil
        }
        do {
            try startListener(psk: psk, salt: salt)
        } catch {
            debug("listener remake failed: \(error)")
            retryListenerSoon()
        }
    }

    /// The system stopped advertising a session that was up (it does so
    /// when the app leaves the foreground); it is advertised again when the
    /// app returns.
    private func listenerLost() {
        listenerReady = false
        listener?.stateUpdateHandler = nil
        listener?.cancel()
        listener = nil
        needsReadvertise = true
        emitState("waiting", detail: "background")
        // a failure that lands after the app is already back in the
        // foreground has no return notification still to come: advertise
        // again from here
        guard appActive, backgroundedAt == nil else { return }
        let session = self.session
        queue.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self = self, self.session == session, self.hosting, self.appActive, self.needsReadvertise else { return }
            self.hostReturned()
        }
    }

    /// A host leaving the app keeps its listener and links while the system
    /// allows, under a background task.
    private func hostLeft() {
        guard hosting else { return }
        backgroundedAt = MonotonicClock.now()
        hooks.beginBackgroundTask()
    }

    /// Back in the app: a host away longer than `hostWindowSeconds` ends its
    /// session; otherwise a session the system stopped is advertised again
    /// with the same key and salt, so the same code still joins it.
    private func hostReturned() {
        hooks.endBackgroundTask()
        guard hosting else { return }
        let awayAt = backgroundedAt
        backgroundedAt = nil
        if let awayAt = awayAt, MonotonicClock.now() - awayAt > config.hostWindowSeconds {
            reset()
            return emitState("ended")
        }
        guard listener == nil || needsReadvertise, let psk = hostPsk, let salt = hostSalt else { return }
        if let old = listener {
            old.stateUpdateHandler = nil
            old.cancel()
            listener = nil
        }
        do {
            try startListener(psk: psk, salt: salt)
        } catch {
            needsReadvertise = true
            emitState("failed", detail: detail(error))
        }
    }

    /// The remote address of an inbound connection, as a key; never sent
    /// to the page.
    static func remoteAddress(_ endpoint: NWEndpoint) -> String {
        if case .hostPort(let host, _) = endpoint { return "\(host)" }
        return "\(endpoint)"
    }

    /// Inbound limits: each failed handshake tests one guess at the code, so
    /// an address that failed waits before its next one, and handshakes in
    /// flight are capped overall and per address. Nothing one address does
    /// holds up another's join.
    private func accept(_ connection: NWConnection) {
        let remote = Self.remoteAddress(connection.endpoint)
        let pending = links.values.filter { !$0.ready }
        let connected = links.count - pending.count
        let now = MonotonicClock.now()
        failedAt = failedAt.filter { now - $0.value < Self.failedHandshakeSpacing }
        let refusal = InboundGate.refusal(
            pending: pending.count, connected: connected,
            pendingFromAddress: pending.filter({ $0.remote == remote }).count,
            addressFailedRecently: failedAt[remote] != nil, config: config)
        if let refusal = refusal {
            debug("inbound refused: \(refusal)")
            emitRefused(refusal)
            return connection.cancel()
        }
        var peer = NearbyKey.randomName(12)
        while links[peer] != nil || peer == "host" { peer = NearbyKey.randomName(12) }
        let link = Link(peer: peer, connection: connection, remote: remote)
        links[peer] = link
        connection.stateUpdateHandler = { [weak self, weak link] state in
            guard let self = self, let link = link, self.links[link.peer] === link else { return }
            self.debug("inbound \(link.peer) \(state)")
            switch state {
            case .ready:
                let others = self.links.values.filter { $0.ready }.count
                guard others < self.config.maxConnected else {
                    self.emitRefused("connected")
                    return self.drop(link.peer)
                }
                link.ready = true
                self.emitPeer(link.peer, "connected", device: self.deviceId(link.remote))
                self.receive(link)
            case .failed, .cancelled:
                if !link.ready { self.failedAt[link.remote] = MonotonicClock.now() }
                self.drop(link.peer)
            default:
                break
            }
        }
        startWithTimeout(link, Self.handshakeTimeout)
    }

    private func deviceId(_ remote: String) -> String {
        if let id = deviceIds[remote] { return id }
        var id = NearbyKey.randomName(12)
        while deviceIds.values.contains(id) { id = NearbyKey.randomName(12) }
        deviceIds[remote] = id
        return id
    }

    // MARK: links

    private func startWithTimeout(_ link: Link, _ timeout: TimeInterval) {
        link.connection.start(queue: queue)
        queue.asyncAfter(deadline: .now() + timeout) { [weak link] in
            guard let link = link, !link.ready else { return }
            link.connection.cancel()
        }
    }

    private func receive(_ link: Link) {
        link.connection.receiveMessage { [weak self, weak link] content, context, isComplete, error in
            guard let self = self, let link = link, self.links[link.peer] === link else { return }
            if let error = error {
                self.debug("recv \(link.peer) error \(error)")
                return self.drop(link.peer)
            }
            let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            switch meta?.opcode {
            case .text?:
                // a whole message within the limit, or the link ends
                guard isComplete, let content = content, content.count <= self.config.maxMessageBytes,
                      let text = String(data: content, encoding: .utf8) else {
                    return self.drop(link.peer)
                }
                if content.count > Self.quietFrameBytes { self.debug("recv \(link.peer) \(content.count) B") }
                self.hooks.emit("message", ["peer": link.peer, "text": text])
            case .ping?, .pong?:
                break
            default:
                // binary, continuation and close frames end the link
                return self.drop(link.peer)
            }
            self.receive(link)
        }
    }

    private func drop(_ peer: String) {
        guard let link = links.removeValue(forKey: peer) else { return }
        debug("drop \(peer)\(link.ready ? "" : " (not ready)")")
        link.connection.stateUpdateHandler = nil
        link.connection.cancel()
        if link.ready { emitPeer(peer, "disconnected") }
    }

    /// Ends every session; callbacks from an earlier session are ignored.
    private func reset() {
        session += 1
        look += 1
        listener?.stateUpdateHandler = nil
        listener?.newConnectionHandler = nil
        listener?.cancel()
        listener = nil
        browser?.stateUpdateHandler = nil
        browser?.browseResultsChangedHandler = nil
        browser?.cancel()
        browser = nil
        for link in attempts {
            link.connection.stateUpdateHandler = nil
            link.connection.cancel()
        }
        attempts = []
        deriving = 0
        for link in links.values {
            link.connection.stateUpdateHandler = nil
            link.connection.cancel()
        }
        links = [:]
        hostCompletion?(NearbyLinkError(.stopped, "stopped"))
        hostCompletion = nil
        candidates = []
        tried = []
        tries = 0
        sawOtherVersion = false
        failedAt = [:]
        deviceIds = [:]
        joinCode = ""
        resuming = false
        fellBack = false
        fellBackUnseen = false
        hostOverP2P = false
        triedWifiEndpoints.removeAll()
        stopWifiBrowse()
        // a ready Wi-Fi link made for a move stays for the page's resume
        // (it expires on its own); one still being made ends here
        handoverTry?.connection.stateUpdateHandler = nil
        handoverTry?.connection.cancel()
        handoverTry = nil
        findDeadline = .infinity
        candidateArrivals = 0
        policyDenied = false
        deniedReported = false
        hostSalt = nil
        hostPsk = nil
        needsReadvertise = false
        listenerReady = false
        listenerRetry = ListenerRetry()
        listenerRetryArmed = false
        backgroundedAt = nil
        hooks.endBackgroundTask()
        setLive(false)
    }

    // MARK: protocol stack

    /// TCP + TLS 1.2 (TLS_PSK_WITH_AES_128_GCM_SHA256 only, keyed by `psk`
    /// under the configured identity) + WebSocket.
    func parameters(psk: Data) -> NWParameters {
        Self.parameters(psk: psk, identity: config.pskIdentity, maxMessageBytes: config.maxMessageBytes)
    }

    public static func parameters(psk: Data, identity: String, maxMessageBytes: Int) -> NWParameters {
        let tls = NWProtocolTLS.Options()
        let sec = tls.securityProtocolOptions
        let key = psk.withUnsafeBytes { DispatchData(bytes: $0) }
        let id = Data(identity.utf8).withUnsafeBytes { DispatchData(bytes: $0) }
        sec_protocol_options_add_pre_shared_key(sec, key as __DispatchData, id as __DispatchData)
        sec_protocol_options_append_tls_ciphersuite(sec, tls_ciphersuite_t(rawValue: UInt16(TLS_PSK_WITH_AES_128_GCM_SHA256))!)
        sec_protocol_options_set_min_tls_protocol_version(sec, .TLSv12)
        sec_protocol_options_set_max_tls_protocol_version(sec, .TLSv12)
        let tcp = NWProtocolTCP.Options()
        tcp.enableKeepalive = true
        // frames are small and someone usually waits on each one
        tcp.noDelay = true
        let params = NWParameters(tls: tls, tcp: tcp)
        params.includePeerToPeer = true
        params.serviceClass = .responsiveData
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = maxMessageBytes
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        return params
    }

    // MARK: states and events

    static func isPolicyDenied(_ error: NWError) -> Bool {
        if case .dns(let code) = error { return code == DNSServiceErrorType(kDNSServiceErr_PolicyDenied) }
        return false
    }

    /// The network-down codes; Wi-Fi on with no access point must not match.
    static func wifiOff(_ error: NWError) -> Bool {
        if case .posix(let code) = error { return code == .ENETDOWN || code == .ENETUNREACH }
        return false
    }

    private func report(_ error: NWError, failed: Bool) {
        debug("error (\(failed ? "failed" : "waiting")): \(error.debugDescription)")
        if Self.isPolicyDenied(error) {
            policyDenied = true
            return reportDenied()
        }
        if Self.wifiOff(error) { return emitState("wifiOff") }
        if failed { emitState("failed", detail: detail(error)) } else { emitState("waiting") }
    }

    /// An error as the page sees it: a coarse kind and code (the system's
    /// own description, which may name interfaces or addresses, only with
    /// `debugLog` on).
    private func detail(_ error: Error) -> String {
        if config.debugLog { return "\(error)" }
        guard let error = error as? NWError else { return "error" }
        switch error {
        case .posix(let code): return "posix \(code.rawValue)"
        case .dns(let code): return "dns \(code)"
        case .tls(let code): return "tls \(code)"
        default: return "network"
        }
    }

    /// The system's Local Network alert makes the app resign active and the
    /// browser or listener reports PolicyDenied while it is on screen, so
    /// the denial counts only once it persists about 1 s after the app is
    /// active.
    private func reportDenied() {
        guard policyDenied, appActive else { return }
        let settle = lastBecameActive + 1 - MonotonicClock.now()
        if settle > 0 {
            let session = self.session
            queue.asyncAfter(deadline: .now() + settle) { [weak self] in
                guard let self = self, self.session == session else { return }
                self.reportDenied()
            }
            return
        }
        policyDenied = false
        deniedReported = true
        emitState("denied")
    }

    /// An inbound link refused before the page heard of it, by which limit
    /// (never its address).
    private func emitRefused(_ reason: String) {
        hooks.emit("refused", ["reason": reason])
    }

    private func emitState(_ state: String, detail: String? = nil) {
        var data: [String: Any] = ["state": state]
        if let detail = detail { data["detail"] = detail }
        hooks.emit("state", data)
    }

    private func emitPeer(_ peer: String, _ state: String, device: String? = nil, via: String? = nil) {
        var data: [String: Any] = ["peer": peer, "state": state]
        if let device = device { data["device"] = device }
        if let via = via { data["via"] = via }
        hooks.emit("peer", data)
    }

    private func setLive(_ on: Bool) {
        guard on != live else { return }
        live = on
        hooks.setLive(on)
    }
}

/// Which inbound handshake the host refuses before it starts, by reason.
public enum InboundGate {
    public static func refusal(pending: Int, connected: Int, pendingFromAddress: Int,
                               addressFailedRecently: Bool, config: NearbyLinkConfig) -> String? {
        if pending >= config.maxPending { return "pending" }
        if connected >= config.maxConnected { return "connected" }
        if pendingFromAddress >= config.maxPendingPerAddress { return "address" }
        if addressFailedRecently { return "spacing" }
        return nil
    }
}

#if DEBUG
/// Test seams: a join's state without a radio. Internal, for @testable
/// tests only, and absent from release builds.
extension NearbyLinkEngine {
    /// A ready host link on `connection`, as a join leaves one, for `code`.
    func testHostLink(code: String, connection: NWConnection) {
        queue.sync {
            joinCode = code
            let link = Link(peer: "host", connection: connection)
            link.ready = true
            links["host"] = link
        }
    }

    /// A move of the host link to `endpoint`, as a Wi-Fi sighting starts one.
    func testHandover(to endpoint: NWEndpoint, salt: String?) {
        queue.async { self.startHandover(to: endpoint, salt: salt, name: nil) }
    }

    var testHasHostLink: Bool { queue.sync { links["host"] != nil } }
    var testHasReadyHandover: Bool { queue.sync { handover != nil } }
    var testMigrationDone: Bool { queue.sync { migration.done } }
}
#endif
