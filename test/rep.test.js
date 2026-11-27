// Reputation system tests. Rules + rank math are pure; the store and the
// message flow run against a REAL in-memory SQLite (Node's built-in
// node:sqlite, Node 22.5+) using the exact schema from database.js. Those
// tests skip themselves on older Node versions.
const assert = require("assert");
const fs = require("fs");
const path = require("path");

Object.assign(process.env, {
  ACTIVE_HELPER_ROLE: "R_HELP",
  TICKET_MODERATOR_ROLE: "R_TMOD",
  ELDEN_MODERATOR: "R_EMOD",
  ELDEN_ENFORCER: "R_ENF",
  REP_CHANNEL_ID: "REPCH",
  REP_ROLE_MIN_GAP_MS: "1",
  GUILD_ID: "G1",
});

const { hasThanks, extractTargets, decideReps } = require("../rep/repRules");
const { planRankRoles, rankFor, nextRank } = require("../rep/repRoles");
const { RANKS } = require("../rep/config");

// ---------------- rules (pure) ----------------

test("thanks detection: thank*/ty/thx etc., but not words that merely contain 'ty'", () => {
  for (const s of ["thanks!", "Thank you", "ty", "tysm bro", "thx", "THANKYOU", "tyvm"]) assert.ok(hasThanks(s), s);
  for (const s of ["pretty good", "party time", "type it", "city", "nice"]) assert.ok(!hasThanks(s), s);
});

test("targets: @mentions in order (no duplicates) plus the replied-to author", () => {
  const t = extractTargets("thanks <@111111111111111111> and <@!222222222222222222> <@111111111111111111>", "333333333333333333");
  assert.deepStrictEqual(t, [
    { id: "111111111111111111", kind: "mention" },
    { id: "222222222222222222", kind: "mention" },
    { id: "333333333333333333", kind: "reply" },
  ]);
  // replying to someone you also @mentioned counts once, as a mention
  assert.strictEqual(extractTargets("ty <@111111111111111111>", "111111111111111111").length, 1);
  // role mentions are ignored
  assert.strictEqual(extractTargets("thanks <@&444444444444444444>", null).length, 0);
});

const cand = (id, over = {}) => ({ id, kind: "mention", isBot: false, isHelper: true, participated: true, recentRepAt: null, ...over });
const decide = (candidates, over = {}) =>
  decideReps({ source: "ticket", giverId: "OPENER", giverIsMod: false, candidates, alreadyRepped: new Set(), ...over });

test("rules: a participating Active Helper is accepted", () => {
  const r = decide([cand("H1")]);
  assert.deepStrictEqual(r.accepted, [{ id: "H1", kind: "mention" }]);
  assert.strictEqual(r.rejected.length, 0);
});

test("rules: self, non-helper, and helper who never posted in the ticket are rejected with a reason", () => {
  const r = decide([cand("OPENER"), cand("FRIEND", { isHelper: false }), cand("LURKER", { participated: false })]);
  assert.strictEqual(r.accepted.length, 0);
  assert.deepStrictEqual(r.rejected.map((x) => x.reason), ["self", "not-helper", "not-participated"]);
});

test("rules: bots are skipped silently (thanking the bot is just politeness)", () => {
  const r = decide([cand("BOT", { isBot: true })]);
  assert.strictEqual(r.accepted.length + r.rejected.length, 0);
});

test("rules: 24h limit per giver→helper, with the time they can rep again; moderators are exempt", () => {
  const at = new Date(Date.now() - 3600_000).toISOString();
  const r = decide([cand("H1", { recentRepAt: at })]);
  assert.strictEqual(r.rejected[0].reason, "cooldown");
  assert.strictEqual(new Date(r.rejected[0].detail).getTime(), new Date(at).getTime() + 86400_000);
  assert.strictEqual(decide([cand("H1", { recentRepAt: at })], { giverIsMod: true }).accepted.length, 1);
});

test("rules: one rep per helper per ticket, max 2 helpers per ticket, max 2 per message", () => {
  assert.strictEqual(decide([cand("H1")], { alreadyRepped: new Set(["H1"]) }).rejected[0].reason, "already-repped-ticket");
  assert.strictEqual(decide([cand("H3")], { alreadyRepped: new Set(["H1", "H2"]) }).rejected[0].reason, "ticket-helper-limit");
  const three = decide([cand("H1"), cand("H2"), cand("H3")]);
  assert.deepStrictEqual(three.accepted.map((a) => a.id), ["H1", "H2"]);
  assert.strictEqual(three.rejected[0].reason, "too-many-in-message");
});

test("rules: in the rep channel there's no ticket, so no participation/per-ticket checks", () => {
  const r = decide([cand("H1", { participated: false })], { source: "rep_channel", alreadyRepped: new Set(["H1", "H2"]) });
  assert.strictEqual(r.accepted.length, 1);
});

// ---------------- rank roles (pure) ----------------

const idOf = (name) => RANKS.find((r) => r.name === name).roleId;

test("ranks: thresholds 80 / 300 / 600 / 1000 / 3000", () => {
  assert.strictEqual(rankFor(79), null);
  assert.strictEqual(rankFor(80).name, "Elden Tarnished Initiate");
  assert.strictEqual(rankFor(300).name, "Crucible Knight");
  assert.strictEqual(rankFor(999).name, "Messmer's Fire");
  assert.strictEqual(rankFor(1664).name, "Miquella's Golden");
  assert.strictEqual(rankFor(3000).name, "Elden Pepe");
  assert.strictEqual(nextRank(250).name, "Crucible Knight");
  assert.strictEqual(nextRank(5000), null);
});

test("ranks (default): every earned rank is added, nothing already held is re-added, nothing removed", () => {
  const p = planRankRoles(350, [idOf("Elden Tarnished Initiate")], false);
  assert.deepStrictEqual(p.add.map((r) => r.name), ["Crucible Knight"]);
  assert.strictEqual(p.remove.length, 0);
  // someone not yet imported keeps the old bot's rank role even with low rep here
  assert.deepStrictEqual(planRankRoles(3, [idOf("Miquella's Golden")], false), { add: [], remove: [] });
});

test("ranks (REP_RANK_REMOVE_LOWER): only the highest is kept on rank-up", () => {
  const p = planRankRoles(650, [idOf("Elden Tarnished Initiate"), idOf("Crucible Knight")], true);
  assert.deepStrictEqual(p.add.map((r) => r.name), ["Messmer's Fire"]);
  assert.deepStrictEqual(p.remove.map((r) => r.name).sort(), ["Crucible Knight", "Elden Tarnished Initiate"]);
});

// ---------------- store + message flow (real SQLite) ----------------

let sqlite = null;
try {
  sqlite = require("node:sqlite");
} catch {}

const dbSrc = fs.readFileSync(path.join(__dirname, "..", "database.js"), "utf8");
const DDL = [
  ...[...dbSrc.matchAll(/`(CREATE TABLE IF NOT EXISTS rep_[\s\S]*?)`/g)].map((m) => m[1]),
  ...[...dbSrc.matchAll(/"(CREATE (?:UNIQUE )?INDEX IF NOT EXISTS idx_rep_[^"]*)"/g)].map((m) => m[1]),
  "CREATE TABLE tickets (id INTEGER PRIMARY KEY, user_id TEXT, channel_id TEXT, status TEXT)",
];

let conn = null;
const freshDb = () => {
  conn = new sqlite.DatabaseSync(":memory:");
  for (const sql of DDL) conn.exec(sql);
};
const fakeDb = {
  async dbGet(sql, params = []) { return conn.prepare(sql).get(...params); },
  async dbAll(sql, params = []) { return conn.prepare(sql).all(...params); },
  async dbRun(sql, params = []) {
    const r = conn.prepare(sql).run(...params);
    return { changes: r.changes, lastID: Number(r.lastInsertRowid) };
  },
};

let store, service;
if (sqlite) {
  // Fresh copies of the rep modules wired to the SQLite fake (other test files
  // may already hold copies wired to their own fakes).
  const dbPath = require.resolve("../database");
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  for (const m of ["../rep/repStore", "../rep/repRoles", "../rep/repService", "../rep/repViews"]) {
    delete require.cache[require.resolve(m)];
  }
  store = require("../rep/repStore");
  service = require("../rep/repService");
  const hasDDL = DDL.filter((s) => /rep_/.test(s)).length;
  if (hasDDL < 8) throw new Error(`rep.test.js could not extract the rep schema from database.js (${hasDDL})`);
}
const sq = (name, fn) => testIf(!!sqlite, name, async () => { freshDb(); await fn(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ago = (ms) => new Date(Date.now() - ms).toISOString();

const ev = (over) => ({ giverId: "G", kind: "mention", source: "ticket", status: "final", channelId: "C", ...over });

sq("store: total = carried-over + FINAL reps; pending and undone reps don't count", async () => {
  await store.setBaseline("H1", 100, "mod");
  await store.insertEvent(ev({ receiverId: "H1", messageId: "m1" }));
  await store.insertEvent(ev({ receiverId: "H1", messageId: "m2", status: "pending" }));
  const id = await store.insertEvent(ev({ receiverId: "H1", messageId: "m3" }));
  await store.revokeEvent(id, "mod");
  assert.deepStrictEqual(await store.getSummary("H1"), { baseline: 100, earned: 1, pending: 1, total: 101 });
});

sq("store: the same message can't rep the same person twice (duplicate Discord event)", async () => {
  assert.ok(await store.insertEvent(ev({ receiverId: "H1", messageId: "dup" })));
  assert.strictEqual(await store.insertEvent(ev({ receiverId: "H1", messageId: "dup" })), null);
  assert.strictEqual(await store.getTotal("H1"), 1);
});

sq("store: leaderboard ranks ties like the old bot (1, 2, 2, 4) and hides zero totals", async () => {
  await store.setBaseline("A", 50, "m");
  await store.setBaseline("B", 30, "m");
  await store.setBaseline("C", 30, "m");
  await store.setBaseline("D", 10, "m");
  await store.setBaseline("Z", 0, "m");
  const board = await store.getLeaderboard("total");
  assert.deepStrictEqual(board.map((r) => [r.user_id, r.total, r.rank]), [["A", 50, 1], ["B", 30, 2], ["C", 30, 2], ["D", 10, 4]]);
});

sq("store: period leaderboards count only rep given in the period (not carried-over totals)", async () => {
  await store.setBaseline("OLD", 900, "m");
  await store.insertEvent(ev({ receiverId: "NEW", messageId: "a" }));
  await store.insertEvent(ev({ receiverId: "NEW", messageId: "b", createdAt: ago(40 * 86400_000) }));
  assert.deepStrictEqual((await store.getLeaderboard("7d")).map((r) => [r.user_id, r.total]), [["NEW", 1]]);
  assert.deepStrictEqual((await store.getLeaderboard("total")).map((r) => r.user_id), ["OLD", "NEW"]);
});

test("store: week starts Monday 00:00 UTC, month on the 1st", () => {
  if (!store) return;
  const wed = new Date("2026-11-25T15:00:00Z");
  assert.strictEqual(store.windowStart("week", wed), "2026-11-23T00:00:00.000Z");
  assert.strictEqual(store.windowStart("week", new Date("2026-11-23T00:30:00Z")), "2026-11-23T00:00:00.000Z");
  assert.strictEqual(store.windowStart("week", new Date("2026-11-29T23:00:00Z")), "2026-11-23T00:00:00.000Z");
  assert.strictEqual(store.windowStart("month", wed), "2026-11-01T00:00:00.000Z");
});

sq("store: finalizing a ticket channel is idempotent and returns who got rep", async () => {
  await store.insertEvent(ev({ receiverId: "H1", messageId: "a", status: "pending", channelId: "T1" }));
  await store.insertEvent(ev({ receiverId: "H2", messageId: "b", status: "pending", channelId: "T1" }));
  await store.insertEvent(ev({ receiverId: "H3", messageId: "c", status: "pending", channelId: "T2" }));
  assert.deepStrictEqual((await store.finalizeChannel("T1")).sort(), ["H1", "H2"]);
  assert.deepStrictEqual(await store.finalizeChannel("T1"), []);
  assert.strictEqual(await store.getTotal("H3"), 0, "other tickets untouched");
});

// ---- Discord mocks for the message flow ----
function world({ members, history = [], ticket = { id: 1, user_id: "OPENER", channel_id: "T1", status: "open" } } = {}) {
  const roleLog = [];
  const repChannelSent = [];
  const mkMember = (id, def) => {
    const roles = new Map((def.roles || []).map((r) => [r, {}]));
    return {
      id,
      displayName: def.name || id,
      user: { id, bot: !!def.bot, username: def.name || id },
      roles: {
        cache: roles,
        add: async (rid) => { roles.set(rid, {}); roleLog.push(["add", id, rid]); },
        remove: async (rid) => { roles.delete(rid); roleLog.push(["remove", id, rid]); },
      },
    };
  };
  const memberObjs = Object.fromEntries(Object.entries(members).map(([id, def]) => [id, mkMember(id, def)]));
  const guild = {
    id: "G1",
    members: { fetch: async (id) => { if (!memberObjs[id]) throw new Error("Unknown Member"); return memberObjs[id]; } },
    channels: { cache: new Map([["REPCH", { send: async (p) => repChannelSent.push(p) }]]) },
  };
  if (ticket) conn.prepare("INSERT INTO tickets (id, user_id, channel_id, status) VALUES (?, ?, ?, ?)").run(ticket.id, ticket.user_id, ticket.channel_id, ticket.status);

  let n = 0;
  const send = (authorId, content, { channelId = ticket ? ticket.channel_id : "REPCH", replyTo = null } = {}) => {
    const replies = [];
    const reactions = [];
    const msg = {
      id: `msg${++n}_${Math.random()}`,
      content,
      author: memberObjs[authorId].user,
      member: memberObjs[authorId],
      guild,
      client: { user: { id: "BOT" } },
      channel: {
        id: channelId,
        messages: {
          fetch: async () => ({ size: history.length, values: () => history.map((a) => ({ author: { id: a } }))[Symbol.iterator](), last: () => null }),
        },
      },
      reference: replyTo ? { messageId: "ref" } : null,
      fetchReference: async () => ({ author: { id: replyTo } }),
      mentions: { users: new Map() },
      reply: async (p) => replies.push(p),
      react: async (e) => reactions.push(e),
    };
    return { msg, replies, reactions };
  };
  return { guild, send, roleLog, repChannelSent, ticket, members: memberObjs };
}

const text = (replies) => replies.map((r) => r.content).join("\n");

// Numeric ids (the mention parser only accepts real snowflakes).
const OPENER = "100000000000000001", H1 = "100000000000000002", H2 = "100000000000000003",
  H3 = "100000000000000004", FRIEND = "100000000000000005", MOD = "100000000000000006",
  RANDO = "100000000000000007";
const at = (id) => `<@${id}>`;
const baseMembers = () => ({
  [OPENER]: { name: "Opener" },
  [H1]: { roles: ["R_HELP"], name: "Raigeki" },
  [H2]: { roles: ["R_HELP"], name: "Hype" },
  [H3]: { roles: ["R_HELP"], name: "Gizmo" },
  [FRIEND]: { name: "Friend" },
  [MOD]: { roles: ["R_EMOD"], name: "Mod" },
  [RANDO]: { roles: ["R_HELP"], name: "Rando" },
});
const T = (over = {}) => ({ id: 1, user_id: OPENER, channel_id: "T1", status: "open", ...over });

sq("flow: opener thanks a helper who posted → pending, ✅, Undo button; total only rises when the ticket closes", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, H1], ticket: T() });
  const { msg, replies, reactions } = w.send(OPENER, `thanks ${at(H1)}!`);
  await service.handleRepMessage(msg, w.ticket);
  assert.deepStrictEqual(reactions, ["✅"]);
  assert.match(text(replies), /Rep recorded for Raigeki\*\* — it becomes final when this ticket closes/);
  const button = replies[0].components[0].props.addComponents;
  assert.match(button.props.setCustomId, /^rep:undo:\d+$/);
  assert.deepStrictEqual(replies[0].allowedMentions.parse, [], "no pings from the bot's reply");
  assert.strictEqual(await store.getTotal(H1), 0, "pending doesn't count yet");

  await service.finalizeChannelReps(w.guild, "T1");
  assert.strictEqual(await store.getTotal(H1), 1);
});

sq("flow: helper who never posted in the ticket can't be repped (and is told why)", async () => {
  const w = world({ members: baseMembers(), history: [OPENER], ticket: T() });
  const { msg, replies, reactions } = w.send(OPENER, `ty ${at(H1)}`);
  await service.handleRepMessage(msg, w.ticket);
  assert.strictEqual(reactions.length, 0);
  assert.match(text(replies), /Raigeki\*\* hasn't posted in this ticket/);
  assert.strictEqual((await store.getSummary(H1)).pending, 0);
});

sq("flow: thanking someone without the Active Helper role records nothing and says so", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, FRIEND], ticket: T() });
  const { msg, replies } = w.send(OPENER, `thanks ${at(FRIEND)}`);
  await service.handleRepMessage(msg, w.ticket);
  assert.match(text(replies), /Friend\*\* isn't an Active Helper/);
});

sq("flow: only the opener or a moderator can give rep in a ticket", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, H1, RANDO], ticket: T() });
  const a = w.send(RANDO, `thanks ${at(H1)}`);
  await service.handleRepMessage(a.msg, w.ticket);
  assert.match(text(a.replies), /Only the person who opened this ticket \(or a Ticket Handler, Moderator or Enforcer\)/);
  assert.strictEqual((await store.getSummary(H1)).pending, 0);

  const b = w.send(MOD, `thanks ${at(H1)}`);
  await service.handleRepMessage(b.msg, w.ticket);
  assert.strictEqual((await store.getSummary(H1)).pending, 1, "Elden Moderator can give rep");
});

sq("flow: replying to a helper's message counts as a 'reply' rep without needing an @", async () => {
  const w = world({ members: baseMembers(), history: [OPENER], ticket: T() });
  const { msg } = w.send(OPENER, "thank you so much", { replyTo: H1 });
  await service.handleRepMessage(msg, w.ticket);
  const log = await store.getLog(H1, "received");
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].kind, "reply");
});

sq("flow: same person can't rep the same helper again within 24h (tells them when they can)", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, H1], ticket: T() });
  await store.insertEvent(ev({ receiverId: H1, giverId: OPENER, messageId: "earlier", channelId: "OLD", createdAt: ago(2 * 3600_000) }));
  const { msg, replies } = w.send(OPENER, `thanks ${at(H1)}`);
  await service.handleRepMessage(msg, w.ticket);
  assert.match(text(replies), /already gave \*\*Raigeki\*\* rep in the last 24 hours\. You can rep them again <t:\d+:R>/);
});

sq("flow: two helpers → both recorded + DLC reminder; a third helper later hits the per-ticket limit", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, H1, H2, H3], ticket: T() });
  const a = w.send(OPENER, `thanks ${at(H1)} ${at(H2)}`);
  await service.handleRepMessage(a.msg, w.ticket);
  assert.match(text(a.replies), /Two helpers now have rep in this ticket.*DLC/);
  assert.strictEqual(a.replies[0].components[0].props.addComponents.length, 2, "one Undo per helper");

  const b = w.send(OPENER, `thanks ${at(H3)}`);
  await service.handleRepMessage(b.msg, w.ticket);
  assert.match(text(b.replies), /Gizmo\*\* wasn't counted — at most 2 helpers/);
});

sq("flow: 'thanks' with nobody tagged gets a how-to hint, once per ticket", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, H1], ticket: T() });
  const a = w.send(OPENER, "thanks!!");
  await service.handleRepMessage(a.msg, w.ticket);
  assert.match(text(a.replies), /Want to give rep\?/);
  const b = w.send(OPENER, "thanks again");
  await service.handleRepMessage(b.msg, w.ticket);
  assert.strictEqual(b.replies.length, 0);
});

sq("flow: rep channel — anyone can rep a helper, it counts immediately, rank role + congrats at 80", async () => {
  const w = world({ members: baseMembers(), ticket: null });
  await store.setBaseline(H1, 79, "seed");
  const { msg, replies } = w.send(RANDO, `thanks for the carry ${at(H1)}`, { channelId: "REPCH" });
  await service.handleRepMessage(msg, null);
  assert.match(text(replies), /they now have \*\*80\*\* rep/);
  await sleep(50);
  assert.deepStrictEqual(w.roleLog, [["add", H1, idOf("Elden Tarnished Initiate")]]);
  assert.match(w.repChannelSent[0].content, /reached \*\*Elden Tarnished Initiate\*\*/);
});

sq("flow: closing a ticket finalizes its rep and hands out the rank role", async () => {
  const w = world({ members: baseMembers(), history: [OPENER, H1], ticket: T() });
  await store.setBaseline(H1, 299, "seed");
  const { msg } = w.send(OPENER, `ty ${at(H1)}`);
  await service.handleRepMessage(msg, w.ticket);
  await service.finalizeChannelReps(w.guild, "T1");
  await sleep(50);
  assert.ok(w.roleLog.some(([op, id, rid]) => op === "add" && id === H1 && rid === idOf("Crucible Knight")));
});

sq("startup sweep: pending rep from tickets that closed while offline becomes final; open tickets stay pending", async () => {
  const w = world({ members: baseMembers(), ticket: T({ channel_id: "OPEN_T" }) });
  w.guild.channels.cache.set("OPEN_T", {});
  await store.insertEvent(ev({ receiverId: H1, messageId: "x", status: "pending", channelId: "OPEN_T" }));
  await store.insertEvent(ev({ receiverId: H2, messageId: "y", status: "pending", channelId: "GONE_T" }));
  await service.sweepPendingReps({ guilds: { cache: new Map([["G1", w.guild]]) } });
  assert.strictEqual((await store.getSummary(H1)).pending, 1);
  assert.strictEqual(await store.getTotal(H2), 1);
});

// ---- Undo button ----
function undoClick(eventId, userId, member) {
  const calls = [];
  const sent = [];
  return {
    calls,
    sent,
    interaction: {
      customId: `rep:undo:${eventId}`,
      user: { id: userId },
      member: member || { roles: { cache: new Map() } },
      deferReply: async () => {},
      editReply: async (p) => calls.push(p),
      message: { components: [] },
      channel: { send: async (p) => sent.push(p), messages: { fetch: async () => null } },
      client: { user: { id: "BOT" } },
    },
  };
}

sq("undo: the giver can undo a pending rep; a public note says who undid it", async () => {
  const id = await store.insertEvent(ev({ receiverId: H1, giverId: OPENER, messageId: "m", status: "pending" }));
  await store.rememberName(H1, "Raigeki");
  const u = undoClick(id, OPENER);
  await service.handleUndoButton(u.interaction);
  assert.match(u.calls[0].content, /rep for \*\*Raigeki\*\* has been undone/);
  assert.match(u.sent[0].content, /undone by <@100000000000000001>/);
  assert.strictEqual((await store.getEvent(id)).status, "revoked");
  // second click
  const again = undoClick(id, OPENER);
  await service.handleUndoButton(again.interaction);
  assert.match(again.calls[0].content, /already undone/);
});

sq("undo: a bystander can't undo someone else's rep", async () => {
  const id = await store.insertEvent(ev({ receiverId: H1, giverId: OPENER, messageId: "m", status: "pending" }));
  const u = undoClick(id, RANDO);
  await service.handleUndoButton(u.interaction);
  assert.match(u.calls[0].content, /Only the person who gave this rep/);
  assert.strictEqual((await store.getEvent(id)).status, "pending");
});

sq("undo: a counted rep older than 24h needs a moderator; a moderator can undo it", async () => {
  const id = await store.insertEvent(ev({ receiverId: H1, giverId: OPENER, messageId: "m", createdAt: ago(30 * 3600_000) }));
  const u = undoClick(id, OPENER);
  await service.handleUndoButton(u.interaction);
  assert.match(u.calls[0].content, /more than 24 hours old/);
  const m = undoClick(id, MOD, { roles: { cache: new Map([["R_EMOD", {}]]) } });
  await service.handleUndoButton(m.interaction);
  assert.match(m.calls[0].content, /has been undone\. Their total is now \*\*0\*\*/);
});
