// Reputation settings in one place.
//
// The bot took over rep tracking from the (now paid) Reputation Bot. Totals
// carried over from that bot live in rep_baseline; every rep given since lives
// in rep_events (see repStore.js).

// Channel where people catch up on rep for tickets that closed without it.
// Reps given here count immediately (there is no ticket to wait for).
const REP_CHANNEL_ID = () => process.env.REP_CHANNEL_ID || "975922148793258004";

// Rank roles, highest first. A helper gets a rank role once their TOTAL rep
// (carried-over + earned here) reaches `min`.
const RANKS = [
  { name: "Elden Pepe", min: 3000, roleId: "964252031017705563", emoji: "🟢" },
  { name: "Miquella's Golden", min: 1000, roleId: "1245092493037666387", emoji: "🟡" },
  { name: "Messmer's Fire", min: 600, roleId: "1245092681269641268", emoji: "🔥" },
  { name: "Crucible Knight", min: 300, roleId: "1245093349275471905", emoji: "🟠" },
  { name: "Elden Tarnished Initiate", min: 80, roleId: "1245092915211141121", emoji: "🌱" },
];

// true  → on rank-up, take the lower rank roles away (only the highest is kept)
// false → keep every rank earned (default; never removes a role someone has)
const REMOVE_LOWER_RANKS = () =>
  String(process.env.REP_RANK_REMOVE_LOWER).toLowerCase() === "true";

// One rep per giver → helper inside this window (moderators are exempt).
const PAIR_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Rules: only one helper per ticket earns rep, except listed DLC bosses where
// up to two helpers may. The bot can't know the boss, so it allows two and
// posts the DLC reminder when the second one is repped.
const MAX_HELPERS_PER_TICKET = 2;
const MAX_TARGETS_PER_MESSAGE = 2;

// Giver/receiver can undo a rep that already counts for this long; moderators
// can always undo. Pending (open-ticket) reps can be undone until close.
const FINAL_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;

// Space out role changes so a burst (e.g. /rep syncroles after the import)
// doesn't look like a raid to anti-nuke bots such as Wick.
const ROLE_MIN_GAP_MS = () => Number(process.env.REP_ROLE_MIN_GAP_MS) || 3000;

const CONFIRM_EMOJI = "✅";

module.exports = {
  REP_CHANNEL_ID,
  RANKS,
  REMOVE_LOWER_RANKS,
  PAIR_COOLDOWN_MS,
  MAX_HELPERS_PER_TICKET,
  MAX_TARGETS_PER_MESSAGE,
  FINAL_UNDO_WINDOW_MS,
  ROLE_MIN_GAP_MS,
  CONFIRM_EMOJI,
};
