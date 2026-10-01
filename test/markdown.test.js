const assert = require("assert");
const { renderMarkdown, sanitizeUrlAttributes } = require("../safeMarkdown");

const realLibs = !require("marked").__stub && !require("he").__stub;

// Live HTML/JS that must NEVER appear in rendered output. (Tags the markdown
// engine generates itself, like <p>, <strong> or a sanitised <a>, are fine.)
const assertNoInjection = (html, label) => {
  assert.ok(!/<script/i.test(html), `${label}: <script survived: ${html}`);
  assert.ok(!/<iframe/i.test(html), `${label}: <iframe survived: ${html}`);
  assert.ok(!/<svg/i.test(html), `${label}: <svg survived: ${html}`);
  assert.ok(!/<style/i.test(html), `${label}: <style survived: ${html}`);
  assert.ok(!/<[a-z][^>]*\son\w+\s*=/i.test(html), `${label}: event handler attribute survived: ${html}`);
  assert.ok(!/(href|src)="\s*(javascript|vbscript|data):/i.test(html), `${label}: dangerous URL survived: ${html}`);
};

// ---- always run: the neutralise/sanitise logic around the markdown engine ----

test("raw HTML typed by a user is neutralised (no live tags)", () => {
  for (const payload of [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<iframe src=javascript:alert(1)></iframe>",
    "<svg onload=alert(1)>",
    "<style>body{display:none}</style>",
    "<<script>script>alert(1)<</script>/script>",
  ]) {
    assertNoInjection(renderMarkdown(payload), payload);
  }
});

test("entity-encoded HTML can't be decoded back into live tags (old double-decode hole)", () => {
  for (const payload of [
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;",
    "&#60;img src=x onerror=alert(1)&#62;",
    "&#x3c;svg onload=alert(1)&#x3e;",
  ]) {
    assertNoInjection(renderMarkdown(payload), payload);
  }
});

test("dangerous URL schemes are stripped, safe ones kept", () => {
  const bad = [
    '<a href="javascript:alert(1)">x</a>',
    '<a href="JaVaScRiPt:alert(1)">x</a>',
    '<a href="java&#x09;script:alert(1)">x</a>',
    '<a href="&#106;avascript:alert(1)">x</a>',
    '<a href="javascript&colon;alert(1)">x</a>',
    '<a href=" javascript:alert(1)">x</a>',
    '<a href="vbscript:msgbox(1)">x</a>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<img src="javascript:alert(1)">',
  ];
  for (const html of bad) {
    const out = sanitizeUrlAttributes(html);
    assert.ok(/(href|src)="#"/.test(out), `not neutralised: ${html} -> ${out}`);
  }
  for (const ok of [
    '<a href="https://example.com/a?b=1&amp;c=2">x</a>',
    '<a href="http://example.com">x</a>',
    '<a href="mailto:a@b.co">x</a>',
    '<a href="/relative/path">x</a>',
    '<a href="#anchor">x</a>',
    '<img src="https://cdn.example.com/a.png">',
  ]) {
    assert.strictEqual(sanitizeUrlAttributes(ok), ok, `wrongly changed: ${ok}`);
  }
});

test("empty / null input renders to an empty string", () => {
  assert.strictEqual(renderMarkdown(""), "");
  assert.strictEqual(renderMarkdown(null), "");
  assert.strictEqual(renderMarkdown(undefined), "");
});

// ---- need the real `marked` + `he` (skipped locally, run on the VPS) ----

testIf(realLibs, "[real marked] markdown links with javascript: URLs are defused", () => {
  for (const md of [
    "[click](javascript:alert(1))",
    "[click](JAVASCRIPT:alert(1))",
    "[click](javascript&colon;alert(1))",
    "[click](&#106;avascript:alert(1))",
    "![x](javascript:alert(1))",
  ]) {
    assertNoInjection(renderMarkdown(md), md);
  }
});

testIf(realLibs, "[real marked] quote-breaking in link/image targets can't add attributes", () => {
  for (const md of [
    '[a](https://x.com" onmouseover="alert(1))',
    '![a](https://x.com/a.png" onerror="alert(1))',
    '[a](https://x.com "t\\" onmouseover=\\"alert(1)")',
  ]) {
    assertNoInjection(renderMarkdown(md), md);
  }
});

testIf(realLibs, "[real marked] normal formatting still works", () => {
  assert.ok(/<strong>bold<\/strong>/.test(renderMarkdown("**bold**")));
  assert.ok(/<em>it<\/em>/.test(renderMarkdown("*it*")));
  assert.ok(/<a href="https:\/\/example\.com"[^>]*>site<\/a>/.test(renderMarkdown("[site](https://example.com)")));
});

testIf(realLibs, "[real marked] angle brackets in code spans show once, not double-escaped", () => {
  const html = renderMarkdown("use `<b>` here");
  assert.ok(html.includes("&lt;b>"), html);
  assert.ok(!html.includes("&amp;lt;"), html);
});

testIf(realLibs, "[real marked] literal text with < and & is shown, not eaten", () => {
  const html = renderMarkdown("1 < 2 && 3 > 2");
  assert.ok(html.includes("&lt;"), html);
  assert.ok(!/<(?!\/?p>)/.test(html.replace(/&lt;/g, "")), html);
});
