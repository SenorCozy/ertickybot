// Single source of truth for "who is allowed to do what", so commands, buttons
// and the web dashboard can't drift apart again.
//
//   helper     — ACTIVE_HELPER_ROLE
//   staff mod  — TICKET_MODERATOR_ROLE / ELDEN_MODERATOR / ELDEN_ENFORCER
//   elder      — ELDER_TICKET_MODERATOR_ROLE
//   moderator  — staff mod OR elder (anyone with moderation authority)
//
// Moderators are a superset of helpers for day-to-day ticket work (closing,
// stats) — they never need Active Helper on top of their moderator role.
// Env vars are read at call time so a missing/blank one is simply ignored
// rather than matching everyone.

const envIds = (...names) => names.map((n) => process.env[n]).filter(Boolean);

function hasAnyRole(member, ids) {
  if (!member || !member.roles || !member.roles.cache || !ids.length) {
    return false;
  }
  return ids.some((id) => member.roles.cache.has(id));
}

const isHelper = (member) =>
  hasAnyRole(member, envIds("ACTIVE_HELPER_ROLE"));

const isStaffMod = (member) =>
  hasAnyRole(
    member,
    envIds("TICKET_MODERATOR_ROLE", "ELDEN_MODERATOR", "ELDEN_ENFORCER")
  );

const isElder = (member) =>
  hasAnyRole(member, envIds("ELDER_TICKET_MODERATOR_ROLE"));

const isModerator = (member) => isStaffMod(member) || isElder(member);

// Close tickets, view stats, etc.: helpers and any moderator.
const canWorkTickets = (member) => isHelper(member) || isModerator(member);

// Claim tickets: helpers and staff mods (Elder alone does not claim).
const canClaimTickets = (member) => isHelper(member) || isStaffMod(member);

// Reputation staff powers (/rep commands, giving rep in any ticket, skipping
// the 24h limit, undoing anyone's rep): Ticket Handlers (TICKET_MODERATOR_ROLE),
// Elden Moderators and Enforcers. Owner's choice: Elder alone is not included.
const canManageRep = isStaffMod;

// Web dashboard (tickets, transcripts, logs, force-close): any moderator.
const canUseDashboard = isModerator;

module.exports = {
  isHelper,
  isStaffMod,
  isElder,
  isModerator,
  canWorkTickets,
  canClaimTickets,
  canUseDashboard,
  canManageRep,
};
