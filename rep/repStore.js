// All reputation reads/writes. Nothing here talks to Discord.
//
// total rep = carried-over baseline (rep_baseline) + sum of FINAL rep_events.
// Pending events (rep given in a still-open ticket) don't count until the
// ticket closes; revoked events never count.

const { dbGet, dbAll, dbRun } = require("../database");

const nowIso = () => new Date().toISOString();

// ---------- writes ----------

/**
 * Insert one rep event. Returns the new id, or null if this message already
 * repped this person (duplicate gateway delivery).
 */
async function insertEvent(e) {
  const res = await dbRun(
    `INSERT OR IGNORE INTO rep_events
       (receiver_id, giver_id, amount, kind, source, status, guild_id, channel_id,
        message_id, ticket_id, reason, created_at, finalized_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      e.receiverId,
      e.giverId,
      e.amount ?? 1,
      e.kind,
      e.source,
      e.status,
      e.guildId ?? null,
      e.channelId ?? null,
      e.messageId ?? null,
      e.ticketId ?? null,
      e.reason ?? null,
      e.createdAt || nowIso(),
      e.status === "final" ? e.createdAt || nowIso() : null,
    ]
  );
  return res && res.changes ? res.lastID : null;
}

/**
 * Make every pending rep from a ticket channel count. Idempotent: running it
 * twice (close + channel-delete event) finalizes nothing the second time.
 * Returns the distinct receiver ids whose totals changed.
 */
async function finalizeChannel(channelId) {
  const pending = await dbAll(
    "SELECT id, receiver_id FROM rep_events WHERE channel_id = ? AND status = 'pending'",
    [channelId]
  );
  if (!pending || pending.length === 0) return [];
  await dbRun(
    "UPDATE rep_events SET status = 'final', finalized_at = ? WHERE channel_id = ? AND status = 'pending'",
    [nowIso(), channelId]
  );
  return [...new Set(pending.map((p) => p.receiver_id))];
}

/** Channels that still hold pending reps (for the startup sweep). */
async function channelsWithPending() {
  const rows = await dbAll(
    "SELECT DISTINCT channel_id FROM rep_events WHERE status = 'pending' AND channel_id IS NOT NULL"
  );
  return (rows || []).map((r) => r.channel_id);
}

async function revokeEvent(id, revokedBy) {
  const res = await dbRun(
    "UPDATE rep_events SET status = 'revoked', revoked_by = ?, revoked_at = ? WHERE id = ? AND status != 'revoked'",
    [revokedBy, nowIso(), id]
  );
  return !!(res && res.changes);
}

async function setBaseline(userId, amount, setBy, note = null) {
  const previous = await dbGet("SELECT amount FROM rep_baseline WHERE user_id = ?", [userId]);
  await dbRun(
    `INSERT INTO rep_baseline (user_id, amount, set_by, set_at, note) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET amount = excluded.amount, set_by = excluded.set_by,
       set_at = excluded.set_at, note = excluded.note`,
    [userId, amount, setBy, nowIso(), note]
  );
  return previous ? previous.amount : null;
}

async function rememberName(userId, name) {
  if (!userId || !name) return;
  await dbRun(
    `INSERT INTO rep_names (user_id, name, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
    [userId, String(name).slice(0, 100), nowIso()]
  ).catch(() => {});
}

// ---------- reads ----------

async function getEvent(id) {
  return dbGet("SELECT * FROM rep_events WHERE id = ?", [id]);
}

async function getBaseline(userId) {
  const row = await dbGet("SELECT amount FROM rep_baseline WHERE user_id = ?", [userId]);
  return row ? row.amount : 0;
}

/** { total, baseline, earned, pending } for one user. */
async function getSummary(userId) {
  const baseline = await getBaseline(userId);
  const row = await dbGet(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'final' THEN amount END), 0) AS earned,
       COALESCE(SUM(CASE WHEN status = 'pending' THEN amount END), 0) AS pending
     FROM rep_events WHERE receiver_id = ?`,
    [userId]
  );
  const earned = row ? row.earned : 0;
  return { baseline, earned, pending: row ? row.pending : 0, total: baseline + earned };
}

async function getTotal(userId) {
  return (await getSummary(userId)).total;
}

/** Most recent counted-or-pending rep from giver to receiver since `sinceIso`. */
async function lastPairRep(giverId, receiverId, sinceIso) {
  return dbGet(
    `SELECT id, created_at FROM rep_events
     WHERE giver_id = ? AND receiver_id = ? AND status IN ('pending', 'final')
       AND kind IN ('mention', 'reply') AND created_at >= ?
     ORDER BY created_at DESC LIMIT 1`,
    [giverId, receiverId, sinceIso]
  );
}

/** Helpers already repped (pending or final) in this ticket channel. */
async function ticketReceivers(channelId) {
  const rows = await dbAll(
    `SELECT DISTINCT receiver_id FROM rep_events
     WHERE channel_id = ? AND source = 'ticket' AND status IN ('pending', 'final')`,
    [channelId]
  );
  return new Set((rows || []).map((r) => r.receiver_id));
}

/** Active (non-revoked) events created by one message. */
async function activeEventsForMessage(messageId) {
  return dbAll(
    "SELECT * FROM rep_events WHERE message_id = ? AND status != 'revoked'",
    [messageId]
  );
}

// Start of the window for each /top mode (UTC). null = all time.
function windowStart(mode, now = new Date()) {
  const d = new Date(now);
  switch (mode) {
    case "7d":
      return new Date(d.getTime() - 7 * 86400000).toISOString();
    case "30d":
      return new Date(d.getTime() - 30 * 86400000).toISOString();
    case "week": {
      // Calendar week starting Monday 00:00 UTC.
      const day = (d.getUTCDay() + 6) % 7; // Mon=0 … Sun=6
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString();
    }
    case "month":
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
    case "today":
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
    default:
      return null; // "total"
  }
}

/**
 * Full sorted leaderboard: [{ user_id, total, rank }]. Rank uses
 * "1224" competition ranking, like the old bot (ties share a rank).
 */
async function getLeaderboard(mode = "total") {
  let rows;
  const since = windowStart(mode);
  if (!since) {
    rows = await dbAll(
      `WITH ev AS (
         SELECT receiver_id AS user_id, SUM(amount) AS pts
         FROM rep_events WHERE status = 'final' GROUP BY receiver_id
       ),
       users AS (SELECT user_id FROM rep_baseline UNION SELECT user_id FROM ev)
       SELECT u.user_id, COALESCE(b.amount, 0) + COALESCE(ev.pts, 0) AS total
       FROM users u
       LEFT JOIN rep_baseline b ON b.user_id = u.user_id
       LEFT JOIN ev ON ev.user_id = u.user_id`
    );
  } else {
    rows = await dbAll(
      `SELECT receiver_id AS user_id, SUM(amount) AS total
       FROM rep_events WHERE status = 'final' AND created_at >= ?
       GROUP BY receiver_id`,
      [since]
    );
  }
  return rankRows(rows || []);
}

function rankRows(rows) {
  const sorted = rows
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total || String(a.user_id).localeCompare(String(b.user_id)));
  let rank = 0;
  let prev = null;
  sorted.forEach((r, i) => {
    if (r.total !== prev) {
      rank = i + 1;
      prev = r.total;
    }
    r.rank = rank;
  });
  return sorted;
}

/** /log entries. direction: "received" | "donated". Newest first, no revoked. */
async function getLog(userId, direction) {
  const col = direction === "donated" ? "giver_id" : "receiver_id";
  return dbAll(
    `SELECT * FROM rep_events WHERE ${col} = ? AND status != 'revoked'
     ORDER BY created_at DESC, id DESC LIMIT 500`,
    [userId]
  );
}

async function getDashboardStats() {
  const board = await getLeaderboard("total");
  const sumSince = async (since) => {
    const row = await dbGet(
      "SELECT COALESCE(SUM(amount), 0) AS n FROM rep_events WHERE status = 'final' AND created_at >= ?",
      [since]
    );
    return row ? row.n : 0;
  };
  const sources = await dbAll(
    "SELECT source, COUNT(*) AS n FROM rep_events WHERE status = 'final' AND kind != 'manual' GROUP BY source"
  );
  const pendingRow = await dbGet(
    "SELECT COUNT(*) AS n FROM rep_events WHERE status = 'pending'"
  );
  return {
    top: board.slice(0, 5),
    total: board.reduce((s, r) => s + r.total, 0),
    helpers: board.length,
    week: await sumSince(windowStart("7d")),
    today: await sumSince(windowStart("today")),
    pending: pendingRow ? pendingRow.n : 0,
    sources: Object.fromEntries((sources || []).map((s) => [s.source, s.n])),
  };
}

async function getNames(userIds) {
  if (!userIds.length) return new Map();
  const rows = await dbAll(
    `SELECT user_id, name FROM rep_names WHERE user_id IN (${userIds.map(() => "?").join(",")})`,
    userIds
  );
  return new Map((rows || []).map((r) => [r.user_id, r.name]));
}

module.exports = {
  insertEvent,
  finalizeChannel,
  channelsWithPending,
  revokeEvent,
  setBaseline,
  rememberName,
  getEvent,
  getBaseline,
  getSummary,
  getTotal,
  lastPairRep,
  ticketReceivers,
  activeEventsForMessage,
  windowStart,
  getLeaderboard,
  rankRows,
  getLog,
  getDashboardStats,
  getNames,
};
