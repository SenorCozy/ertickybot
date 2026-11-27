const { SlashCommandBuilder } = require("discord.js");
const { logView } = require("../rep/repViews");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("log")
    .setDescription("Reputation history")
    .addSubcommand((s) =>
      s
        .setName("received")
        .setDescription("Reputation a user has received")
        .addUserOption((o) => o.setName("user").setDescription("Whose log (default: you)").setRequired(false))
    )
    .addSubcommand((s) =>
      s
        .setName("donated")
        .setDescription("Reputation a user has given")
        .addUserOption((o) => o.setName("user").setDescription("Whose log (default: you)").setRequired(false))
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: 64 });
    const direction = interaction.options.getSubcommand() === "donated" ? "donated" : "received";
    const user = interaction.options.getUser("user") || interaction.user;
    await interaction.editReply(await logView(interaction.guild, user.id, direction, 0));
  },
};
