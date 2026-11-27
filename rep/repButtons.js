// Routes every button whose customId starts with "rep:".
const { handleUndoButton } = require("./repService");
const { handlePageButton } = require("./repViews");

async function handleRepButton(interaction) {
  const id = interaction.customId;
  try {
    if (id.startsWith("rep:undo:")) return await handleUndoButton(interaction);
    if (id.startsWith("rep:pg:")) return await handlePageButton(interaction);
    // rep:noop:* is the disabled page counter — nothing to do.
  } catch (e) {
    console.error(`❌ Rep button ${id} failed:`, e);
    const payload = { content: "❌ Something went wrong with that button. Please try again.", flags: 64 };
    try {
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
      else await interaction.reply(payload);
    } catch {}
  }
}

module.exports = { handleRepButton };
