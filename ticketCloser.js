// The ONE implementation of "close a ticket": used by the Discord close
// button/modal, the /close flow, the idle-reminder "I don't need help" button
// and the dashboard's Force Close. (The dashboard used to carry its own ~150-line
// copy that had drifted: no category guard, no duplicate-close lock, no login.)
//
// Phases:
//   1. validate (permission, category, not already closing)
//   2. save the transcript — if that fails, NOTHING is deleted
//   3. post the log embed, mark the ticket closed
//   4. delete the channel through the anti-nuke queue (channelDeletionQueue.js),
//      then remove the DB row ONLY after a confirmed delete
// With awaitDeletion:false (dashboard) the function returns after phase 3 and
// phase 4 finishes in the background; the duplicate-close lock is held until it
// does.

const crypto = require("crypto");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require("discord.js");
const { dbGet, dbAll, dbRun, saveTranscript } = require("./database");
const { encryptText } = require("./crypto");
const { scheduleDeletion, formatEta } = require("./channelDeletionQueue");
const { canWorkTickets } = require("./roles");
const { finalizeChannelReps } = require("./rep/repService");

// Channel IDs currently mid-close, so a duplicate close (e.g. the user clicks
// "I don't need help" the same instant a helper submits the close modal) can't
// race the transcript write + channel delete.
const closingChannelIds = new Set();

// ✅ Fetch every message in a channel, oldest first. Throws if ANY batch fails:
// the caller must not save a partial transcript and then delete the channel
// (that would silently lose the missing messages for good).
async function fetchAllMessages(channel) {
  const messages = [];
  let lastMessageId = null;

  while (true) {
    const batch = await channel.messages.fetch({
      limit: 100,
      ...(lastMessageId && { before: lastMessageId }),
    });
    if (batch.size === 0) break;
    messages.push(...batch.values());
    lastMessageId = batch.last()?.id;
    if (!lastMessageId) break;
  }

  return messages.reverse(); // chronological
}

// Retry channel.delete() with backoff. Treats Discord 10003 ("Unknown Channel"
// — already deleted) as success, so a manually-deleted channel still finishes
// cleanup cleanly. Returns true on confirmed delete, false on exhaustion.
async function deleteChannelWithRetry(channel, ticketId) {
  const attempts = 3;
  for (let i = 1; i <= attempts; i++) {
    try {
      console.log(
        `🪦 Deleting ticket channel attempt #${i} (channel=${channel.id} ticketId=${ticketId})`
      );
      await channel.delete();
      console.log(
        `✅ Channel deleted (channel=${channel.id} ticketId=${ticketId}).`
      );
      return true;
    } catch (e) {
      const code = e && (e.code || (e.rawError && e.rawError.code));
      if (code === 10003) {
        console.log(
          `ℹ️ Channel already gone (channel=${channel.id} ticketId=${ticketId}) — treating as deleted.`
        );
        return true;
      }
      console.error(
        `⚠️ Channel delete attempt #${i} failed (channel=${channel.id} ticketId=${ticketId}): ${
          e.message || e
        }`
      );
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, 1500 * i));
      }
    }
  }
  return false;
}

// The "closing automatically in ~X minutes" notice shown while a deletion waits
// in the anti-nuke queue.
const delayNotice = (channel) => (waitMs) =>
  channel.send({
    content:
      `🕒 This ticket will close automatically in **${formatEta(
        waitMs
      )}** — staggering channel deletions to avoid tripping ` +
      `the server's anti-nuke protection. No action needed.`,
  });

function formatMessageForTranscript(msg) {
  return {
    user_id: msg.author.id,
    username: msg.author.username,
    avatar: msg.author.displayAvatarURL?.({ dynamic: true }) || "",
    content:
      msg.content?.trim() ||
      (msg.attachments.size ? "(Image/GIF attached)" : "(No content)"),
    timestamp: msg.createdTimestamp,
    attachments: msg.attachments.size
      ? JSON.stringify([...msg.attachments.values()].map((a) => a.proxyURL))
      : null,
    embeds: msg.embeds.length
      ? JSON.stringify(msg.embeds.map((e) => e.toJSON()))
      : null,
    reactions: msg.reactions.cache.size
      ? JSON.stringify(
          msg.reactions.cache.map((r) => ({
            emoji: r.emoji.name,
            count: r.count,
          }))
        )
      : null,
  };
}

/**
 * Close a ticket.
 * @param {object} opts
 * @param {import("discord.js").TextChannel} opts.ticketChannel
 * @param {{id: string, username: string}} opts.closedBy
 * @param {string} [opts.closureReason]
 * @param {boolean} [opts.skipPermissionCheck] caller already verified the closer
 * @param {object} [opts.interaction] optional; already deferred/replied/fresh
 * @param {boolean} [opts.awaitDeletion=true] false → return once the ticket is
 *        closed and let the (possibly queued) channel deletion finish in background
 * @returns {Promise<string>} "closed" | "no-permission" | "wrong-category" |
 *          "already-closing" | "not-registered" | "transcript-failed" | "error"
 */
async function closeTicket({
  ticketChannel,
  closedBy,
  closureReason = "Closed by ticket opener (idle reminder button)",
  skipPermissionCheck = false,
  interaction,
  awaitDeletion = true,
}) {
  // Responds exactly once-ish to the interaction (if any); never throws.
  const respond = async (payload) => {
    try {
      if (!interaction) return;
      if (interaction.replied) return await interaction.followUp(payload);
      // deferred (deferReply OR deferUpdate): followUp() is valid for both;
      // editReply() is not valid after deferUpdate().
      if (interaction.deferred) return await interaction.followUp(payload);
      return await interaction.reply(payload);
    } catch (_) {
      // expired token, channel already deleted, etc.
    }
  };

  const ticketChannelId = ticketChannel.id;

  if (!skipPermissionCheck) {
    const member = await ticketChannel.guild.members
      .fetch(closedBy.id)
      .catch(() => null);
    if (!member || !canWorkTickets(member)) {
      await respond({
        content: "❌ You don’t have permission to close this ticket directly.",
        flags: 64,
      });
      return "no-permission";
    }
  }

  // Category guard — refuse to touch anything outside TICKET_CATEGORY_ID so we
  // can NEVER close/delete a similarly-named `ticket-*` channel from another
  // category (e.g. a moderator-ticket channel).
  const expectedCategoryId = process.env.TICKET_CATEGORY_ID;
  if (!expectedCategoryId) {
    console.error("❌ closeTicket refused: TICKET_CATEGORY_ID is not configured.");
    await respond({
      content:
        "❌ Server config missing TICKET_CATEGORY_ID — refusing to close.",
      flags: 64,
    });
    return "wrong-category";
  }
  if (ticketChannel.parentId !== expectedCategoryId) {
    console.error(
      `❌ closeTicket refused: channel=${ticketChannelId} name=${ticketChannel.name} parent=${ticketChannel.parentId} is NOT in ticket category ${expectedCategoryId}.`
    );
    await respond({
      content:
        "❌ This channel isn't in the ticket category — refusing to close to prevent accidental deletion of an unrelated ticket-named channel.",
      flags: 64,
    });
    return "wrong-category";
  }

  // Concurrency guard — block a duplicate close on the same channel.
  if (closingChannelIds.has(ticketChannelId)) {
    console.log(
      `↩️ closeTicket: already closing channel=${ticketChannelId} — duplicate ignored.`
    );
    await respond({
      content: "⌛ This ticket is already being closed — please wait.",
      flags: 64,
    });
    return "already-closing";
  }
  closingChannelIds.add(ticketChannelId);

  // Phase 4 owns the lock once it starts; until then we release it on any exit.
  let lockHandedToDeletion = false;

  try {
    let ticket;
    try {
      ticket = await dbGet("SELECT * FROM tickets WHERE channel_id = ?", [
        ticketChannelId,
      ]);
    } catch (e) {
      await respond({ content: "❌ Database error while closing.", flags: 64 });
      return "error";
    }
    if (!ticket) {
      await respond({
        content: "❌ This ticket is not registered in the database.",
        flags: 64,
      });
      return "not-registered";
    }

    console.log(
      `🔻 Closing ticket id=${ticket.id} channel=${ticketChannelId} (closedBy=${closedBy.username}, reason="${closureReason.slice(0, 200)}")`
    );

    // --- 2. save the transcript (abort the close if this fails) ---
    let messages;
    try {
      messages = await fetchAllMessages(ticketChannel);
    } catch (fetchErr) {
      console.error(
        `❌ Could not read messages for ticket id=${ticket.id} — NOT closing/deleting:`,
        fetchErr
      );
      await respond({
        content:
          "❌ I couldn't read this channel's messages, so I did **not** close or delete the ticket. Please try again in a moment.",
        flags: 64,
      });
      return "transcript-failed";
    }
    const formatted = messages.map(formatMessageForTranscript);
    // Date.now() alone could collide for two closes in the same millisecond
    // (their messages would merge into one transcript) and is guessable.
    const transcriptId = `transcript_${Date.now()}_${crypto
      .randomBytes(3)
      .toString("hex")}`;
    const closedAtIso = new Date().toISOString();

    try {
      await saveTranscript(
        {
          id: transcriptId,
          ticketId: ticket.id,
          userId: ticket.user_id,
          username: ticket.username,
          closedBy: closedBy.id,
          closedByUsername: closedBy.username,
          closureReason,
          createdAt: ticket.created_at,
          closedAt: closedAtIso,
        },
        formatted.map((m) => ({ ...m, message: encryptText(m.content) }))
      );
    } catch (saveErr) {
      console.error(
        `❌ Transcript save failed for ticket id=${ticket.id} — NOT closing/deleting:`,
        saveErr
      );
      await respond({
        content:
          "❌ I couldn't save the transcript, so I did **not** close or delete the ticket. Please try again; if it keeps failing, tell the bot owner.",
        flags: 64,
      });
      return "transcript-failed";
    }
    console.log(
      `📜 Wrote transcript ${transcriptId} (${formatted.length} messages) for ticket id=${ticket.id}.`
    );

    // The ticket is now on record: rep given in it becomes final and rank roles
    // are updated (rep/repService). Never blocks or fails the close.
    const repReceivers = await finalizeChannelReps(
      ticketChannel.guild,
      ticketChannelId
    );

    // --- 3. log embed + mark closed ---
    const transcriptUrl = `${process.env.TRANSCRIPT_BASE_URL}/${transcriptId}`;
    const formatTimestamp = (iso) =>
      `<t:${Math.floor(new Date(iso).getTime() / 1000)}:F>`;

    const embed = new EmbedBuilder()
      .setColor(0xff0000)
      .setTitle("🎟️ Ticket Closed")
      .addFields(
        { name: "📄 Ticket ID", value: `${ticket.id}`, inline: true },
        { name: "✅ Opened By", value: `<@${ticket.user_id}>`, inline: true },
        { name: "🔴 Closed By", value: `<@${closedBy.id}>`, inline: true },
        // Embed field values are capped at 1024 chars; the modal allows more.
        { name: "📝 Reason", value: closureReason.slice(0, 1000) || "—" },
        {
          name: "📅 Date Created",
          value: formatTimestamp(ticket.created_at),
          inline: true,
        },
        {
          name: "📅 Date Closed",
          value: formatTimestamp(closedAtIso),
          inline: true,
        },
        {
          name: "⭐ Rep Awarded",
          value: repReceivers.length
            ? repReceivers.map((id) => `<@${id}>`).join(", ").slice(0, 1000)
            : "None",
          inline: true,
        }
      );

    if (ticket.claimed_by) {
      embed.addFields({
        name: "🎯 Claimed By",
        value: `<@${ticket.claimed_by}>`,
        inline: true,
      });
    }

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel("📜 View Online Transcript")
        .setStyle(ButtonStyle.Link)
        .setURL(transcriptUrl)
    );

    const logsChannel = ticketChannel.guild.channels.cache.get(
      process.env.TRANSCRIPT_CHANNEL_ID
    );
    try {
      if (logsChannel) {
        await logsChannel.send({ embeds: [embed], components: [row] });
      }
    } catch (e) {
      console.error("⚠️ Could not post transcript log:", e);
    }

    // Mark closed BEFORE the channel delete, so the row is out of
    // `status='open'` queries (idle check, dashboard) even if the delete fails
    // or is still queued — it stays 'closed' so /delete or the startup
    // reconciler can finish it.
    await dbRun("UPDATE tickets SET status = 'closed' WHERE id = ?", [
      ticket.id,
    ]).catch((e) =>
      console.error("❌ Failed to mark ticket closed before delete:", e)
    );

    // --- 4. delete the channel (queued, anti-nuke safe) ---
    const finishDeletion = async () => {
      try {
        const deleted = await scheduleDeletion(
          () => deleteChannelWithRetry(ticketChannel, ticket.id),
          (waitMs) => {
            // Tell the closer too — otherwise their deferred reply would sit on
            // "thinking…" for the whole wait.
            respond({
              content: `✅ Ticket closed. The channel will be removed in ${formatEta(
                waitMs
              )}.`,
              flags: 64,
            });
            return delayNotice(ticketChannel)(waitMs);
          }
        );

        if (deleted) {
          await dbRun("DELETE FROM tickets WHERE id = ?", [ticket.id])
            .then(() =>
              console.log(`🗑️ DB row removed for ticket id=${ticket.id}.`)
            )
            .catch((e) =>
              console.error(
                "❌ Failed to delete ticket row after channel delete:",
                e
              )
            );
          // No interaction reply on success: the channel is gone, so the
          // interaction's webhook target is gone too. The disappearing channel
          // is the user's confirmation; the embed above is the staff record.
          console.log(
            `✅ Ticket id=${ticket.id} closed; channel ${ticketChannelId} removed.`
          );
        } else {
          console.error(
            `❌ Channel ${ticketChannelId} could not be deleted after retries — DB row kept (status='closed') for recovery via /delete or the next restart.`
          );
          await respond({
            content:
              "⚠️ Transcript saved and ticket marked closed, but the channel could not be deleted automatically. Please run `/delete` to finish removing it.",
            flags: 64,
          });
        }
      } catch (e) {
        console.error("❌ Channel deletion step failed:", e);
      } finally {
        closingChannelIds.delete(ticketChannelId);
      }
    };

    lockHandedToDeletion = true;
    if (awaitDeletion) {
      await finishDeletion();
    } else {
      finishDeletion(); // background; has its own try/catch/finally
    }
    return "closed";
  } catch (innerErr) {
    console.error("❌ closeTicket flow error:", innerErr);
    await respond({ content: "❌ Error during ticket close.", flags: 64 });
    return "error";
  } finally {
    if (!lockHandedToDeletion) closingChannelIds.delete(ticketChannelId);
  }
}

// ✅ Startup cleanup: finish deleting channels of tickets that were closed but
// whose channel still exists — typically because the bot restarted while the
// deletion was still waiting in the anti-nuke queue, or the delete failed after
// all retries. Only touches channels that are inside TICKET_CATEGORY_ID AND
// named ticket-*; deletions go through the same anti-nuke queue.
async function reconcileClosedTickets(client) {
  const guild = client.guilds.cache.get(process.env.GUILD_ID);
  const categoryId = process.env.TICKET_CATEGORY_ID;
  if (!guild || !categoryId) return;

  const rows = await dbAll(
    "SELECT id, channel_id FROM tickets WHERE status = 'closed'"
  );

  let queued = 0;
  for (const row of rows) {
    const channel = guild.channels.cache.get(row.channel_id);
    if (!channel) continue; // already gone — nothing to clean up
    if (channel.parentId !== categoryId || !channel.name.startsWith("ticket-")) {
      console.warn(
        `⚠️ Reconcile: skipping channel ${channel.id} (${channel.name}) — not a ticket-* channel in the ticket category.`
      );
      continue;
    }
    if (closingChannelIds.has(channel.id)) continue;

    closingChannelIds.add(channel.id);
    queued++;
    scheduleDeletion(
      () => deleteChannelWithRetry(channel, row.id),
      delayNotice(channel)
    )
      .then(async (deleted) => {
        if (deleted) {
          await dbRun("DELETE FROM tickets WHERE id = ?", [row.id]).catch((e) =>
            console.error("❌ Reconcile: failed to remove ticket row:", e)
          );
        }
      })
      .catch((e) => console.error("❌ Reconcile deletion failed:", e))
      .finally(() => closingChannelIds.delete(channel.id));
  }

  if (queued > 0) {
    console.log(
      `🧹 Startup reconcile: queued ${queued} leftover closed-ticket channel(s) for deletion.`
    );
  } else {
    console.log("🧹 Startup reconcile: no leftover closed-ticket channels.");
  }
}

module.exports = {
  closeTicket,
  reconcileClosedTickets,
  fetchAllMessages,
  deleteChannelWithRetry,
};
