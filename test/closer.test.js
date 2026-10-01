const assert = require("assert");

Object.assign(process.env, {
  ACTIVE_HELPER_ROLE: "R_HELP",
  TICKET_MODERATOR_ROLE: "R_TMOD",
  ELDEN_MODERATOR: "R_EMOD",
  ELDEN_ENFORCER: "R_ENF",
  TICKET_CATEGORY_ID: "CAT",
  TRANSCRIPT_CHANNEL_ID: "LOGS",
  TRANSCRIPT_BASE_URL: "https://example.test/transcripts",
  GUILD_ID: "G1",
});

// ---- fake database (replaces ../database for this file) ----
let state;
const freshState = () => ({
  tickets: [], transcripts: [], runs: [], failSave: false,
});
const fakeDb = {
  async dbGet(sql, params) {
    if (/FROM tickets WHERE channel_id/.test(sql)) {
      return state.tickets.find((t) => t.channel_id === params[0]);
    }
    return undefined;
  },
  async dbAll(sql) {
    if (/status = 'closed'/.test(sql)) {
      return state.tickets.filter((t) => t.status === "closed").map((t) => ({ id: t.id, channel_id: t.channel_id }));
    }
    return [];
  },
  async dbRun(sql, params) {
    state.runs.push([sql, params]);
    const t = state.tickets.find((x) => x.id === params[0]);
    if (/UPDATE tickets SET status = 'closed'/.test(sql) && t) t.status = "closed";
    if (/DELETE FROM tickets WHERE id/.test(sql)) {
      state.tickets = state.tickets.filter((x) => x.id !== params[0]);
    }
  },
  async saveTranscript(header, messages) {
    if (state.failSave) throw new Error("disk full");
    state.transcripts.push({ header, messages });
  },
};
const dbPath = require.resolve("../database");
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

const { closeTicket, reconcileClosedTickets } = require("../ticketCloser");
const { scheduleDeletion } = require("../channelDeletionQueue");
const { decryptText } = require("../crypto");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- mock Discord objects ----
const mkMsg = (i, content, author = { id: "U1", username: "bob" }) => ({
  id: "M" + i,
  author: { ...author, displayAvatarURL: () => "http://avatar/" + author.id },
  content,
  createdTimestamp: 1000 + i,
  attachments: { size: 0, values: () => [] },
  embeds: [],
  reactions: { cache: { size: 0, map: () => [] } },
});
const pageOf = (all, { limit, before }) => {
  const start = before ? all.findIndex((m) => m.id === before) + 1 : 0;
  const arr = all.slice(start, start + limit);
  return { size: arr.length, values: () => arr[Symbol.iterator](), last: () => arr[arr.length - 1] };
};

function setup({ channelId = "C1", parentId = "CAT", members = { U2: ["R_HELP"] }, messages } = {}) {
  state = freshState();
  state.tickets.push({
    id: 7, user_id: "U1", username: "bob", channel_id: channelId,
    created_at: "2026-09-30T00:00:00.000Z", claimed_by: null, status: "open",
  });
  const logsSent = [];
  const logsChannel = { id: "LOGS", send: async (p) => { logsSent.push(p); } };
  const guild = {
    id: "G1",
    members: {
      fetch: async (id) => {
        if (!members[id]) throw new Error("Unknown Member");
        return { roles: { cache: new Set(members[id]) } };
      },
    },
    channels: { cache: new Map([["LOGS", logsChannel]]) },
  };
  const all = messages || [mkMsg(3, "thanks <@U2>!"), mkMsg(2, "ok", { id: "U2", username: "helper" }), mkMsg(1, "help with Godskin")];
  const channel = {
    id: channelId, name: "ticket-bob", parentId, guild, sent: [], deleteCalls: 0,
    failDeleteWith: null, failFetch: false,
    messages: {
      fetch: async (opts) => {
        if (channel.failFetch) throw new Error("Missing Access");
        return pageOf(all, opts);
      },
    },
    send: async (p) => { channel.sent.push(p); },
    delete: async () => {
      channel.deleteCalls++;
      if (channel.failDeleteWith) throw channel.failDeleteWith;
    },
  };
  guild.channels.cache.set(channelId, channel);
  return { channel, guild, logsSent };
}
const interactionMock = () => {
  const calls = [];
  return { calls, deferred: true, replied: false, followUp: async (p) => { calls.push(p); } };
};
const closer = (id = "U2", name = "mod") => ({ id, username: name });

// ---------------- validation ----------------

test("no helper/moderator role → refused, nothing touched", async () => {
  const { channel } = setup({ members: { U9: ["R_RANDOM"] } });
  const interaction = interactionMock();
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer("U9"), interaction });
  assert.strictEqual(r, "no-permission");
  assert.strictEqual(channel.deleteCalls, 0);
  assert.strictEqual(state.transcripts.length, 0);
  assert.ok(/permission/.test(interaction.calls[0].content));
});

test("a user who left the server can't close (member lookup fails)", async () => {
  const { channel } = setup({ members: {} });
  assert.strictEqual(await closeTicket({ ticketChannel: channel, closedBy: closer("GONE") }), "no-permission");
  assert.strictEqual(channel.deleteCalls, 0);
});

test("channel outside the ticket category is refused (never delete other ticket-* channels)", async () => {
  const { channel } = setup({ parentId: "SOME_OTHER_CATEGORY" });
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer(), skipPermissionCheck: true });
  assert.strictEqual(r, "wrong-category");
  assert.strictEqual(channel.deleteCalls, 0);
  assert.strictEqual(state.transcripts.length, 0);
});

test("channel with no ticket row in the DB is refused", async () => {
  const { channel } = setup();
  state.tickets = [];
  assert.strictEqual(await closeTicket({ ticketChannel: channel, closedBy: closer(), skipPermissionCheck: true }), "not-registered");
  assert.strictEqual(channel.deleteCalls, 0);
});

// ---------------- the happy path & role policy ----------------

test("Active Helper closes: transcript saved+encrypted, log posted, ticket closed, channel deleted, row removed", async () => {
  const { channel, logsSent } = setup();
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer(), closureReason: "solved" });
  assert.strictEqual(r, "closed");

  assert.strictEqual(state.transcripts.length, 1);
  const { header, messages } = state.transcripts[0];
  assert.strictEqual(header.ticketId, 7);
  assert.strictEqual(header.closedBy, "U2");
  assert.strictEqual(header.closureReason, "solved");
  assert.match(header.id, /^transcript_\d+_[0-9a-f]{6}$/); // unique, not just a timestamp
  assert.strictEqual(messages.length, 3);
  assert.deepStrictEqual(messages.map((m) => decryptText(m.message)), ["help with Godskin", "ok", "thanks <@U2>!"]); // chronological
  assert.ok(messages.every((m) => m.message.startsWith("enc1:")), "message text must be stored encrypted");

  assert.strictEqual(logsSent.length, 1);
  assert.strictEqual(logsSent[0].embeds[0].props.setTitle, "🎟️ Ticket Closed");
  assert.strictEqual(channel.deleteCalls, 1);
  assert.strictEqual(state.tickets.length, 0, "row removed after confirmed delete");
});

test("POLICY: a moderator closes WITHOUT Active Helper (Enforcer / Ticket Mod / Elden Mod)", async () => {
  for (const role of ["R_ENF", "R_TMOD", "R_EMOD"]) {
    const { channel } = setup({ members: { U3: [role] } });
    assert.strictEqual(await closeTicket({ ticketChannel: channel, closedBy: closer("U3") }), "closed", role);
    assert.strictEqual(channel.deleteCalls, 1, role);
  }
});

test("dashboard path: skipPermissionCheck lets a verified moderator close", async () => {
  const { channel } = setup({ members: {} });
  const r = await closeTicket({
    ticketChannel: channel, closedBy: closer("DASH_MOD", "dashmod"),
    closureReason: "Forced closure via dashboard", skipPermissionCheck: true,
  });
  assert.strictEqual(r, "closed");
  assert.strictEqual(state.transcripts[0].header.closedByUsername, "dashmod");
});

test("a very long close reason can't break the log embed", async () => {
  const { channel, logsSent } = setup();
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer(), closureReason: "x".repeat(4000) });
  assert.strictEqual(r, "closed");
  const fields = logsSent[0].embeds[0].props.addFields;
  const reason = fields.find((f) => f.name.includes("Reason"));
  assert.ok(reason.value.length <= 1024);
});

// ---------------- data safety ----------------

test("DATA SAFETY: transcript save fails → ticket NOT closed, channel NOT deleted, can retry", async () => {
  const { channel } = setup();
  state.failSave = true;
  const interaction = interactionMock();
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer(), interaction });
  assert.strictEqual(r, "transcript-failed");
  assert.strictEqual(channel.deleteCalls, 0);
  assert.strictEqual(state.tickets[0].status, "open");
  assert.ok(/did \*\*not\*\* close/.test(interaction.calls[0].content));

  state.failSave = false; // lock must have been released → retry works
  assert.strictEqual(await closeTicket({ ticketChannel: channel, closedBy: closer() }), "closed");
  assert.strictEqual(channel.deleteCalls, 1);
});

test("DATA SAFETY: can't read the channel's messages → nothing saved, nothing deleted", async () => {
  const { channel } = setup();
  channel.failFetch = true;
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer() });
  assert.strictEqual(r, "transcript-failed");
  assert.strictEqual(channel.deleteCalls, 0);
  assert.strictEqual(state.transcripts.length, 0);
  assert.strictEqual(state.tickets[0].status, "open");
});

test("a ticket with many messages pages through all of them (>100)", async () => {
  const many = Array.from({ length: 250 }, (_, i) => mkMsg(250 - i, "m" + (250 - i)));
  const { channel } = setup({ messages: many });
  await closeTicket({ ticketChannel: channel, closedBy: closer() });
  assert.strictEqual(state.transcripts[0].messages.length, 250);
  assert.strictEqual(decryptText(state.transcripts[0].messages[0].message), "m1");
  assert.strictEqual(decryptText(state.transcripts[0].messages[249].message), "m250");
});

// ---------------- duplicate-close lock + anti-nuke queue ----------------

test("dashboard path (awaitDeletion:false) returns BEFORE a queued deletion; duplicate close is blocked; row removed afterwards", async () => {
  await sleep(200);
  await scheduleDeletion(() => Promise.resolve(true)); // uses up the gap → next delete must wait ~150ms
  const { channel } = setup();
  const r = await closeTicket({ ticketChannel: channel, closedBy: closer(), skipPermissionCheck: true, awaitDeletion: false });
  assert.strictEqual(r, "closed");
  assert.strictEqual(channel.deleteCalls, 0, "deletion is still waiting in the queue");
  assert.strictEqual(state.tickets[0].status, "closed");

  const dup = await closeTicket({ ticketChannel: channel, closedBy: closer(), skipPermissionCheck: true });
  assert.strictEqual(dup, "already-closing");
  assert.strictEqual(state.transcripts.length, 1, "no second transcript");

  await sleep(500);
  assert.strictEqual(channel.deleteCalls, 1);
  assert.strictEqual(state.tickets.length, 0);
  assert.ok(channel.sent.some((m) => /will close automatically/.test(m.content)), "channel got the 'closing soon' notice");
});

test("the closer's interaction is told when the channel removal is delayed (no stuck 'thinking…')", async () => {
  await sleep(200);
  await scheduleDeletion(() => Promise.resolve(true));
  const { channel } = setup();
  const interaction = interactionMock();
  await closeTicket({ ticketChannel: channel, closedBy: closer(), interaction });
  assert.ok(interaction.calls.some((c) => /Ticket closed\. The channel will be removed in/.test(c.content)));
});

// ---------------- delete failures ----------------

test("channel already gone (Discord 10003) counts as deleted", async () => {
  const { channel } = setup();
  channel.failDeleteWith = Object.assign(new Error("Unknown Channel"), { code: 10003 });
  await closeTicket({ ticketChannel: channel, closedBy: closer() });
  assert.strictEqual(channel.deleteCalls, 1);
  assert.strictEqual(state.tickets.length, 0);
});

test("delete fails every retry → row KEPT as closed for recovery, closer told to /delete", async () => {
  const { channel } = setup();
  channel.failDeleteWith = new Error("Missing Permissions");
  const interaction = interactionMock();
  await closeTicket({ ticketChannel: channel, closedBy: closer(), interaction });
  assert.strictEqual(channel.deleteCalls, 3);
  assert.strictEqual(state.tickets.length, 1);
  assert.strictEqual(state.tickets[0].status, "closed");
  assert.ok(interaction.calls.some((c) => /\/delete/.test(c.content)));
});

// ---------------- startup reconcile ----------------

test("startup reconcile deletes leftover closed tickets' channels — but ONLY ticket-* channels in the ticket category", async () => {
  state = freshState();
  const mkCh = (id, name, parentId) => {
    const c = { id, name, parentId, deleteCalls: 0, sent: [], send: async (p) => { c.sent.push(p); }, delete: async () => { c.deleteCalls++; } };
    return c;
  };
  const good = mkCh("CH_GOOD", "ticket-good", "CAT");
  const otherCat = mkCh("CH_MODTICKET", "ticket-modsupport", "MOD_CATEGORY");
  const notTicketName = mkCh("CH_GENERAL", "general-chat", "CAT");
  const openOne = mkCh("CH_OPEN", "ticket-open", "CAT");
  state.tickets.push(
    { id: 1, channel_id: "CH_GOOD", status: "closed" },
    { id: 2, channel_id: "CH_MODTICKET", status: "closed" },
    { id: 3, channel_id: "CH_GENERAL", status: "closed" },
    { id: 4, channel_id: "CH_GONE", status: "closed" }, // channel no longer exists
    { id: 5, channel_id: "CH_OPEN", status: "open" }
  );
  const cache = new Map([good, otherCat, notTicketName, openOne].map((c) => [c.id, c]));
  const client = { guilds: { cache: new Map([["G1", { channels: { cache } }]]) } };

  await reconcileClosedTickets(client);
  await sleep(500);

  assert.strictEqual(good.deleteCalls, 1, "leftover closed ticket channel is deleted");
  assert.strictEqual(otherCat.deleteCalls, 0, "other category's ticket-* channel untouched");
  assert.strictEqual(notTicketName.deleteCalls, 0);
  assert.strictEqual(openOne.deleteCalls, 0, "open tickets untouched");
  const left = state.tickets.map((t) => t.id).sort();
  assert.deepStrictEqual(left, [2, 3, 4, 5], "only the deleted channel's row is removed");
});
