// One-time import of carried-over rep totals (the old Reputation Bot's /top).
//
// Run from the bot folder on the VPS:
//   node scripts/import-rep-seed.js                 # DRY RUN — shows matches, writes nothing
//   node scripts/import-rep-seed.js --apply         # write the matched ones
//   node scripts/import-rep-seed.js --apply --overwrite   # also replace existing carried-over totals
//   node scripts/import-rep-seed.js --file seed/other.json
//
// The seed file lists entries as { "id": "...", "rep": N } or { "name": "...", "rep": N }.
// Names are matched against current server members (nickname, display name,
// username — ignoring case, spaces, punctuation and fancy fonts). Anything
// ambiguous or not found is skipped and listed so you can add an "id" to that
// entry in the file (an entry with both "name" and "id" uses the id) or use
// /rep import in Discord. IDs are checked against Discord before writing.
// Safe to run while the bot is running.

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { REST, Routes } = require("discord.js");
const { RANKS } = require("../rep/config");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const OVERWRITE = args.includes("--overwrite");
const fileArg = args.indexOf("--file");
const seedPath = path.resolve(fileArg >= 0 ? args[fileArg + 1] : "seed/rep-baseline.json");

const norm = (s) =>
  String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

async function fetchAllMembers(rest, guildId) {
  const all = [];
  let after = "0";
  for (;;) {
    const batch = await rest.get(Routes.guildMembers(guildId), {
      query: new URLSearchParams({ limit: "1000", after }),
    });
    all.push(...batch);
    if (batch.length < 1000) break;
    after = batch[batch.length - 1].user.id;
  }
  return all;
}

function matchName(name, members) {
  const target = norm(name);
  if (!target) return { status: "blank" };
  const namesOf = (m) => [m.nick, m.user.global_name, m.user.username].filter(Boolean).map(norm);

  const exact = members.filter((m) => namesOf(m).includes(target));
  if (exact.length === 1) return { status: "ok", member: exact[0], how: "exact" };
  if (exact.length > 1) return { status: "ambiguous", candidates: exact };

  if (target.length >= 4) {
    const loose = members.filter((m) =>
      namesOf(m).some((n) => n.length >= 4 && (n.startsWith(target) || target.startsWith(n)))
    );
    if (loose.length === 1) return { status: "ok", member: loose[0], how: "partial" };
    if (loose.length > 1) return { status: "ambiguous", candidates: loose };
  }
  return { status: "not-found" };
}

// Several members share a name (e.g. two "Gizmo"s). The real helper should
// already hold the rank role for their rep (from the old bot) or the Active
// Helper role, so narrow the candidates step by step and stop as soon as one
// person is left. Steps that would rule out everyone are skipped.
function breakTie(candidates, name, rep) {
  const helperRole = process.env.ACTIVE_HELPER_ROLE;
  const expected = RANKS.find((r) => rep >= r.min);
  const steps = [];
  if (expected) steps.push([`has the ${expected.name} role`, (m) => m.roles.includes(expected.roleId)]);
  if (helperRole) steps.push(["has the Active Helper role", (m) => m.roles.includes(helperRole)]);
  steps.push([
    "name matches with the same capitals",
    (m) => [m.nick, m.user.global_name, m.user.username].includes(name),
  ]);

  let pool = candidates;
  const why = [];
  for (const [reason, keep] of steps) {
    const narrowed = pool.filter(keep);
    if (narrowed.length === 0) continue;
    pool = narrowed;
    why.push(reason);
    if (pool.length === 1) return { member: pool[0], why: why.join(", ") };
  }
  return null;
}

const label = (m) =>
  `${m.nick || m.user.global_name || m.user.username} (@${m.user.username}, ${m.user.id})`;

(async () => {
  const { DISCORD_TOKEN, GUILD_ID } = process.env;
  if (!DISCORD_TOKEN || !GUILD_ID) throw new Error("DISCORD_TOKEN and GUILD_ID must be set in .env");
  const seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
  const entries = seed.entries || seed;

  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
  console.log("Loading server members…");
  const members = await fetchAllMembers(rest, GUILD_ID);
  const byId = new Map(members.map((m) => [m.user.id, m]));
  console.log(`Loaded ${members.length} members.\n`);

  const resolved = [];
  const problems = [];
  const seen = new Map();

  for (const e of entries) {
    const tag = e.name ? `"${e.name}"` : e.id;
    if (!Number.isInteger(e.rep) || e.rep < 0) {
      problems.push(`✗ ${tag}: invalid rep value`);
      continue;
    }
    let id, display, how;
    if (e.id) {
      const m = byId.get(e.id);
      if (m) {
        id = e.id;
        display = m.nick || m.user.global_name || m.user.username;
        how = "id";
      } else {
        const user = await rest.get(Routes.user(e.id)).catch(() => null);
        if (!user) {
          problems.push(`✗ ${tag} (${e.rep}): not a real Discord user — check the ID`);
          continue;
        }
        id = e.id;
        display = user.global_name || user.username;
        how = "id, not in server";
      }
    } else {
      let r = matchName(e.name, members);
      if (r.status === "ambiguous") {
        const pick = breakTie(r.candidates, e.name, e.rep);
        if (pick) r = { status: "ok", member: pick.member, how: `tie-break: ${pick.why}` };
      }
      if (r.status !== "ok") {
        const extra =
          r.status === "ambiguous"
            ? `matches ${r.candidates.length}: ${r.candidates.slice(0, 5).map(label).join("; ")}`
            : r.status === "blank"
            ? "no name in the screenshot"
            : "no member with that name";
        problems.push(`✗ "${e.name ?? ""}" (${e.rep}): ${extra}`);
        continue;
      }
      id = r.member.user.id;
      display = r.member.nick || r.member.user.global_name || r.member.user.username;
      how = r.how;
    }
    if (seen.has(id)) {
      problems.push(`✗ ${tag} (${e.rep}): same person as ${seen.get(id)} — skipped`);
      continue;
    }
    seen.set(id, tag);
    resolved.push({ id, display, rep: e.rep, how, source: tag });
  }

  console.log(`Matched ${resolved.length} of ${entries.length}:`);
  for (const r of resolved) {
    const note = r.how === "partial" ? "  ← partial name match, double-check" : r.how.startsWith("tie-break") ? `  ← ${r.how}; double-check` : r.how.includes("not in") ? "  (left the server)" : "";
    console.log(`  ✓ ${String(r.rep).padStart(5)}  ${r.display} (${r.id})  from ${r.source}${note}`);
  }
  if (problems.length) {
    console.log(`\nNeeds attention (${problems.length}) — NOT imported:`);
    for (const p of problems) console.log("  " + p);
  }

  if (!APPLY) {
    console.log("\nDry run only. Re-run with --apply to write the matched entries.");
    process.exit(0);
  }

  const store = require("../rep/repStore");
  const { closeDatabase, ensureRepTables } = require("../database");
  if (typeof ensureRepTables !== "function") {
    throw new Error("database.js on this server is the old version — upload the new database.js (and the rest of the rep update) first.");
  }
  await ensureRepTables(); // never race the startup table creation
  let written = 0, skipped = 0;
  for (const r of resolved) {
    const existing = await store.getSummary(r.id);
    const hasBaseline = existing.baseline > 0;
    if (hasBaseline && !OVERWRITE) {
      skipped++;
      continue;
    }
    await store.setBaseline(r.id, r.rep, "seed-import", `seed file ${path.basename(seedPath)}`);
    await store.rememberName(r.id, r.display);
    written++;
  }
  console.log(`\n✅ Wrote ${written} carried-over total(s). ${skipped ? `${skipped} already had one (use --overwrite to replace).` : ""}`);
  console.log("Next: run /rep syncroles in Discord to hand out rank roles (slow, Wick-safe).");
  closeDatabase(() => process.exit(0));
})().catch((e) => {
  console.error("❌ Import failed:", e.message || e);
  process.exit(1);
});
