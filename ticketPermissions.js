// One definition of "who can see/use a ticket channel", used when a ticket is
// created AND when it is claimed / unclaimed / transferred. Previously this list
// was copy-pasted into six places and they drifted apart (e.g. the Unclaim
// button forgot the reputation bot, so reps stopped working after an unclaim).
//
// Access model:
//   everyone ........... can't see the channel
//   ticket creator ..... view / send / history
//   claimer (if any) ... view / send / history
//   Active Helper role . view / send / history, but ONLY while unclaimed
//                        (claiming a ticket makes it private to the claimer +
//                        staff, same as before)
//   Ticket Moderators .. view / send / history / manage channel
//   Elden Moderator, Enforcer, reputation bot, other bots .. view / send / history
//   this bot ........... view / send / history / manage channel / manage messages
//
// Any OTHER overwrite already on the channel (e.g. a helper added with /add, or
// a member blocked with /remove) is carried over unless it is listed in
// `dropIds` — claiming/unclaiming/transferring must not silently wipe them.

const { PermissionsBitField } = require("discord.js");

const F = PermissionsBitField.Flags;
const BASIC = [F.ViewChannel, F.SendMessages, F.ReadMessageHistory];

function buildTicketOverwrites({
  guild,
  botUserId,
  creatorId,
  claimerId = null,
  existing = null, // channel.permissionOverwrites.cache (or any Map-like)
  dropIds = [], // IDs whose old overwrite must NOT be carried over
}) {
  const entries = [];
  const managed = new Set();

  const add = (id, allow, deny) => {
    if (!id || managed.has(id)) return; // skips blank env vars + duplicates
    managed.add(id);
    const entry = { id };
    if (allow) entry.allow = allow;
    if (deny) entry.deny = deny;
    entries.push(entry);
  };

  add(guild.id, null, [F.ViewChannel]);
  add(creatorId, BASIC);
  if (claimerId) add(claimerId, BASIC);
  if (!claimerId) add(process.env.ACTIVE_HELPER_ROLE, BASIC);
  add(process.env.TICKET_MODERATOR_ROLE, [...BASIC, F.ManageChannels]);
  add(process.env.ELDEN_MODERATOR, BASIC);
  add(process.env.ELDEN_ENFORCER, BASIC);
  add(process.env.REPUTATION_BOT, BASIC);
  add(process.env.BOTS, BASIC);
  add(botUserId, [...BASIC, F.ManageChannels, F.ManageMessages]);

  if (existing) {
    const drop = new Set(dropIds.filter(Boolean));
    for (const overwrite of existing.values()) {
      if (managed.has(overwrite.id) || drop.has(overwrite.id)) continue;
      entries.push({
        id: overwrite.id,
        type: overwrite.type,
        allow: overwrite.allow,
        deny: overwrite.deny,
      });
    }
  }

  return entries;
}

module.exports = { buildTicketOverwrites };
