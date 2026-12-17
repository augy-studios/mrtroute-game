// Party mode. One screen hosts a run and shows the questions; up to eight
// phones join with a code and answer on their own. The host is the only one
// that talks to the game API: it answers each question with the party's most
// common pick, then scores every player against the answer it gets back.
// Only that run, the party's, can go on the leaderboard.
//
// Pairing is js/p2p.js (docs/STUN-p2p-spec.md and docs/CFTURN-p2p-spec.md).
// Everything that crosses the channel is checked here before it is used, and
// nothing received is ever put into innerHTML.

import { api, clientKey } from "./api.js";
import {
  CODE_LENGTH,
  Guest,
  Host,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
  generateCode,
  getRelayIceServers,
  isRelayed,
  isValidCode,
  normaliseCode,
} from "./p2p.js";
import { CHAT_MAX, cleanChat, makeRateLimit } from "./chat-core.js";
import { getPlayerId, validPlayerId } from "./player-id.js";
import { makeIdBans } from "./id-bans.js";
import { chatLink, chatReceive, chatReset, chatSetSelf, chatSlow, initChat } from "./chat.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { qrSvg } from "./qr.js";
import { getSettings, saveSettings } from "./settings.js";
import { closeModal, hydrateIcons, openModal } from "./ui.js";

const MAX_PLAYERS = 8;
const ANSWER_MS = 30000;
const SNAPSHOT_MS = 50; // 20 a second, which doubles as the heartbeat
const PING_MS = 500;
const GUEST_SILENT_MS = 4000; // the host drops a guest it has not heard from
const STALE_MS = 2000; // a guest that hears nothing says the link looks stale
const HOST_GONE_MS = 6000; // ...and after this long it treats the host as gone
const REJOIN_MS = 120000; // a guest keeps rejoining a lost host this long
const REJOIN_DELAYS = [1500, 3000, 5000]; // the last one repeats
const NAME_MAX = 20;

// Online matches ("Find a match", js/matchmaking.js)
const HOST_SEAT = "host"; // in a match the host's own screen plays too
const MATCH_FILL_MS = 30000; // the host starts with 2 or more after this long
const JOIN_RETRY_MS = 2000; // the host may still be registering with the broker
const JOIN_RETRY_FOR_MS = 20000;
const MATCH_QUESTIONS = 10; // lineorder_runs.question_count default
const MATCH_SETTINGS = { questions: MATCH_QUESTIONS, seconds: ANSWER_MS / 1000 };

// Host
const HOST_CODE_KEY = "mrtnav.partyCode"; // local: the code survives a reload
const HOST_PLAYS_KEY = "mrtnav.partyHostPlays"; // local: "0" = just show the screen
const ONLINE_KEY = "mrtnav.onlineMatch"; // session: this tab's online match, to reopen after a reload
const ONLINE_MAX_AGE_MS = 15 * 60 * 1000;
const REOPEN_RETRY_MS = 2000; // the broker may still hold the code from before the reload
const REOPEN_RETRY_FOR_MS = 20000;
const HOST_STATE_KEY = "mrtnav.partyHost"; // session: the game in progress
const HOST_STATE_TTL_MS = 15 * 60 * 1000;
// Guest
const LAST_KEY = "mrtnav.partyLastCode";
const RELAY_KEY = "mrtnav.partyRelayCode"; // the code that last needed the relay
const GUEST_SESSION_KEY = "mrtnav.partyGuest"; // session: rejoin after a reload
const SEAT_KEY = "mrtnav.partySeat";
const NAME_KEY = "mrtnav.partyName";
const PREFETCH_AFTER_MS = 5000;

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. " +
  "Check the code is still the one on screen.";
const LOAD_FAILED = "Could not load pairing. Check your connection.";

const $ = (id) => document.getElementById(id);

/* ---- small helpers ---- */

const local = storage(() => localStorage);
const session = storage(() => sessionStorage);

function storage(get) {
  return {
    get(key) {
      try {
        return get().getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        if (value == null) get().removeItem(key);
        else get().setItem(key, value);
      } catch {
        // Private mode: kept for this page view only.
      }
    },
  };
}

// Builds DOM from strings as text, never as markup.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

const iconEl = (name) => h("span", { "data-icon": name });

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 24);
}

function cleanName(value, fallback) {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() : "";
  return name.slice(0, NAME_MAX) || fallback;
}

const clampInt = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null);
const str = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : "");

function seconds(ms) {
  return Math.max(0, Math.ceil(ms / 1000));
}

function joinLink(code) {
  return `${location.origin}/join?id=${code}`;
}

function spaced(code) {
  return code.split("").join(" ");
}

/* ---- screen wake lock ---- */

let wakeLock = null;
let wakeWanted = false;

async function keepAwake(on) {
  wakeWanted = on;
  if (!on) {
    const lock = wakeLock;
    wakeLock = null;
    await lock?.release().catch(() => {});
    return;
  }
  if (wakeLock || !navigator.wakeLock || document.visibilityState !== "visible") return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch {
    // Refused (battery saver, or not allowed here). The party still works.
  }
}

/* ---- switching the game card into party mode ---- */

function enterPartyView(which) {
  $("gameCard").classList.add("party-on");
  $("partyHost").classList.toggle("hidden", which !== "host");
  $("partyGuest").classList.toggle("hidden", which !== "guest");
}

function leavePartyView() {
  $("gameCard").classList.remove("party-on");
  $("partyHost").classList.add("hidden");
  $("partyGuest").classList.add("hidden");
}

export function partyActive() {
  return $("gameCard").classList.contains("party-on");
}

/* =====================================================================
   Host
   ===================================================================== */

let host = null;
let hosting = false;
let retriedTaken = false;
let reopenFor = 0; // when the broker first said the match's code was held
let game = null; // see newGame()
let hostStatus = { status: "idle" };
let hostError = null; // { text, retry }
let busy = false;
let renderedKey = "";
let tickTimer = null;
let checkTimer = null;

// Runtime only: which peer sits in which seat, and when each was last heard.
const peerSeat = new Map();
let chatLimit = makeRateLimit();
const bannedPeers = new Set(); // runtime; the banned seats live in game.banned
const bannedIds = makeIdBans({ get: (k) => session.get(k), set: (k, v) => session.set(k, v) }); // hidden player ids, kept for this tab
const seatHid = new Map(); // seat -> hidden player id, never relayed or shown
const lastHeard = new Map();

// The online match this tab belongs to, if it is still fresh. Cleared by
// whoever ends the party, and after 15 minutes.
function readOnline() {
  try {
    const m = JSON.parse(session.get(ONLINE_KEY) ?? "null");
    if (m && (m.role === "host" || m.role === "guest") && isValidCode(m.code) && Date.now() - m.ts < ONLINE_MAX_AGE_MS) return m;
  } catch {
    // Unreadable: treated as none.
  }
  session.set(ONLINE_KEY, null);
  return null;
}

function rememberOnline(role, info) {
  session.set(ONLINE_KEY, JSON.stringify({ role, ts: Date.now(), ...info }));
}

function forgetOnline(role) {
  if (!role || readOnline()?.role === role) session.set(ONLINE_KEY, null);
}

function newGame(code, seats = []) {
  return {
    code,
    reopened: false, // an online match brought back after a reload: now an ordinary party
    online: false, // an online match: the code is the match's, not ours
    banned: [], // seats the host removed: refused for the rest of the party
    hostPlays: true, // the host's own screen takes a seat (HOST_SEAT) and answers
    size: 0, // players wanted, for a match
    startedAt: 0, // when the match began waiting for players
    runId: null,
    phase: "lobby", // lobby | question | reveal | final
    question: null,
    deadline: 0,
    picks: {}, // seat -> choice, for the question on screen
    order: [], // seats in the order they answered
    reveal: null, // { answer, party, explain, correct }
    finished: false,
    result: null, // the party run's final state, from the API
    submitted: null,
    seats, // [{ seat, name, score, right, order, online, relay }]
    joined: seats.length,
  };
}

function saveGame() {
  if (!game) return session.set(HOST_STATE_KEY, null);
  const seats = game.seats.map(({ seat, name, score, right, order }) => ({ seat, name, score, right, order }));
  session.set(HOST_STATE_KEY, JSON.stringify({ ...game, seats, at: Date.now() }));
}

function loadGame() {
  try {
    const saved = JSON.parse(session.get(HOST_STATE_KEY) ?? "null");
    if (!saved || !isValidCode(saved.code)) return null;
    // Older than 15 minutes (or no stamp): not reopened.
    if (!(Date.now() - Number(saved.at) <= HOST_STATE_TTL_MS)) {
      session.set(HOST_STATE_KEY, null);
      return null;
    }
    saved.seats = (saved.seats ?? []).map((s) => ({ ...s, online: s.seat === HOST_SEAT, relay: false }));
    return saved;
  } catch {
    return null;
  }
}

const hostPref = () => local.get(HOST_PLAYS_KEY) !== "0";

function hostSeatName() {
  return cleanName(getSettings().name, "Host");
}

// Gives the host a seat while it plays, and takes it away while it only shows
// the screen. Guests keep theirs. Online matches always play.
function syncHostSeat() {
  const has = seatById(HOST_SEAT);
  if (game.hostPlays && !has) {
    game.seats.unshift({ seat: HOST_SEAT, name: hostSeatName(), score: 0, right: 0, order: 0, online: true });
  } else if (!game.hostPlays && has) {
    game.seats = game.seats.filter((s) => s.seat !== HOST_SEAT);
  }
}

function setHostPlays(on) {
  if (!game || game.online || game.phase !== "lobby" || game.runId) return;
  if (on && game.seats.length >= MAX_PLAYERS) return; // the cap counts the host's seat
  game.hostPlays = on;
  local.set(HOST_PLAYS_KEY, on ? null : "0");
  syncHostSeat();
  saveGame();
  renderHost(true);
}

const onlineSeats = () => game.seats.filter((s) => s.online);
const seatById = (id) => game.seats.find((s) => s.seat === id);
const standings = () => [...game.seats].sort((a, b) => b.score - a.score || a.order - b.order);

// `match` ({ code, size, name }) hosts an online match under exactly that
// code. The player's own stored party code is left alone.
export async function startHosting({ resume = false, match = null, reopen = null } = {}) {
  if (hosting) return;
  cancelSearch();
  matchJoin = null;
  stopGuest();
  hosting = true;

  const saved = resume ? loadGame() : null;
  // The same code again (a reload) keeps the removed players out; a new game
  // starts with none.
  if (saved || reopen) bannedIds.restore();
  else bannedIds.clear();
  // A reload during an online match: the same code, the same seats, but from
  // here on an ordinary party that the host starts by hand.
  const reopened = Boolean(reopen || saved?.online || saved?.reopened);
  keepCode = Boolean(saved || reopen);
  resumedPlain = Boolean(saved) && !reopened;
  const stored = local.get(HOST_CODE_KEY);
  const code = match?.code ?? saved?.code ?? reopen?.code ?? (isValidCode(stored) ? stored : generateCode());
  if (!match && !reopened) local.set(HOST_CODE_KEY, code);
  game = saved ?? newGame(code, reopen ? [] : game?.seats ?? []);
  game.code = code;
  if (reopened) {
    game.reopened = true;
    game.online = false;
    game.hostPlays = true;
    if (reopen && !saved) game.seats = [];
  }
  if (!match && !saved && !reopen) game.hostPlays = hostPref();
  if (!match) syncHostSeat();
  if (match) {
    game.online = true;
    game.hostPlays = true;
    game.size = match.size;
    game.startedAt = Date.now();
    game.seats = [{ seat: HOST_SEAT, name: cleanName(match.name, "Player"), score: 0, right: 0, order: 1, online: true }];
    game.joined = 1;
    matchInfo = { players: match.players, settings: match.settings, size: match.size };
    rememberOnline("host", { code, size: match.size, name: match.name, players: match.players, settings: match.settings });
  }
  saveGame();

  enterPartyView("host");
  renderHost(true);
  keepAwake(true);
  chatLink(true);

  clearInterval(tickTimer);
  clearInterval(checkTimer);
  tickTimer = setInterval(broadcast, SNAPSHOT_MS);
  checkTimer = setInterval(hostChecks, 250);

  await openHost(code);
}

// A resumed room keeps its code, whatever the broker says for a while.
let keepCode = false;
let resumedPlain = false; // an ordinary party reopened after a reload

async function openHost(code) {
  host?.close();
  peerSeat.clear();
  lastHeard.clear();
  for (const s of game.seats) s.online = s.seat === HOST_SEAT;

  const hc = new Host({ maxGuests: MAX_PLAYERS });
  host = hc;
  hc.vet = (id, metadata) => !guestRefused(id, metadata);
  hc.addEventListener("status", ({ detail }) => {
    if (hc !== host) return;
    if (detail.taken && (game.online || game.reopened || keepCode)) {
      // A match's code is never swapped. After a reload the broker may still
      // hold it for a few seconds: ask again.
      reopenFor ||= Date.now();
      if (Date.now() - reopenFor < REOPEN_RETRY_FOR_MS) {
        hostStatus = { status: "connecting" };
        renderHost();
        setTimeout(() => hc === host && openHost(game.code), REOPEN_RETRY_MS);
        return;
      }
    }
    if (detail.taken && !retriedTaken && !game.online && !game.reopened && !keepCode) {
      // Another tab, or the broker still holding this code from a reload.
      retriedTaken = true;
      newCode();
      return;
    }
    if (detail.status === "waiting") {
      retriedTaken = false;
      reopenFor = 0;
    }
    hostStatus = detail;
    renderHost();
  });
  hc.addEventListener("join", ({ detail }) => hc === host && onGuestJoin(detail));
  hc.addEventListener("leave", ({ detail }) => hc === host && onGuestLeave(detail.id));
  hc.addEventListener("message", ({ detail }) => hc === host && onGuestMessage(detail.message, detail.from));

  try {
    await hc.start(code);
  } catch {
    if (hc !== host) return;
    host = null;
    hostStatus = { status: "error", message: LOAD_FAILED, load: true };
    renderHost();
  }
}

async function newCode() {
  keepCode = false;
  resumedPlain = false;
  bannedIds.clear();
  local.set(HOST_CODE_KEY, null);
  const code = generateCode();
  local.set(HOST_CODE_KEY, code);
  game.code = code;
  saveGame();
  renderHost(true);
  await openHost(code);
}

// The page is unloading: guests rejoin the same code once it is back.
export function announceHostReload() {
  if (!hosting) return;
  host?.send({ type: "host-reload" });
  // Worth reopening with a guest or a game; an empty lobby is not.
  const worth = game.seats.some((s) => s.seat !== HOST_SEAT) || game.phase !== "lobby" || game.online || game.reopened;
  if (worth) saveGame();
  else session.set(HOST_STATE_KEY, null);
}

function endParty() {
  if (!hosting) return;
  host?.send({ type: "end" });
  const closing = host;
  host = null;
  // A moment for "end" to leave before the links close.
  setTimeout(() => closing?.close(), 300);
  hosting = false;
  clearInterval(tickTimer);
  clearInterval(checkTimer);
  const wasMatch = Boolean(game?.online || game?.reopened);
  forgetOnline("host");
  game = null;
  saveGame();
  // The code is spent: a later party gets a fresh one. A match's code was
  // never the player's own.
  if (!wasMatch) local.set(HOST_CODE_KEY, null);
  peerSeat.clear();
  lastHeard.clear();
  bannedPeers.clear();
  bannedIds.clear();
  seatHid.clear();
  chatLimit = makeRateLimit();
  chatReset();
  keepAwake(false);
  leavePartyView();
}

const seatIdOf = (id, metadata) =>
  typeof metadata?.seat === "string" && /^[A-Za-z0-9_-]{8,40}$/.test(metadata.seat) ? metadata.seat : id;

// Banned by peer id, seat id or hidden id. Checked on the hello, before the
// link is seated or displaces anybody.
function guestRefused(id, metadata) {
  const hid = validPlayerId(metadata?.hid);
  return bannedPeers.has(id) || Boolean(game?.banned?.includes(seatIdOf(id, metadata))) || Boolean(hid && bannedIds.has(hid));
}

function onGuestJoin({ id, metadata }) {
  const seatId = seatIdOf(id, metadata);
  const hid = validPlayerId(metadata?.hid);
  if (guestRefused(id, metadata)) {
    host.send({ type: "kicked" }, id);
    setTimeout(() => host?.kick(id), 200);
    return;
  }
  if (hid) seatHid.set(seatId, hid);
  else seatHid.delete(seatId);
  let seat = seatById(seatId);
  if (!seat) {
    if (game.seats.length >= MAX_PLAYERS) {
      host.send({ type: "full" }, id);
      setTimeout(() => host?.kick(id), 200);
      return;
    }
    game.joined += 1;
    seat = { seat: seatId, name: "", score: 0, right: 0, order: game.joined };
    game.seats.push(seat);
  }
  seat.name = cleanName(metadata?.name, seat.name || `Player ${seat.order}`);
  seat.online = true;
  seat.relay = false;
  // The same seat on a new link: forget the old one.
  for (const [peer, s] of peerSeat) if (s === seatId) peerSeat.delete(peer);
  peerSeat.set(id, seatId);
  lastHeard.set(id, Date.now());
  saveGame();
  renderHost();

  // Whether this player came through the relay, for the player list.
  setTimeout(async () => {
    const link = host?.links.get(id);
    if (link && (await isRelayed(link)) && peerSeat.get(id) === seatId) {
      seat.relay = true;
      renderHost();
    }
  }, 1500);
}

function onGuestLeave(id) {
  const seatId = peerSeat.get(id);
  peerSeat.delete(id);
  lastHeard.delete(id);
  if (!seatId || [...peerSeat.values()].includes(seatId)) return;
  const seat = seatById(seatId);
  if (!seat) return;
  seat.online = false;
  // Nothing to keep for somebody who left before a question.
  if (game.phase === "lobby" && !game.runId) game.seats = game.seats.filter((s) => s !== seat);
  saveGame();
  renderHost();
  maybeRevealEarly();
}

function onGuestMessage(message, from) {
  lastHeard.set(from, Date.now());
  const seatId = peerSeat.get(from);
  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "reload" }, from);
        return;
      }
      host.send(snapshotFor(seatId), from);
      break;
    case "answer":
      onAnswer(seatId, message);
      break;
    case "chat":
      if (seatById(seatId)) hostChat(seatById(seatId), from, message.text);
      break;
    case "bye": {
      // Leaving on purpose frees the seat. The code stays: others are here.
      peerSeat.delete(from);
      lastHeard.delete(from);
      game.seats = game.seats.filter((s) => s.seat !== seatId);
      host.kick(from);
      saveGame();
      renderHost();
      maybeRevealEarly();
      break;
    }
    default:
      // ping, and anything a newer build sends: nothing to do.
      break;
  }
}

/* ---- chat: guests send text to the host, which cleans, rate limits and
   relays it to everyone. Names come from the host's own seat list. ---- */

const chatId = (seat) => (seat.seat === HOST_SEAT ? "host" : `p${seat.order}`);

function hostChat(seat, from, raw) {
  if (typeof raw !== "string") return;
  const text = cleanChat(raw.slice(0, CHAT_MAX * 4));
  if (!text) return;
  const id = chatId(seat);
  if (!chatLimit.allow(id)) {
    if (from) host?.send({ type: "chatSlow" }, from);
    else chatSlow();
    return;
  }
  host?.send({ type: "chat", from: id, name: seat.name, text });
  chatReceive({ from: id, name: seat.name, text });
}

function onChatSend(text) {
  if (hosting && game) {
    hostChat(seatById(HOST_SEAT) ?? { seat: HOST_SEAT, name: hostSeatName(), order: 0 }, null, text);
  } else if (guest?.status === "connected") {
    guest.send({ type: "chat", text });
  }
}

// Host only: removes a guest and refuses it, by seat and by link, until the
// party ends.
function kickSeat(seatId) {
  const seat = seatById(seatId);
  if (!hosting || !seat || seatId === HOST_SEAT) return;
  if (!window.confirm(`Remove ${seat.name}?`)) return;
  game.banned = [...(game.banned ?? []), seatId];
  bannedIds.add(seatHid.get(seatId));
  seatHid.delete(seatId);
  for (const [peer, s] of [...peerSeat]) {
    if (s !== seatId) continue;
    bannedPeers.add(peer);
    host.send({ type: "kicked" }, peer);
    peerSeat.delete(peer);
    lastHeard.delete(peer);
    setTimeout(() => host?.kick(peer), 200);
  }
  game.seats = game.seats.filter((x) => x.seat !== seatId);
  delete game.picks[seatId];
  game.order = game.order.filter((x) => x !== seatId);
  saveGame();
  renderHost(true);
  maybeRevealEarly();
}

function hostAnswer(choice) {
  if (!game?.hostPlays) return;
  onAnswer(HOST_SEAT, { qid: game.question?.id, choice });
}

function onAnswer(seatId, message) {
  if (!seatId || game.phase !== "question" || busy) return;
  if (str(message.qid, 64) !== game.question?.id) return;
  const choice = clampInt(message.choice, 0, (game.question.options.length || 4) - 1);
  if (choice == null || seatId in game.picks) return;
  game.picks[seatId] = choice;
  game.order.push(seatId);
  saveGame();
  renderHost();
  maybeRevealEarly();
}

// Everyone still here has answered: no need to wait out the clock.
function maybeRevealEarly() {
  if (game?.phase !== "question" || busy || hostError) return;
  const here = onlineSeats();
  if (here.length && here.every((s) => s.seat in game.picks)) reveal();
}

function hostChecks() {
  if (!hosting || !game) return;
  const now = Date.now();
  // Guests that went silent: their link is dead even if it has not said so.
  for (const [peer, at] of lastHeard) if (now - at > GUEST_SILENT_MS) host?.kick(peer);
  // After a failed step the host retries by hand, not four times a second.
  if (game.phase === "question" && !busy && !hostError && now >= game.deadline) reveal();
  matchChecks(now);
  updateCountdowns();
}

// An online match starts by itself: when everyone is here, or after 30 s with
// at least two. With nobody else after 30 s it stops and offers another search.
function matchChecks(now) {
  if (!game.online || game.phase !== "lobby" || game.runId || busy || hostError) return;
  const here = onlineSeats().length;
  if (here >= game.size) return startGame();
  if (now - game.startedAt < MATCH_FILL_MS) return;
  if (here >= 2) return startGame();
  endParty();
  searchMessage("Nobody joined in time. Search again?");
  openParty();
}

/* ---- the run ---- */

async function apiStep(run) {
  if (busy) return;
  busy = true;
  hostError = null;
  renderHost();
  try {
    await run();
  } catch (err) {
    const text =
      err.code === "offline"
        ? "No connection to the game server. Players stay connected; try again once this screen is online."
        : err.code === "run_expired"
          ? "This run has expired. Start a new game."
          : err.status === 429
            ? err.message
            : "The game server did not answer. Try again in a moment.";
    hostError = { text, expired: err.code === "run_expired" || err.code === "run_not_found" };
  } finally {
    busy = false;
    saveGame();
    renderHost(true);
  }
}

function startGame() {
  apiStep(async () => {
    const run = await api.newRun();
    game.runId = run.run_id;
    game.finished = false;
    game.result = null;
    game.submitted = null;
    for (const s of game.seats) {
      s.score = 0;
      s.right = 0;
    }
    // Players who are not here any more are not in this game.
    game.seats = game.seats.filter((s) => s.online);
    await loadQuestion();
  });
}

async function loadQuestion() {
  let q;
  try {
    q = await api.question(game.runId);
  } catch (err) {
    if (err.code === "run_finished") return showFinal();
    throw err;
  }
  game.question = {
    id: q.question_id,
    index: q.index,
    total: q.total,
    prompt: q.prompt,
    options: q.options,
    level: q.difficulty_name,
    points: q.points,
  };
  game.picks = {};
  game.order = [];
  game.reveal = null;
  game.deadline = Date.now() + ANSWER_MS;
  game.phase = "question";
}

// The party's pick: the most common answer, ties to whoever answered first.
// With no answers at all, a random one, so the run can carry on.
function partyPick() {
  const counts = [0, 0, 0, 0];
  for (const seat of game.order) counts[game.picks[seat]] += 1;
  const best = Math.max(...counts);
  if (best === 0) return crypto.getRandomValues(new Uint8Array(1))[0] % game.question.options.length;
  const first = game.order.find((seat) => counts[game.picks[seat]] === best);
  return game.picks[first];
}

function reveal() {
  if (game.phase !== "question") return;
  apiStep(async () => {
    const party = partyPick();
    let r;
    try {
      r = await api.answer(game.question.id, party);
    } catch (err) {
      // Answered already, by this screen before a reload: that result stands.
      if (err.code !== "already_answered" || err.data?.answer_index == null) throw err;
      r = err.data;
    }
    const answer = r.answer_index;
    for (const s of game.seats) {
      if (s.seat in game.picks && game.picks[s.seat] === answer) {
        s.score += game.question.points;
        s.right += 1;
      }
    }
    game.reveal = { answer, party, explain: str(r.explain ?? "", 400), correct: Boolean(r.correct) };
    game.finished = Boolean(r.finished);
    game.phase = "reveal";
  });
}

function next() {
  if (game.phase !== "reveal") return;
  apiStep(async () => {
    if (game.finished) await showFinal();
    else await loadQuestion();
  });
}

async function showFinal() {
  game.phase = "final";
  game.question = null;
  game.reveal = null;
  try {
    game.result = await api.runState(game.runId);
  } catch {
    game.result = null;
  }
}

async function submitPartyRun(name) {
  const msg = $("partySubmitMsg");
  try {
    const r = await api.submit(game.runId, name);
    saveSettings({ name: r.name });
    game.submitted = { name: r.name, rank: r.rank };
    saveGame();
    renderHost(true);
  } catch (err) {
    if (msg) msg.textContent = err.code === "offline" ? "No connection. Try again once you are back online." : err.message || "That did not go through. Try again in a moment.";
    if (["already_submitted", "expired", "too_fast"].includes(err.code)) {
      game.submitted = { refused: err.message || "This run cannot be added." };
      saveGame();
      renderHost(true);
    }
  }
}

/* ---- what the guests see ---- */

function snapshotFor(seatId) {
  const seat = seatById(seatId);
  const now = Date.now();
  const q = game.question;
  const showScores = game.phase !== "question";
  const list = (game.phase === "lobby" ? game.seats : standings()).map((s) => ({
    name: s.name,
    score: s.score,
    online: Boolean(s.online),
    answered: game.phase === "question" ? s.seat in game.picks : undefined,
    you: s.seat === seatId,
  }));
  return {
    type: "state",
    v: PROTOCOL_VERSION,
    phase: game.phase,
    locked: busy && game.phase === "question",
    question: q && { id: q.id, index: q.index, total: q.total, prompt: q.prompt, options: q.options, level: q.level, points: q.points },
    remainingMs: game.phase === "question" ? Math.max(0, game.deadline - now) : 0,
    players: list,
    scores: showScores,
    me: seat ? chatId(seat) : null,
    you: seat
      ? {
          name: seat.name,
          score: seat.score,
          choice: seatId in game.picks ? game.picks[seatId] : null,
        }
      : null,
    reveal: game.reveal && { answer: game.reveal.answer, party: game.reveal.party, explain: game.reveal.explain },
    notice: hostError ? "The host is waiting on the game server." : null,
  };
}

function broadcast() {
  if (!host || !game) return;
  for (const [peer, seat] of peerSeat) host.send(snapshotFor(seat), peer);
}

/* ---- host screen ---- */

function hostStatusText() {
  switch (hostStatus.status) {
    case "connecting":
      return "Opening the party.";
    case "waiting":
      return "Waiting for players to join.";
    case "connected": {
      const n = onlineSeats().length;
      return n === 1 ? "1 player connected." : `${n} players connected.`;
    }
    case "error":
      return hostStatus.message || "The pairing service had a problem.";
    default:
      return "";
  }
}

function playerList({ scores, answered }) {
  const rows = (scores ? standings() : game.seats).map((s, i) =>
    h(
      "li",
      { class: `player${s.online ? "" : " away"}` },
      scores ? h("span", { class: "player-rank", text: String(i + 1) }) : null,
      h("span", { class: "player-name", text: s.name }),
      s.relay ? h("span", { class: "chip tiny", text: "via relay" }) : null,
      !s.online ? h("span", { class: "chip tiny", text: "away" }) : null,
      answered && s.seat in game.picks ? h("span", { class: "player-tick", "aria-label": "answered" }, iconEl("check")) : null,
      scores ? h("span", { class: "player-score", text: String(s.score) }) : null,
      s.seat !== HOST_SEAT
        ? h("button", { type: "button", class: "player-kick", text: "Remove", "aria-label": `Remove ${s.name}`, onclick: () => kickSeat(s.seat) })
        : null
    )
  );
  if (!rows.length) return h("p", { class: "party-empty", text: "Nobody here yet." });
  return h("ol", { class: "players" }, rows);
}

function optionGrid(q, { reveal, picks, answerable = false }) {
  const counts = q.options.map(() => 0);
  if (picks) for (const choice of Object.values(picks)) counts[choice] += 1;
  return h(
    "div",
    { class: "options", role: "group" },
    q.options.map((option, i) => {
      const right = reveal && i === reveal.answer;
      const mine = answerable && !reveal && game.picks[HOST_SEAT] === i;
      const cls = ["option", mine ? "picked" : "", right ? "right" : "", reveal && !right ? "dim" : ""].filter(Boolean).join(" ");
      return h(
        "button",
        { type: "button", class: cls, disabled: !answerable || HOST_SEAT in game.picks, onclick: answerable ? () => hostAnswer(i) : null },
        h("span", { class: "key", "aria-hidden": "true", text: String(i + 1) }),
        h("span", { class: "label", text: option }),
        reveal ? h("span", { class: "count", text: counts[i] === 1 ? "1 pick" : `${counts[i]} picks` }) : null,
        right ? h("span", { class: "mark" }, iconEl("check")) : null
      );
    })
  );
}

function actions(...buttons) {
  return h("div", { class: "round-actions" }, buttons);
}

function button(label, icon, onclick, { primary = false, disabled = false } = {}) {
  return h(
    "button",
    { type: "button", class: `btn ${primary ? "btn-primary" : "btn-quiet"} pill`, onclick, disabled: disabled || busy },
    icon ? iconEl(icon) : null,
    label
  );
}

function hostRoleToggle() {
  const seatsFull = game.seats.length >= MAX_PLAYERS && !game.hostPlays;
  const opt = (label, on) =>
    h("button", {
      type: "button",
      class: `mode-btn${game.hostPlays === on ? " active" : ""}`,
      "aria-pressed": String(game.hostPlays === on),
      disabled: on && seatsFull,
      onclick: () => setHostPlays(on),
      text: label,
    });
  return h(
    "div",
    { class: "host-role" },
    h("p", { class: "modal-section-label", text: "You" }),
    h("div", { class: "mode-toggle", id: "hostRoleToggle" }, opt("Play", true), opt("Just show the screen", false)),
    h("p", { class: "mode-note", text: game.hostPlays ? `You answer on this screen too. Up to ${MAX_PLAYERS - 1} guests can join.` : `This screen only shows the game. Up to ${MAX_PLAYERS} guests can join.` })
  );
}

function hostView() {
  const g = game;
  const parts = [];

  if (g.phase === "lobby" && g.online) {
    const here = onlineSeats().length;
    parts.push(
      h("span", { class: "chip tiny", text: "Online match" }),
      h("h3", { class: "party-title", text: "Match found" }),
      h("p", { class: "party-lead", text: `${here} of ${g.size} players here. You are the host.` }),
      optionsLine(matchInfo?.settings ?? MATCH_SETTINGS),
      playerList({ scores: false }),
      actions(
        button("Start now", "next", startGame, { primary: true, disabled: here < 2 }),
        button("Leave match", "close", endParty)
      )
    );
  } else if (g.phase === "lobby") {
    parts.push(
      h("h3", { class: "party-title", text: "Join the party" }),
      g.reopened ? h("p", { class: "mode-note", role: "status", text: `Reopened your online match: players can rejoin with code ${g.code}.` }) : null,
      !g.reopened && resumedPlain ? h("p", { class: "mode-note", role: "status", text: `Reopened your game. Players can rejoin with code ${g.code}.` }) : null,
      h("p", { class: "party-lead", text: "Scan the code with a phone, or open the link and enter the code." }),
      h("div", { class: "party-qr", "aria-hidden": "true" }),
      h("p", { class: "party-code", "aria-label": `Code ${spaced(g.code)}`, text: g.code }),
      h("p", { class: "party-link", text: joinLink(g.code).replace(/^https?:\/\//, "") }),
      hostRoleToggle(),
      playerList({ scores: false }),
      actions(
        button("Start the game", "next", startGame, { primary: true, disabled: !onlineSeats().length }),
        g.reopened ? null : button("New code", "refresh", () => newCode()),
        button("End party", "close", endParty)
      )
    );
  } else if (g.online) {
    parts.push(h("p", { class: "party-joinbar" }, "Online match"));
  } else {
    parts.push(
      h("p", { class: "party-joinbar" }, "Join at ", h("strong", { text: joinLink(g.code).replace(/^https?:\/\//, "").replace(/\?id=.*/, "") }), " with code ", h("strong", { text: g.code }))
    );
  }

  if (g.phase === "question" || g.phase === "reveal") {
    const q = g.question;
    const answered = Object.keys(g.picks).length;
    parts.push(
      h(
        "p",
        { class: "round-meta" },
        h("span", { text: `Question ${q.index} of ${q.total}` }),
        h("span", { class: "chip level", text: `${q.level}, ${q.points} points` }),
        g.phase === "question" ? h("span", { class: "countdown", "data-countdown": "host" }) : null
      ),
      h("h3", { class: "prompt", text: q.prompt }),
      optionGrid(q, { reveal: g.reveal, picks: g.phase === "reveal" ? g.picks : null, answerable: g.hostPlays && g.phase === "question" && !busy })
    );
    if (g.phase === "question") {
      parts.push(
        h("p", { class: "feedback", text: busy ? "Time is up. Checking the answer." : `${answered} of ${onlineSeats().length} answered.` }),
        playerList({ scores: false, answered: true }),
        actions(button("Reveal now", "flag", reveal, { primary: true }), button("End party", "close", endParty))
      );
    } else {
      const r = g.reveal;
      const counted = Object.keys(g.picks).length;
      parts.push(
        h("p", {
          class: "feedback right",
          text: `It was ${q.options[r.answer]}.` + (counted ? "" : " Nobody answered, so the party guessed."),
        }),
        r.explain ? h("p", { class: "explain", text: r.explain }) : null,
        playerList({ scores: true }),
        actions(
          button(g.finished ? "Final standings" : "Next question", "next", next, { primary: true }),
          button("End party", "close", endParty)
        )
      );
    }
  }

  if (g.phase === "final") {
    const top = standings();
    const winners = top.filter((s) => top.length && s.score === top[0].score && s.score > 0);
    parts.push(
      h("h3", { class: "result-title", text: "Final standings" }),
      h("p", {
        class: "result-score",
        text: winners.length === 0 ? "Nobody scored this time." : winners.length === 1 ? `${winners[0].name} wins.` : `A tie: ${winners.map((w) => w.name).join(", ")}.`,
      }),
      playerList({ scores: true })
    );
    const res = g.result;
    if (res) parts.push(h("p", { class: "result-correct", text: `The party's own run scored ${res.score} points, ${res.correct} of ${res.question_count} right.` }));
    if (g.submitted?.name) {
      parts.push(h("div", { class: "submitted", role: "status" }, h("span", { class: "ok-icon" }, iconEl("check")), h("p", { text: `Added as ${g.submitted.name}, ranked ${g.submitted.rank}.` })));
    } else if (g.submitted?.refused) {
      parts.push(h("p", { class: "submit-msg", text: g.submitted.refused }));
    } else if (res && !res.submitted && !res.expired) {
      const input = h("input", {
        id: "partyName",
        class: "field",
        type: "text",
        placeholder: "Party name",
        maxlength: String(NAME_MAX),
        autocomplete: "off",
        spellcheck: "false",
      });
      input.value = getSettings().name ?? "";
      parts.push(
        h(
          "form",
          {
            class: "submit",
            autocomplete: "off",
            onsubmit: (e) => {
              e.preventDefault();
              const name = input.value.trim();
              if (!name) {
                $("partySubmitMsg").textContent = "Enter a name.";
                return;
              }
              e.submitter && (e.submitter.disabled = true);
              submitPartyRun(name).finally(() => e.submitter && (e.submitter.disabled = false));
            },
          },
          h("label", { for: "partyName", class: "submit-label", text: "Add the party's run to the leaderboard" }),
          h("div", { class: "name-row" }, input, h("button", { class: "btn btn-primary", type: "submit", text: "Add" })),
          h("p", { id: "partySubmitMsg", class: "submit-msg", role: "status", "aria-live": "polite" })
        )
      );
    }
    parts.push(actions(button("Play again", "refresh", startGame, { primary: true }), button("End party", "close", endParty)));
  }

  if (hostError) {
    parts.push(
      h("p", { class: "feedback error", text: hostError.text }),
      actions(
        hostError.expired
          ? button("New game", "refresh", startGame, { primary: true })
          : button("Try again", "refresh", retryStep, { primary: true })
      )
    );
  }
  return parts;
}

function retryStep() {
  if (!game.runId || hostError?.expired) return startGame();
  if (game.phase === "question") return reveal();
  if (game.phase === "reveal") return next();
  apiStep(loadQuestion);
}

// Redrawn when something a person would notice changes, not 20 times a
// second, so buttons are never swapped out under a finger.
function renderHost(force = false) {
  if (!game) return;
  const status = hostStatusText();
  $("hostStatus").textContent = status;
  $("hostStatus").dataset.tone = hostStatus.status === "error" ? "error" : "";

  const key = JSON.stringify([game, busy, hostError, hostStatus.status, onlineSeats().length]);
  if (!force && key === renderedKey) return;
  renderedKey = key;

  const body = $("hostBody");
  const focused = document.activeElement?.id;
  const typed = $("partyName")?.value;
  body.replaceChildren(...hostView().filter(Boolean));
  const qr = body.querySelector(".party-qr");
  // Our own SVG from our own link: safe as markup.
  if (qr) qr.innerHTML = qrSvg(joinLink(game.code));
  if (hostStatus.status === "error" && hostStatus.load) {
    body.prepend(actions(button("Try again", "refresh", () => openHost(game.code), { primary: true })));
  }
  if (typed != null && $("partyName")) $("partyName").value = typed;
  hydrateIcons(body);
  updateCountdowns();
  if (focused) $(focused)?.focus({ preventScroll: true });
}

function updateCountdowns() {
  const hostEl = document.querySelector('[data-countdown="host"]');
  if (hostEl && game?.phase === "question") hostEl.textContent = `${seconds(game.deadline - Date.now())} s`;
  const guestEl = document.querySelector('[data-countdown="guest"]');
  if (guestEl && view.state?.phase === "question") {
    guestEl.textContent = `${seconds(view.state.remainingMs - (Date.now() - view.receivedAt))} s`;
  }
}

/* =====================================================================
   Guest, with the relay fallback from docs/CFTURN-p2p-spec.md
   ===================================================================== */

let guest = null;
let code = "";
let mode = "direct"; // "direct" | "relay"
let prefetch = null;
let prefetchTimer = null;
let pingTimer = null;
let staleTimer = null;
let dropRetries = 0;
let rejoinUntil = 0; // Date.now() deadline while rejoining a lost host
let rejoinTimer = null;
// Online match, as a guest: { code, name, startedAt, failed }. Null otherwise.
let matchJoin = null;
let joinRetryTimer = null;
// What the "Match found" screen shows: { players, settings, size }.
let matchInfo = null;

// What the guest screen shows.
const view = {
  status: { status: "idle" },
  relayBadge: false,
  state: null, // the last snapshot, checked
  receivedAt: 0,
  pending: null, // { qid, choice } sent, not yet confirmed by a snapshot
  ended: null, // why the party is over for this guest
  renderedKey: "",
};

function seatId() {
  let seat = local.get(SEAT_KEY);
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(seat ?? "")) {
    seat = randomId();
    local.set(SEAT_KEY, seat);
  }
  return seat;
}

export async function join(input, { forceRelay = false, name, auto = false } = {}) {
  // A rejoin by the timer keeps its window; anything else starts fresh.
  if (!auto) {
    dropRetries = 0;
    rejoinUntil = 0;
    clearTimeout(rejoinTimer);
  }
  code = normaliseCode(input);
  if (!isValidCode(code)) {
    renderGuestStatus({ status: "error", message: `A code is ${CODE_LENGTH} characters.` });
    return;
  }
  if (hosting) endParty();
  if (name !== undefined) local.set(NAME_KEY, cleanName(name, "") || null);
  session.set(GUEST_SESSION_KEY, code);
  view.ended = null;
  view.state = null;
  view.pending = null;
  enterPartyView("guest");
  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || session.get(RELAY_KEY) === code;
  await attempt(relayFirst ? "relay" : "direct");
}

async function attempt(nextMode) {
  mode = nextMode;
  clearTimeout(prefetchTimer);
  guest?.close();
  guest = null;
  view.relayBadge = false;

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    renderGuestStatus({ status: "connecting", relay: true });
    iceServers = await (prefetch || getRelayIceServers());
    prefetch = null;
    if (mode !== "relay" || guest) return; // left, or joined again, meanwhile
    if (!iceServers) {
      // Relay unavailable: report as the STUN-only spec does.
      renderGuestStatus({ status: "unreachable" });
      return;
    }
  }

  const g = new Guest();
  guest = g;
  g.addEventListener("status", ({ detail }) => {
    if (g !== guest) return; // stale attempt
    onStatus(detail);
  });
  g.addEventListener("message", ({ detail: { message } }) => {
    if (g !== guest) return;
    onHostMessage(message);
  });

  const metadata = {
    seat: seatId(),
    name: cleanName(matchJoin ? matchJoin.name : (local.get(NAME_KEY) ?? getSettings().name ?? ""), ""),
  };
  try {
    await g.connect(code, metadata, {
      hid: getPlayerId(),
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    if (!matchJoin) local.set(LAST_KEY, code);
  } catch {
    if (g !== guest) return;
    renderGuestStatus({ status: "error", message: LOAD_FAILED });
  }
}

function onStatus(detail) {
  // Warm the relay credentials while a slow direct attempt is still running.
  if (detail.status === "connecting" && mode === "direct") {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  }

  // A match's host may not have reached the broker yet: ask again shortly.
  if (detail.status === "error" && detail.type === "peer-unavailable" && matchJoin && !matchJoin.failed) {
    if (Date.now() - matchJoin.startedAt < JOIN_RETRY_FOR_MS) {
      const at = code;
      clearTimeout(joinRetryTimer);
      joinRetryTimer = setTimeout(() => {
        if (code === at && matchJoin && !view.ended) join(at);
      }, JOIN_RETRY_MS);
      renderGuestStatus({ status: "connecting", waitingHost: true });
      return;
    }
    matchJoin.failed = true;
    if (matchJoin.resumed) {
      // A reload that could not find the host: the normal error, no search.
      forgetOnline("guest");
      matchJoin = null;
    }
  }

  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay"); // one retry, never more
    return;
  }

  // While rejoining a lost host, "nobody on that code" means it has not
  // registered again yet, and a path that fails is worth another go.
  if (
    rejoining() &&
    !view.ended &&
    (detail.status === "unreachable" || (detail.status === "error" && detail.type === "peer-unavailable"))
  ) {
    renderGuestStatus({ status: "dropped" });
    scheduleRejoin();
    return;
  }

  if (detail.status === "connected") {
    clearTimeout(prefetchTimer);
    session.set(RELAY_KEY, mode === "relay" ? code : null);
    view.receivedAt = Date.now();
    startPinging();
    keepAwake(true);
    const g = guest;
    setTimeout(async () => {
      if (g === guest && (await isRelayed(g.link))) {
        view.relayBadge = true;
        renderGuest(true);
      }
    }, 1500);
  } else {
    stopPinging();
    keepAwake(false);
  }

  if (detail.status === "dropped" && !view.ended) scheduleRejoin();
  if (!hosting) chatLink(detail.status === "connected");

  renderGuestStatus({ ...detail, relay: mode === "relay" });
}

const rejoining = () => rejoinUntil > 0 && Date.now() < rejoinUntil;

// A host that reloaded, or a blip: try the same code again with a growing
// wait, for a couple of minutes.
function scheduleRejoin() {
  if (view.ended) return;
  rejoinUntil ||= Date.now() + REJOIN_MS;
  if (!rejoining()) {
    // Given up: the status line says so and the Reconnect button stays.
    rejoinUntil = 0;
    renderGuestStatus({ status: "dropped" });
    return;
  }
  const wait = REJOIN_DELAYS[Math.min(dropRetries, REJOIN_DELAYS.length - 1)];
  dropRetries += 1;
  const at = code;
  clearTimeout(rejoinTimer);
  rejoinTimer = setTimeout(() => {
    if (code === at && !view.ended && guest?.status !== "connected" && guest?.status !== "connecting") {
      join(at, { auto: true });
    }
  }, wait);
}

// The host is gone or reloading: hang up the dead link and rejoin.
function hostGone() {
  if (view.ended || !guest) return;
  const g = guest;
  guest = null;
  g.close();
  stopPinging();
  keepAwake(false);
  renderGuestStatus({ status: "dropped" });
  scheduleRejoin();
}

function startPinging() {
  stopPinging();
  pingTimer = setInterval(() => guest?.send({ type: "ping" }), PING_MS);
  staleTimer = setInterval(() => {
    if (Date.now() - view.receivedAt > HOST_GONE_MS) {
      hostGone();
      return;
    }
    renderGuestStatus(view.status);
    updateCountdowns();
  }, 250);
}

function stopPinging() {
  clearInterval(pingTimer);
  clearInterval(staleTimer);
}

// Anything from the host is checked field by field before it is used.
function readState(m) {
  const phase = ["lobby", "question", "reveal", "final"].includes(m.phase) ? m.phase : null;
  if (!phase) return null;
  let question = null;
  if (m.question && typeof m.question === "object") {
    const options = Array.isArray(m.question.options) ? m.question.options.slice(0, 4).map((o) => str(o, 120)) : [];
    if (options.length >= 2) {
      question = {
        id: str(m.question.id, 64),
        index: clampInt(m.question.index, 1, 99) ?? 1,
        total: clampInt(m.question.total, 1, 99) ?? 1,
        prompt: str(m.question.prompt, 400),
        options,
        level: str(m.question.level, 40),
        points: clampInt(m.question.points, 0, 1000) ?? 0,
      };
    }
  }
  if ((phase === "question" || phase === "reveal") && !question) return null;
  const players = (Array.isArray(m.players) ? m.players : []).slice(0, MAX_PLAYERS).map((p) => ({
    name: cleanName(p?.name, "Player"),
    score: clampInt(p?.score, 0, 1e6) ?? 0,
    online: p?.online === true,
    answered: p?.answered === true,
    you: p?.you === true,
  }));
  const you = m.you && typeof m.you === "object"
    ? {
        name: cleanName(m.you.name, "You"),
        score: clampInt(m.you.score, 0, 1e6) ?? 0,
        choice: question ? clampInt(m.you.choice, 0, question.options.length - 1) : null,
      }
    : null;
  let reveal = null;
  if (phase === "reveal" && m.reveal && question) {
    const answer = clampInt(m.reveal.answer, 0, question.options.length - 1);
    if (answer != null) reveal = { answer, party: clampInt(m.reveal.party, 0, 3), explain: str(m.reveal.explain, 400) };
  }
  const remainingMs = Math.min(Math.max(Number(m.remainingMs) || 0, 0), 120000);
  return {
    phase,
    locked: m.locked === true,
    question,
    remainingMs,
    players,
    scores: m.scores === true,
    you,
    reveal,
    notice: m.notice ? str(m.notice, 200) : null,
    me: str(m.me, 12),
  };
}

function onHostMessage(message) {
  view.receivedAt = Date.now();
  switch (message.type) {
    case "state": {
      const state = readState(message);
      if (!state) return;
      if (view.pending && (state.question?.id !== view.pending.qid || state.you?.choice != null || state.phase !== "question")) {
        view.pending = null;
      }
      dropRetries = 0;
      rejoinUntil = 0;
      view.state = state;
      chatSetSelf(state.me || null);
      renderGuest();
      break;
    }
    case "chat":
      chatReceive(message);
      break;
    case "chatSlow":
      chatSlow();
      break;
    case "kicked":
      finishGuest("The host removed you from the game.");
      break;
    case "full":
      finishGuest("This party is full: it already has eight players.");
      break;
    case "end":
      finishGuest("The host left the game.");
      break;
    case "host-reload":
      hostGone();
      break;
    case "reload":
      finishGuest("The host is on a newer version of the game. Reload this page to join.", { reload: true });
      break;
    default:
      break; // unknown types are ignored, never thrown on
  }
}

function finishGuest(text, { reload = false } = {}) {
  view.ended = { text, reload };
  clearTimeout(rejoinTimer);
  rejoinUntil = 0;
  session.set(GUEST_SESSION_KEY, null);
  session.set(RELAY_KEY, null);
  local.set(LAST_KEY, null);
  forgetOnline("guest");
  const g = guest;
  guest = null;
  g?.close();
  stopPinging();
  keepAwake(false);
  chatReset();
  renderGuestStatus({ status: "idle" });
}

export function leave() {
  guest?.leave();
  guest = null;
  stopGuest();
}

function stopGuest() {
  clearTimeout(joinRetryTimer);
  clearTimeout(rejoinTimer);
  rejoinUntil = 0;
  dropRetries = 0;
  matchJoin = null;
  const g = guest;
  guest = null;
  g?.close();
  mode = "direct";
  clearTimeout(prefetchTimer);
  stopPinging();
  session.set(GUEST_SESSION_KEY, null);
  session.set(RELAY_KEY, null);
  local.set(LAST_KEY, null);
  forgetOnline("guest");
  view.state = null;
  view.ended = null;
  view.status = { status: "idle" };
  if (!hosting) chatReset();
  if (!hosting) {
    keepAwake(false);
    leavePartyView();
  }
}

function sendAnswer(choice) {
  const s = view.state;
  if (!s || s.phase !== "question" || s.locked || s.you?.choice != null || view.pending) return;
  if (guest?.status !== "connected" || choice >= s.question.options.length) return;
  view.pending = { qid: s.question.id, choice };
  guest.send({ type: "answer", qid: s.question.id, choice });
  renderGuest(true);
}

/* ---- guest screen ---- */

function guestStatusText(detail) {
  switch (detail.status) {
    case "connecting":
      if (detail.waitingHost) return "Waiting for the host to be ready.";
      if (rejoining()) return "Host disconnected. Reconnecting.";
      return detail.relay ? "Trying another route..." : "Connecting to the party.";
    case "connected":
      return Date.now() - view.receivedAt > STALE_MS ? "The connection looks stale. Waiting for the host." : "";
    case "dropped":
      return rejoining() ? "Host disconnected. Reconnecting." : "Lost the connection to the host.";
    case "unreachable":
      return UNREACHABLE;
    case "error":
      return detail.message || "The connection failed.";
    default:
      return "";
  }
}

function renderGuestStatus(detail) {
  view.status = detail;
  const el = $("guestStatus");
  const text = view.ended ? "" : guestStatusText(detail);
  if (el.textContent !== text) el.textContent = text;
  el.dataset.tone = ["unreachable", "error"].includes(detail.status) ? "error" : detail.status === "connected" && text ? "warn" : "";
  renderGuest();
}

function guestView() {
  const s = view.state;
  const status = view.status.status;
  const parts = [];

  if (view.ended) {
    parts.push(
      h("span", { class: "card-icon" }, iconEl("flag")),
      h("p", { text: view.ended.text }),
      actions(
        view.ended.reload
          ? button("Reload", "refresh", () => location.reload(), { primary: true })
          : button("Back to the game", "next", () => stopGuest(), { primary: true })
      )
    );
    return parts;
  }

  if (status !== "connected" || !s) {
    if (matchJoin) {
      parts.push(
        h("span", { class: "chip tiny", text: "Online match" }),
        h("h3", { class: "party-title", text: "Match found" }),
        matchPlayers(),
        optionsLine(matchInfo?.settings ?? {})
      );
    } else {
      parts.push(h("span", { class: "card-icon" }, iconEl("users")), h("p", { class: "party-lead", text: `Code ${code}` }));
    }
    const retry = ["unreachable", "error", "dropped"].includes(status);
    parts.push(
      actions(
        matchJoin && retry ? button("Search again", "refresh", () => searchAgain(), { primary: true }) : null,
        !matchJoin && retry ? button(status === "dropped" ? "Reconnect" : "Try again", "refresh", () => join(code), { primary: true }) : null,
        button("Leave", "close", leave)
      )
    );
    return parts;
  }

  const me = s.you;
  parts.push(
    h(
      "p",
      { class: "round-meta" },
      h("span", { text: me ? `Playing as ${me.name}` : "Joined" }),
      view.relayBadge ? h("span", { class: "chip tiny", text: "via relay" }) : null,
      me && s.phase !== "lobby" ? h("span", { class: "score" }, h("span", { text: String(me.score) }), " points") : null
    )
  );

  if (s.phase === "lobby" && matchJoin) parts.push(h("span", { class: "chip tiny", text: "Online match" }), optionsLine(matchInfo?.settings ?? {}));
  if (s.phase === "lobby") {
    parts.push(h("h3", { class: "party-title", text: "You're in." }), h("p", { class: "party-lead", text: "Waiting for the host to start the game." }));
  }

  if (s.phase === "question" || s.phase === "reveal") {
    const q = s.question;
    const mine = me?.choice ?? view.pending?.choice ?? null;
    const canAnswer = s.phase === "question" && !s.locked && me?.choice == null && !view.pending;
    parts.push(
      h(
        "p",
        { class: "round-meta" },
        h("span", { text: `Question ${q.index} of ${q.total}` }),
        h("span", { class: "chip level", text: `${q.level}, ${q.points} points` }),
        s.phase === "question" ? h("span", { class: "countdown", "data-countdown": "guest" }) : null
      ),
      h("h3", { class: "prompt", text: q.prompt }),
      h(
        "div",
        { class: "options", role: "group" },
        q.options.map((option, i) => {
          const right = s.reveal && i === s.reveal.answer;
          const picked = i === mine;
          const cls = [
            "option",
            s.phase === "question" && picked ? "picked" : "",
            right ? "right" : "",
            s.reveal && picked && !right ? "wrong" : "",
            s.reveal && !right && !picked ? "dim" : "",
          ].filter(Boolean).join(" ");
          return h(
            "button",
            { type: "button", class: cls, disabled: !canAnswer, onclick: () => sendAnswer(i) },
            h("span", { class: "key", "aria-hidden": "true", text: String(i + 1) }),
            h("span", { class: "label", text: option }),
            s.reveal && (right || picked) ? h("span", { class: "mark" }, iconEl(right ? "check" : "cross")) : null
          );
        })
      )
    );
    let line = "";
    let tone = "";
    if (s.phase === "question") {
      if (me?.choice != null) line = "Answer locked in. Waiting for the others.";
      else if (view.pending) line = "Sending your answer.";
      else if (s.locked) line = "Time is up.";
    } else if (s.reveal) {
      if (mine == null) [line, tone] = [`No answer. It was ${q.options[s.reveal.answer]}.`, "miss"];
      else if (mine === s.reveal.answer) [line, tone] = [`Correct. +${q.points} points.`, "right"];
      else [line, tone] = [`Not quite. It was ${q.options[s.reveal.answer]}.`, "miss"];
    }
    parts.push(h("p", { class: `feedback${tone ? ` ${tone}` : ""}`, role: "status", "aria-live": "polite", text: line }));
    if (s.reveal?.explain) parts.push(h("p", { class: "explain", text: s.reveal.explain }));
  }

  if (s.phase === "final") {
    const place = s.players.findIndex((p) => p.you) + 1;
    parts.push(
      h("h3", { class: "result-title", text: "Final standings" }),
      place ? h("p", { class: "result-score", text: place === 1 ? "You won." : `You came ${ordinal(place)}.` }) : null
    );
  }

  if (s.notice) parts.push(h("p", { class: "feedback miss", text: s.notice }));

  const rows = s.players.map((p, i) =>
    h(
      "li",
      { class: `player${p.online ? "" : " away"}${p.you ? " you" : ""}` },
      s.scores ? h("span", { class: "player-rank", text: String(i + 1) }) : null,
      h("span", { class: "player-name", text: p.name }),
      p.answered ? h("span", { class: "player-tick", "aria-label": "answered" }, iconEl("check")) : null,
      s.scores ? h("span", { class: "player-score", text: String(p.score) }) : null
    )
  );
  if (rows.length) parts.push(h("ol", { class: "players" }, rows));
  parts.push(actions(button("Leave party", "close", leave)));
  return parts;
}

function ordinal(n) {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th";
  return `${n}${suffix}`;
}

function renderGuest(force = false) {
  if ($("partyGuest").classList.contains("hidden")) return;
  const s = view.state;
  const key = JSON.stringify([
    view.status.status,
    view.status.message,
    view.ended,
    view.pending,
    view.relayBadge,
    s && { ...s, remainingMs: 0 },
  ]);
  if (force || key !== view.renderedKey) {
    view.renderedKey = key;
    const body = $("guestBody");
    body.replaceChildren(...guestView().filter(Boolean));
    hydrateIcons(body);
  }
  updateCountdowns();
}

/* =====================================================================
   Online matches: "Find a match" in the party window
   ===================================================================== */

let search = null;

function optionsLine(settings) {
  const parts = [];
  if (Number.isFinite(settings?.questions)) parts.push(`${settings.questions} questions`);
  if (Number.isFinite(settings?.seconds)) parts.push(`${settings.seconds} s each`);
  return h("p", { class: "party-lead", text: parts.length ? `Host's options: ${parts.join(", ")}` : "" });
}

function matchPlayers() {
  const list = (matchInfo?.players ?? []).slice(0, MAX_PLAYERS);
  if (!list.length) return h("p", { class: "party-empty", text: "Joining the host." });
  return h(
    "ol",
    { class: "players" },
    list.map((p) =>
      h("li", { class: "player" }, h("span", { class: "player-name", text: cleanName(p.name, "Player") }), p.host ? h("span", { class: "chip tiny", text: "host" }) : null)
    )
  );
}

function searchMessage(text) {
  $("matchMsg").textContent = text || "";
}

function showSearching(on) {
  $("matchIdle").classList.toggle("hidden", on);
  $("matchBusy").classList.toggle("hidden", !on);
}

function cancelSearch() {
  search?.cancel();
  search = null;
  showSearching(false);
}

function searchAgain() {
  stopGuest();
  openParty();
}

function startSearch() {
  if (search) return;
  searchMessage("");
  const size = Number($("matchSize").value) || 2;
  const name = cleanName(getSettings().name ?? "", "");
  const s = new MatchSearch({
    clientKey: clientKey(),
    size,
    code: generateCode(),
    name,
    settings: MATCH_SETTINGS,
  });
  search = s;
  s.addEventListener("status", ({ detail }) => {
    if (s !== search) return;
    const others = detail.searching;
    $("matchStatus").textContent =
      `Searching for players… ${formatWait(detail.waitedMs)}` + (others > 0 ? `, ${others} other${others === 1 ? "" : "s"} searching` : "");
  });
  s.addEventListener("error", ({ detail }) => {
    if (s !== search) return;
    search = null;
    showSearching(false);
    searchMessage(detail.message);
  });
  s.addEventListener("matched", ({ detail }) => {
    if (s !== search) return;
    search = null;
    showSearching(false);
    closeModal("partyModal");
    onMatched(detail, name);
  });
  showSearching(true);
  $("matchStatus").textContent = "Searching for players… 0:00";
  s.start();
}

function onMatched(m, name) {
  if (!isValidCode(m.code)) {
    openParty();
    searchMessage("The match could not start. Search again.");
    return;
  }
  const info = { players: m.players, settings: m.settings, size: m.size };
  if (m.role === "host") {
    startHosting({ match: { code: m.code, size: m.size, name, ...info } });
    return;
  }
  if (hosting) endParty();
  matchInfo = info;
  matchJoin = { code: m.code, name, startedAt: Date.now(), failed: false };
  rememberOnline("guest", { code: m.code, size: m.size, name, players: m.players, settings: m.settings });
  join(m.code);
}

/* =====================================================================
   The party window, and wiring
   ===================================================================== */

function openParty(prefill = "") {
  const offline = navigator.onLine === false;
  $("partyOffline").classList.toggle("hidden", !offline);
  $("partyJoinMsg").textContent = "";
  if (!search) showSearching(false);
  const last = normaliseCode(local.get(LAST_KEY));
  $("partyCodeInput").value = prefill || last || "";
  $("partyNameInput").value = local.get(NAME_KEY) ?? getSettings().name ?? "";
  openModal("partyModal");
  if (prefill) $("partyNameInput").focus();
}

function onJoinSubmit(event) {
  event.preventDefault();
  const typed = normaliseCode($("partyCodeInput").value);
  if (!isValidCode(typed)) {
    $("partyJoinMsg").textContent = `A code is ${CODE_LENGTH} characters, letters and numbers.`;
    $("partyCodeInput").focus();
    return;
  }
  closeModal("partyModal");
  matchJoin = null;
  join(typed, { name: $("partyNameInput").value });
}

export function initParty() {
  $("partyBtn").addEventListener("click", () => openParty());
  $("matchFindBtn").addEventListener("click", startSearch);
  $("matchCancelBtn").addEventListener("click", cancelSearch);
  // Closing the window, however it closes, ends the search.
  new MutationObserver(() => {
    if ($("partyModal").classList.contains("hidden")) cancelSearch();
  }).observe($("partyModal"), { attributes: true, attributeFilter: ["class"] });
  $("partyHostBtn").addEventListener("click", () => {
    cancelSearch();
    closeModal("partyModal");
    startHosting();
  });
  $("partyJoinForm").addEventListener("submit", onJoinSubmit);
  initChat(onChatSend);

  // Number keys answer on a phone with a keyboard too.
  document.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || document.body.classList.contains("modal-open")) return;
    if (e.target.closest?.("input, textarea")) return;
    const n = Number(e.key);
    if (n >= 1 && n <= 4 && !$("partyGuest").classList.contains("hidden")) sendAnswer(n - 1);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (wakeWanted) keepAwake(true);
    // Back from the background with a channel that died meanwhile.
    if (code && !view.ended && (guest?.status === "dropped" || (rejoining() && !guest))) join(code);
  });

  window.addEventListener("pagehide", announceHostReload);

  // A host or guest reload comes back to the same party.
  const params = new URLSearchParams(location.search);
  const fromLink = location.pathname === "/join" ? normaliseCode(params.get("id")) : "";
  if (location.pathname === "/join") history.replaceState(null, "", "/");

  const online = readOnline();
  if (loadGame()) {
    startHosting({ resume: true });
  } else if (online?.role === "host") {
    startHosting({ reopen: { code: online.code, name: online.name } });
  } else if (isValidCode(session.get(GUEST_SESSION_KEY)) && (!fromLink || fromLink === session.get(GUEST_SESSION_KEY))) {
    const rejoin = session.get(GUEST_SESSION_KEY);
    // A reload during an online match: rejoin the same code, asking again
    // every 2 s for up to 20 s while the host reloads too.
    if (online?.role === "guest" && online.code === rejoin) {
      matchInfo = { players: online.players, settings: online.settings, size: online.size };
      matchJoin = { code: rejoin, name: cleanName(online.name, ""), startedAt: Date.now(), failed: false, resumed: true };
    }
    join(rejoin);
  } else if (fromLink || location.pathname === "/join") {
    openParty(fromLink);
  }
}
