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
