const express = require("express");
const mongoose = require("mongoose");
const fs = require("fs");
const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const path = require("path");
const kv = require("./structs/kv.js");
const config = JSON.parse(fs.readFileSync("./Config/config.json").toString());
const WebSocket = require('ws');
const https = require("https");

const log = require("./structs/log.js");
const error = require("./structs/error.js");
const functions = require("./structs/functions.js");
const CheckForUpdate = require("./structs/checkforupdate.js");
const AutoBackendRestart = require("./structs/autobackendrestart.js");

const User = require("./model/user.js");
const Arena = require("./model/arena.js");

const app = express();

// --- Setup ---
if (!fs.existsSync("./ClientSettings")) fs.mkdirSync("./ClientSettings");
global.JWT_SECRET = functions.MakeID();
const PORT = config.port;
const WEBSITEPORT = config.Website.websiteport;
global.kv = kv;
global.exchangeCodes = [];

// --- HTTPS Server ---
let httpsServer;
if (config.bEnableHTTPS) {
    const httpsOptions = {
        cert: fs.readFileSync(config.ssl.cert),
        ca: fs.existsSync(config.ssl.ca) ? fs.readFileSync(config.ssl.ca) : undefined,
        key: fs.readFileSync(config.ssl.key)
    };
    httpsServer = https.createServer(httpsOptions, app);
}

console.log('Welcome to Reload Backend\n');

// --- Token Cleanup ---
const tokens = JSON.parse(fs.readFileSync("./tokenManager/tokens.json").toString());
for (let tokenType in tokens) {
    for (let tokenIndex in tokens[tokenType]) {
        let decodedToken = jwt.decode(tokens[tokenType][tokenIndex].token.replace("eg1~", ""));
        if (DateAddHours(new Date(decodedToken.creation_date), decodedToken.hours_expire).getTime() <= new Date().getTime()) {
            tokens[tokenType].splice(Number(tokenIndex), 1);
        }
    }
}
fs.writeFileSync("./tokenManager/tokens.json", JSON.stringify(tokens, null, 2));

global.accessTokens = tokens.accessTokens;
global.refreshTokens = tokens.refreshTokens;
global.clientTokens = tokens.clientTokens;

// --- Version Check ---
let updateFound = false;
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, "./package.json")).toString());
const version = packageJson.version;

const checkUpdates = async () => {
    if (updateFound) return;
    try {
        const updateAvailable = await CheckForUpdate.checkForUpdate(version);
        if (updateAvailable) updateFound = true;
    } catch { log.error("Failed to check for updates"); }
};
checkUpdates();
setInterval(checkUpdates, 60000);

// --- MongoDB Connection ---
mongoose.set('strictQuery', true);
mongoose.connect(config.mongodb.database, () => log.backend("App successfully connected to MongoDB!"));
mongoose.connection.on("error", err => { log.error("MongoDB failed to connect."); throw err; });

// --- Express Middleware ---
app.use(rateLimit({ windowMs: 0.5 * 60 * 1000, max: 55 }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// --- Load Routes & API ---
fs.readdirSync("./routes").forEach(fileName => {
    try { app.use(require(`./routes/${fileName}`)); }
    catch { log.error(`Routes Error: Failed to load ${fileName}`); }
});
fs.readdirSync("./Api").forEach(fileName => {
    try { app.use(require(`./Api/${fileName}`)); }
    catch { log.error(`Reload API Error: Failed to load ${fileName}`); }
});

// --- Status Endpoint für WPF Launcher ---
app.get("/api/status", (req, res) => {
    res.json({
        status: "online",       // wichtig für Launcher
        backend: "Reload Backend",
        version: version
    });
});


// --- Arena Endpoints ---
app.get("/api/v1/events/Fortnite/download/*", async (req, res) => {
    const accountId = req.params.account_id;
    try {
        const playerData = await Arena.findOne({ accountId });
        const hypePoints = playerData ? playerData.hype : 0;
        const division = playerData ? playerData.division : 0;
        const eventsDataPath = path.join(__dirname, "./responses/eventlistactive.json");
        const events = JSON.parse(fs.readFileSync(eventsDataPath, "utf-8"));
        events.player = { accountId, gameId: "Fortnite", persistentScores: { Hype: hypePoints }, tokens: [`ARENA_S8_Division${division + 1}`] };
        res.json(events);
    } catch (err) { console.error("Arena download error:", err); res.status(500).json({ message: "Internal Server Error" }); }
});

app.post("/datarouter/api/v1/public/data", async (req, res) => {
    try {
        const accountId = req.query.UserID;
        const data = req.body.Events;
        if (Array.isArray(data) && data.length > 0) {
            const findUser = await User.findOne({ accountId });
            if (findUser) {
                for (const event of data) {
                    const { EventName, ProviderType, PlayerKilledPlayerEventCount } = event;
                    if (EventName && ProviderType === "Client") {
                        const kills = Number(PlayerKilledPlayerEventCount) || 0;
                        switch (EventName) {
                            case "Athena.ClientWonMatch": await functions.addVictoryHypePoints(findUser); break;
                            case "Combat.AthenaClientEngagement": for (let i = 0; i < kills; i++) await functions.addEliminationHypePoints(findUser); break;
                            case "Combat.ClientPlayerDeath": await functions.deductBusFareHypePoints(findUser); break;
                        }
                    }
                }
            }
        }
        res.status(204).end();
    } catch (err) { console.log("Arena processing error:", err); res.status(500).send("Internal Server Error"); }
});

// --- Standard Endpoints ---
app.get("/unknown", (req, res) => { log.debug('GET /unknown'); res.json({ msg: "Reload Backend - Made by Burlone" }); });
app.get("/api/status", (req, res) => { res.json({ status: "ok", backend: "Reload Backend", version }); });
app.get("/fortnite/api/game/v2/enabled_features", (req, res) => { res.json({ enabledFeatures: [] }); });
app.post("/fortnite/api/storeaccess/v1/request_access/:accountId", (req, res) => { res.json({ granted: true }); });

// --- Catch-All 404 ---
app.use((req, res, next) => {
    const url = req.originalUrl;
    log.debug(`Missing endpoint: ${req.method} ${url}`);
    if (req.url.includes("..")) { res.redirect("https://youtu.be/dQw4w9WgXcQ"); return; }
    error.createError("errors.com.epicgames.common.not_found", "Sorry the resource you were trying to find could not be found", undefined, 1004, undefined, 404, res);
});

// --- Start Server ---
function startServer() {
    let serverInstance;
    if (config.bEnableHTTPS) {
        serverInstance = httpsServer.listen(PORT, serverStart);
    } else {
        serverInstance = app.listen(PORT, serverStart);
    }
}

function serverStart() {
    log.backend(`Backend started on port ${PORT} (SSL ${config.bEnableHTTPS ? "Enabled" : "Disabled"})`);
    require("./xmpp/xmpp.js");
    if (config.discord.bUseDiscordBot) require("./DiscordBot");
    if (config.bUseAutoRotate) require("./structs/autorotate.js");
}

startServer();

// --- Auto Backend Restart ---
if (config.bEnableAutoBackendRestart) AutoBackendRestart.scheduleRestart(config.bRestartTime);

// --- Caldera Service ---
if (config.bEnableCalderaService) {
    const createCalderaService = require('./CalderaService/calderaservice');
    const calderaService = createCalderaService();
    let calderaHttpsOptions = config.bEnableHTTPS ? { cert: fs.readFileSync(config.ssl.cert), ca: fs.existsSync(config.ssl.ca) ? fs.readFileSync(config.ssl.ca) : undefined, key: fs.readFileSync(config.ssl.key) } : undefined;

    if (!config.bGameVersion) return log.calderaservice("Please define a version in the config!");

    if (config.bEnableHTTPS) https.createServer(calderaHttpsOptions, calderaService).listen(config.bCalderaServicePort, () => log.calderaservice(`Caldera Service started on port ${config.bCalderaServicePort} (SSL Enabled)`));
    else calderaService.listen(config.bCalderaServicePort, () => log.calderaservice(`Caldera Service started on port ${config.bCalderaServicePort} (SSL Disabled)`));
}

// --- Website ---
if (config.Website.bUseWebsite) {
    const websiteApp = express();
    require('./Website/website')(websiteApp);
    let httpsOptions = config.bEnableHTTPS ? { cert: fs.readFileSync(config.ssl.cert), ca: fs.existsSync(config.ssl.ca) ? fs.readFileSync(config.ssl.ca) : undefined, key: fs.readFileSync(config.ssl.key) } : undefined;
    if (config.bEnableHTTPS) https.createServer(httpsOptions, websiteApp).listen(config.Website.websiteport, () => log.website(`Website started on port ${config.Website.websiteport} (SSL Enabled)`));
    else websiteApp.listen(config.Website.websiteport, () => log.website(`Website started on port ${config.Website.websiteport} (SSL Disabled)`));
}

// --- Helper Functions ---
function DateAddHours(pdate, number) {
    let date = new Date(pdate);
    date.setHours(date.getHours() + number);
    return date;
}

module.exports = app;
