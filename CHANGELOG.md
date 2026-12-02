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
