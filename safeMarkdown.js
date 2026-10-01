// Safe markdown → HTML for transcript pages.
//
// Transcript text is attacker-controlled (any ticket opener can type anything),
// and it is shown inside a logged-in moderator's browser, so it must never be
// able to inject HTML/JS. Order matters:
//   1. decode HTML entities FIRST (legacy rows were stored entity-encoded),
//   2. neutralise every user-typed "<" so no raw tag can survive,
//   3. run markdown (marked only ever emits tags it generates itself),
//   4. strip dangerous URL schemes (javascript:, data:, ...) from href/src,
//      comparing the *decoded* value so entity/whitespace tricks don't work.
// Step 2 uses a placeholder (not "&lt;") so marked doesn't re-escape the "&"
// inside code spans; the placeholder becomes "&lt;" after markdown has run.

const marked = require("marked");
const he = require("he");

const LT_PLACEHOLDER = "§§LT§§";
const LT_PLACEHOLDER_RE = new RegExp(LT_PLACEHOLDER, "g");

const ALLOWED_SCHEMES = new Set(["http", "https", "mailto"]);

function sanitizeUrlAttributes(html) {
  return html.replace(/\b(href|src)="([^"]*)"/gi, (match, attr, value) => {
    const cleaned = he
      .decode(value)
      .replace(/[\u0000- \u007f-\u009f]/g, "")
      .toLowerCase();
    const scheme = /^([a-z][a-z0-9+.\-]*):/.exec(cleaned);
    if (!scheme || ALLOWED_SCHEMES.has(scheme[1])) return match; // relative or allowed
    return `${attr}="#"`;
  });
}

function renderMarkdown(text) {
  if (text === null || text === undefined || text === "") return "";
  const decoded = he.decode(he.decode(String(text)));
  const neutralised = decoded.replace(/</g, LT_PLACEHOLDER);
  const html = marked.parse(neutralised);
  return sanitizeUrlAttributes(String(html)).replace(LT_PLACEHOLDER_RE, "&lt;");
}

module.exports = { renderMarkdown, sanitizeUrlAttributes };
