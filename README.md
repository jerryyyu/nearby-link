# nearby-link

Encrypted peer-to-peer links between nearby iPhones and iPads, for
[Capacitor](https://capacitorjs.com) apps. One device hosts a session; others
find it over Bonjour (on the same Wi-Fi network, or over peer-to-peer Wi-Fi
with no network at all) and join it with a short code. Each link carries
ordered text frames over TLS keyed by that code.

Extracted from the local multiplayer transport used in production by [Sheng Ji – Play Tractor](https://apps.apple.com/app/id6833598710), where it runs tables with no internet connection.

On top of the native link, a small TypeScript session layer keeps links
honest: liveness pings, stuck-link detection, a keepalive for peer-to-peer
radios, a resume handshake for reconnecting, at-most-once retransmission of a
message a dropped link may have lost, and a host-side boundary that enforces
frame size, rate limits, a versioned hello and admission.

- **iOS 15+**: native implementation (Network.framework).
- **Android**: not yet.
- **Web**: no native link (browsers have no Bonjour or raw sockets). The
  plugin's web stand-in reports `available: false`. `FakeTransport` runs the
  whole session layer in memory, in browsers and tests.

## Install

Not on npm yet; install straight from GitHub (npm builds it on install):

```sh
npm install github:jerryyyu/nearby-link
npx cap sync ios
```

To pin a reviewed revision, add its full commit SHA: `github:jerryyyu/nearby-link#<commit-sha>`.

Swift Package Manager is supported (`Package.swift`, product
`CapacitorNearbyLink`); a podspec (`CapacitorNearbyLink`) is included for
CocoaPods projects.

### iOS setup

Add the Local Network usage string and your service type to the app's
`Info.plist`. iOS refuses to browse or advertise a type that is not listed,
and it does so silently.

```xml
<key>NSLocalNetworkUsageDescription</key>
<string>Finds and connects to people nearby who are using this app.</string>
<key>NSBonjourServices</key>
<array>
  <string>_my-app._tcp</string>
</array>
```

Configure the plugin in `capacitor.config.ts`. These values are read by the
native side only; the page cannot change them.

```ts
plugins: {
  NearbyLink: {
    serviceType: "_my-app._tcp",   // must match NSBonjourServices
    pskIdentity: "my-app-v1",      // the TLS PSK identity
    protocolVersion: 1,            // advertised; joiners skip other versions
    codeLength: 6,                 // default 6 (30 bits)
    // protocolVersion and the code format are also set on the TypeScript
    // side (NearbyServerOptions/NearbyClientOptions.protocolVersion and the
    // CodeFormat passed to newCode/normalizeCode): keep both sides equal
    // optional: codeAlphabet, kdfIterations, maxMessageBytes,
    // hostWindowSeconds, maxConnected, maxPending, maxPendingPerAddress,
    // debugLog, keepScreenAwake
  },
},
```

## Quick example

A host that keeps a counter, and a joiner that adds to it. Each `add`
carries a request id, and the host applies an id once: a frame can be
retransmitted after a reconnect (see `resend` below), and only the host can
tell whether it already applied it.

```ts
import { NearbyClient, NearbyServer, nativeTransport, newCode } from "capacitor-nearby-link";

const transport = nativeTransport();          // null outside the iOS app
if (!transport) throw new Error("nearby links need the iOS app");

// Host
const code = newCode();                         // show this to the people joining
let count = 0;
const applied = new Set<string>();              // request ids already counted
const server = new NearbyServer({
  hello(peer, hello) {
    // check your own hello fields here, then admit (or server.end(peer))
    server.admit(peer);
    server.send(peer, JSON.stringify({ type: "count", count }));
  },
  message(peer, msg) {
    if (msg.type !== "add" || typeof msg.id !== "string") return; // validate everything you accept
    if (applied.has(msg.id)) return;           // a retransmission: already counted
    applied.add(msg.id);
    count += 1;
    for (const p of server.peerIds()) if (server.isAdmitted(p)) server.send(p, JSON.stringify({ type: "count", count }));
  },
  state(state) {
    if (state === "ended") console.log("the host was away too long; the session is over");
  },
});
await server.start(transport, code);

// Joiner (on another device)
const client = new NearbyClient(transport, typedCode, {
  hello: () => ({ name: "Ada" }),               // your hello fields
  onState: (state) => console.log("link:", state), // notFound, denied, wifiOff...
});
client.onopen = () => client.send(JSON.stringify({ type: "add", id: crypto.randomUUID() }));
client.onmessage = (ev) => console.log("host says", ev.data);
client.onclose = () => console.log("link gone: make a new NearbyClient to resume");
```

`NearbyClient` is shaped like a `WebSocket` (`readyState`, `onopen`,
`onmessage`, `onclose`, `send`, `close`), so client code written for a socket
can run over it.

## API

### Transport (`NearbyTransport`)

The radio, as the session layer sees it.

| | |
|---|---|
| `nativeTransport({ log? })` | The iOS transport, or `null` outside a native app. |
| `pluginTransport(plugin, session, log?)` | The same over any object with the plugin's interface (for tests and simulators). |
| `transport.host(code, handlers)` | Advertise; resolves once listening. Handlers: `peer(id, connected, device?)`, `message(id, text)`, `state(state, detail?)`, `sendFailed?(id, why)`, `refused?(reason)`. |
| `transport.join(code, handlers)` | Find and connect; resolves with a `JoinLink` (`send`, `close`, `peerToPeer`), or rejects with a `NearbyError` whose `state` says why. |
| `transport.path?(fn)` | Network path changes (`true`: a usable path is back). |
| `FakeTransport` | In-memory transport with a per-frame delay and switches for drops, one-way loss, held frames, outages, background and denied permission. From `capacitor-nearby-link/testing`. |

Link states: `ready`, `waiting` (detail `background`, `prompt` or `active`),
`denied` (Local Network is off: call `openNearbySettings()`), `wifiOff`,
`notFound`, `failed`, `ended` (the host was away from the app past its
window), `version` (only other protocol versions were found).

### `NearbyServer` (host)

`new NearbyServer(handlers, { clock?, log?, limits?, protocolVersion?, versionMismatchText? })`

- `start(transport, code)`, `stop()`
- `admit(peer)`: the link passed your hello; its later frames are messages.
- `extendHello(peer, seconds)`: more time before a link must be admitted.
- `send(peer, text)`, `end(peer)`, `endSoon(peer)` (after a last frame).
- `peerIds()`, `isAdmitted(peer)`, `refusedCounts`.
- Handlers: `hello(peer, hello)`, `message(peer, msg, text)`, `link?`, `gone?`, `state?`, `refused?`.

Pings and keepalives are answered by the server and never reach your
handlers.

### `NearbyClient` (joiner)

`new NearbyClient(transport, code, options)`. Options:

- `hello: () => fields | null`: your hello fields (the envelope adds `type` and `nearby_v`).
- `protocolVersion`: must equal the host's.
- `resume: true`: this client replaces a dropped link. The native side looks
  in short cycles, and the client opens only once the host has answered the
  hello (`isHelloAnswer`), so you never send on a link the host has not bound.
- `isResumeRefusal(text)`: the answer that means the resume cannot succeed;
  the client reports `state("failed", RESUME_REFUSED)` and closes.
- `resend: { policy, store }`: send a message again, at most once, after a
  resume, when the host's answer shows it is still owed (see `ResendPolicy`
  in `src/client.ts`). Keep one `ResendStore` per logical session.
  This is **at-most-once retransmission, not exactly-once effects**: the
  client judges "still owed" from the host's snapshot, and a host that
  applies messages asynchronously can show as owed a message it is about to
  apply. For any action that must not apply twice, put an application
  request id in the message and have the host skip ids it has already
  applied (as in the example above); give the policy `idOf` so the client
  also drops the app's own retry of a message it has just sent again.
  Without `idOf` the client drops nothing: two identical texts are two
  messages.
- `outbound(data)`: your allow-list; return `null` to send nothing.
- `setActive(on)`: while active on a peer-to-peer link, a keepalive frame every 250 ms keeps the radio from dozing.
- `clock`, `log`, `limits`, `keepalive`, `onState`.

A client closes on its own when the host is silent for 20 s, when a ping goes
unanswered for 4 s (8 s over peer-to-peer), or when a message's follow-up
ping is not answered in that window. Make a new client with `resume: true`
to reconnect.

### Codes

`newCode(format?)`, `normalizeCode(raw, format?)`, `isCode(raw, format?)`,
`codeBits(format?)`. The default format is 6 symbols of
`ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no I, O, 0 or 1). Keep the TypeScript
format and the native `codeLength`/`codeAlphabet` the same. A code is a
transient pairing credential for one session: make a new one for each
hosted session, and do not reuse it as a password (see SECURITY.md).

### Limits

`DEFAULT_LIMITS` (all overridable per client or server): frame 16 KiB, 20
messages and 120 pings per second, hello within 8 s, 6 links of which at most
3 not yet admitted, ping every 5 s, silent after 20 s, pong within 4 s
(8 s peer-to-peer), a stuck link given up at most every 10 s, a resume's
link within 8 s and its answer within 5 s (+2 s grace).

### Clock and logging

Every session takes a `clock` (`now()` and `setTimeout(fn, seconds)`; tests
use `VirtualClock`) and a `log(scope, text)` callback. Log lines name frame
types and peer ids, never frame contents. The native side's own lines reach
`log` when its config sets `debugLog: true`.

## Wire protocol

Two devices interoperate when they agree on all of these:

| layer | value |
|---|---|
| Bonjour | `serviceType`; TXT `v` = `protocolVersion`, `salt` = 16 random bytes, base64 |
| key | PBKDF2-HMAC-SHA256(code upper-cased, salt, `kdfIterations`), 32 bytes |
| TLS | 1.2 only, `TLS_PSK_WITH_AES_128_GCM_SHA256`, PSK identity `pskIdentity` |
| framing | WebSocket text frames of at most `maxMessageBytes` (TLS over TCP, no-delay, keepalive) |
| session | `{"type":"nearby_ping"}`, `{"type":"nearby_pong"}`, `{"type":"nearby_ka"}`; first frame `{"type":"nearby_hello","nearby_v":N,...}` |

The defaults (`_nearby-link._tcp`, `nearby-link-v1`, version 1) are this
library's own. To talk to devices running an earlier build of your app that
used the same stack, set those fields to the values that build uses, in both
places they live: the native config (`serviceType`, `pskIdentity`,
`protocolVersion`, `codeLength`, `codeAlphabet`, `kdfIterations`) and the
TypeScript options (`protocolVersion` on `NearbyServerOptions` and
`NearbyClientOptions`, which default to 1, and the `CodeFormat` you pass to
`newCode` and `normalizeCode`, which defaults to 6 symbols).

## Behaviour worth knowing

- **One session at a time** per device: a new `host` or `join` ends the last.
  The session it replaced is told so, once, through any transport on the
  same plugin, in a microtask after the new one is in place (so its
  `onclose` may start yet another session, and an `onclose` that throws
  strands nothing): a join still connecting rejects (`failed`, "replaced") and a
  linked one reports closed, on this side only. Its handle is then inert:
  closing or stopping it, or a send of it failing late, never touches the
  newer session.
- **Closing while connecting.** `NearbyClient.close()` (or a resume that gets
  no link within `linkSeconds`) aborts the native join, which stops looking
  and releases the screen wake lock (`JoinHandlers.signal`).
- **Local Network prompt.** The first host or join shows the system alert.
  The engine holds a join's look while the alert is up, retries a listener
  made while it was up, and reports `denied` only once the denial persists
  after the app is active again.
- **Background.** A host that leaves the app keeps its links while iOS
  allows; when the system stops advertising, the host advertises again (same
  key and salt, so the same code still joins) on its return, unless it was
  away longer than `hostWindowSeconds` (60 s), which ends the session
  (`ended`). Joiners should keep resuming a little longer than that window.
- **Peer-to-peer Wi-Fi.** With a Wi-Fi network up, a join looks there first
  and allows peer-to-peer (AWDL) after 2 s without a host. A link that came
  up over AWDL moves to the access point's Wi-Fi when the host shows up
  there, once, making the new link before dropping the old one. The old
  link is dropped only after the new one's handshake has authenticated; a
  move that fails, or an advertisement that only echoes the host's salt,
  leaves the peer-to-peer link as it was.
- **Network changes.** A regained path restarts a look on fresh endpoints.

## Limitations

- iOS only for now; there is no Android implementation and no
  iOS-to-other-platform interop.
- Text frames only, 16 KiB each by default; no file transfer or streaming.
- Star topology: joiners talk to the host, not to each other.
- No delivery acknowledgements at the transport level; frames on one link
  arrive in order or the link ends. Use `resend` for the messages that must
  survive a reconnect, with request ids and host-side deduplication for any
  that must not apply twice.
- The host's message rate limit leaves out a backlog after the host page's
  own pause of more than about 3 s (`PAUSE_SECONDS` plus a beat); a shorter
  freeze can still deliver up to that many seconds of a joiner's messages at
  once, so set `perSecond` with headroom over your app's real rate.
- The security model is described in [SECURITY.md](SECURITY.md); it has not
  been independently audited.

## Development

```sh
npm install
npm run lint && npm test && npm run build && npm run check:esm
npm run check:pack            # the packed archive: SwiftPM describe + build, Node import
swift test                    # core + a loopback test over real Bonjour/TLS on this Mac
NEARBY_LINK_SKIP_LOOPBACK=1 swift test   # where multicast DNS is unavailable
xcodebuild build -scheme CapacitorNearbyLink -destination 'generic/platform=iOS Simulator'
```

## License

MIT. See [LICENSE](LICENSE).
