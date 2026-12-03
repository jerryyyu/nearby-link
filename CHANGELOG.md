# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Anything that changes the wire
format (see README, "Wire protocol") is a major version.

## [0.1.0] - unreleased

### Added
- iOS engine on Network.framework: Bonjour advertise and browse, TLS 1.2
  pre-shared-key links keyed by a short code (PBKDF2-HMAC-SHA256, random
  per-session salt), WebSocket text frames, inbound handshake limits,
  listener recovery after the Local Network prompt and the background,
  peer-to-peer (AWDL) fallback and make-before-break migration back to Wi-Fi.
- Capacitor plugin `NearbyLink` with config from `capacitor.config`
  (`plugins.NearbyLink`), never from the page.
- TypeScript session layer: `NearbyClient` (WebSocket-shaped joiner with
  ping, stuck-link detection, peer-to-peer keepalive, resume handshake and
  at-most-once resend) and `NearbyServer` (host boundary: frame size, rate
  limits, hello and version check, admission, silence).
- `FakeTransport` and `VirtualClock` for tests (`capacitor-nearby-link/testing`).

### Fixed (before the first release, from the review in issue #1)
- A host or join handle can no longer stop, deafen or close the session that
  replaced it on the same transport: listeners, stop, close and late send
  failures are scoped to the operation that made each handle. Ownership is
  per plugin: a newer operation, through any transport on that plugin,
  rejects a join still connecting or closes a linked one, exactly once; a
  listener registration that fails part-way releases every registration,
  including ones that resolve later.
- A join aborts through `JoinHandlers.signal`; `NearbyClient.close()` and a
  resume's link timeout during connecting now stop the native join and
  release the screen wake lock.
- A failed or spoofed Wi-Fi handover keeps the authenticated peer-to-peer link.
- Key derivation runs off the engine's queue; `kdfIterations` is bounded to
  10,000–2,000,000; a joiner tries its last host first and the rest in
  random order until its look's deadline, with no fixed try limit.
- The ESM build uses explicit `.js` specifiers and loads in Node.
- The npm archive ships `ios/Tests/`, so its Swift package resolves.
- Resend: dedup of the app's own retry is keyed by the policy's `idOf`
  (nothing is dropped without it); the resume's answer is judged against
  the latest context frame that came with it; a resume holds at most
  `EARLY_FRAMES_MAX` frames before the answer.
- `NearbyServer` serves links that come up before `host()` resolves, closes
  the native link before calling `gone`, and does not count the backlog
  after the host page's own pause against a link's rates.
- The engine times its spacing, deadlines and away windows on a monotonic
  clock, drops incomplete or oversize messages, sends coarse error details to
  the page unless `debugLog` is on, and clears listener and browser handlers
  before cancelling them. Code formats are checked the same way on both sides
  (printable ASCII, distinct symbols; codes trimmed before matching).

## 0.1.0
- iOS privacy manifest (`PrivacyInfo.xcprivacy`): no tracking, no collected data; declares the system-boot-time API (reason 35F9.1) used for monotonic link timers. Shipped through SwiftPM resources and a CocoaPods resource bundle.
- Wi-Fi handover hardening: failed Wi-Fi handover endpoints are skipped and up to 4 distinct endpoints are tried per peer-to-peer link before staying peer-to-peer.
- Native `debugLog` listener fan-out isolates throwing loggers and preserves registered loggers across asynchronous or synchronous registration retries.
