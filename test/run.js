// Dependency-free test runner:  node test/run.js
//
// - discord.js is always replaced by test/stubs/discord.js (deterministic, no
//   network, works on any machine).
// - `marked` and `he` use the REAL packages when installed (e.g. on the VPS)
//   and fall back to tiny stand-ins otherwise; tests that need the real
//   libraries skip themselves when only the stand-ins are available.
// - The database layer is faked inside the tests that need it.

const path = require("path");
const fs = require("fs");
const Module = require("module");

// Settings the modules read at load time (set before anything is required).
process.env.TICKET_DELETE_MIN_GAP_MS = "150";
process.env.TICKET_DELETE_MAX_PER_HOUR = "1000";
process.env.DB_ENCRYPTION_KEY = require("crypto").randomBytes(32).toString("hex");

const stubDir = path.join(__dirname, "stubs");
const forced = { "discord.js": path.join(stubDir, "discord.js") };
const optional = { he: path.join(stubDir, "he.js"), marked: path.join(stubDir, "marked.js") };
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (forced[request]) return forced[request];
  if (optional[request]) {
    try {
      return realResolve.call(this, request, ...rest);
    } catch {
      return optional[request];
    }
  }
  return realResolve.call(this, request, ...rest);
};

const tests = [];
let currentFile = "";
global.test = (name, fn) => tests.push({ file: currentFile, name, fn });
global.testIf = (condition, name, fn) =>
  tests.push({ file: currentFile, name, fn, skip: !condition });

for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).sort()) {
  currentFile = file;
  require(path.join(__dirname, file));
}

(async () => {
  let passed = 0, failed = 0, skipped = 0, lastFile = "";
  for (const t of tests) {
    if (t.file !== lastFile) {
      console.log(`\n${t.file}`);
      lastFile = t.file;
    }
    if (t.skip) {
      skipped++;
      console.log(`  ↷ SKIP ${t.name}`);
      continue;
    }
    try {
      await t.fn();
      passed++;
      console.log(`  ✅ ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  ❌ ${t.name}\n     ${(err && err.stack) || err}`.replace(/\n/g, "\n     "));
    }
  }
  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
})();
