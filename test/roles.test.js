const assert = require("assert");

Object.assign(process.env, {
  ACTIVE_HELPER_ROLE: "R_HELP",
  TICKET_MODERATOR_ROLE: "R_TMOD",
  ELDER_TICKET_MODERATOR_ROLE: "R_ELDER",
  ELDEN_MODERATOR: "R_EMOD",
  ELDEN_ENFORCER: "R_ENF",
});
const roles = require("../roles");
const member = (...ids) => ({ roles: { cache: new Set(ids) } });

test("moderators can close tickets WITHOUT the Active Helper role", () => {
  for (const r of ["R_TMOD", "R_EMOD", "R_ENF", "R_ELDER"]) {
    assert.strictEqual(roles.canWorkTickets(member(r)), true, r);
  }
});

test("Active Helper can work tickets but is not a moderator", () => {
  assert.strictEqual(roles.canWorkTickets(member("R_HELP")), true);
  assert.strictEqual(roles.isModerator(member("R_HELP")), false);
  assert.strictEqual(roles.canUseDashboard(member("R_HELP")), false);
});

test("a member with no staff role can do nothing", () => {
  const m = member("R_SOMETHING_ELSE");
  for (const fn of ["canWorkTickets", "canClaimTickets", "canUseDashboard", "isModerator", "isStaffMod"]) {
    assert.strictEqual(roles[fn](m), false, fn);
  }
});

test("dashboard/transcripts: all four moderator roles, incl. Elder Ticket Moderator", () => {
  for (const r of ["R_TMOD", "R_EMOD", "R_ENF", "R_ELDER"]) {
    assert.strictEqual(roles.canUseDashboard(member(r)), true, r);
  }
});

test("claiming: helpers + staff mods, but Elder alone does not claim", () => {
  assert.strictEqual(roles.canClaimTickets(member("R_HELP")), true);
  assert.strictEqual(roles.canClaimTickets(member("R_ENF")), true);
  assert.strictEqual(roles.canClaimTickets(member("R_ELDER")), false);
});

test("Enforcer counts as a staff mod (needed for /remove)", () => {
  assert.strictEqual(roles.isStaffMod(member("R_ENF")), true);
});

test("POLICY: rep staff powers (/rep, give rep in any ticket, undo) = Ticket Handlers, Elden Mods, Enforcers — not Elder alone, not helpers", () => {
  for (const r of ["R_TMOD", "R_EMOD", "R_ENF"]) {
    assert.strictEqual(roles.canManageRep(member(r)), true, r);
  }
  assert.strictEqual(roles.canManageRep(member("R_ELDER")), false);
  assert.strictEqual(roles.canManageRep(member("R_HELP")), false);
});

test("a missing/blank env var never matches everyone", () => {
  const saved = process.env.ELDEN_ENFORCER;
  delete process.env.ELDEN_ENFORCER;
  try {
    assert.strictEqual(roles.isStaffMod(member()), false);
    assert.strictEqual(roles.isStaffMod(member(undefined, "")), false);
  } finally {
    process.env.ELDEN_ENFORCER = saved;
  }
});

test("null/odd members are denied, not crashed on", () => {
  for (const bad of [null, undefined, {}, { roles: {} }]) {
    assert.strictEqual(roles.isModerator(bad), false);
    assert.strictEqual(roles.canWorkTickets(bad), false);
  }
});
