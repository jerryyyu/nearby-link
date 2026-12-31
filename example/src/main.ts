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
  parseObject,
  type Json,
  type LinkState,
  type NearbyTransport,
} from "capacitor-nearby-link";

type Wire =
  | { type: "tap"; id: string }
  | { type: "say"; id: string; text: string; from?: string }
  | { type: "count"; count: number }
  | { type: "via"; p2p: boolean };

/** One frame from the other phone, checked once here; null if it is none of ours. */
function parseWire({ type, id, text, from, count, p2p }: Json): Wire | null {
  if (type === "tap" && typeof id === "string") return { type, id };
  if (type === "say" && typeof id === "string" && typeof text === "string") {
    return typeof from === "string" ? { type, id, text, from } : { type, id, text };
  }
  if (type === "count" && typeof count === "number") return { type, count };
  if (type === "via" && typeof p2p === "boolean") return { type, p2p };
  return null;
}

/** What the linked screen drives: a hosted session or a join. */
interface Session {
  tap(): void;
  say(text: string): void;
  leave(): void;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const codeInput = $<HTMLInputElement>("code-input");
const sayInput = $<HTMLInputElement>("say-input");
const connect = $<HTMLButtonElement>("connect");
const screens = ["home", "hosting", "joining", "linked"] as const;

function show(name: (typeof screens)[number]): void {
  for (const s of screens) $(s).hidden = s !== name;
}

const transport = nativeTransport();
let session: Session | null = null;
let count = 0;

function setCount(n: number): void {
  if (n === count) return;
  count = n;
  $("count").textContent = String(n);
  const button = $("tap");
  button.classList.remove("bump");
  void button.offsetWidth;
  button.classList.add("bump");
}

function addLine(text: string, who: string, mine = false): void {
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
  sayInput.value = "";
}

// A status line remembers the state it shows, so a tap on a denial opens
// Settings whatever the wording.
function setStatus(id: string, text: string, state?: LinkState): void {
  const el = $(id);
  el.textContent = text;
  el.dataset.state = state ?? "";
}

/** The attempt is over: its status line should stay put. */
const isOver = (state: LinkState) => state !== "ready" && state !== "waiting";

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
    case "failed": return detail ? `Link failed: ${detail}` : "Link failed";
  }
}

// Host

async function host(t: NearbyTransport): Promise<void> {
  const code = newCode();
  const applied = new Set<string>();
  const names = new Map<string, string>();
  const p2p = new Map<string, boolean>();
  let stopped = false;
  let reported: LinkState = "waiting";
  resetLinked();
  $("code").textContent = code;
  setStatus("host-status", "Starting…");
  show("hosting");

  const admitted = () => server.peerIds().filter((p) => server.isAdmitted(p));
  const broadcast = (msg: Wire) => {
    const text = JSON.stringify(msg);
    for (const p of admitted()) server.send(p, text);
  };
  const addTap = () => {
    setCount(count + 1);
    broadcast({ type: "count", count });
  };
  const showLinks = () => {
    const peers = admitted();
    if (peers.length === 0) {
      setStatus("link-status", "Waiting for a phone…");
      return;
    }
    const n = peers.length === 1 ? "1 phone" : `${peers.length} phones`;
    setStatus("link-status", `● Linked to ${n} · ${viaText(peers.some((p) => p2p.get(p)))}`);
  };
  /** Whether the request `id` is new: a retransmission is applied once. */
  const isNew = (id: string) => {
    const seen = applied.has(id);
    applied.add(id);
    return !seen;
  };

  const server = new NearbyServer({
    hello(peer, hello) {
      names.set(peer, typeof hello.name === "string" ? hello.name.slice(0, 20) : "Guest");
      server.admit(peer);
      server.send(peer, JSON.stringify({ type: "count", count } satisfies Wire));
      showLinks();
      show("linked");
    },
    message(peer, raw) {
      const msg = parseWire(raw);
      if (msg?.type === "via") {
        p2p.set(peer, msg.p2p);
        showLinks();
      } else if (msg?.type === "tap" && isNew(msg.id)) {
        addTap();
      } else if (msg?.type === "say" && isNew(msg.id)) {
        const text = msg.text.slice(0, 80);
        const from = names.get(peer) ?? "Guest";
        addLine(text, from);
        broadcast({ type: "say", id: msg.id, text, from });
      }
    },
    gone(peer) {
      names.delete(peer);
      p2p.delete(peer);
      showLinks();
    },
    state(state, detail) {
      if (stopped) return;
      reported = state;
      setStatus("host-status", stateText(state, detail), state);
      if (state !== "ready") setStatus("link-status", stateText(state, detail), state);
    },
  });

  session = {
    tap: addTap,
    say(text) {
      addLine(text, "Me", true);
      broadcast({ type: "say", id: crypto.randomUUID(), text, from: "Host" });
    },
    leave() {
      stopped = true;
      server.stop();
    },
  };

  const failure = await server.start(t, code).then(() => null, (err: Error) => err.message);
  // a cancelled attempt says nothing; a reason already shown stays
  if (stopped || isOver(reported)) return;
  const state = failure === null ? "ready" : "failed";
  setStatus("host-status", stateText(state, failure ?? undefined), state);
}

// Join

function join(t: NearbyTransport, code: string): void {
  const mine = new Set<string>();
  let reported: LinkState = "waiting";
  let opened = false;
  resetLinked();
  setStatus("join-status", "Looking for the host…");
  connect.disabled = true;

  const client = new NearbyClient(t, code, {
    hello: () => ({ name: "Guest" }),
    onState(state, detail) {
      if (opened) return;
      reported = state;
      setStatus("join-status", stateText(state, detail), state);
    },
  });
  const send = (msg: Wire) => client.send(JSON.stringify(msg));
  client.onopen = () => {
    opened = true;
    client.setActive(true);
    setStatus("link-status", `● Linked to host · ${viaText(client.peerToPeer)}`);
    send({ type: "via", p2p: client.peerToPeer });
    show("linked");
  };
  client.onmessage = (ev) => {
    const msg = parseWire(parseObject(String(ev.data)) ?? {});
    if (msg?.type === "count") setCount(msg.count);
    else if (msg?.type === "say" && !mine.has(msg.id)) addLine(msg.text, msg.from ?? "Host");
  };
  client.onclose = () => {
    if (opened) setStatus("link-status", "Link closed");
    else if (!isOver(reported)) setStatus("join-status", "Could not reach the host. Check the code and try again.");
    connect.disabled = !isCode(codeInput.value);
  };

  session = {
    tap: () => send({ type: "tap", id: crypto.randomUUID() }),
    say(text) {
      if (client.readyState !== NearbyClient.OPEN) return;
      const id = crypto.randomUUID();
      mine.add(id);
      addLine(text, "Me", true);
      send({ type: "say", id, text });
    },
    leave() {
      // left on purpose: nothing to report
      client.onclose = null;
      client.close();
    },
  };
}

// Wiring

function leave(): void {
  session?.leave();
  session = null;
}

$("host").addEventListener("click", () => {
  if (transport) void host(transport);
});
$("join").addEventListener("click", () => {
  codeInput.value = "";
  connect.disabled = true;
  setStatus("join-status", "");
  show("joining");
  codeInput.focus();
});

codeInput.addEventListener("input", () => {
  const cleaned = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  if (codeInput.value !== cleaned) codeInput.value = cleaned;
  connect.disabled = !isCode(cleaned);
});
codeInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") connect.click();
});
connect.addEventListener("click", () => {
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

$("tap").addEventListener("click", () => session?.tap());
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-say]")) {
  b.addEventListener("click", () => session?.say(b.dataset.say ?? ""));
}
$("say").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = sayInput.value.trim();
  if (text) session?.say(text);
  sayInput.value = "";
});
for (const b of document.querySelectorAll<HTMLButtonElement>(".back")) {
  b.addEventListener("click", () => {
    leave();
    codeInput.blur();
    show("home");
  });
}

if (!transport) {
  for (const id of ["host", "join"]) $<HTMLButtonElement>(id).disabled = true;
  $("home-note").textContent = "Nearby links run in the iOS app, not in a browser.";
}
show("home");
