// Pure rep rules: who in a "thanks" message actually earns rep, and why the
// others don't. No Discord or database calls here, so every rule is testable.

const {
  MAX_HELPERS_PER_TICKET,
  MAX_TARGETS_PER_MESSAGE,
  PAIR_COOLDOWN_MS,
} = require("./config");

// Same gratitude detection the bot has always used: `thank\w*` catches
// thank/thanks/thankyou/thanku; abbreviations are explicit; bare `ty` only as a
// whole word (never inside pretty/party/type/city).
const REP_PHRASE_REGEX = /\b(?:thank\w*|thanx|thnx|thx|tysm|tyvm|tyty|ty)\b/i;

const hasThanks = (content) => REP_PHRASE_REGEX.test(content || "");

/**
 * Who a message is aimed at: users @mentioned in the text, plus the author of
 * the message it replies to. Order is kept (first mentioned first).
 * @returns {Array<{id: string, kind: "mention"|"reply"}>}
 */
function extractTargets(content, replyAuthorId) {
  const seen = new Set();
  const out = [];
  const re = /<@!?(\d{15,25})>/g;
  let m;
  while ((m = re.exec(content || "")) !== null) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ id: m[1], kind: "mention" });
  }
  if (replyAuthorId && !seen.has(replyAuthorId)) {
    out.push({ id: replyAuthorId, kind: "reply" });
  }
  return out;
}

/**
 * Decide which targets get rep.
 *
 * @param {object} ctx
 * @param {"ticket"|"rep_channel"} ctx.source
 * @param {string} ctx.giverId
 * @param {boolean} ctx.giverIsMod     moderators skip the 24h limit
 * @param {Array<{id, kind, isBot, isHelper, participated, recentRepAt}>} ctx.candidates
 *        recentRepAt: ISO time of this giver's last rep to them in the past 24h, or null
 * @param {Set<string>} [ctx.alreadyRepped] helpers already repped in this ticket
 * @returns {{accepted: Array<{id, kind}>, rejected: Array<{id, reason, detail?}>}}
 */
function decideReps(ctx) {
  const accepted = [];
  const rejected = [];
  const alreadyRepped = ctx.alreadyRepped || new Set();
  let helpersInTicket = alreadyRepped.size;

  for (const c of ctx.candidates) {
    if (c.isBot) continue; // thanking a bot is just politeness — say nothing
    if (c.id === ctx.giverId) {
      rejected.push({ id: c.id, reason: "self" });
      continue;
    }
    if (!c.isHelper) {
      rejected.push({ id: c.id, reason: "not-helper" });
      continue;
    }
    if (ctx.source === "ticket" && !c.participated) {
      rejected.push({ id: c.id, reason: "not-participated" });
      continue;
    }
    if (ctx.source === "ticket" && alreadyRepped.has(c.id)) {
      rejected.push({ id: c.id, reason: "already-repped-ticket" });
      continue;
    }
    if (!ctx.giverIsMod && c.recentRepAt) {
      const next = new Date(new Date(c.recentRepAt).getTime() + PAIR_COOLDOWN_MS);
      rejected.push({ id: c.id, reason: "cooldown", detail: next.toISOString() });
      continue;
    }
    if (accepted.length >= MAX_TARGETS_PER_MESSAGE) {
      rejected.push({ id: c.id, reason: "too-many-in-message" });
      continue;
    }
    if (ctx.source === "ticket" && helpersInTicket >= MAX_HELPERS_PER_TICKET) {
      rejected.push({ id: c.id, reason: "ticket-helper-limit" });
      continue;
    }
    accepted.push({ id: c.id, kind: c.kind });
    if (ctx.source === "ticket") helpersInTicket++;
  }

  return { accepted, rejected };
}

// Human-readable reason lines (the person is shown by name, not pinged).
function reasonText(r, name) {
  switch (r.reason) {
    case "self":
      return `🚫 You can't give rep to yourself.`;
    case "not-helper":
      return `🚫 **${name}** isn't an Active Helper, so they can't receive rep.`;
    case "not-participated":
      return `🚫 **${name}** hasn't posted in this ticket, so they can't receive rep for it.`;
    case "already-repped-ticket":
      return `ℹ️ **${name}** already received rep in this ticket.`;
    case "cooldown": {
      const ts = Math.floor(new Date(r.detail).getTime() / 1000);
      return `⏳ You already gave **${name}** rep in the last 24 hours. You can rep them again <t:${ts}:R>.`;
    }
    case "too-many-in-message":
      return `🚫 **${name}** wasn't counted — at most ${MAX_TARGETS_PER_MESSAGE} helpers can be repped in one message.`;
    case "ticket-helper-limit":
      return `🚫 **${name}** wasn't counted — at most ${MAX_HELPERS_PER_TICKET} helpers can receive rep per ticket (DLC bosses only).`;
    default:
      return `🚫 **${name}** can't receive rep right now.`;
  }
}

module.exports = {
  REP_PHRASE_REGEX,
  hasThanks,
  extractTargets,
  decideReps,
  reasonText,
};
