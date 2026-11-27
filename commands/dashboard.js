const { SlashCommandBuilder } = require("discord.js");
const { dashboardView } = require("../rep/repViews");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("dashboard")
    .setDescription("Server reputation overview"),

  async execute(interaction) {
    await interaction.deferReply();
    await interaction.editReply(await dashboardView(interaction.guild));
  },
};
