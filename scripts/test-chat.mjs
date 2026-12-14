// Chat helpers: the word filter, link stripping, length cap and rate limit
// the host applies to every message before relaying it. No DOM needed.
import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";

assert.equal(cleanChat("hello there"), "hello there");
assert.equal(cleanChat("   "), null);
assert.equal(cleanChat(42), null);
assert.notEqual(cleanChat("you are a b1tch"), "you are a b1tch", "filtered");
assert.equal(cleanChat("classic assessment"), "classic assessment", "no false positive");
assert.ok(!/evil\.com/.test(cleanChat("visit www.evil.com now") ?? ""), "links removed");
assert.ok([...(cleanChat("x".repeat(500)) ?? "")].length <= CHAT_MAX, "capped");
assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");

const rl = makeRateLimit();
assert.deepEqual([0, 1, 2, 3].map((i) => rl.allow("p2", 1000 + i)), [true, true, true, false]);
assert.equal(rl.allow("p3", 1004), true, "per sender");
assert.equal(rl.allow("p2", 7000), true, "window passes");
console.log("chat ok: filter, links, cap and rate limit behave");

// The hidden player id.
import { getPlayerId, validPlayerId } from "../main-site/js/player-id.js";
import { makeIdBans } from "../main-site/js/id-bans.js";

const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
globalThis.localStorage = mem();
const idA = getPlayerId();
assert.equal(getPlayerId(), idA, "stable across calls");
assert.equal(localStorage.getItem("uwugames.playerId"), idA);
for (const bad of [42, null, undefined, {}, "short", "x".repeat(65), "has space 12345678", "bad_chars!!!!!!"]) assert.equal(validPlayerId(bad), null);
assert.equal(validPlayerId(idA), idA);
const junk = mem();
junk.setItem("uwugames.playerId", "no");
globalThis.localStorage = junk;
const fresh = (await import("../main-site/js/player-id.js?fresh")).getPlayerId();
assert.notEqual(fresh, "no", "junk replaced");
assert.ok(validPlayerId(fresh));
assert.equal(junk.getItem("uwugames.playerId"), fresh);

// Bans: a banned hidden id is refused whatever peer or seat id it brings, and
// survives a host reload that re-hosts the same code. A new game clears them.
const store = mem();
const kv = { get: (k) => store.getItem(k), set: (k, v) => (v == null ? store.removeItem(k) : store.setItem(k, v)) };
const HID = "11111111-2222-3333-4444-555555555555";
const bans = makeIdBans(kv);
assert.equal(bans.has(HID), false);
bans.add(HID);
bans.add("junk id");
bans.add(HID);
assert.equal(bans.size, 1);
assert.equal(bans.has(HID), true, "refused with any new peer or seat id");
assert.equal(bans.has("bad id!"), false);
const reloaded = makeIdBans(kv);
reloaded.restore();
assert.equal(reloaded.has(HID), true, "same code after a reload");
assert.deepEqual(JSON.parse(store.getItem("mrtnav.bannedPids")), [HID]);
for (let i = 0; i < 60; i++) reloaded.add(`aaaaaaaa-${String(i).padStart(4, "0")}`);
assert.equal(reloaded.size, 50, "capped");
reloaded.clear();
assert.equal(reloaded.size, 0);
assert.equal(store.getItem("mrtnav.bannedPids"), null);
const again = makeIdBans(kv);
again.restore();
assert.equal(again.has(HID), false, "new game starts clean");
console.log("chat ok: player id and bans");
