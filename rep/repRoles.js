// Rank roles for rep milestones (see RANKS in config.js).
//
// Role changes go through one paced queue (ROLE_MIN_GAP_MS apart) so a burst —
// e.g. /rep syncroles right after importing the old totals — can't look like a
// raid to Wick. By default ranks are only ever ADDED: someone who hasn't been
// imported yet but holds a rank role from the old bot must not lose it just
// because their total here is still low.

const { RANKS, REMOVE_LOWER_RANKS, ROLE_MIN_GAP_MS, REP_CHANNEL_ID } = require("./config");

/** Highest rank reached for a total, or null. */
function rankFor(total) {
  return RANKS.find((r) => total >= r.min) || null;
}

/** Next rank above the current total, or null at the top. */
function nextRank(total) {
  const above = RANKS.filter((r) => total < r.min);
  return above.length ? above[above.length - 1] : null;
}

/**
 * Which role ids to add/remove for a member, given their total and the role
 * ids they hold now. Pure — used by syncRankRoles and the tests.
 */
function planRankRoles(total, heldRoleIds, removeLower = REMOVE_LOWER_RANKS()) {
  const held = new Set(heldRoleIds);
  const earned = RANKS.filter((r) => total >= r.min);
  const top = earned[0];
  const want = removeLower ? (top ? [top] : []) : earned;

  const add = want.filter((r) => !held.has(r.roleId));
  // Only strip lower ranks on a real rank-up (never when the total drops).
  const remove =
    removeLower && top
      ? RANKS.filter((r) => r.min < top.min && held.has(r.roleId))
      : [];
  return { add, remove };
}

// ---- paced queue ----
let chain = Promise.resolve();
let lastRun = 0;
let queued = 0;

function enqueueRoleChange(fn) {
  queued++;
  const run = chain.then(async () => {
    const wait = lastRun + ROLE_MIN_GAP_MS() - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      lastRun = Date.now();
      queued--;
    }
  });
  chain = run.catch(() => {});
  return run;
}

const pendingRoleChanges = () => queued;

let warnedHierarchy = false;

/**
 * Bring one member's rank roles in line with their total. Queued; resolves
 * when done with { added: [rank], removed: [rank], error? }.
 * @param {object} opts.announce  post a congratulations in the rep channel
 */
function syncRankRoles(guild, userId, total, { announce = true } = {}) {
  return enqueueRoleChange(async () => {
    const result = { added: [], removed: [] };
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return result; // left the server — nothing to do

    const plan = planRankRoles(total, [...member.roles.cache.keys()]);
    try {
      for (const r of plan.add) {
        await member.roles.add(r.roleId, `Reached ${r.min} rep`);
        result.added.push(r);
      }
      for (const r of plan.remove) {
        await member.roles.remove(r.roleId, "Replaced by a higher rep rank");
        result.removed.push(r);
      }
    } catch (e) {
      result.error = e.message || String(e);
      console.error(`❌ Rank role update failed for ${userId}: ${result.error}`);
      if (!warnedHierarchy && /Missing (Permissions|Access)/i.test(result.error)) {
        warnedHierarchy = true;
        console.error(
          "❌ The bot needs Manage Roles and its own role must sit ABOVE the rep rank roles in Server Settings → Roles."
        );
      }
    }

    if (result.added.length) {
      const best = result.added[0]; // RANKS is highest-first
      console.log(`🏅 ${userId} reached ${best.name} (${total} rep).`);
      if (announce) {
        const channel = guild.channels.cache.get(REP_CHANNEL_ID());
        await channel
          ?.send({
            content: `🎉 Congratulations <@${userId}> — you reached **${best.name}** (${best.min}+ rep)!`,
            allowedMentions: { users: [userId] },
          })
          .catch(() => {});
      }
    }
    return result;
  });
}

module.exports = { rankFor, nextRank, planRankRoles, syncRankRoles, pendingRoleChanges };
