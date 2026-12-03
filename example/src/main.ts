// The whole demo: one phone hosts, the other joins with the code, and both
// share a tap counter and a short message log. The host owns the counter;
// a joiner's tap is a request the host applies once (by its id) and then
// shows to everyone.
import {
  NearbyClient,
  NearbyServer,
  isCode,
  nativeTransport,
  newCode,
  normalizeCode,
  openNearbySettings,
  type LinkState,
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
  resetLinked();
  $("code").textContent = code;
  $("host-status").textContent = "Starting…";
  show("hosting");

  const admitted = () => server.peerIds().filter((p) => server.isAdmitted(p));
  const broadcast = (msg: Wire) => {
    const text = JSON.stringify(msg);
    for (const p of admitted()) server.send(p, text);
  };
  const status = () => {
    const peers = admitted();
    if (peers.length === 0) {
      $("link-status").textContent = "Waiting for a phone…";
      return;
    }
    const anyP2p = peers.some((p) => p2p.get(p));
    const n = peers.length === 1 ? "1 phone" : `${peers.length} phones`;
    $("link-status").textContent = `● Linked to ${n} · ${viaText(anyP2p)}`;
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
      $("host-status").textContent = stateText(state, detail);
      if (state !== "ready") $("link-status").textContent = stateText(state, detail);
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
    if (!stopped) $("host-status").textContent = stateText("ready");
  } catch (err) {
    $("host-status").textContent = `Could not host: ${(err as Error).message}`;
  }
}

// Join

function join(t: NearbyTransport, code: string): void {
  const mine = new Set<string>();
  resetLinked();
  $("join-status").textContent = "Looking for the host…";
  ($("connect") as HTMLButtonElement).disabled = true;

  const client = new NearbyClient(t, code, {
    hello: () => ({ name: "Guest" }),
    onState: (state, detail) => {
      $("join-status").textContent = stateText(state, detail);
    },
  });
  client.onopen = () => {
    client.setActive(true);
    $("link-status").textContent = `● Linked to host · ${viaText(client.peerToPeer)}`;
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
    $("link-status").textContent = "Link closed";
    $("join-status").textContent ||= "Link closed";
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
  leave = () => client.close();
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
  $("join-status").textContent = "";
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
    if (status.textContent?.startsWith("Local Network is off")) openNearbySettings();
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
