# Security model

This library links nearby devices that share a short code. It was built for
casual, short-lived sessions between people in the same room (a game, a
shared list, a quick transfer of small messages). This page says what it
protects, how, and where it stops. **It has not been independently audited.**

## How a link is authenticated and encrypted

1. **Discovery.** The host advertises a Bonjour service of the configured
   type under a random 8-character instance name. Its TXT record carries two
   fields: `v` (the protocol version) and `salt` (16 random bytes, base64,
   new for each hosted session). Nothing else is advertised: no device name,
   user name or code.
2. **Key.** Both ends derive a 32-byte key:
   `PBKDF2-HMAC-SHA256(password = code upper-cased, salt, iterations = 150,000 by default)`.
   The configured iterations must lie between 10,000 and 2,000,000. Keys
   are derived off the engine's queue, so a slow derivation never holds up
   a live link.
   The joiner reads the salt from the TXT record. The code itself never
   crosses the network.
3. **Handshake.** Each link is TCP, then TLS 1.2 restricted to the single
   cipher suite `TLS_PSK_WITH_AES_128_GCM_SHA256`, using that key as the
   pre-shared key under a fixed, configured PSK identity. TLS-PSK is mutual:
   a handshake completes only if both ends hold the same key, so a device
   that does not know the code can neither join a host nor pose as one.
4. **Traffic.** After the handshake, WebSocket text frames run inside the TLS
   channel (AES-128-GCM: confidentiality, integrity, replay protection within
   the connection). Binary, continuation and close frames end the link;
   frames over `maxMessageBytes` (16 KiB by default) are refused.

## What the code protects against

- **Strangers in range.** Someone nearby without the code sees that a session
  of this service type exists, but cannot complete a handshake, read frames,
  inject frames, or impersonate the host to a joiner.
- **Online guessing.** Every failed handshake tests one guess. The host
  allows at most 4 handshakes in flight in total and 2 per remote address,
  makes an address that just failed wait 1 s before its next handshake, and
  drops a handshake not finished within 5 s. With the default 6-symbol code
  from a 32-symbol alphabet
  (30 bits), exhausting the space online would take years at the rates the
  limits allow from one address.
- **Wrong hosts.** A joiner tries several advertised hosts at once; only the
  one whose key matches finishes its handshake, and the rest are cancelled.
- **A spoofed Wi-Fi host during a move.** When a link that runs over
  peer-to-peer Wi-Fi sees its host on the access point's network, it makes
  a new link there first. The salt that identifies the host is public, so
  anyone on that network can advertise it; the old link is dropped only
  after the new link's handshake has authenticated, and a move that fails
  leaves the working link alone. Failed Wi-Fi endpoints are skipped, and at
  most 4 distinct endpoints are tried per peer-to-peer link so a single
  spoofed advertisement cannot pin the link off Wi-Fi while a flood cannot
  drive a handshake loop. Four or more spoofed advertisements with distinct
  names can still keep the link on peer-to-peer until the next link comes up;
  that affects availability only and does not weaken confidentiality or
  authentication.
- **The page.** On iOS the page (which may be remote web content) can pass
  only a code and text. The service type, protocol version, PSK identity and
  code format come from the native app's Capacitor config. Events carry
  random peer and device ids; device names and network addresses never reach
  the page.
- **Malformed or abusive joiners** (when you use `NearbyServer`): frames over
  the size limit, non-JSON frames, a first frame that is not a hello, a hello
  of another version, more than 20 messages or 120 pings per second, and
  links silent for 20 s are all ended at the boundary. Your application must
  still validate the content of every message it accepts: the library cannot
  know what is allowed in your protocol.

## Known limits

- **Offline guessing of a recorded handshake.** Someone in radio range who
  records one handshake can test guesses offline, as fast as their hardware
  computes PBKDF2. The slow KDF and the per-session salt make this costly and
  prevent precomputation, but they do not make a short code strong: a
  30-bit code at 150,000 iterations falls to a single modern GPU in hours, a
  25-bit code in minutes. Treat the code as a pairing secret for a session
  that lasts minutes to hours, not as protection for data that must stay
  secret afterwards.
- **No forward secrecy.** The cipher suite is plain PSK, with no
  Diffie-Hellman exchange. Anyone who later learns the code (or cracks it
  from a recording, above) and has recorded the session's traffic can
  decrypt it. A DHE/ECDHE-PSK suite would close this, at the cost of wire
  compatibility; it is not implemented.
- **Everyone with the code is trusted.** The code authenticates "knows the
  code", not a person or device. Anyone who sees it (over a shoulder, in a
  screenshot, in a shared invite) can join, or can run a host that joiners
  will accept. Applications that need per-participant identity must build it
  on top (for example, resume tokens issued by the host, as in the
  examples).
- **Presence is visible.** The Bonjour advertisement shows that a session of
  your service type is running nearby, and its salt identifies the session
  for as long as it lasts.
- **Denial of service.** A device in range can occupy the host's handshake
  slots or flood it with connection attempts, delaying or blocking joins. It
  can also jam the radio. The limits bound the damage per address; they do
  not prevent it.
- **Bonjour flooding of a joiner.** Anyone on the network can advertise
  services of your type with a valid version and a random salt. A joiner
  cannot tell them from the real host until it has derived a key for each
  and tried its handshake. It tries the host it last linked to first, the
  rest in random order, at most 4 at a time, and keeps starting tries until
  its look's deadline (12 s, or 4 s for a resume) rather than stopping after
  a fixed number. A flood therefore slows a first join and can make it run
  out of time, and costs the joiner CPU for each key it derives, but cannot
  push the real host out of every look. A resume to a host it already knows
  goes to that host first.
- **Remote address as device id.** The host's `device` id is per remote
  address, which is reused and can be spoofed on a local network. Use it to
  label logs, never to authorize.
- **Short codes are short.** The code length is configurable (4 to 32
  symbols). Below 6 symbols, online guessing within a long-running session
  becomes plausible for a determined attacker who rotates addresses; pick the
  length for your threat model. `codeBits()` (TypeScript) and
  `NearbyLinkConfig.codeBits` (Swift) report the entropy.
- **Codes are transient pairing credentials.** A code authenticates the
  devices in one session for as long as that session lasts. Make a new code
  for every hosted session, show it only to the people joining, and never
  reuse it as a long-term secret.
- **Codes must be random.** Generate them with `newCode()` (which uses
  `crypto.getRandomValues`) or `NearbyKey.newCode` (which uses
  `SecRandomCopyBytes`); never from `Math.random`, a counter or user input.
- **Not audited.** The design follows standard primitives (PBKDF2, TLS 1.2
  PSK, AES-GCM) as implemented by Apple's Network and Security frameworks,
  but the composition has had no independent review.

## Reporting a vulnerability

Please report security issues privately through the repository's security
advisory form ("Report a vulnerability") rather than in a public issue.
