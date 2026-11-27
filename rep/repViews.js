// Embeds + Previous/Next paging for /top, /log and /dashboard.
// Paging buttons carry everything they need in their customId, so they keep
// working after a bot restart:   rep:pg:top:<mode>:<page>
//                                rep:pg:log:<r|d>:<userId>:<page>

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require("discord.js");
const store = require("./repStore");
const { rankFor, nextRank } = require("./repRoles");

const TOP_PAGE_SIZE = 10;
const LOG_PAGE_SIZE = 15;
const COLOR = 0x00d4ff;

const MODE_LABELS = {
  total: "Total",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  week: "This week",
  month: "This month",
};

/** Display names for ids: live member names first, then the last name we saw. */
async function resolveNames(guild, ids) {
  const names = await store.getNames(ids).catch(() => new Map());
  if (guild && ids.length) {
    try {
      const members = await guild.members.fetch({ user: ids });
      for (const [id, m] of members) {
        names.set(id, m.displayName);
        store.rememberName(id, m.displayName);
      }
    } catch (_) {
      // fall back to stored names
    }
  }
  return (id) => names.get(id) || `Unknown (${id})`;
}

const clampPage = (page, pages) => Math.min(Math.max(0, page | 0), Math.max(0, pages - 1));

function pager(prefix, page, pages) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:${page - 1}`)
      .setLabel("◀ Previous")
      .setStyle(ButtonStyle.Success)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`rep:noop:${prefix}`)
      .setLabel(`${page + 1}/${Math.max(1, pages)}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`${prefix}:${page + 1}`)
      .setLabel("Next ▶")
      .setStyle(ButtonStyle.Success)
      .setDisabled(page >= pages - 1)
  );
}

async function topView(guild, mode = "total", page = 0) {
  const board = await store.getLeaderboard(mode);
  const pages = Math.max(1, Math.ceil(board.length / TOP_PAGE_SIZE));
  page = clampPage(page, pages);
  const slice = board.slice(page * TOP_PAGE_SIZE, (page + 1) * TOP_PAGE_SIZE);
  const nameOf = await resolveNames(guild, slice.map((r) => r.user_id));

  const body = slice.length
    ? slice.map((r) => `\`${String(r.rank).padStart(2)}\` | **${nameOf(r.user_id)}** ➜ ${r.total}`).join("\n")
    : "No reputation recorded for this period yet.";

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(`Reputation leaderboard — ${MODE_LABELS[mode] || "Total"}`)
    .setDescription(body)
    .setFooter({ text: mode === "total" ? "Includes totals carried over from the old Reputation Bot." : "Counts rep given in this period." });

  return { embeds: [embed], components: [pager(`rep:pg:top:${mode}`, page, pages)] };
}

function eventLine(e, nameOf, direction) {
  const ts = `<t:${Math.floor(new Date(e.created_at).getTime() / 1000)}:f>`;
  const other = direction === "donated" ? e.receiver_id : e.giver_id;
  let what;
  if (e.kind === "manual") {
    const sign = e.amount >= 0 ? `+${e.amount}` : `${e.amount}`;
    what = `**Manual ${sign}** by ${nameOf(e.giver_id)}${e.reason ? ` — ${e.reason.slice(0, 60)}` : ""}`;
    if (direction === "donated") what = `**Manual ${sign}** to ${nameOf(e.receiver_id)}`;
  } else {
    what = `**${e.kind === "reply" ? "Reply" : "Mention"}** ${nameOf(other)}`;
  }
  const where =
    e.source === "rep_channel" && e.guild_id && e.channel_id && e.message_id
      ? ` [Message](https://discord.com/channels/${e.guild_id}/${e.channel_id}/${e.message_id})`
      : e.source === "ticket"
      ? " · ticket"
      : "";
  const pending = e.status === "pending" ? " · ⏳ pending" : "";
  return `${ts} ${what}${where}${pending}`;
}

async function logView(guild, userId, direction, page = 0) {
  const rows = await store.getLog(userId, direction);
  const pages = Math.max(1, Math.ceil(rows.length / LOG_PAGE_SIZE));
  page = clampPage(page, pages);
  const slice = rows.slice(page * LOG_PAGE_SIZE, (page + 1) * LOG_PAGE_SIZE);
  const ids = [...new Set([userId, ...slice.flatMap((e) => [e.giver_id, e.receiver_id])])];
  const nameOf = await resolveNames(guild, ids);

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(direction === "donated" ? `Reputation given by ${nameOf(userId)}` : `Reputation received by ${nameOf(userId)}`);

  const lines = slice.map((e) => eventLine(e, nameOf, direction));
  if (direction === "received") {
    const s = await store.getSummary(userId);
    const rank = rankFor(s.total);
    const next = nextRank(s.total);
    const header = [
      `**Total: ${s.total}**${s.pending ? ` (+${s.pending} pending)` : ""}`,
      rank ? `Rank: **${rank.name}**` : null,
      next ? `${next.min - s.total} more to **${next.name}**` : null,
    ].filter(Boolean).join(" · ");
    const carried = s.baseline ? `\n-# Includes ${s.baseline} carried over from the old Reputation Bot.` : "";
    embed.setDescription(`${header}${carried}\n\n${lines.join("\n") || "No reputation received here yet."}`);
  } else {
    embed.setDescription(lines.join("\n") || "No reputation given yet.");
  }

  const code = direction === "donated" ? "d" : "r";
  return { embeds: [embed], components: [pager(`rep:pg:log:${code}:${userId}`, page, pages)] };
}

async function dashboardView(guild) {
  const s = await store.getDashboardStats();
  const nameOf = await resolveNames(guild, s.top.map((r) => r.user_id));
  const top = s.top.length
    ? s.top.map((r) => `\`${r.rank}\` | **${nameOf(r.user_id)}** ➜ ${r.total}`).join("\n")
    : "No reputation recorded yet.";

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(`${guild?.name || "Server"} — Reputation`)
    .addFields(
      { name: "Highest reputation", value: top },
      { name: "Total reputation", value: String(s.total), inline: true },
      { name: "Last 7 days", value: String(s.week), inline: true },
      { name: "Today (UTC)", value: String(s.today), inline: true },
      { name: "Helpers with rep", value: String(s.helpers), inline: true },
      { name: "Pending (open tickets)", value: String(s.pending), inline: true },
      {
        name: "Where rep comes from",
        value: `Tickets: ${s.sources.ticket || 0} · Rep channel: ${s.sources.rep_channel || 0}`,
        inline: true,
      }
    );
  const icon = guild?.iconURL?.();
  if (icon) embed.setThumbnail(icon);
  return { embeds: [embed] };
}

/** Previous/Next clicks. */
async function handlePageButton(interaction) {
  const parts = interaction.customId.split(":"); // rep pg view ...
  let view;
  if (parts[2] === "top") {
    view = await topView(interaction.guild, parts[3], Number(parts[4]));
  } else if (parts[2] === "log") {
    view = await logView(interaction.guild, parts[4], parts[3] === "d" ? "donated" : "received", Number(parts[5]));
  } else {
    return;
  }
  await interaction.update(view);
}

module.exports = { topView, logView, dashboardView, handlePageButton, MODE_LABELS };
