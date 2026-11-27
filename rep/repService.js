// Discord side of reputation: spotting a rep in a message, recording it,
// telling people what happened, finalizing on close, and the Undo button.
//
// Where rep can be given:
//   • open ticket channels — by the ticket opener or rep staff (Ticket Handlers, Moderators,
//     Enforcers — roles.js canManageRep). The rep is
//     PENDING until the ticket closes (so it can still be undone), then final.
//   • the rep-points channel (REP_CHANNEL_ID) — by anyone; counts immediately.
// Who can receive it: Active Helpers only, and in a ticket only helpers who
// have actually posted in that ticket. Claiming is NOT used (it's unreliable).
// Full rule list: repRules.js.

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const store = require("./repStore");
const { hasThanks, extractTargets, decideReps, reasonText } = require("./repRules");
const { syncRankRoles, rankFor } = require("./repRoles");
const {
  REP_CHANNEL_ID,
  PAIR_COOLDOWN_MS,
  FINAL_UNDO_WINDOW_MS,
  CONFIRM_EMOJI,
} = require("./config");
const { isHelper, canManageRep } = require("../roles");
const { dbGet } = require("../database");

const isRepChannel = (channelId) => channelId === REP_CHANNEL_ID();

// One rep decision at a time per channel, so two quick messages can't both
// pass the "already repped in this ticket" / 24h checks.
const channelLocks = new Map();
function withChannelLock(channelId, fn) {
  const prev = channelLocks.get(channelId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  channelLocks.set(channelId, tail);
  tail.then(() => {
    if (channelLocks.get(channelId) === tail) channelLocks.delete(channelId);
  });
  return run;
}

// "Thanks!" with nobody tagged: remind people how to give rep, but only once
// per ticket (and at most every 10 minutes per person in the rep channel).
const hintedTickets = new Set();
const hintedRepChannelUsers = new Map();
const HINT_COOLDOWN_MS = 10 * 60 * 1000;

const displayName = (member, user) =>
  member?.displayName || user?.globalName || user?.username || "that user";

async function authorsInChannel(channel, maxPages = 5) {
  const ids = new Set();
  let before;
  for (let i = 0; i < maxPages; i++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before && { before }) });
    if (!batch || batch.size === 0) break;
    for (const m of batch.values()) ids.add(m.author.id);
    before = batch.last()?.id;
    if (!before || batch.size < 100) break;
  }
  return ids;
}

const safeReply = (message, payload) =>
  message
    .reply({ allowedMentions: { parse: [], repliedUser: false }, ...payload })
    .catch((e) => console.error("❌ Rep reply failed:", e.message || e));

/**
 * Look at one message for a rep. `ticket` is the open ticket row when the
 * message is in a ticket channel, or null in the rep-points channel.
 */
async function handleRepMessage(message, ticket) {
  if (!hasThanks(message.content)) return;
  const source = ticket ? "ticket" : "rep_channel";
  if (!ticket && !isRepChannel(message.channel.id)) return;

  let replyAuthorId = null;
  if (message.reference?.messageId) {
    const ref = await message.fetchReference().catch(() => null);
    replyAuthorId = ref?.author?.id || null;
  }
  const targets = extractTargets(message.content, replyAuthorId).filter(
    (t) => t.id !== message.client?.user?.id
  );

  const giverId = message.author.id;
  const giverMember =
    message.member || (await message.guild.members.fetch(giverId).catch(() => null));
  const giverIsMod = canManageRep(giverMember);
  const giverAllowed = source === "rep_channel" || giverId === ticket.user_id || giverIsMod;

  if (targets.length === 0) {
    if (!giverAllowed) return;
    if (source === "ticket") {
      if (hintedTickets.has(message.channel.id)) return;
      hintedTickets.add(message.channel.id);
      if (hintedTickets.size > 2000) hintedTickets.clear();
    } else {
      const last = hintedRepChannelUsers.get(giverId) || 0;
      if (Date.now() - last < HINT_COOLDOWN_MS) return;
      hintedRepChannelUsers.set(giverId, Date.now());
    }
    return safeReply(message, {
      content:
        "💡 **Want to give rep?** @mention the helper in your thanks, or reply to one of their messages with your thanks.",
    });
  }

  return withChannelLock(message.channel.id, async () => {
    // Resolve each target once.
    const resolved = [];
    for (const t of targets) {
      const member = await message.guild.members.fetch(t.id).catch(() => null);
      const user = member?.user || message.mentions?.users?.get(t.id) || null;
      resolved.push({
        ...t,
        member,
        name: displayName(member, user),
        isBot: !!user?.bot,
        isHelper: isHelper(member),
      });
    }

    if (!giverAllowed) {
      // Only speak up if it really looks like a rep attempt (a helper thanked).
      if (resolved.some((r) => r.isHelper && r.id !== giverId)) {
        await safeReply(message, {
          content:
            "🚫 Only the person who opened this ticket (or a Ticket Handler, Moderator or Enforcer) can give rep here — no rep was recorded.",
        });
      }
      return;
    }

    let participants = null;
    const needsHistory = source === "ticket" && resolved.some((r) => r.kind === "mention" && r.isHelper);
    if (needsHistory) {
      participants = await authorsInChannel(message.channel).catch((e) => {
        console.error("❌ Could not read ticket history for rep check:", e.message || e);
        return null;
      });
      if (!participants) {
        return safeReply(message, {
          content: "⚠️ I couldn't check this ticket's history, so no rep was recorded. Please try again in a moment.",
        });
      }
    }

    const sinceIso = new Date(Date.now() - PAIR_COOLDOWN_MS).toISOString();
    const candidates = [];
    for (const r of resolved) {
      const recent = r.isHelper && r.id !== giverId
        ? await store.lastPairRep(giverId, r.id, sinceIso)
        : null;
      candidates.push({
        id: r.id,
        kind: r.kind,
        isBot: r.isBot,
        isHelper: r.isHelper,
        participated: r.kind === "reply" || !!participants?.has(r.id),
        recentRepAt: recent ? recent.created_at : null,
      });
    }

    const alreadyRepped = source === "ticket" ? await store.ticketReceivers(message.channel.id) : new Set();
    const { accepted, rejected } = decideReps({ source, giverId, giverIsMod, candidates, alreadyRepped });
    const nameOf = (id) => resolved.find((r) => r.id === id)?.name || "that user";

    // Record the accepted reps.
    const recorded = [];
    for (const a of accepted) {
      const id = await store.insertEvent({
        receiverId: a.id,
        giverId,
        kind: a.kind,
        source,
        status: source === "ticket" ? "pending" : "final",
        guildId: message.guild.id,
        channelId: message.channel.id,
        messageId: message.id,
        ticketId: ticket ? ticket.id : null,
      });
      if (id) {
        recorded.push({ ...a, eventId: id, name: nameOf(a.id) });
        store.rememberName(a.id, nameOf(a.id));
      }
    }
    if (recorded.length) {
      store.rememberName(giverId, displayName(giverMember, message.author));
      console.log(
        `⭐ Rep ${source === "ticket" ? "pending" : "recorded"}: ${giverId} → ${recorded
          .map((r) => r.id)
          .join(", ")} (msg=${message.id})`
      );
    }
    if (rejected.length) {
      console.log(`ℹ️ Rep not counted (msg=${message.id}): ${rejected.map((r) => `${r.id}:${r.reason}`).join(", ")}`);
    }
    if (!recorded.length && !rejected.length) return; // e.g. only bots thanked

    // Build the reply.
    const lines = [];
    for (const r of recorded) {
      if (source === "ticket") {
        lines.push(`✅ **Rep recorded for ${r.name}** — it becomes final when this ticket closes.`);
      } else {
        const total = await store.getTotal(r.id);
        lines.push(`✅ **Rep recorded for ${r.name}** — they now have **${total}** rep.`);
      }
    }
    if (source === "ticket" && recorded.length && alreadyRepped.size + recorded.length >= 2) {
      lines.push(
        "⚠️ **Two helpers now have rep in this ticket.** Double rep is only allowed for the listed DLC bosses — if this isn't one of them, please undo one."
      );
    }
    for (const r of rejected) lines.push(reasonText(r, nameOf(r.id)));
    if (recorded.length) lines.push("-# Wrong person or a mistake? Click **Undo** below.");

    const components = recorded.length
      ? [
          new ActionRowBuilder().addComponents(
            ...recorded.map((r) =>
              new ButtonBuilder()
                .setCustomId(`rep:undo:${r.eventId}`)
                .setLabel(`Undo rep for ${r.name}`.slice(0, 80))
                .setStyle(ButtonStyle.Danger)
            )
          ),
        ]
      : [];

    if (recorded.length) await message.react(CONFIRM_EMOJI).catch(() => {});
    await safeReply(message, { content: lines.join("\n"), components });

    // Rep-channel reps count right away → check rank roles now.
    if (source === "rep_channel") {
      for (const r of recorded) {
        const total = await store.getTotal(r.id);
        syncRankRoles(message.guild, r.id, total).catch(() => {});
      }
    }
  });
}

/**
 * Make a ticket's pending reps final and update rank roles. Safe to call more
 * than once for the same channel. Never throws.
 * @returns {Promise<string[]>} receivers whose rep was finalized
 */
async function finalizeChannelReps(guild, channelId) {
  try {
    const receivers = await store.finalizeChannel(channelId);
    if (receivers.length) {
      console.log(`⭐ Finalized rep for channel ${channelId}: ${receivers.join(", ")}`);
      for (const id of receivers) {
        const total = await store.getTotal(id);
        if (guild) syncRankRoles(guild, id, total).catch(() => {});
      }
    }
    return receivers;
  } catch (e) {
    console.error(`❌ Could not finalize rep for channel ${channelId}:`, e.message || e);
    return [];
  }
}

/**
 * Startup safety net: pending reps whose ticket is no longer open (bot was
 * offline when it closed, or the channel was deleted by hand) become final.
 */
async function sweepPendingReps(client) {
  const guild = client.guilds.cache.get(process.env.GUILD_ID);
  try {
    const channelIds = await store.channelsWithPending();
    let finalized = 0;
    for (const channelId of channelIds) {
      const open = await dbGet(
        "SELECT id FROM tickets WHERE channel_id = ? AND status = 'open'",
        [channelId]
      );
      const exists = guild?.channels.cache.has(channelId);
      if (open && exists) continue; // still an open ticket — leave pending
      const r = await finalizeChannelReps(guild, channelId);
      if (r.length) finalized++;
    }
    console.log(`⭐ Rep sweep: finalized pending rep in ${finalized} closed ticket(s).`);
  } catch (e) {
    console.error("❌ Rep sweep failed:", e.message || e);
  }
}

// ---------- Undo button: customId rep:undo:<eventId> ----------

async function handleUndoButton(interaction) {
  await interaction.deferReply({ flags: 64 }).catch(() => {});
  const reply = (content) => interaction.editReply({ content }).catch(() => {});

  const eventId = Number(interaction.customId.split(":")[2]);
  const event = Number.isInteger(eventId) ? await store.getEvent(eventId).catch(() => null) : null;
  if (!event) return reply("❌ I couldn't find that rep any more.");
  if (event.status === "revoked") return reply("ℹ️ That rep was already undone.");

  const actorId = interaction.user.id;
  const actorIsMod = canManageRep(interaction.member);
  if (actorId !== event.giver_id && actorId !== event.receiver_id && !actorIsMod) {
    return reply("❌ Only the person who gave this rep, the helper who received it, or a Ticket Handler, Moderator or Enforcer can undo it.");
  }
  if (
    event.status === "final" &&
    !actorIsMod &&
    Date.now() - new Date(event.created_at).getTime() > FINAL_UNDO_WINDOW_MS
  ) {
    return reply("⏳ This rep already counts and is more than 24 hours old — please ask a Ticket Handler, Moderator or Enforcer to remove it.");
  }

  const before = event.status === "final" ? await store.getTotal(event.receiver_id) : null;
  if (!(await store.revokeEvent(event.id, actorId))) {
    return reply("ℹ️ That rep was already undone.");
  }
  console.log(`↩️ Rep event ${event.id} (${event.giver_id} → ${event.receiver_id}) undone by ${actorId}.`);

  const names = await store.getNames([event.receiver_id]);
  const name = names.get(event.receiver_id) || "that helper";

  // Disable this Undo button on the prompt.
  try {
    const msg = interaction.message;
    if (msg?.components?.length) {
      const rows = msg.components.map((row) => {
        const newRow = ActionRowBuilder.from(row);
        newRow.setComponents(
          row.components.map((c) =>
            ButtonBuilder.from(c).setDisabled(c.customId === interaction.customId || !!c.disabled)
          )
        );
        return newRow;
      });
      await msg.edit({ components: rows });
    }
  } catch (e) {
    console.warn("⚠️ Could not disable the Undo button:", e.message || e);
  }

  // Take our ✅ off the thanks message once none of its reps are left.
  try {
    if (event.message_id && interaction.channel) {
      const left = await store.activeEventsForMessage(event.message_id);
      if (!left.length) {
        const original = await interaction.channel.messages.fetch(event.message_id).catch(() => null);
        await original?.reactions.cache.get(CONFIRM_EMOJI)?.users.remove(interaction.client.user.id);
      }
    }
  } catch (_) {}

  let extra = "";
  if (before !== null) {
    const after = await store.getTotal(event.receiver_id);
    extra = ` Their total is now **${after}**.`;
    const r1 = rankFor(before);
    if (r1 && rankFor(after) !== r1) {
      extra += ` They dropped below **${r1.name}** — rank roles aren't removed automatically, so a moderator can adjust it if needed.`;
    }
  }
  await reply(`↩️ The rep for **${name}** has been undone.${extra}`);
  await interaction.channel
    ?.send({
      content: `↩️ The rep for **${name}** was undone by <@${actorId}>.`,
      allowedMentions: { parse: [] },
    })
    .catch(() => {});
}

module.exports = {
  isRepChannel,
  handleRepMessage,
  finalizeChannelReps,
  sweepPendingReps,
  handleUndoButton,
};
