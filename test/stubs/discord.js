// Minimal stand-in for discord.js so the tests run anywhere (no install, no
// network). Builders accept any chained call and record it in `.props`.
function makeBuilder(kind) {
  return class Builder {
    constructor() {
      const target = { kind, props: {} };
      const proxy = new Proxy(target, {
        get(t, p) {
          if (p in t) return t[p];
          if (typeof p === "symbol" || p === "then" || p === "toJSON") return undefined;
          return (...args) => {
            t.props[p] = args.length > 1 ? args : args[0];
            return proxy;
          };
        },
      });
      return proxy;
    }
  };
}

const Flags = {
  ManageChannels: 1n << 4n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  ManageMessages: 1n << 13n,
  ReadMessageHistory: 1n << 16n,
};

module.exports = {
  ActionRowBuilder: makeBuilder("ActionRow"),
  ButtonBuilder: makeBuilder("Button"),
  EmbedBuilder: makeBuilder("Embed"),
  ModalBuilder: makeBuilder("Modal"),
  TextInputBuilder: makeBuilder("TextInput"),
  SlashCommandBuilder: makeBuilder("SlashCommand"),
  ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 },
  TextInputStyle: { Short: 1, Paragraph: 2 },
  ChannelType: { GuildText: 0 },
  OverwriteType: { Role: 0, Member: 1 },
  PermissionsBitField: { Flags },
  PermissionFlagsBits: Flags,
};
