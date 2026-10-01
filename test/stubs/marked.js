// Stand-in for `marked`, used ONLY when the real package isn't installed. It
// does no markdown at all — it just wraps text in <p> — which is enough to test
// the neutralise/sanitise logic around it. Real-library tests auto-skip.
module.exports = { parse: (s) => `<p>${s}</p>`, __stub: true };
