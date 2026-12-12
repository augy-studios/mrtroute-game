#!/usr/bin/env node
// Party mode's pairing rules (docs/STUN-p2p-spec.md, docs/CFTURN-p2p-spec.md)
// that are easy to break without noticing:
//
// - Nothing served to a browser holds a relay URL or a Cloudflare secret.
//   Relay servers only arrive at runtime from /api/turn.
// - Every `new Peer(` passes its ICE list through peerOptions(). One that
//   forgets falls back to PeerJS's own public relay.
// - The service worker leaves /api/ and non-GET requests to the network, so
//   relay credentials are never cached.
//
// Run: node scripts/check-p2p.mjs

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site");
const failures = [];

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "api" || name === "node_modules" ? [] : walk(full);
    return /\.(html|js|css|json)$/.test(name) ? [full] : [];
  });
}

// The browser's files: everything but the serverless functions.
for (const file of walk(ROOT)) {
  const text = readFileSync(file, "utf8");
  const where = relative(ROOT, file);
  if (/\bturns?:/i.test(text)) failures.push(`${where} contains a turn: or turns: URL`);
  if (/CF_TURN_|rtc\.live\.cloudflare\.com/.test(text)) failures.push(`${where} mentions a Cloudflare TURN key or API`);
  for (const m of text.matchAll(/new Peer\(([^)]*)\)/g)) {
    if (!/peerOptions\(/.test(m[1])) failures.push(`${where}: new Peer(${m[1]}) does not use peerOptions()`);
  }
}

const turn = readFileSync(join(ROOT, "api", "turn.js"), "utf8");
if (/\bturns?:/i.test(turn)) failures.push("api/turn.js contains a turn: or turns: URL");
if (!/no-store/.test(turn)) failures.push("api/turn.js does not send Cache-Control: no-store");

const sw = readFileSync(join(ROOT, "sw.js"), "utf8");
if (!/request\.method\s*!==\s*["']GET["']\)\s*return/.test(sw)) failures.push("sw.js does not skip non-GET requests");
if (!/startsWith\(["']\/api\/["']\)\)\s*return/.test(sw)) failures.push("sw.js does not leave /api/ to the network");

if (failures.length) {
  console.error("p2p check failed:");
  failures.forEach((f) => console.error(`  - ${f}`));
  process.exit(1);
}

console.log("p2p ok: no relay URL or key in the browser's files, every Peer uses peerOptions(), /api/ never cached.");
