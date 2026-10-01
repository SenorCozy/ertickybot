// Async, size-rotated log files for bot.log / error.log.
//
// Replaces the old approach (a blocking fs.appendFileSync on EVERY console line
// plus unbounded growth — bot.log reached 79 MB). Writes go through a stream so
// they never block the event loop, and when a file passes MAX_BYTES it is moved
// to "<file>.1" (replacing the previous .1) and a fresh file starts. That caps
// disk use at roughly 2 x MAX_BYTES per log. A file that is already oversized at
// startup is rotated immediately.
//
// NOTE: this module must never use console.* — main.js wraps console.log to
// write here, so doing so would recurse. Its own problems go to stderr directly.

const fs = require("fs");

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

class RotatingLog {
  constructor(file, maxBytes = DEFAULT_MAX_BYTES) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.size = 0;
    this.rotating = false;
    this.pending = [];
    this.stream = null;

    try {
      this.size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    } catch {
      this.size = 0;
    }
    if (this.size > this.maxBytes) {
      this._rotateSync();
    }
    this._open();
  }

  _open() {
    this.stream = fs.createWriteStream(this.file, { flags: "a" });
    this.stream.on("error", (err) => {
      process.stderr.write(`logger: write error on ${this.file}: ${err.message}\n`);
    });
  }

  // Used at startup only (nothing is writing yet).
  _rotateSync() {
    try {
      fs.renameSync(this.file, `${this.file}.1`);
    } catch (err) {
      process.stderr.write(`logger: could not rotate ${this.file}: ${err.message}\n`);
    }
    this.size = 0;
  }

  write(line) {
    if (this.rotating) {
      this.pending.push(line); // held until the new file is open
      return;
    }
    const data = `${line}\n`;
    this.stream.write(data);
    this.size += Buffer.byteLength(data);
    if (this.size > this.maxBytes) this._rotate();
  }

  _rotate() {
    if (this.rotating) return;
    this.rotating = true;
    const old = this.stream;
    old.end(() => {
      try {
        fs.renameSync(this.file, `${this.file}.1`);
      } catch (err) {
        process.stderr.write(`logger: could not rotate ${this.file}: ${err.message}\n`);
      }
      this.size = 0;
      this._open();
      this.rotating = false;
      // Replay held lines through write() so the size cap is re-checked (a
      // burst bigger than one file simply rotates again).
      for (const line of this.pending.splice(0)) this.write(line);
    });
  }
}

// Read just the end of a (possibly huge) log file and return the last
// `maxLines` non-empty lines. Never reads more than `maxBytes`.
async function tailLines(file, maxLines = 500, maxBytes = 256 * 1024) {
  let handle;
  try {
    handle = await fs.promises.open(file, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    if (length === 0) return [];
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (size > length) lines.shift(); // first line is probably cut off
    return lines.filter((l) => l.trim() !== "").slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = { RotatingLog, tailLines };
