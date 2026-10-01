require("dotenv").config();
const { Client, GatewayIntentBits, Collection, Events } = require("discord.js");
// ✅ Initialize Discord Bot
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent,
  ],
});
const express = require("express");
const session = require("express-session");
const passport = require("passport");
const SQLiteStore = require("connect-sqlite3")(session);
const path = require("path");
const bodyParser = require("body-parser");
const flash = require("express-flash");
const passportDiscord = require("passport-discord").Strategy;
const cookieParser = require("cookie-parser");
const { exec } = require("child_process");
const fs = require("fs");
const http = require("http");
const util = require("util");
const nodeCrypto = require("crypto");
const { Server } = require("socket.io");
const {
  db,
  dbGet,
  dbAll,
  dbRun,
  backupDatabase,
  deleteOldBackups,
  closeDatabase,
} = require("./database");
const he = require("he");
const { decryptText } = require("./crypto");
const { renderMarkdown } = require("./safeMarkdown");
const { isModerator } = require("./roles");
const { RotatingLog, tailLines } = require("./logger");
const {
  closeTicket,
  reconcileClosedTickets,
} = require("./ticketCloser");

// Remove all existing listeners for the interactionCreate event
client.removeAllListeners("interactionCreate");

// Load event files
const eventFiles = fs
  .readdirSync("./events")
  .filter((file) => file.endsWith(".js"));

for (const file of eventFiles) {
  const event = require(`./events/${file}`);
  console.log(`🟢 Loading event: ${event.name} from ${file}`);
  if (event.once) {
    client.once(event.name, (...args) => event.execute(...args, client));
  } else {
    client.on(event.name, (...args) => event.execute(...args, client));
  }
}
const lockFile = "./bot.lock";

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0); // Signal 0 doesn't kill, just tests existence
    return true;
  } catch (err) {
    return false;
  }
}

if (fs.existsSync(lockFile)) {
  const existingPid = parseInt(fs.readFileSync(lockFile, "utf8"), 10);
  if (!isNaN(existingPid) && isProcessRunning(existingPid)) {
    console.error(
      `❌ Another bot instance (PID ${existingPid}) is already running. Exiting...`
    );
    process.exit(1);
  } else {
    console.warn(
      `⚠️ Stale lockfile found for PID ${existingPid}. Removing stale lock.`
    );
    fs.unlinkSync(lockFile);
  }
}

// Create the new lock file with current PID
fs.writeFileSync(lockFile, process.pid.toString());

// Clean up the lock file on exit
process.on("exit", () => {
  if (fs.existsSync(lockFile)) {
    fs.unlinkSync(lockFile);
  }
});

// Graceful shutdown: stop the idle loop, disconnect Discord, checkpoint +
// close the DB (so a pm2 restart never abandons a fat WAL), then exit. A hard
// timeout guarantees we never hang pm2's stop sequence.
let isShuttingDown = false;
let idleInterval = null;

function gracefulShutdown(signal, exitCode) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`🔻 Received ${signal} — shutting down gracefully...`);

  const killTimer = setTimeout(() => {
    console.error("⏰ Graceful shutdown timed out — forcing exit.");
    process.exit(exitCode);
  }, 4000);
  killTimer.unref();

  try {
    if (idleInterval) clearInterval(idleInterval);
  } catch {}

  // Stop accepting web requests/sockets (server/io are defined further down;
  // the try/catch covers a very early crash before they exist).
  try {
    io.close();
    server.close();
  } catch {}

  Promise.resolve()
    .then(() => client.destroy())
    .catch((e) => console.error("❌ Error destroying Discord client:", e))
    .finally(() => {
      closeDatabase(() => {
        clearTimeout(killTimer);
        process.exit(exitCode);
      });
    });
}

process.on("SIGINT", () => gracefulShutdown("SIGINT", 0));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM", 0));

process.on("uncaughtException", (err) => {
  console.error("❌ Uncaught Exception:", err);
  gracefulShutdown("uncaughtException", 1);
});

// Log and keep running. A single stray promise rejection (transient Discord
// API error, reply on an expired interaction token, etc.) must not crash-loop
// the whole bot under pm2. Genuinely fatal errors still surface as
// uncaughtException above and trigger a clean restart.
process.on("unhandledRejection", (reason) => {
  console.error("❌ Unhandled Rejection (logged, bot continues):", reason);
});

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ChannelType,
  PermissionsBitField,
} = require("discord.js");

client.commands = new Collection();
client.buttons = new Collection();
client.modals = new Collection();

let isBotReady = false;
const readyPromise = new Promise((resolve) => {
  client.once("ready", () => {
    console.log(`✅ Logged in as ${client.user.tag}`);
    console.log(`✅ Connected to ${client.guilds.cache.size} servers`);
    isBotReady = true;
    resolve(true);
  });
});

client.isBotReady = () => isBotReady;

// Rep-detection tuning. A separate reputation bot actually records reps by
// reacting with ✅; this bot only offers an "Undo Rep" prompt afterward. The
// ✅ gate is the real arbiter, so this pre-filter is intentionally generous:
// `thank\w*` catches thank/thanks/thankyou/thanku/thankful/thanking (no
// non-gratitude word starts with "thank"), the abbreviations are explicit so
// tysm/tyvm work, and bare `ty` only matches as a whole word (never inside
// pretty/party/type/city).
const REP_PHRASE_REGEX = /\b(?:thank\w*|thanx|thnx|thx|tysm|tyvm|tyty|ty)\b/i;
const REP_CONFIRM_EMOJI = "✅";
// The reputation bot reacts ✅ at an unpredictable latency (longer for double
// reps, since it does more work and is itself rate-limited). A single fixed
// check loses that race, so poll instead: first look after START, then every
// INTERVAL, give up after MAX. The prompt fires exactly once per message.
const REP_POLL_START_MS = 2000;
const REP_POLL_INTERVAL_MS = 3000;
const REP_POLL_MAX_MS = 24000;
const repHandledMessageIds = new Set();

async function pollForRepReaction(message, mentionCount) {
  const deadline = Date.now() + REP_POLL_MAX_MS;
  let attempt = 0;

  await new Promise((r) => setTimeout(r, REP_POLL_START_MS));

  while (Date.now() <= deadline) {
    attempt++;
    if (repHandledMessageIds.has(message.id)) return;

    try {
      const fresh = await message.channel.messages.fetch(message.id);
      const hasRep = fresh.reactions.cache.has(REP_CONFIRM_EMOJI);
      console.log(`🔎 Rep poll #${attempt} msg=${message.id}: ✅=${hasRep}`);

      if (hasRep) {
        try {
          const undoRepButton = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId(`undo_rep_${message.id}`)
              .setLabel("Undo Rep")
              .setStyle(ButtonStyle.Danger)
          );

          if (mentionCount === 1) {
            await message.reply({
              content: `🔍 **Did you mean to give rep?** If not, click below to undo it.`,
              components: [undoRepButton],
            });
          } else {
            await message.reply({
              content: `⚠️ **Did you mean to give rep to more than one player?**\nMost tickets are only eligible for one rep per person per ticket unless this is a specific \`!doubles\` DLC boss or at handler discretion.\n\nClick the button below to remove the rep if needed.`,
              components: [undoRepButton],
            });
          }

          repHandledMessageIds.add(message.id);
          if (repHandledMessageIds.size > 500) repHandledMessageIds.clear();
          console.log(
            `🟢 Rep prompt sent for msg=${message.id} (poll #${attempt}).`
          );
          return;
        } catch (replyErr) {
          console.error(
            `❌ Rep prompt reply failed msg=${message.id}: ${
              replyErr.message || replyErr
            } — will retry.`
          );
        }
      }
    } catch (fetchErr) {
      console.error(
        `❌ Rep poll #${attempt} fetch error msg=${message.id}: ${
          fetchErr.message || fetchErr
        }`
      );
    }

    if (Date.now() + REP_POLL_INTERVAL_MS > deadline) break;
    await new Promise((r) => setTimeout(r, REP_POLL_INTERVAL_MS));
  }

  console.log(
    `⌛ Rep poll gave up for msg=${message.id} after ${attempt} checks (no ✅ within ${REP_POLL_MAX_MS}ms).`
  );
}

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.guild) return;

  // Cheap pre-filter: tickets only live in TICKET_CATEGORY_ID, so don't hit
  // the database for every message sent anywhere else in the server.
  const ticketCategoryId = process.env.TICKET_CATEGORY_ID;
  if (ticketCategoryId && message.channel.parentId !== ticketCategoryId) return;

  // 🔍 Check if this is a ticket channel
  db.get(
    "SELECT * FROM tickets WHERE channel_id = ? AND status = 'open'",
    [message.channel.id],
    async (err, ticket) => {
      if (err) {
        console.error("❌ Database error checking ticket:", err);
        return;
      }

      if (!ticket) return; // Not a valid ticket channel

      // Only the ticket creator's messages count as activity and reset the
      // idle/reminder cycle. Helper messages intentionally do not, so the bot
      // can still nudge an absent creator during helper triage.
      if (message.author.id === ticket.user_id) {
        db.run(
          "UPDATE tickets SET last_activity = ?, reminder_stage = 'none', last_reminder_sent = NULL, snooze_until = NULL WHERE channel_id = ?",
          [new Date().toISOString(), message.channel.id],
          (updateErr) => {
            if (updateErr) {
              console.error("❌ Error updating ticket activity:", updateErr);
            }
          }
        );
      }

      // ✅ Rep detection — see REP_* constants above.
      const hasThankYou = REP_PHRASE_REGEX.test(message.content);
      // Bots can't be repped, and you can't rep yourself — exclude both so the
      // single-vs-multiple wording reflects the real targets.
      const humanMentions = message.mentions.users.filter(
        (u) => !u.bot && u.id !== message.author.id
      );
      const mentionCount = humanMentions.size;

      if (hasThankYou && mentionCount > 0) {
        // Message text is intentionally NOT logged (privacy policy: message
        // content is only stored in transcripts).
        console.log(
          `🔵 Possible rep detected (mentions=${mentionCount}, msg=${message.id})`
        );

        if (repHandledMessageIds.has(message.id)) {
          console.log(
            `↩️ Rep msg ${message.id} already handled — skipping duplicate.`
          );
        } else {
          pollForRepReaction(message, mentionCount).catch((e) =>
            console.error(
              `❌ Rep poll crashed for msg=${message.id}:`,
              e.message || e
            )
          );
        }
      }
    }
  );
});

client.on(Events.GuildMemberRemove, async (member) => {
  try {
    console.log(`🔴 User ${member.user.tag} left the server.`);

    db.get(
      "SELECT * FROM tickets WHERE user_id = ? AND status = 'open'",
      [member.id],
      async (err, ticket) => {
        if (err) {
          console.error("❌ Database error checking open tickets:", err);
          return;
        }

        if (!ticket) {
          console.log(`✅ No open ticket found for ${member.user.tag}.`);
          return;
        }

        const guild = member.guild;
        const ticketChannel = guild.channels.cache.get(ticket.channel_id);

        if (!ticketChannel) {
          console.warn(
            `⚠️ Ticket channel ${ticket.channel_id} not found, skipping message.`
          );
          return;
        }

        console.log(
          `⚠️ User ${member.user.tag} left with an open ticket. Sending notice to channel.`
        );

        // Notify others in the ticket channel
        await ticketChannel.send({
          content: `🚨 According to my calculations 🤓, <@${ticket.user_id}> (the original ticket creator) has left the server.\nThis ticket can most likely be closed by an active helper or ticket handler.`,
        });
      }
    );
  } catch (error) {
    console.error("❌ Error handling guildMemberRemove event:", error);
  }
});

// ✅ Load Commands
const commandFiles = fs
  .readdirSync(path.join(__dirname, "commands"))
  .filter((file) => file.endsWith(".js"));

for (const file of commandFiles) {
  const command = require(`./commands/${file}`);
  client.commands.set(command.data.name, command);
}
// ✅ Log in Bot
console.log("🔑 Logging in bot...");
client.login(process.env.DISCORD_TOKEN).catch((err) => {
  console.error("❌ Error logging in bot:", err);
});

// SQLite connection is owned by ./database (single shared connection, imported
// above as `db`). main.js no longer opens its own second connection.

// Port for the web dashboard (PORT in .env, defaults to 3000).
const PORT = Number(process.env.PORT) || 3000;

// ✅ Logging: async + size-rotated (see logger.js). Previously every log line
// did a blocking disk write and bot.log grew without bound (79 MB+), and each
// write re-read the whole file to push it to the browser.
const logFile = "bot.log";
const errorLogFile = "error.log";
const generalLog = new RotatingLog(logFile);
const errorLog = new RotatingLog(errorLogFile);

// Reject cross-site state-changing requests (POST/DELETE/...). Browsers always
// send an Origin header on those, and it must match this site. Requests with
// no Origin header (same-origin GETs, curl) are unaffected.
function requireSameOrigin(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const originHost = new URL(origin).host;
    const allowedHosts = new Set([req.headers.host]);
    if (process.env.CALLBACK_URL) {
      allowedHosts.add(new URL(process.env.CALLBACK_URL).host);
    }
    if (allowedHosts.has(originHost)) return next();
  } catch {}
  console.warn(
    `⚠️ Blocked cross-site ${req.method} ${req.originalUrl} (origin=${origin})`
  );
  return res.status(403).send("Forbidden: cross-site request blocked.");
}

// ✅ Initialize Express App
const app = express();
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});
app.use(requireSameOrigin);
app.use(express.static(path.join(__dirname, "public")));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(flash());

//bot logs server and setup
const server = http.createServer(app);
const io = new Server(server);

// ✅ Is this Discord user a moderator in our server? Checked against the bot's
// own view of the server (GuildMembers intent), so it doesn't depend on the
// user's OAuth token. FAIL CLOSED: any lookup problem means "no".
async function isModeratorUserId(userId) {
  try {
    const guild = client.guilds.cache.get(process.env.GUILD_ID);
    if (!guild || !userId) return false;
    const member = await guild.members.fetch(userId).catch(() => null);
    return !!member && isModerator(member);
  } catch (error) {
    console.error("❌ Error checking moderator role:", error);
    return false;
  }
}

// ✅ WebSocket for live log updates. Access is restricted to logged-in
// moderators by the auth middleware attached after the session setup below.
io.on("connection", async (socket) => {
  console.log("🟢 New client connected to bot logs.");
  socket.on("error", (error) => {
    console.error("❌ WebSocket error:", error);
  });

  // Send only the recent tail of each log, never the whole (huge) file.
  socket.emit("logHistory", await tailLines(logFile));
  socket.emit("errorLogUpdate", await tailLines(errorLogFile));

  socket.on("requestLogUpdate", async () => {
    socket.emit("logHistory", await tailLines(logFile));
    socket.emit("errorLogUpdate", await tailLines(errorLogFile));
  });

  socket.on("disconnect", () => {
    console.log("🔴 Client disconnected from bot logs.");
  });
});

// ✅ Overriding `console.log` to also write to `bot.log`
const originalLog = console.log;
console.log = (...args) => {
  try {
    const message = `[${new Date().toLocaleString()}] ${util.format(...args)}`;
    generalLog.write(message); // async, rotated
    io.emit("logUpdate", message); // live feed (authenticated sockets only)
  } catch (error) {
    originalLog("❌ Error writing to bot.log:", error);
  }
  originalLog(...args);
};

// ✅ Overriding `console.error` to also write to `error.log`
const originalError = console.error;
console.error = (...args) => {
  try {
    const message = `[${new Date().toLocaleString()}] ERROR: ${util.format(
      ...args
    )}`;
    errorLog.write(message);
    io.emit("errorLogUpdate", message);
  } catch (error) {
    originalError("❌ Error writing to error.log:", error);
  }
  originalError(...args);
};

// ✅ Session secret comes from .env. If it's missing we use a random one for
// this run (logins reset on restart) rather than a guessable built-in default.
let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  sessionSecret = nodeCrypto.randomBytes(32).toString("hex");
  console.warn(
    "⚠️ SESSION_SECRET is not set in .env — using a random one for this run. Dashboard logins will reset on every restart; set SESSION_SECRET to fix."
  );
}

const sessionMiddleware = session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  store: new SQLiteStore({ db: "sessions.db", dir: "./database" }),
  cookie: {
    secure: false, // stays false: runs behind a proxy without 'trust proxy' set
    httpOnly: true, // ✅ Prevents client-side JS access for security
    sameSite: "lax", // ✅ Cross-site POST/DELETE won't carry the login cookie
    maxAge: 24 * 60 * 60 * 1000, // ✅ 1-day expiration
  },
});

app.use(sessionMiddleware);
app.use(passport.initialize());
app.use(passport.session());

// ✅ Socket.io auth: same session + passport as the website, and the user must
// be a moderator. Without this anyone could connect and stream the bot's logs.
const wrapForSocket = (middleware) => (socket, next) =>
  middleware(socket.request, {}, next);
io.use(wrapForSocket(sessionMiddleware));
io.use(wrapForSocket(passport.initialize()));
io.use(wrapForSocket(passport.session()));
io.use(async (socket, next) => {
  const user = socket.request.user;
  if (user && (await isModeratorUserId(user.id))) return next();
  next(new Error("unauthorized"));
});

// ✅ Middleware: Ensure Bot is Ready
app.use(async (req, res, next) => {
  if (!client.isBotReady()) {
    console.log("⏳ Waiting for bot to be ready before handling request...");
    await readyPromise;
  }
  next();
});

// ✅ OAuth — only the `identify` scope is requested. We just need the user's
// Discord ID; moderator status is then checked via the bot (see
// isModeratorUserId), so no server/guild scopes or stored tokens are needed.
const oauthCallbackUrl =
  process.env.CALLBACK_URL || "https://ticketbot.cc/auth/discord/callback";
console.log("🔐 OAuth callback URL:", oauthCallbackUrl);

passport.use(
  new passportDiscord(
    {
      clientID: process.env.DISCORD_CLIENT_ID,
      clientSecret: process.env.DISCORD_CLIENT_SECRET,
      callbackURL: oauthCallbackUrl,
      scope: ["identify"],
    },
    (accessToken, refreshToken, profile, done) => {
      console.log("✅ OAuth User Authenticated:", profile.username);
      return done(null, { id: profile.id, username: profile.username });
    }
  )
);

// Only the minimum is kept in the session (no OAuth tokens).
passport.serializeUser((user, done) => {
  done(null, { id: user.id, username: user.username });
});

passport.deserializeUser((obj, done) => {
  done(null, obj);
});

// ✅ API route to trigger a manual backup
app.post("/backup", ensureAuthenticated, checkModeratorRole, (req, res) => {
  try {
    console.log("⏳ Manual database backup initiated...");
    backupDatabase();
    res.send("✅ Manual backup has been created!");
  } catch (error) {
    console.error("❌ Error in manual backup route:", error);
    res.status(500).send("An error occurred while backing up the database.");
  }
});

// ✅ Discord Login Route - Prevent Storing `/auth/discord` as Return URL
app.get(
  "/auth/discord",
  (req, res, next) => {
    try {
      const currentReturnTo = req.cookies.returnTo;

      // Prevent storing `/auth/discord` itself as returnTo to avoid infinite loop
      if (!currentReturnTo || currentReturnTo === "/auth/discord") {
        res.cookie("returnTo", req.originalUrl, { httpOnly: true });
        console.log("✅ Storing returnTo in cookie:", req.originalUrl);
      }
      next();
    } catch (error) {
      console.error("❌ Error in /auth/discord route:", error);
      res.redirect("/"); // Redirect to home if an error occurs
    }
  },
  passport.authenticate("discord")
);

// ✅ OAuth Callback - Prevent Loop & Clear Cookies on Error
app.get(
  "/auth/discord/callback",
  passport.authenticate("discord", { failureRedirect: "/" }),
  (req, res) => {
    try {
      console.log("✅ OAuth Callback: User Authenticated");

      // Ensure session is saved before redirecting
      req.session.save((err) => {
        if (err) {
          console.error("❌ Error saving session:", err);
          req.logout(() => {}); // Clear session to prevent loop
          res.clearCookie("returnTo");
          return res.redirect("/"); // Redirect to home to break the loop
        }

        // Read `returnTo` from cookie, default to `/tickets`. Only same-site
        // paths are allowed (a "//host" or absolute URL would be an open redirect).
        let redirectTo = req.cookies.returnTo || "/tickets";
        if (!/^\/(?!\/)/.test(redirectTo)) redirectTo = "/dashboard";

        // Prevent redirecting to `/auth/discord` in case of a loop
        if (redirectTo === "/auth/discord") {
          console.warn("⚠️ Detected potential redirect loop. Resetting...");
          redirectTo = "/dashboard"; // Fallback to a safe page
        }

        console.log("🚀 Redirecting user to:", redirectTo);
        res.clearCookie("returnTo"); // Remove the returnTo cookie after use
        res.redirect(redirectTo);
      });
    } catch (error) {
      console.error("❌ Error in /auth/discord/callback route:", error);
      req.logout(() => {}); // Ensure logout on failure
      res.clearCookie("returnTo");
      res.redirect("/"); // Redirect to a safe page
    }
  }
);

app.post("/restart", ensureAuthenticated, checkModeratorRole, (req, res) => {
  try {
    console.log("🔄 Received /restart request. Attempting to restart...");

    exec("pm2 restart ticketbot", (error, stdout, stderr) => {
      if (error) {
        console.error("❌ Error executing PM2 restart:", error);
        return res.status(500).send("Failed to restart via PM2.");
      }

      console.log("✅ PM2 Restart Command Executed.");
      console.log(`🖥️ STDOUT: ${stdout}`);
      console.log(`⚠️ STDERR: ${stderr}`);

      res.send("✅ Restarting via PM2...");
    });
  } catch (error) {
    console.error("❌ Unexpected error in /restart route:", error);
    res.status(500).send("Unexpected error while restarting the bot.");
  }
});

// 🔁 Redirect root to /dashboard
app.get("/", ensureAuthenticated, checkModeratorRole, (req, res) => {
  res.redirect("/dashboard");
});

// 🧠 Main dashboard route
app.get(
  "/dashboard",
  ensureAuthenticated,
  checkModeratorRole,
  async (req, res) => {
    try {
      await waitForBotReady(); // Ensures the bot is ready before proceeding
      const botUser = await client.user.fetch();
      const botAvatar = botUser.displayAvatarURL({ format: "png", size: 256 });
      const botName = botUser.username;

      // ✅ Fetch bot status
      const botStatus = {
        uptime: Math.floor(process.uptime()),
        serverCount: client.guilds.cache.size,
        userCount: client.users.cache.size,
        status: client.isReady() ? "🟢 Online" : "🔴 Offline",
      };

      // ✅ Fetch active ticket count
      const activeTickets = await new Promise((resolve, reject) => {
        db.get(
          "SELECT COUNT(*) as count FROM tickets WHERE status = 'open'",
          [],
          (err, row) => {
            if (err) reject(err);
            else resolve(row.count);
          }
        );
      });
      // ✅ Fetch recent transcripts
      const transcripts = await new Promise((resolve, reject) => {
        db.all(
          "SELECT * FROM transcripts ORDER BY closed_at DESC LIMIT 5",
          [],
          (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
          }
        );
      });

      res.render("dashboard", {
        botStatus,
        activeTickets,
        user: req.user,
        transcripts,
        botAvatar,
        botName,
      });
    } catch (error) {
      console.error("❌ Error loading dashboard:", error);
      res.redirect("/auth/discord");
    }
  }
);

//bot log view

// ✅ Bot Logs Route (WebSocket-based real-time logs). Moderators only. The page
// loads its history over the (authenticated) socket, so there's no need to read
// the log file here — the old version read the entire file and never used it.
app.get("/botlog", ensureAuthenticated, checkModeratorRole, (req, res) => {
  res.render("botlog", { logs: [], user: req.user });
});

// View List of Transcripts with Correct Numbering
app.get(
  "/transcripts",
  ensureAuthenticated,
  checkModeratorRole,
  async (req, res) => {
    try {
      if (!req.user) {
        console.error("❌ No user found in session.");
        return res.status(403).send("Forbidden: Not authenticated.");
      }

      console.log("🟢 Loading transcripts for user:", req.user.username);

      const page = parseInt(req.query.page) || 1;
      const limit = 25;
      const offset = (page - 1) * limit;

      const totalTranscripts = await new Promise((resolve, reject) => {
        db.get("SELECT COUNT(*) as count FROM transcripts", [], (err, row) => {
          if (err) reject(err);
          else resolve(row.count);
        });
      });

      const transcripts = await new Promise((resolve, reject) => {
        db.all(
          "SELECT id, username, closed_by_username, closed_at FROM transcripts ORDER BY closed_at DESC LIMIT ? OFFSET ?",
          [limit, offset],
          (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
          }
        );
      });

      transcripts.forEach((transcript, index) => {
        transcript.number = totalTranscripts - offset - index;
      });

      res.render("transcripts", {
        transcripts,
        page,
        totalPages: Math.ceil(totalTranscripts / limit),
        user: req.user, // Ensure the user object is passed
      });
    } catch (error) {
      console.error("❌ Unexpected error in transcripts route:", error);
      res.status(500).send("Error loading transcripts.");
    }
  }
);

// ✅ Delete Transcript Route
app.delete(
  "/transcripts/:id",
  ensureAuthenticated,
  checkModeratorRole,
  async (req, res) => {
    try {
      const transcriptId = req.params.id;
      console.log(`🗑️ Attempting to delete transcript ID: "${transcriptId}"`);

      // Verify if transcript exists
      db.get(
        "SELECT * FROM transcripts WHERE id = ?",
        [transcriptId],
        (err, row) => {
          if (err) {
            console.error("❌ Database error checking transcript:", err);
            return res.status(500).send("Database error.");
          }
          if (!row) {
            console.error("❌ Transcript not found:", transcriptId);
            return res.status(404).send("Transcript not found.");
          }

          console.log(
            `✅ Transcript found, proceeding with deletion: "${transcriptId}"`
          );

          // Delete related messages first
          db.run(
            "DELETE FROM transcript_messages WHERE transcript_id = ?",
            [transcriptId],
            function (err) {
              if (err) {
                console.error("❌ Error deleting transcript messages:", err);
                return res
                  .status(500)
                  .send("Failed to delete transcript messages.");
              }

              // Delete transcript itself
              db.run(
                "DELETE FROM transcripts WHERE id = ?",
                [transcriptId],
                function (err) {
                  if (err) {
                    console.error("❌ Error deleting transcript:", err);
                    return res.status(500).send("Failed to delete transcript.");
                  }

                  console.log(
                    `✅ Successfully deleted transcript ID: "${transcriptId}"`
                  );
                  res.sendStatus(200);
                }
              );
            }
          );
        }
      );
    } catch (error) {
      console.error("❌ Unexpected error deleting transcript:", error);
      res.status(500).send("Failed to delete transcript.");
    }
  }
);

// ✅ View Individual Transcript
app.get("/transcripts/:id", ensureAuthenticated, checkModeratorRole, async (req, res) => {
  try {
    const transcriptId = req.params.id;

    // Fetch transcript metadata
    const transcript = await new Promise((resolve, reject) => {
      db.get(
        "SELECT * FROM transcripts WHERE id = ?",
        [transcriptId],
        (err, row) => {
          if (err) reject(err);
          else resolve(row);
        }
      );
    });

    if (!transcript) {
      return res.status(404).send("Transcript not found");
    }

    // Fetch messages
    const messages = await new Promise((resolve, reject) => {
      db.all(
        "SELECT * FROM transcript_messages WHERE transcript_id = ? ORDER BY timestamp ASC",
        [transcriptId],
        (err, rows) => {
          if (err) reject(err);
          else {
            // Decrypt stored message text, then decode HTML entities before
            // passing to EJS. One undecryptable row (e.g. a changed key) shows
            // a placeholder instead of taking down the whole transcript page.
            rows.forEach((row) => {
              let text;
              try {
                text = decryptText(row.message);
              } catch (decryptErr) {
                console.error(
                  `❌ Could not decrypt transcript message id=${row.id}: ${decryptErr.message}`
                );
                text = "[⚠️ This message could not be decrypted]";
              }
              row.message = he.decode(text);
            });
            resolve(rows);
          }
        }
      );
    });

    res.render("transcript", { transcript, messages, renderMarkdown, he });
  } catch (error) {
    console.error("❌ Error fetching transcript:", error);
    res.status(500).send("Server error");
  }
});

// ✅ Secure Tickets Dashboard View
app.get(
  "/tickets",
  ensureAuthenticated,
  checkModeratorRole,
  async (req, res) => {
    try {
      db.all(
        "SELECT * FROM tickets WHERE status = 'open'",
        [],
        (err, tickets) => {
          if (err) {
            console.error("❌ Database error fetching tickets:", err);
            return res.status(500).send("Internal Server Error.");
          }

          // ✅ Ensure `user` is always defined before rendering
          res.render("tickets", { tickets, user: req.user || {} });
        }
      );
    } catch (error) {
      console.error("❌ Unexpected error in tickets route:", error);
      res.status(500).send("Internal Server Error.");
    }
  }
);

// ✅ Public Privacy Policy (no auth — must be readable by anyone, incl. Discord's review)
app.get("/privacy", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "privacy.html"));
});

// ✅ Public Terms of Service (no auth — same reasoning as /privacy)
app.get("/terms", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "terms.html"));
});

// ✅ Logout Route
app.get("/logout", (req, res) => {
  try {
    req.logout((err) => {
      if (err) {
        console.error("❌ Error during logout:", err);
        return res.status(500).send("Error logging out. Please try again.");
      }
      res.redirect("/");
    });
  } catch (error) {
    console.error("❌ Unexpected error in logout route:", error);
    res.status(500).send("Internal Server Error: Logout failed.");
  }
});

// ✅ Start Server After Bot is Ready (with WebSockets)
(async () => {
  try {
    console.log("⏳ Waiting for bot to be ready...");
    await readyPromise;

    server.listen(PORT, "0.0.0.0", () => {
      console.log(
        `🚀 Web dashboard running with WebSockets on http://0.0.0.0:${PORT}`
      );
    });
  } catch (error) {
    console.error("❌ Error starting server:", error);
    process.exit(1); // ✅ Exit the process if the server fails to start
  }
})();

// ✅ Force-close a ticket from the dashboard — moderators only.
// Runs through the exact same closeTicket() pipeline as the Discord buttons
// (transcript, category guard, duplicate-close lock, anti-nuke deletion queue)
// and answers right away: the queued channel deletion may wait minutes, which
// is far too long to hold an HTTP request open (Cloudflare gives up at ~100s).
app.post(
  "/close/:id",
  ensureAuthenticated,
  checkModeratorRole,
  async (req, res) => {
    try {
      const ticket = await dbGet("SELECT * FROM tickets WHERE id = ?", [
        req.params.id,
      ]);
      if (!ticket) {
        return res.status(404).json({ message: "Ticket not found." });
      }

      const guild = client.guilds.cache.get(process.env.GUILD_ID);
      if (!guild) {
        console.error("❌ Guild not found.");
        return res
          .status(500)
          .json({ message: "Bot is not connected to the server." });
      }

      const ticketChannel = guild.channels.cache.get(ticket.channel_id);
      if (!ticketChannel) {
        // The channel is already gone: nothing to transcript or delete, so just
        // close the record so it stops showing as open.
        console.warn(
          `⚠️ Force-close: channel ${ticket.channel_id} not found — marking ticket ${ticket.id} closed.`
        );
        await dbRun("UPDATE tickets SET status = 'closed' WHERE id = ?", [
          ticket.id,
        ]);
        return res.json({
          message: "Ticket channel was already gone; ticket marked closed.",
        });
      }

      console.log(
        `🛑 Dashboard force-close of ticket ${ticket.id} requested by ${req.user.username} (${req.user.id}).`
      );

      const result = await closeTicket({
        ticketChannel,
        closedBy: { id: req.user.id, username: req.user.username },
        closureReason: "Forced closure via dashboard",
        skipPermissionCheck: true, // moderator already verified by middleware
        awaitDeletion: false, // transcript now, channel removal in background
      });

      switch (result) {
        case "closed":
          return res.json({
            message:
              "Ticket force-closed. The channel will be removed shortly.",
          });
        case "already-closing":
          return res
            .status(409)
            .json({ message: "This ticket is already being closed." });
        case "wrong-category":
          return res.status(400).json({
            message: "That channel isn't in the ticket category — not closed.",
          });
        case "not-registered":
          return res.status(404).json({ message: "Ticket not found." });
        default:
          return res.status(500).json({
            message:
              "Could not close the ticket (the transcript failed to save). Nothing was deleted — check the error log.",
          });
      }
    } catch (error) {
      console.error("❌ Uncaught error in force-close:", error);
      return res
        .status(500)
        .json({ message: "Unhandled server error during force close." });
    }
  }
);

//helper functions

// (dbGet/dbAll/dbRun come from ./database — promisified wrappers around the
// single shared sqlite3 connection that log centrally, so a failed write is
// never silent. The idle-check awaits them so state is committed before the
// loop continues / the next tick reads it.)

// Reminder state machine: reminder_stage ∈ none → reminded → final.
//   none     — no reminder outstanding; send one once idle ≥ 30 min.
//   reminded — reminder posted; 30 min later (still idle) post the one-time
//              inactivity notice and move to 'final'.
//   final    — notice already posted; leave the ticket open, do nothing.
// snooze_until pauses the whole machine for 60 min; on expiry the ticket is
// reset to 'none' and re-evaluated immediately (a fresh reminder fires).
// Only the ticket creator's messages reset state (handled in messageCreate).
let idleCheckRunning = false;

async function checkIdleTickets(client) {
  if (idleCheckRunning) {
    console.log("⏭️ Idle check still running — skipping this tick.");
    return;
  }
  idleCheckRunning = true;

  const IDLE_THRESHOLD = 30 * 60 * 1000;
  const POST_REMINDER_GRACE = 30 * 60 * 1000;

  try {
    console.log("Checking for idle tickets...");
    const guild = await client.guilds.fetch(process.env.GUILD_ID);
    const tickets = await dbAll(
      "SELECT * FROM tickets WHERE status = 'open'"
    );

    if (!tickets.length) {
      console.log("ℹ️ No open tickets to check.");
      return;
    }

    for (const ticket of tickets) {
      try {
        const channel = guild.channels.cache.get(ticket.channel_id);
        if (!channel) {
          console.warn(
            `⚠️ Ticket channel ${ticket.channel_id} missing — force closing`
          );
          await dbRun("UPDATE tickets SET status = 'closed' WHERE id = ?", [
            ticket.id,
          ]);
          continue;
        }

        const now = Date.now();
        const lastActivity = ticket.last_activity
          ? new Date(ticket.last_activity).getTime()
          : 0;
        const idleMs = now - lastActivity;
        const snoozeUntil = ticket.snooze_until
          ? new Date(ticket.snooze_until).getTime()
          : 0;
        let stage = ticket.reminder_stage || "none";

        // Active snooze — leave the ticket alone.
        if (snoozeUntil && now < snoozeUntil) continue;

        // Snooze expired — reset and re-evaluate as a fresh cycle this tick.
        if (snoozeUntil && now >= snoozeUntil) {
          await dbRun(
            "UPDATE tickets SET snooze_until = NULL, reminder_stage = 'none', last_reminder_sent = NULL WHERE id = ?",
            [ticket.id]
          );
          stage = "none";
        }

        if (stage === "none") {
          if (idleMs >= IDLE_THRESHOLD) {
            await channel.send({
              content: `<@${ticket.user_id}> Are you still needing help?`,
              components: [
                new ActionRowBuilder().addComponents(
                  new ButtonBuilder()
                    .setCustomId(`snooze_ticket_${ticket.id}`)
                    .setLabel("I still need help")
                    .setStyle(ButtonStyle.Primary),
                  new ButtonBuilder()
                    .setCustomId(`user_close_ticket_${ticket.id}`)
                    .setLabel("I don't need help anymore (Close Ticket)")
                    .setStyle(ButtonStyle.Danger)
                ),
              ],
            });
            await dbRun(
              "UPDATE tickets SET reminder_stage = 'reminded', last_reminder_sent = ? WHERE id = ?",
              [new Date().toISOString(), ticket.id]
            );
            console.log(`🔔 Sent idle reminder for ticket ${ticket.id}`);
          }
          continue;
        }

        if (stage === "reminded") {
          const lastReminder = ticket.last_reminder_sent
            ? new Date(ticket.last_reminder_sent).getTime()
            : 0;
          if (
            lastReminder &&
            now - lastReminder >= POST_REMINDER_GRACE &&
            idleMs >= IDLE_THRESHOLD
          ) {
            await channel.send({
              content:
                `⏳ This ticket has been inactive beyond 30 minutes following a reminder. ` +
                `Any helper may now close this ticket if appropriate.`,
            });
            await dbRun(
              "UPDATE tickets SET reminder_stage = 'final' WHERE id = ?",
              [ticket.id]
            );
            console.log(`📣 Sent inactivity notice for ticket ${ticket.id}`);
          }
          continue;
        }

        // stage === 'final' — notice already posted once; leave open.
      } catch (ticketErr) {
        console.error(`❌ Error processing ticket ${ticket.id}:`, ticketErr);
      }
    }
  } catch (guildErr) {
    console.error("❌ Failed to run idle ticket check:", guildErr);
  } finally {
    idleCheckRunning = false;
  }
}

// Run the check every 2 minutes so the 30-minute thresholds are honored
// promptly (within ~2 min instead of ~5). Startup also finishes any "closed"
// ticket whose channel was never deleted (e.g. the bot restarted while that
// deletion was still waiting in the anti-nuke queue).
client.once("ready", async () => {
  // Call it once immediately on startup
  checkIdleTickets(client);

  // Then run it every 2 minutes
  idleInterval = setInterval(() => checkIdleTickets(client), 2 * 60 * 1000);

  // Let the channel cache settle, then finish any leftover closes.
  setTimeout(() => {
    reconcileClosedTickets(client).catch((e) =>
      console.error("❌ Startup ticket reconciliation failed:", e)
    );
  }, 15 * 1000);
});

// ✅ Ensure User is Authenticated (Middleware). Page requests are redirected to
// the Discord login; API-style requests (POST/DELETE, or anything asking for
// JSON) get a 401 instead, since a fetch() can't usefully follow that redirect.
function ensureAuthenticated(req, res, next) {
  try {
    if (req.isAuthenticated()) {
      return next();
    }

    const wantsJson =
      req.method !== "GET" ||
      (req.headers.accept || "").includes("application/json");
    if (wantsJson) {
      return res.status(401).json({
        message: "You are not logged in. Refresh the page and sign in again.",
      });
    }

    // Prevent storing `/auth/discord` itself as returnTo to avoid infinite loop
    if (req.originalUrl !== "/auth/discord") {
      res.cookie("returnTo", req.originalUrl, {
        httpOnly: true,
        sameSite: "lax",
      });
    }

    res.redirect("/auth/discord");
  } catch (error) {
    console.error("❌ Error in authentication middleware:", error);
    res.status(500).send("Internal Server Error: Authentication failed.");
  }
}

// ✅ Middleware: only moderators (see roles.js) may continue. The role is
// checked against the bot's own view of the server, and ANY failure to confirm
// it denies access — the old version let people through whenever the Discord
// lookup failed, which included everyone who isn't in this server.
async function checkModeratorRole(req, res, next) {
  try {
    if (!req.user) {
      if (req.method === "GET") return res.redirect("/auth/discord");
      return res.status(401).json({ message: "You are not logged in." });
    }

    if (await isModeratorUserId(req.user.id)) {
      return next();
    }

    console.warn(
      `⚠️ Dashboard access denied for ${req.user.username} (${req.user.id}) — not a moderator.`
    );
    return res.status(403).send("Forbidden: You do not have access.");
  } catch (error) {
    console.error("❌ Error checking moderator role:", error);
    return res
      .status(500)
      .send("Internal Server Error: could not verify access.");
  }
}

// ✅ Wait for Bot to Be Ready
async function waitForBotReady() {
  try {
    if (client.isReady()) return true; // ✅ If already ready, return immediately

    console.log("⏳ Waiting for bot to be ready...");
    await readyPromise; // ✅ Resolves when the bot is logged in and ready
    console.log("✅ Bot is now ready!");
    return true;
  } catch (error) {
    console.error("❌ Error waiting for bot to be ready:", error);
    return false; // Return false in case of failure
  }
}

// ✅ Log errors (console.error also lands in the rotated error.log + live feed)
client.on("error", (error) => console.error("❌ Bot error:", error));
