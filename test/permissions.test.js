const assert = require("assert");

Object.assign(process.env, {
  ACTIVE_HELPER_ROLE: "R_HELP",
  TICKET_MODERATOR_ROLE: "R_TMOD",
  ELDEN_MODERATOR: "R_EMOD",
  ELDEN_ENFORCER: "R_ENF",
  REPUTATION_BOT: "B_REP",
  BOTS: "R_BOTS",
});
const { buildTicketOverwrites } = require("../ticketPermissions");
const F = require("discord.js").PermissionsBitField.Flags;

const guild = { id: "GUILD" };
const base = { guild, botUserId: "BOT", creatorId: "CREATOR" };
const ids = (entries) => entries.map((e) => e.id);
const find = (entries, id) => entries.find((e) => e.id === id);

test("new ticket: everyone denied, creator + helpers + staff + rep bot + bot allowed", () => {
  const o = buildTicketOverwrites(base);
  assert.deepStrictEqual(find(o, "GUILD").deny, [F.ViewChannel]);
  for (const id of ["CREATOR", "R_HELP", "R_TMOD", "R_EMOD", "R_ENF", "B_REP", "R_BOTS", "BOT"]) {
    assert.ok(find(o, id), `${id} should have access`);
    assert.ok(find(o, id).allow.includes(F.ViewChannel), `${id} can view`);
  }
  assert.ok(find(o, "R_TMOD").allow.includes(F.ManageChannels));
  assert.ok(find(o, "BOT").allow.includes(F.ManageMessages));
});

test("claimed ticket: Active Helper role loses access, claimer gains it", () => {
  const o = buildTicketOverwrites({ ...base, claimerId: "HELPER1" });
  assert.strictEqual(find(o, "R_HELP"), undefined);
  assert.ok(find(o, "HELPER1").allow.includes(F.SendMessages));
});

test("REGRESSION: after an unclaim the reputation bot still has access", () => {
  // The old Unclaim-button permission list forgot the rep bot, so reps stopped working.
  const o = buildTicketOverwrites({ ...base, claimerId: null });
  assert.ok(find(o, "B_REP"));
  assert.ok(find(o, "B_REP").allow.includes(F.SendMessages));
});

test("no duplicate IDs (e.g. a moderator claiming their own ticket)", () => {
  const o = buildTicketOverwrites({ ...base, claimerId: "CREATOR" });
  assert.strictEqual(new Set(ids(o)).size, ids(o).length);
});

test("blank env vars are skipped — never an `undefined` id", () => {
  const saved = process.env.REPUTATION_BOT;
  delete process.env.REPUTATION_BOT;
  try {
    const o = buildTicketOverwrites(base);
    assert.ok(ids(o).every((id) => typeof id === "string" && id.length));
  } finally {
    process.env.REPUTATION_BOT = saved;
  }
});

test("helpers added with /add and members blocked with /remove survive a claim", () => {
  const existing = new Map([
    ["EXTRA_HELPER", { id: "EXTRA_HELPER", type: 1, allow: "A1", deny: "D1" }],
    ["BLOCKED", { id: "BLOCKED", type: 1, allow: "A2", deny: "D2" }],
    ["R_MANUAL", { id: "R_MANUAL", type: 0, allow: "A3", deny: "D3" }],
    ["CREATOR", { id: "CREATOR", type: 1, allow: "old", deny: "old" }],
  ]);
  const o = buildTicketOverwrites({ ...base, claimerId: "HELPER1", existing });
  assert.deepStrictEqual(find(o, "EXTRA_HELPER"), { id: "EXTRA_HELPER", type: 1, allow: "A1", deny: "D1" });
  assert.deepStrictEqual(find(o, "BLOCKED"), { id: "BLOCKED", type: 1, allow: "A2", deny: "D2" });
  assert.deepStrictEqual(find(o, "R_MANUAL"), { id: "R_MANUAL", type: 0, allow: "A3", deny: "D3" });
  // managed entries come from the builder, not the stale copy
  const creatorEntries = o.filter((e) => e.id === "CREATOR");
  assert.strictEqual(creatorEntries.length, 1);
  assert.ok(Array.isArray(creatorEntries[0].allow));
});

test("the previous claimer's personal access is dropped on unclaim/transfer", () => {
  const existing = new Map([
    ["OLD_CLAIMER", { id: "OLD_CLAIMER", type: 1, allow: "x", deny: "y" }],
    ["EXTRA_HELPER", { id: "EXTRA_HELPER", type: 1, allow: "x", deny: "y" }],
  ]);
  const o = buildTicketOverwrites({ ...base, claimerId: null, existing, dropIds: ["OLD_CLAIMER"] });
  assert.strictEqual(find(o, "OLD_CLAIMER"), undefined);
  assert.ok(find(o, "EXTRA_HELPER"));
});

test("a null dropId (unclaimed ticket) is harmless", () => {
  assert.doesNotThrow(() =>
    buildTicketOverwrites({ ...base, existing: new Map(), dropIds: [null, undefined] })
  );
});
