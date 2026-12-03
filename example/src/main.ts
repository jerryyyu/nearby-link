// The whole demo: one phone hosts, the other joins with the code, and both
// share a tap counter and a short message log. The host owns the counter;
// a joiner's tap is a request the host applies once (by its id) and then
// shows to everyone.
import {
  NearbyClient,
  LINK_STATES,
  NearbyServer,
  isCode,
  nativeTransport,
  newCode,
  normalizeCode,
  openNearbySettings,
  type LinkState,
  type NearbyError,
  type NearbyTransport,
} from "capacitor-nearby-link";

type Wire =
  | { type: "tap"; id: string }
  | { type: "say"; id: string; text: string; from?: string }
  | { type: "count"; count: number }
  | { type: "via"; p2p: boolean };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const screens = ["home", "hosting", "joining", "linked"] as const;
type Screen = (typeof screens)[number];

function show(name: Screen): void {
  for (const s of screens) $(s).hidden = s !== name;
}

const transport: NearbyTransport | null = nativeTransport();
let leave: () => void = () => {};
let tap: () => void = () => {};
let say: (text: string) => void = () => {};
let count = 0;

const newId = () => crypto.randomUUID();

function setCount(n: number): void {
  if (n === count) return;
  count = n;
  $("count").textContent = String(n);
  const button = $("tap");
  button.classList.remove("bump");
  void button.offsetWidth;
  button.classList.add("bump");
}

function addLine(text: string, who: string, mine: boolean): void {
  const li = document.createElement("li");
  if (mine) li.className = "mine";
  const tag = document.createElement("span");
  tag.className = "who";
  tag.textContent = who;
  li.append(tag, document.createTextNode(text));
  const log = $("log");
  log.prepend(li);
  while (log.children.length > 12) log.lastElementChild?.remove();
}

function resetLinked(): void {
  count = 0;
  $("count").textContent = "0";
  $("log").replaceChildren();
  ($("say-input") as HTMLInputElement).value = "";
}

function parse(text: string): Wire | null {
  try {
    const v = JSON.parse(text) as Wire;
    return v && typeof v === "object" && typeof v.type === "string" ? v : null;
  } catch {
    return null;
  }
}

// States after which an attempt is over and its status line should stay put.
const TERMINAL = new Set<LinkState>(["denied", "wifiOff", "notFound", "version", "ended", "failed"]);

// The state a NearbyError carries (checked by shape, so a copy of the
// library in another bundle still counts).
function linkStateOf(err: unknown): LinkState | null {
  const state = (err as Partial<NearbyError> | null)?.state;
  return typeof state === "string" && (LINK_STATES as readonly string[]).includes(state) ? state : null;
}

// A status line remembers the state it shows, so a tap on a denial opens
// Settings whatever the wording.
function setStatus(id: string, text: string, state: LinkState | null = null): void {
  const el = $(id);
  el.textContent = text;
  el.dataset.state = state ?? "";
}

const viaText = (p2p: boolean) => (p2p ? "peer-to-peer Wi-Fi" : "Wi-Fi network");

function stateText(state: LinkState, detail?: string): string {
  switch (state) {
    case "ready": return "Waiting for a phone to join…";
    case "waiting": return detail === "prompt" ? "Allow Local Network to continue" : "Waiting…";
    case "denied": return "Local Network is off for this app. Tap to open Settings.";
    case "wifiOff": return "Turn Wi-Fi on (it can stay disconnected)";
    case "notFound": return "No host found for that code";
    case "version": return "That host runs another version";
    case "ended": return "The session ended";
    default: return detail ? `Link failed: ${detail}` : "Link failed";
  }
}

// Host

async function host(t: NearbyTransport): Promise<void> {
  const code = newCode();
  const applied = new Set<string>();
  const names = new Map<string, string>();
  const p2p = new Map<string, boolean>();
  let stopped = false;
  let reported: LinkState | null = null;
  resetLinked();
  $("code").textContent = code;
  setStatus("host-status", "Starting…");
  show("hosting");

  const admitted = () => server.peerIds().filter((p) => server.isAdmitted(p));
  const broadcast = (msg: Wire) => {
    const text = JSON.stringify(msg);
    for (const p of admitted()) server.send(p, text);
  };
  const status = () => {
    const peers = admitted();
    if (peers.length === 0) {
      setStatus("link-status", "Waiting for a phone…");
      return;
    }
    const anyP2p = peers.some((p) => p2p.get(p));
    const n = peers.length === 1 ? "1 phone" : `${peers.length} phones`;
    setStatus("link-status", `● Linked to ${n} · ${viaText(anyP2p)}`);
  };

  const server = new NearbyServer({
    hello(peer, hello) {
      const name = typeof hello.name === "string" ? hello.name.slice(0, 20) : "Guest";
      names.set(peer, name);
      server.admit(peer);
      server.send(peer, JSON.stringify({ type: "count", count } satisfies Wire));
      status();
      show("linked");
    },
    message(peer, raw) {
      const msg = raw as Wire;
      if (msg.type === "via" && typeof msg.p2p === "boolean") {
        p2p.set(peer, msg.p2p);
        status();
      } else if (msg.type === "tap" && typeof msg.id === "string") {
        if (applied.has(msg.id)) return;
        applied.add(msg.id);
        setCount(count + 1);
        broadcast({ type: "count", count });
      } else if (msg.type === "say" && typeof msg.id === "string" && typeof msg.text === "string") {
        if (applied.has(msg.id)) return;
        applied.add(msg.id);
        const text = msg.text.slice(0, 80);
        const from = names.get(peer) ?? "Guest";
        addLine(text, from, false);
        broadcast({ type: "say", id: msg.id, text, from });
      }
    },
    gone(peer) {
      names.delete(peer);
      p2p.delete(peer);
      status();
    },
    state(state, detail) {
      if (stopped) return;
      reported = state;
      setStatus("host-status", stateText(state, detail), state);
      if (state !== "ready") setStatus("link-status", stateText(state, detail), state);
    },
  });

  tap = () => {
    setCount(count + 1);
    broadcast({ type: "count", count });
  };
  say = (text) => {
    const id = newId();
    addLine(text, "Me", true);
    broadcast({ type: "say", id, text, from: "Host" });
  };
  leave = () => {
    stopped = true;
    server.stop();
  };

  try {
    await server.start(t, code);
    if (!stopped && !(reported && TERMINAL.has(reported))) setStatus("host-status", stateText("ready"), "ready");
  } catch (err) {
    // a cancelled attempt says nothing; a typed state already shown stays
    if (stopped || (reported && TERMINAL.has(reported))) return;
    const state = linkStateOf(err);
    if (state) {
      reported = state;
      const detail = (err as Error).message;
      setStatus("host-status", stateText(state, detail === state ? undefined : detail), state);
    } else {
      setStatus("host-status", `Could not host: ${(err as Error).message}`);
    }
  }
}

// Join

let joinAttempt = 0;

// The transport's join states, seen here even when they arrive after the
// client has closed (the client stops forwarding them then).
function watchJoin(t: NearbyTransport, onState: (state: LinkState, detail?: string) => void): NearbyTransport {
  return {
    host: (code, handlers) => t.host(code, handlers),
    join: (code, handlers) => t.join(code, {
      ...handlers,
      state: (state, detail) => {
        onState(state, detail);
        handlers.state(state, detail);
      },
    }),
  };
}

function join(t: NearbyTransport, code: string): void {
  const attempt = ++joinAttempt;
  const current = () => attempt === joinAttempt;
  const mine = new Set<string>();
  let reported: LinkState | null = null;
  let opened = false;
  let closed = false;
  resetLinked();
  setStatus("join-status", "Looking for the host…");
  ($("connect") as HTMLButtonElement).disabled = true;

  const onState = (state: LinkState, detail?: string) => {
    if (!current() || opened) return;
    // after the close, only a reason replaces the generic line
    if (closed && !TERMINAL.has(state)) return;
    reported = state;
    setStatus("join-status", stateText(state, detail), state);
  };
  const client = new NearbyClient(watchJoin(t, onState), code, {
    hello: () => ({ name: "Guest" }),
  });
  client.onopen = () => {
    if (!current()) return;
    opened = true;
    client.setActive(true);
    setStatus("link-status", `● Linked to host · ${viaText(client.peerToPeer)}`);
    client.send(JSON.stringify({ type: "via", p2p: client.peerToPeer } satisfies Wire));
    show("linked");
  };
  client.onmessage = (ev) => {
    const msg = parse(String(ev.data));
    if (!msg) return;
    if (msg.type === "count" && typeof msg.count === "number") setCount(msg.count);
    else if (msg.type === "say" && typeof msg.text === "string" && !mine.has(msg.id)) addLine(msg.text, msg.from ?? "Host", false);
  };
  client.onclose = () => {
    if (!current()) return;
    closed = true;
    if (opened) setStatus("link-status", "Link closed");
    else if (!(reported && TERMINAL.has(reported))) setStatus("join-status", "Could not reach the host. Check the code and try again.");
    ($("connect") as HTMLButtonElement).disabled = !isCode(($("code-input") as HTMLInputElement).value);
  };

  tap = () => {
    if (client.readyState === NearbyClient.OPEN) client.send(JSON.stringify({ type: "tap", id: newId() } satisfies Wire));
  };
  say = (text) => {
    if (client.readyState !== NearbyClient.OPEN) return;
    const id = newId();
    mine.add(id);
    addLine(text, "Me", true);
    client.send(JSON.stringify({ type: "say", id, text } satisfies Wire));
  };
  leave = () => {
    joinAttempt += 1;
    client.close();
  };
}

// Wiring

function goHome(): void {
  leave();
  leave = () => {};
  tap = () => {};
  say = () => {};
  ($("code-input") as HTMLInputElement).blur();
  show("home");
}

$("host").addEventListener("click", () => {
  if (transport) void host(transport);
});
$("join").addEventListener("click", () => {
  const input = $("code-input") as HTMLInputElement;
  input.value = "";
  ($("connect") as HTMLButtonElement).disabled = true;
  setStatus("join-status", "");
  show("joining");
  input.focus();
});

const codeInput = $("code-input") as HTMLInputElement;
codeInput.addEventListener("input", () => {
  const cleaned = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  if (codeInput.value !== cleaned) codeInput.value = cleaned;
  ($("connect") as HTMLButtonElement).disabled = !isCode(cleaned);
});
codeInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") $("connect").click();
});
$("connect").addEventListener("click", () => {
  const code = normalizeCode(codeInput.value);
  if (!transport || !code) return;
  codeInput.blur();
  leave();
  join(transport, code);
});

for (const status of [$("host-status"), $("join-status"), $("link-status")]) {
  status.addEventListener("click", () => {
    if (status.dataset.state === "denied") openNearbySettings();
  });
}

$("tap").addEventListener("click", () => tap());
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-say]")) {
  b.addEventListener("click", () => say(b.dataset.say ?? ""));
}
$("say").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const input = $("say-input") as HTMLInputElement;
  const text = input.value.trim();
  if (text) say(text);
  input.value = "";
});
for (const b of document.querySelectorAll<HTMLButtonElement>(".back")) b.addEventListener("click", goHome);

if (!transport) {
  for (const id of ["host", "join"]) ($(id) as HTMLButtonElement).disabled = true;
  $("home-note").textContent = "Nearby links run in the iOS app, not in a browser.";
}
show("home");
