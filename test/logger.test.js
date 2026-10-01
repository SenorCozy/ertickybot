const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { RotatingLog, tailLines } = require("../logger");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ticketbot-log-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLines = (f) =>
  fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean) : [];

test("rotates at the size cap, keeps order, keeps the newest line", async () => {
  const f = path.join(tmp(), "t.log");
  const log = new RotatingLog(f, 100);
  for (let i = 0; i < 200; i++) log.write("line-" + String(i).padStart(4, "0"));
  await sleep(500);
  const cur = readLines(f);
  assert.ok(fs.statSync(f).size <= 100 + 11, "current file stays within the cap");
  assert.strictEqual(cur[cur.length - 1], "line-0199");
  const merged = [...readLines(f + ".1"), ...cur];
  assert.ok(
    merged.every((l, i, a) => i === 0 || Number(l.slice(5)) === Number(a[i - 1].slice(5)) + 1),
    "contiguous and in order across the rotation"
  );
});

test("an oversized file is rotated immediately at startup", async () => {
  const f = path.join(tmp(), "big.log");
  fs.writeFileSync(f, "x".repeat(500) + "\n");
  const log = new RotatingLog(f, 100);
  log.write("fresh");
  await sleep(200);
  assert.ok(fs.existsSync(f + ".1"));
  assert.strictEqual(fs.readFileSync(f, "utf8"), "fresh\n");
});

test("tailLines returns only the end of a big file", async () => {
  const f = path.join(tmp(), "tail.log");
  fs.writeFileSync(f, Array.from({ length: 3000 }, (_, i) => "row " + i).join("\n") + "\n");
  assert.deepStrictEqual(await tailLines(f, 3), ["row 2997", "row 2998", "row 2999"]);
  const capped = await tailLines(f, 500, 1024); // byte cap: no partial first line
  assert.ok(capped.length > 0 && capped.length <= 500);
  assert.ok(capped.every((l) => /^row \d+$/.test(l)));
  assert.strictEqual(capped[capped.length - 1], "row 2999");
});

test("tailLines on a missing or empty file is []", async () => {
  const dir = tmp();
  assert.deepStrictEqual(await tailLines(path.join(dir, "nope.log")), []);
  fs.writeFileSync(path.join(dir, "empty.log"), "");
  assert.deepStrictEqual(await tailLines(path.join(dir, "empty.log")), []);
});
