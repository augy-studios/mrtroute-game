// Host and guest pairing over PeerJS, for party mode. Built to
// docs/STUN-p2p-spec.md, with the relay fallback in docs/CFTURN-p2p-spec.md:
// every peer starts STUN only, and a guest whose direct path fails tries once
// more with short-lived relay servers from /api/turn.
//
// Nothing here knows about the quiz. party.js owns the protocol on top.

const PEERJS_URL = "https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js";
const PEER_PREFIX = "mrtnav-party-";
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";
export const CODE_LENGTH = 6;
// 2: the join carries a hidden player id, so a removed player stays removed
// after a reload.
export const PROTOCOL_VERSION = 3;
const CONNECT_TIMEOUT_MS = 15000;
const HELLO_TIMEOUT_MS = 10000;

// STUN only. Supplying `config` replaces PeerJS's default, which includes a
// public relay. Relay servers only ever arrive at runtime from /api/turn.
const STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const TURN_ENDPOINT = "/api/turn";
const TURN_FETCH_TIMEOUT_MS = 5000;
export const RELAY_TIMEOUT_MS = 20000; // allocation adds a little time

// Every new Peer goes through this.
function peerOptions(iceServers = STUN_SERVERS) {
  return { debug: 0, config: { iceServers } };
}

const BROKER_ERRORS = new Set([
  "network", "server-error", "socket-error", "socket-closed", "disconnected",
]);

/* ---- codes ---- */

export function generateCode() {
  // Bytes at or above this would make some characters likelier than others.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < CODE_LENGTH) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < limit) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

export function normaliseCode(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LENGTH);
}

export function isValidCode(input) {
  const code = normaliseCode(input);
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

/* ---- library ---- */

let peerLibrary = null;
let loading = null;

function loadPeerJs() {
  if (peerLibrary) return Promise.resolve(peerLibrary);
  if (window.Peer) return Promise.resolve((peerLibrary = window.Peer));
  if (loading) return loading;

  loading = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PEERJS_URL;
    script.async = true;
    script.onload = () =>
      window.Peer ? resolve((peerLibrary = window.Peer)) : reject(new Error("PeerJS did not define Peer"));
    script.onerror = () => {
      // A later try gets a fresh tag, so coming back online fixes it.
      script.remove();
      reject(new Error("Could not load PeerJS"));
    };
    document.head.appendChild(script);
  }).finally(() => {
    loading = null;
  });
  return loading;
}

export function describePeerError(error) {
  switch (error?.type) {
    case "peer-unavailable":
      return "Nobody is hosting with that code. Check it and try again.";
    case "unavailable-id":
      return "That code is already in use. Generate a new one.";
    case "network":
    case "server-error":
    case "socket-error":
    case "socket-closed":
      return "Cannot reach the pairing service. Everything else still works.";
    case "browser-incompatible":
      return "This browser cannot make peer-to-peer connections.";
    default:
      return "The connection failed.";
  }
}

/* ---- relay ---- */

let relayCache = null; // { iceServers, expiresAt }, in memory only

function hasTurn(iceServers) {
  return iceServers.some((s) => [].concat(s?.urls ?? []).some((u) => /^turns?:/.test(String(u))));
}

// STUN plus relay servers, or null if the relay is unavailable for any
// reason. The user never sees why: a null here ends as plain `unreachable`.
export async function getRelayIceServers() {
  if (relayCache && Date.now() < relayCache.expiresAt) return relayCache.iceServers;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(TURN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    if (!r.ok) return null;
    const { iceServers, ttl } = await r.json();
    if (!Array.isArray(iceServers) || !hasTurn(iceServers)) return null;

    const list = [...STUN_SERVERS, ...iceServers];
    // Reuse until 10 minutes before expiry.
    const seconds = Number.isFinite(ttl) ? ttl : 0;
    relayCache = { iceServers: list, expiresAt: Date.now() + Math.max(0, seconds - 600) * 1000 };
    return list;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Whether a link's selected candidate pair goes through a relay, on either
// side. For the "via relay" note.
export async function isRelayed(link) {
  const pc = link?.peerConnection;
  if (!pc) return false;
  let stats;
  try {
    stats = await pc.getStats();
  } catch {
    return false;
  }

  let pair = null;
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
  }
  if (!pair) return false;

  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  return local?.candidateType === "relay" || remote?.candidateType === "relay";
}

/* ---- shared ---- */

class Connection extends EventTarget {
  constructor() {
    super();
    this.peer = null;
    this.status = "idle";
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.dispatchEvent(new CustomEvent("status", { detail: { status, ...detail } }));
  }

  bindLink(link) {
    // A link that closes without ever opening never reached the other device.
    let everOpened = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.onLinkClosed(link, everOpened);
    };

    link.on("open", () => {
      everOpened = true;
      this.onLinkOpen(link);
    });
    link.on("data", (message) => {
      if (!message || typeof message !== "object" || typeof message.type !== "string") return;
      this.onLinkData(link, message);
    });
    link.on("close", finish);
    link.on("error", finish);
  }

  onLinkData(link, message) {
    this.dispatchEvent(new CustomEvent("message", { detail: { message, from: link.peer } }));
  }

  // The broker socket can drop while channels stay up. Re-register under the
  // same id, backing off while it keeps failing.
  watchBroker() {
    const peer = this.peer;
    let delay = 1000;
    peer.on("open", () => {
      delay = 1000;
    });
    peer.on("disconnected", () => {
      setTimeout(() => {
        if (this.peer === peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, delay);
      delay = Math.min(delay * 2, 30000);
    });
  }

  destroyPeer() {
    // Cleared first, so the disconnect that destroy() causes is not retried.
    const peer = this.peer;
    this.peer = null;
    peer?.destroy();
  }
}

/* ---- seats ---- */

// Whether a newcomer asking for `seat` may be seated, given the seats of the
// links already held (null for a link with none). The same seat is a
// reconnect and replaces its own old link; anybody else is `full` once the
// seats are taken, and never disturbs a seated guest.
export function seatDecision({ maxGuests, heldSeats, seat }) {
  const others = heldSeats.filter((s) => !(seat && s === seat)).length;
  return others >= maxGuests ? "full" : "seat";
}

/* ---- host ---- */

// The seat a guest asked for in its connect metadata, so a guest that
// reloads gets a new peer id but keeps its place.
const seatOf = (link) => (typeof link?.metadata?.seat === "string" ? link.metadata.seat : null);

export class Host extends Connection {
  constructor({ maxGuests = 1 } = {}) {
    super();
    this.maxGuests = maxGuests;
    this.links = new Map(); // guest peer id -> seated link
    // Open links that have not sent their hello yet: not seated, not listed,
    // and nobody is displaced for them. link -> drop timer.
    this.pending = new Map();
    // Set by the owner: (peerId, metadata incl. the hello's hid) -> false to refuse.
    this.vet = null;
  }

  async start(code) {
    const Peer = await loadPeerJs();
    this.code = code;
    this.setStatus("connecting");

    this.peer = new Peer(PEER_PREFIX + code, peerOptions());
    this.watchBroker();

    this.peer.on("open", () => this.refreshStatus());
    this.peer.on("connection", (link) => {
      // Seating waits for the hello (see admit): until it is vetted, the new
      // link displaces nobody.
      this.bindLink(link);
    });
    this.peer.on("error", (error) => {
      if (error?.type === "unavailable-id") {
        this.setStatus("error", { message: describePeerError(error), taken: true });
        return;
      }
      // A guest that could not be reached is that guest's problem, not the
      // host's: the guest's own page says so.
      if (error?.type === "peer-unavailable" || error?.type === "webrtc") return;
      // Guests already attached do not need the broker.
      if (this.links.size > 0 && BROKER_ERRORS.has(error?.type)) return;
      this.setStatus("error", { message: describePeerError(error) });
    });
  }

  onLinkOpen(link) {
    const timer = setTimeout(() => {
      this.pending.delete(link);
      try {
        link.close();
      } catch {
        // Already closed.
      }
    }, HELLO_TIMEOUT_MS);
    this.pending.set(link, timer);
  }

  onLinkData(link, message) {
    if (!this.pending.has(link)) {
      if (this.links.get(link.peer) === link) super.onLinkData(link, message);
      return;
    }
    // Nothing but a hello counts from a link that is not seated yet.
    if (message.type !== "hello") return;
    clearTimeout(this.pending.get(link));
    this.pending.delete(link);
    this.admit(link, message);
  }

  // The hello is in: vet it, then seat the link.
  admit(link, hello) {
    const metadata = { ...link.metadata, hid: hello.hid };
    const refuse = (type) => {
      try {
        link.send({ type });
      } catch {
        // Already closing.
      }
      link.close({ flush: true });
    };
    if (this.vet && !this.vet(link.peer, metadata)) return refuse("kicked");
    const seat = seatOf(link);
    const heldSeats = [...this.links.values()].map(seatOf);
    if (seatDecision({ maxGuests: this.maxGuests, heldSeats, seat }) === "full") return refuse("full");
    // The same seat coming back replaces its own old link, which may not
    // have noticed it is dead yet.
    if (seat) for (const old of [...this.links.values()]) if (seatOf(old) === seat) this.drop(old);
    this.links.set(link.peer, link);
    this.dispatchEvent(new CustomEvent("join", { detail: { id: link.peer, metadata } }));
    this.refreshStatus();
    super.onLinkData(link, hello);
  }

  clearPending() {
    for (const [link, timer] of [...this.pending]) {
      clearTimeout(timer);
      this.pending.delete(link);
      try {
        link.close();
      } catch {
        // Already closed.
      }
    }
  }

  onLinkClosed(link) {
    const timer = this.pending.get(link);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pending.delete(link);
    }
    // Links this end dropped, and links that never opened, are not in the map.
    if (this.links.get(link.peer) !== link) return;
    this.links.delete(link.peer);
    this.dispatchEvent(new CustomEvent("leave", { detail: { id: link.peer } }));
    this.refreshStatus();
  }

  // A guest that dropped and one that never came look the same from here.
  refreshStatus() {
    if (!this.peer || this.peer.destroyed) return;
    this.setStatus(this.links.size > 0 ? "connected" : "waiting");
  }

  // Removed before closing: close() emits "close" synchronously.
  drop(link) {
    const was = this.links.get(link.peer) === link;
    this.links.delete(link.peer);
    link.close();
    if (was) {
      this.dispatchEvent(new CustomEvent("leave", { detail: { id: link.peer } }));
      this.refreshStatus();
    }
  }

  // Drops a guest by peer id.
  kick(id) {
    const link = this.links.get(id);
    if (link) this.drop(link);
  }

  // To one guest when `to` is given, otherwise to all of them.
  send(message, to) {
    for (const [id, link] of this.links) {
      if (to && id !== to) continue;
      try {
        link.send(message);
      } catch {
        // Closed between the check and the send; its close handler reports it.
      }
    }
  }

  close() {
    this.clearPending();
    for (const link of [...this.links.values()]) {
      this.links.delete(link.peer);
      link.close({ flush: true });
    }
    this.destroyPeer();
    this.setStatus("idle");
  }
}

/* ---- guest ---- */

export class Guest extends Connection {
  constructor() {
    super();
    this.link = null;
    this.timer = null;
  }

  async connect(code, metadata, { iceServers, timeoutMs = CONNECT_TIMEOUT_MS, hid } = {}) {
    this.hid = hid;
    const Peer = await loadPeerJs();
    this.setStatus("connecting");

    this.peer = new Peer(peerOptions(iceServers));
    this.watchBroker();

    // Nothing errors when ICE cannot find a path; it just keeps trying.
    this.timer = setTimeout(() => {
      if (this.status !== "connecting") return;
      this.hangUp();
      this.setStatus("unreachable");
    }, timeoutMs);

    // once, not on: a broker reconnect fires "open" again.
    this.peer.once("open", () => {
      this.link = this.peer.connect(PEER_PREFIX + code, { reliable: true, metadata });
      this.bindLink(this.link);
    });
    this.peer.on("error", (error) => {
      if (this.status === "connected" && BROKER_ERRORS.has(error?.type)) return;
      this.hangUp();
      this.setStatus("error", { message: describePeerError(error), type: error?.type });
    });
  }

  onLinkOpen(link) {
    if (link !== this.link) return;
    clearTimeout(this.timer);
    this.setStatus("connected");
    this.send({ type: "hello", v: PROTOCOL_VERSION, ...(this.hid ? { hid: this.hid } : {}) });
  }

  onLinkClosed(link, everOpened) {
    if (link !== this.link) return;
    this.link = null;
    clearTimeout(this.timer);
    this.setStatus(everOpened ? "dropped" : "unreachable");
  }

  send(message) {
    if (!this.link?.open) return;
    try {
      this.link.send(message);
    } catch {
      // As on the host.
    }
  }

  // Leaving on purpose: `bye` first, and a flushed close so it arrives.
  leave() {
    this.send({ type: "bye" });
    clearTimeout(this.timer);
    const link = this.link;
    const peer = this.peer;
    this.link = null;
    this.peer = null;
    link?.close({ flush: true });
    setTimeout(() => peer?.destroy(), 1000);
    this.setStatus("idle");
  }

  hangUp() {
    clearTimeout(this.timer);
    const link = this.link;
    this.link = null;
    link?.close();
    this.destroyPeer();
  }

  close() {
    this.hangUp();
    this.setStatus("idle");
  }
}
