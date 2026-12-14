// How good this browser is at the game, for online matches. A percentile from
// 0 (worst) to 1 (best) of this browser's best leaderboard score among every
// name's best score, or null when it has no ranked history (unrated).
//
// Only server data counts: runs this client_key played that were then added
// to the leaderboard (lineorder_runs.client_key, lineorder_leaderboard.run_id).
// The work is lineorder_match_skill, in migrations/006. If that function is
// not applied yet, or the call fails, the player is simply unrated.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("lineorder_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    if (value === null || value === undefined || !Number.isFinite(n)) return null;
    return Math.min(1, Math.max(0, n));
  } catch (err) {
    console.warn("lineorder_match_skill:", err.message);
    return null;
  }
}
