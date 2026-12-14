// The host's list of hidden player ids (js/player-id.js) it has removed, kept
// in session storage so a reload that re-hosts the same code still refuses
// them. Plain data and an injected store, so scripts/test-chat.mjs can run it.
// The ids stay on the host: never relayed, shown or sent to a server.

import { validPlayerId } from "./player-id.js";

export const BANNED_IDS_KEY = "mrtnav.bannedPids";
export const MAX_BANNED_IDS = 50;

// store: { get(key), set(key, value|null) }.
export function makeIdBans(store, key = BANNED_IDS_KEY) {
  let ids = [];
  const save = () => store.set(key, ids.length ? JSON.stringify(ids) : null);
  return {
    // Brings back the saved list: for the same code after a reload.
    restore() {
      try {
        const list = JSON.parse(store.get(key) ?? "[]");
        ids = Array.isArray(list) ? list.map(validPlayerId).filter(Boolean).slice(-MAX_BANNED_IDS) : [];
      } catch {
        ids = [];
      }
    },
    // A new game, a new code, or leaving on purpose.
    clear() {
      ids = [];
      store.set(key, null);
    },
    add(id) {
      const hid = validPlayerId(id);
      if (!hid || ids.includes(hid)) return;
      ids = [...ids, hid].slice(-MAX_BANNED_IDS);
      save();
    },
    has(id) {
      const hid = validPlayerId(id);
      return Boolean(hid) && ids.includes(hid);
    },
    get size() {
      return ids.length;
    },
  };
}
