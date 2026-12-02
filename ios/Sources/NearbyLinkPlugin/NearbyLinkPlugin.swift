#if canImport(UIKit) && canImport(Capacitor)
import Capacitor
import Foundation
#if canImport(NearbyLinkCore)
import NearbyLinkCore
#endif
import UIKit

/// One idle-timer switch for every reason to keep the screen awake, so one
/// reason ending does not let the device lock while another still holds.
/// Apps that keep the screen awake for their own reasons should set them
/// here too, rather than writing `isIdleTimerDisabled` directly.
public enum NearbyLinkScreenAwake {
    private static var reasons = AwakeReasons()

    public static func set(_ reason: String, _ on: Bool) {
        let apply = {
            reasons.set(reason, on)
            UIApplication.shared.isIdleTimerDisabled = reasons.any
        }
        if Thread.isMainThread { apply() } else { DispatchQueue.main.async(execute: apply) }
    }
}

/// The Capacitor face of NearbyLinkEngine. JS sees it as `NearbyLink`.
/// Its config (service type, version, key identity, code format, limits)
/// is read from the app's Capacitor config under `plugins.NearbyLink`, never
/// from the page.
@objc(NearbyLinkPlugin)
public class NearbyLinkPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NearbyLinkPlugin"
    public let jsName = "NearbyLink"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "capabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "host", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "join", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise)
    ]

    private var engine: NearbyLinkEngine?
    private var configError: String?
    private var observers: [NSObjectProtocol] = []
    /// Main thread only.
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid

    override public func load() {
        do {
            let config = try readConfig().validated()
            engine = NearbyLinkEngine(config: config, hooks: makeHooks(config))
        } catch {
            configError = "\(error)"
            CAPLog.print("NearbyLink: \(error)")
            return
        }
        observe(UIApplication.willResignActiveNotification) { $0.appWillResignActive() }
        observe(UIApplication.didBecomeActiveNotification) { $0.appDidBecomeActive() }
        observe(UIApplication.willEnterForegroundNotification) { $0.appWillEnterForeground() }
        observe(UIApplication.didEnterBackgroundNotification) { $0.appDidEnterBackground() }
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    private func readConfig() -> NearbyLinkConfig {
        let c = getConfig()
        var config = NearbyLinkConfig()
        if let v = c.getString("serviceType") { config.serviceType = v }
        if let v = c.getString("pskIdentity") { config.pskIdentity = v }
        config.protocolVersion = c.getInt("protocolVersion", config.protocolVersion)
        if let v = c.getString("codeAlphabet") { config.codeAlphabet = v }
        config.codeLength = c.getInt("codeLength", config.codeLength)
        config.kdfIterations = UInt32(clamping: c.getInt("kdfIterations", Int(config.kdfIterations)))
        config.maxMessageBytes = c.getInt("maxMessageBytes", config.maxMessageBytes)
        config.hostWindowSeconds = TimeInterval(c.getInt("hostWindowSeconds", Int(config.hostWindowSeconds)))
        config.maxConnected = c.getInt("maxConnected", config.maxConnected)
        config.maxPending = c.getInt("maxPending", config.maxPending)
        config.maxPendingPerAddress = c.getInt("maxPendingPerAddress", config.maxPendingPerAddress)
        config.debugLog = c.getBoolean("debugLog", config.debugLog)
        config.keepScreenAwake = c.getBoolean("keepScreenAwake", config.keepScreenAwake)
        return config
    }

    private func makeHooks(_ config: NearbyLinkConfig) -> NearbyLinkHooks {
        var hooks = NearbyLinkHooks { [weak self] event, data in
            if event == "debugLog", let text = data["text"] as? String { CAPLog.print("NearbyLink: \(text)") }
            self?.notifyListeners(event, data: data)
        }
        hooks.setLive = { on in if config.keepScreenAwake { NearbyLinkScreenAwake.set("nearby-link", on) } }
        hooks.beginBackgroundTask = { [weak self] in
            DispatchQueue.main.async {
                guard let self = self, self.backgroundTask == .invalid else { return }
                self.backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "nearby-link-host") { [weak self] in
                    self?.endBackgroundTaskOnMain()
                }
            }
        }
        hooks.endBackgroundTask = { [weak self] in DispatchQueue.main.async { self?.endBackgroundTaskOnMain() } }
        hooks.openSettings = {
            DispatchQueue.main.async {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            }
        }
        return hooks
    }

    private func endBackgroundTaskOnMain() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    private func observe(_ name: Notification.Name, _ handle: @escaping (NearbyLinkEngine) -> Void) {
        observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
            if let engine = self?.engine { handle(engine) }
        })
    }

    private func ready(_ call: CAPPluginCall) -> NearbyLinkEngine? {
        if let engine = engine { return engine }
        call.reject(configError ?? "nearby links are unavailable", "unavailable")
        return nil
    }

    private static func settle(_ call: CAPPluginCall) -> (NearbyLinkError?) -> Void {
        { error in
            if let error = error { call.reject(error.message, error.code.rawValue) } else { call.resolve() }
        }
    }

    // MARK: JS methods

    @objc func capabilities(_ call: CAPPluginCall) {
        guard let config = engine?.config else {
            return call.resolve(["available": false, "platform": "ios"])
        }
        call.resolve([
            "available": true, "platform": "ios", "serviceType": config.serviceType,
            "protocolVersion": config.protocolVersion, "codeLength": config.codeLength,
            "codeAlphabet": config.codeAlphabet, "maxMessageBytes": config.maxMessageBytes,
            "debugLog": config.debugLog
        ])
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        guard let engine = ready(call) else { return }
        engine.openSettings()
        call.resolve()
    }

    @objc func host(_ call: CAPPluginCall) {
        guard let engine = ready(call) else { return }
        engine.host(code: call.getString("code") ?? "", done: Self.settle(call))
    }

    @objc func join(_ call: CAPPluginCall) {
        guard let engine = ready(call) else { return }
        engine.join(code: call.getString("code") ?? "", resume: call.getBool("resume") ?? false, done: Self.settle(call))
    }

    @objc func send(_ call: CAPPluginCall) {
        guard let engine = ready(call) else { return }
        guard let peer = call.getString("peer"), let text = call.getString("text") else {
            return call.reject("peer and text are required", "invalid")
        }
        engine.send(peer: peer, text: text, done: Self.settle(call))
    }

    @objc func close(_ call: CAPPluginCall) {
        guard let engine = ready(call) else { return }
        engine.close(peer: call.getString("peer") ?? "") { call.resolve() }
    }

    @objc func stop(_ call: CAPPluginCall) {
        guard let engine = ready(call) else { return }
        engine.stop { call.resolve() }
    }
}
#endif
