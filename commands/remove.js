const { SlashCommandBuilder } = require("discord.js");
const { dbGet } = require("../database");
const { isStaffMod } = require("../roles");

require("dotenv").config();

module.exports = {
  // NOTE: no setDefaultMemberPermissions here on purpose. It used to require
  // "Manage Channels", and Discord hides/blocks a command from anyone without
  // the default permission — which locked out Enforcers no matter what the code
  // below allowed. Access is decided entirely by the role check in execute().
  data: new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Remove a helper from the current ticket.")
    .addUserOption((option) =>
      option
        .setName("user")
        .setDescription("The helper to remove")
        .setRequired(true)
    ),

  async execute(interaction) {
    const remover = interaction.member;
    const channel = interaction.channel;

    // ✅ Ticket Moderators, Elden Moderators and Enforcers
    if (!isStaffMod(remover)) {
      return interaction.reply({
        content: "❌ You don't have permission to remove members from tickets.",
        flags: 64,
      });
    }

    // ✅ Only inside a real ticket: right name AND inside the ticket category
    // (other categories reuse the ticket-* naming) AND registered in the DB.
    const categoryId = process.env.TICKET_CATEGORY_ID;
    if (
      !channel ||
      !channel.name.startsWith("ticket-") ||
      !categoryId ||
      channel.parentId !== categoryId
    ) {
      return interaction.reply({
        content: "❌ This command can only be used inside a ticket channel.",
        flags: 64,
      });
    }

    let ticket;
    try {
      ticket = await dbGet("SELECT user_id FROM tickets WHERE channel_id = ?", [
        channel.id,
      ]);
    } catch (err) {
      return interaction.reply({
        content: "❌ Database error. Please try again.",
        flags: 64,
      });
    }
    if (!ticket) {
      return interaction.reply({
        content: "❌ This channel isn't a registered ticket.",
        flags: 64,
      });
    }

    // getUser (not getMember): getMember is null when the target has left the
    // server, which used to crash this command.
    const target = interaction.options.getUser("user");

    if (target.id === ticket.user_id) {
      return interaction.reply({
        content: "❌ You can't remove the ticket creator from their own ticket.",
        flags: 64,
      });
    }
    if (target.id === interaction.client.user.id) {
      return interaction.reply({
        content: "❌ I can't remove myself from the ticket.",
        flags: 64,
      });
    }

    try {
      await channel.permissionOverwrites.edit(target.id, {
        ViewChannel: false,
        SendMessages: false,
        ReadMessageHistory: false,
      });

      await interaction.reply({
        content: `✅ <@${target.id}> has been removed from this ticket.`,
      });

      console.log(
        `🔻 ${target.tag ?? target.username} removed from ${channel.name} by ${
          remover.user.tag ?? remover.user.username
        }`
      );
    } catch (err) {
      console.error("❌ Error removing user from ticket:", err);
      await interaction
        .reply({
          content:
            "❌ Failed to update permissions. Check bot permissions or role hierarchy.",
          flags: 64,
        })
        .catch(() => {});
    }
  },
};
