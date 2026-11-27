const { SlashCommandBuilder } = require("discord.js");
const { topView } = require("../rep/repViews");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("top")
    .setDescription("Reputation leaderboard")
    .addStringOption((o) =>
      o
        .setName("mode")
        .setDescription("Which period to rank")
        .setRequired(false)
        .addChoices(
          { name: "total", value: "total" },
          { name: "7 days", value: "7d" },
          { name: "30 days", value: "30d" },
          { name: "week", value: "week" },
          { name: "month", value: "month" }
        )
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: 64 });
    const mode = interaction.options.getString("mode") || "total";
    await interaction.editReply(await topView(interaction.guild, mode, 0));
  },
};
