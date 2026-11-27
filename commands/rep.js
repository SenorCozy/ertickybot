// Moderator tools for reputation.
//   /rep import  — carry over someone's total from the old Reputation Bot
//   /rep add     — give rep by hand (e.g. the 30-minute rule, missed reps)
//   /rep remove  — take rep away by hand
//   /rep info    — total, carried-over, earned here, pending, rank
//   /rep syncroles — give every qualifying member their rank roles (paced)

const { SlashCommandBuilder } = require("discord.js");
const store = require("../rep/repStore");
const { syncRankRoles, rankFor, nextRank, pendingRoleChanges } = require("../rep/repRoles");
const { RANKS, ROLE_MIN_GAP_MS } = require("../rep/config");
const { canManageRep } = require("../roles");
const { formatEta } = require("../channelDeletionQueue");

const userOpt = (o) => o.setName("user").setDescription("The member").setRequired(true);

module.exports = {
  data: new SlashCommandBuilder()
    .setName("rep")
    .setDescription("Reputation tools (Ticket Handlers, Moderators, Enforcers)")
    .addSubcommand((s) =>
      s
        .setName("import")
        .setDescription("Set a member's total carried over from the old Reputation Bot")
        .addUserOption(userOpt)
        .addIntegerOption((o) =>
          o.setName("amount").setDescription("Their total in the old bot").setRequired(true).setMinValue(0).setMaxValue(100000)
        )
    )
    .addSubcommand((s) =>
      s
        .setName("add")
        .setDescription("Give rep by hand")
        .addUserOption(userOpt)
        .addIntegerOption((o) => o.setName("amount").setDescription("How much (default 1)").setMinValue(1).setMaxValue(1000))
        .addStringOption((o) => o.setName("reason").setDescription("Why (shown in their log)").setMaxLength(200))
    )
    .addSubcommand((s) =>
      s
        .setName("remove")
        .setDescription("Take rep away by hand")
        .addUserOption(userOpt)
        .addIntegerOption((o) => o.setName("amount").setDescription("How much (default 1)").setMinValue(1).setMaxValue(100000))
        .addStringOption((o) => o.setName("reason").setDescription("Why (shown in their log)").setMaxLength(200))
    )
    .addSubcommand((s) => s.setName("info").setDescription("Show a member's rep breakdown").addUserOption(userOpt))
    .addSubcommand((s) =>
      s.setName("syncroles").setDescription("Give every qualifying member their rank roles (slow, Wick-safe)")
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: 64 });
    const reply = (content) => interaction.editReply({ content, allowedMentions: { parse: [] } });

    if (!canManageRep(interaction.member)) {
      return reply("❌ Only Ticket Handlers, Moderators and Enforcers can use /rep.");
    }

    const sub = interaction.options.getSubcommand();
    const modId = interaction.user.id;

    if (sub === "syncroles") {
      const board = await store.getLeaderboard("total");
      const lowest = RANKS[RANKS.length - 1].min;
      const eligible = board.filter((r) => r.total >= lowest);
      for (const r of eligible) {
        syncRankRoles(interaction.guild, r.user_id, r.total, { announce: false }).catch(() => {});
      }
      const eta = formatEta((pendingRoleChanges() || eligible.length) * ROLE_MIN_GAP_MS());
      console.log(`🏅 /rep syncroles by ${modId}: checking ${eligible.length} member(s).`);
      return reply(
        `🏅 Checking rank roles for **${eligible.length}** member(s) with ${lowest}+ rep. ` +
          `Changes are spaced out to stay clear of Wick, so this takes about **${eta}**. ` +
          `Roles are only added, never removed.`
      );
    }

    const user = interaction.options.getUser("user");
    if (user.bot) return reply("❌ Bots can't have rep.");
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    const name = member?.displayName || user.globalName || user.username;
    store.rememberName(user.id, name);

    if (sub === "info") {
      const s = await store.getSummary(user.id);
      const rank = rankFor(s.total);
      const next = nextRank(s.total);
      return reply(
        [
          `**${name}** — total **${s.total}** rep`,
          `• Carried over from the old bot: ${s.baseline}`,
          `• Earned here: ${s.earned}`,
          `• Pending in open tickets: ${s.pending}`,
          `• Rank: ${rank ? rank.name : "none yet"}${next ? ` (${next.min - s.total} more to ${next.name})` : ""}`,
        ].join("\n")
      );
    }

    if (sub === "import") {
      const amount = interaction.options.getInteger("amount");
      const previous = await store.setBaseline(user.id, amount, modId, "manual /rep import");
      const total = await store.getTotal(user.id);
      console.log(`📥 /rep import by ${modId}: ${user.id} carried-over ${previous ?? "none"} → ${amount}`);
      const roles = await syncRankRoles(interaction.guild, user.id, total, { announce: false });
      const roleNote = roles.added.length ? ` Added rank role(s): ${roles.added.map((r) => r.name).join(", ")}.` : "";
      const errNote = roles.error ? ` ⚠️ Couldn't update roles: ${roles.error}` : "";
      return reply(
        `📥 **${name}**'s carried-over rep is now **${amount}**` +
          (previous !== null ? ` (was ${previous})` : "") +
          `. Total: **${total}**.${roleNote}${errNote}`
      );
    }

    // add / remove
    const amount = interaction.options.getInteger("amount") || 1;
    const reason = interaction.options.getString("reason") || null;
    const signed = sub === "remove" ? -amount : amount;
    await store.insertEvent({
      receiverId: user.id,
      giverId: modId,
      amount: signed,
      kind: "manual",
      source: "manual",
      status: "final",
      guildId: interaction.guild.id,
      reason,
    });
    const total = await store.getTotal(user.id);
    console.log(`✏️ /rep ${sub} by ${modId}: ${user.id} ${signed > 0 ? "+" : ""}${signed} (${reason || "no reason"}) → ${total}`);

    let roleNote = "";
    if (signed > 0) {
      const roles = await syncRankRoles(interaction.guild, user.id, total, { announce: true });
      if (roles.added.length) roleNote = ` They reached **${roles.added[0].name}**!`;
      if (roles.error) roleNote += ` ⚠️ Couldn't update roles: ${roles.error}`;
    } else if (rankFor(total) !== rankFor(total + amount)) {
      roleNote = " They dropped below a rank — rank roles aren't removed automatically.";
    }
    return reply(
      `${signed > 0 ? "➕" : "➖"} ${signed > 0 ? "Gave" : "Removed"} **${amount}** rep ${signed > 0 ? "to" : "from"} **${name}**. ` +
        `New total: **${total}**.${roleNote}`
    );
  },
};
