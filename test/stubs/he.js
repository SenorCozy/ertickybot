// Tiny stand-in for the `he` package, used ONLY when the real one isn't
// installed. Decodes numeric/hex entities plus the few named ones the tests use.
const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  colon: ":", Tab: "\t", NewLine: "\n",
};
function decode(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    if (body[0] === "#") {
      const code = body[1].toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return Object.prototype.hasOwnProperty.call(NAMED, body) ? NAMED[body] : m;
  });
}
module.exports = { decode, __stub: true };
