// Tests the REAL auth middleware from main.js (the file starts a bot when
// loaded, so we lift the function source out of it and run it against mocks).
const assert = require("assert");
const fs = require("fs");
const path = require("path");

Object.assign(process.env, {
  ACTIVE_HELPER_ROLE: "R_HELP",
  TICKET_MODERATOR_ROLE: "R_TMOD",
  ELDER_TICKET_MODERATOR_ROLE: "R_ELDER",
  ELDEN_MODERATOR: "R_EMOD",
  ELDEN_ENFORCER: "R_ENF",
});
const { isModerator } = require("../roles");

const src = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");

function extractFn(name) {
  const m = new RegExp(`(?:async )?function ${name}\\s*\\(`).exec(src);
  if (!m) throw new Error(`function ${name} not found in main.js`);
  let depth = 0;
  let j = src.indexOf("{", m.index + m[0].length);
  for (; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) break;
  }
  return src.slice(m.index, j + 1);
}

const NAMES = ["requireSameOrigin", "ensureAuthenticated", "checkModeratorRole", "isModeratorUserId"];
const code = NAMES.map(extractFn).join("\n") + `\nreturn { ${NAMES.join(", ")} };`;

const quiet = { log() {}, warn() {}, error() {} };
function build({ client, env = {} }) {
  return new Function("client", "isModerator", "console", "process", code)(
    client,
    isModerator,
    quiet,
    { env: { GUILD_ID: "G1", CALLBACK_URL: "https://ticketbot.cc/auth/discord/callback", ...env } }
  );
}

const member = (...ids) => ({ roles: { cache: new Set(ids) } });
function clientWith(members, { guildMissing = false, throws = false } = {}) {
  const guild = {
    members: {
      fetch: async (id) => {
        if (throws) throw new Error("discord exploded");
        if (!members[id]) throw new Error("Unknown Member");
        return members[id];
      },
    },
  };
  return {
    guilds: {
      cache: {
        get: (id) => {
          if (throws && id === "G1") throw new Error("cache exploded");
          return guildMissing ? undefined : id === "G1" ? guild : undefined;
        },
      },
    },
  };
}

function mockRes() {
  const r = {
    statusCode: 200, body: undefined, redirected: null, cookies: {},
    status(c) { r.statusCode = c; return r; },
    send(b) { r.body = b; return r; },
    json(b) { r.body = b; r.isJson = true; return r; },
    redirect(u) { r.redirected = u; return r; },
    cookie(n, v, o) { r.cookies[n] = { v, o }; return r; },
  };
  return r;
}
const run = async (mw, req, res = mockRes()) => {
  let nextCalled = false;
  await mw(req, res, () => { nextCalled = true; });
  return { res, nextCalled };
};

// ---------------- checkModeratorRole (the big one) ----------------

test("a real moderator gets through", async () => {
  const a = build({ client: clientWith({ U1: member("R_ENF") }) });
  const { nextCalled } = await run(a.checkModeratorRole, { user: { id: "U1", username: "u" }, method: "GET" });
  assert.strictEqual(nextCalled, true);
});

test("Elder Ticket Moderator can view the dashboard/transcripts", async () => {
  const a = build({ client: clientWith({ U1: member("R_ELDER") }) });
  const { nextCalled } = await run(a.checkModeratorRole, { user: { id: "U1" }, method: "GET" });
  assert.strictEqual(nextCalled, true);
});

test("REGRESSION: someone NOT in the server is denied (used to be waved through)", async () => {
  const a = build({ client: clientWith({}) }); // member lookup rejects
  const { res, nextCalled } = await run(a.checkModeratorRole, { user: { id: "STRANGER" }, method: "GET" });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 403);
});

test("a server member without a moderator role is denied", async () => {
  const a = build({ client: clientWith({ U1: member("R_HELP", "R_RANDOM") }) });
  const { res, nextCalled } = await run(a.checkModeratorRole, { user: { id: "U1" }, method: "GET" });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 403);
});

test("FAILS CLOSED: bot not in the guild → denied", async () => {
  const a = build({ client: clientWith({ U1: member("R_ENF") }, { guildMissing: true }) });
  const { res, nextCalled } = await run(a.checkModeratorRole, { user: { id: "U1" }, method: "GET" });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 403);
});

test("FAILS CLOSED: unexpected exception → denied, never next()", async () => {
  const a = build({ client: clientWith({}, { throws: true }) });
  const { res, nextCalled } = await run(a.checkModeratorRole, { user: { id: "U1" }, method: "GET" });
  assert.strictEqual(nextCalled, false);
  assert.ok(res.statusCode >= 400);
});

test("no user on the request: GET redirects to login, API call gets 401", async () => {
  const a = build({ client: clientWith({}) });
  const get = await run(a.checkModeratorRole, { method: "GET" });
  assert.strictEqual(get.res.redirected, "/auth/discord");
  assert.strictEqual(get.nextCalled, false);
  const post = await run(a.checkModeratorRole, { method: "POST" });
  assert.strictEqual(post.res.statusCode, 401);
  assert.strictEqual(post.nextCalled, false);
});

test("isModeratorUserId: blank id and missing guild are false", async () => {
  const a = build({ client: clientWith({ U1: member("R_ENF") }) });
  assert.strictEqual(await a.isModeratorUserId(""), false);
  assert.strictEqual(await a.isModeratorUserId(undefined), false);
  assert.strictEqual(await a.isModeratorUserId("U1"), true);
});

// ---------------- ensureAuthenticated ----------------

const authed = (v) => ({ isAuthenticated: () => v });

test("logged-in user passes", async () => {
  const a = build({ client: clientWith({}) });
  const { nextCalled } = await run(a.ensureAuthenticated, { ...authed(true), method: "GET", headers: {} });
  assert.strictEqual(nextCalled, true);
});

test("logged-out page request → remembered + redirected to Discord login", async () => {
  const a = build({ client: clientWith({}) });
  const { res, nextCalled } = await run(a.ensureAuthenticated, {
    ...authed(false), method: "GET", headers: {}, originalUrl: "/transcripts/abc",
  });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.redirected, "/auth/discord");
  assert.strictEqual(res.cookies.returnTo.v, "/transcripts/abc");
  assert.strictEqual(res.cookies.returnTo.o.sameSite, "lax");
});

test("logged-out API requests get 401 JSON, not an un-followable redirect", async () => {
  const a = build({ client: clientWith({}) });
  for (const req of [
    { ...authed(false), method: "POST", headers: {}, originalUrl: "/close/5" },
    { ...authed(false), method: "DELETE", headers: {}, originalUrl: "/transcripts/x" },
    { ...authed(false), method: "GET", headers: { accept: "application/json" }, originalUrl: "/x" },
  ]) {
    const { res, nextCalled } = await run(a.ensureAuthenticated, req);
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.ok(res.isJson);
    assert.strictEqual(res.redirected, null);
  }
});

// ---------------- requireSameOrigin (CSRF) ----------------

test("same-site POST/DELETE allowed; cross-site blocked", async () => {
  const a = build({ client: clientWith({}) });
  const mk = (method, origin) => ({ method, headers: { host: "ticketbot.cc", ...(origin ? { origin } : {}) }, originalUrl: "/close/5" });
  const cases = [
    ["GET", undefined, true],
    ["GET", "https://evil.example", true], // GETs aren't state-changing
    ["POST", undefined, true], // no Origin header (curl, same-origin form)
    ["POST", "https://ticketbot.cc", true],
    ["DELETE", "https://ticketbot.cc", true],
    ["POST", "https://evil.example", false],
    ["DELETE", "https://evil.example", false],
    ["POST", "https://ticketbot.cc.evil.example", false],
    ["POST", "null", false],
    ["POST", "not a url", false],
  ];
  for (const [method, origin, allowed] of cases) {
    const { res, nextCalled } = await run(a.requireSameOrigin, mk(method, origin));
    assert.strictEqual(nextCalled, allowed, `${method} origin=${origin}`);
    if (!allowed) assert.strictEqual(res.statusCode, 403);
  }
});

test("the configured CALLBACK_URL host is also an allowed origin (proxy-safe)", async () => {
  const a = build({ client: clientWith({}) });
  const req = { method: "POST", headers: { host: "127.0.0.1:3000", origin: "https://ticketbot.cc" }, originalUrl: "/x" };
  assert.strictEqual((await run(a.requireSameOrigin, req)).nextCalled, true);
});
