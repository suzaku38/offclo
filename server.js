const express = require('express');
const https = require('https');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const compression = require('compression');
const app = express();
const http = require('http');
// Asset locations ("assets" in data/config.json. lib/paths.js)
const paths = require('./lib/paths');
const config = require('./lib/config'); // data/config.json (read at startup, re-read when rewritten)
const { L } = require('./lib/lang'); // language of console text (English when "language" in config is "en")
{
    for (const [name, dir] of [['public', paths.PUBLIC], ['masterZip', paths.MASTER_ZIP], ['masterCsv', paths.MASTER_CSV]]) {
        console.log(L('アセット', 'Assets') + ` ${name}:`, dir, fs.existsSync(dir) ? '' : L('(見つかりません)', '(not found)'));
    }
}

// Listening port. 443 by default; the Android build (server inside the game app) cannot use ports below 1024, so it sets OFFCLO_PORT
const port = Number(process.env.OFFCLO_PORT) || 443;
// For DMM domains (called by the PC version), use the dedicated certificate (ssl/capture_dmm.*). If absent, behave as before
const DMM_TLS_NAMES = ['api.store.games.dmm.com', 'ae.recibo.games.dmm.com', 'log.client-netgame.dmm.com'];
let dmmCtx = null;
try { dmmCtx = require('tls').createSecureContext({ key: fs.readFileSync('./ssl/capture_dmm.key'), cert: fs.readFileSync('./ssl/capture_dmm.crt') }); } catch (e) { /* without the certificate, the DMM stand-in cannot be used */ }
const options = {
  SNICallback: (name, cb) => cb(null, dmmCtx && DMM_TLS_NAMES.includes(String(name).toLowerCase()) ? dmmCtx : undefined),
  key: fs.readFileSync('./ssl/server.key'),
  cert: fs.readFileSync('./ssl/server.crt'),
  // Allow only modern TLS versions
  minVersion: 'TLSv1.2',
  // Recommended cipher suite settings
  ciphers: [
    'TLS_AES_128_GCM_SHA256',
    'TLS_AES_256_GCM_SHA384',
    'TLS_CHACHA20_POLY1305_SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256',
    'ECDHE-RSA-AES128-GCM-SHA256',
    'ECDHE-ECDSA-AES256-GCM-SHA384',
    'ECDHE-RSA-AES256-GCM-SHA384'
  ].join(':')
};

let clients = new Set();
app.get('/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    clients.add(res);

    req.on('close', () => {
        clients.delete(res);
    });
});



app.use(cors({
    exposedHeaders: ['x-player-account-id', 'x-server-timestamp', 'x-allowed-time-difference']
}));
// The client syncs to server time with this header and uses it to judge gacha periods etc.
// The real server sends no ETag and Cache-Control: no-cache, so API responses are always returned fresh (no 304)
app.set('etag', false);
app.use('/v1', (req, res, next) => {
    res.set({
        'Cache-Control': 'no-cache, private',
        'X-Server-Timestamp': String(Math.floor(Date.now() / 1000)),
        'X-Allowed-Time-Difference': '86400',
        'X-Player-Account-Id': '10000001'
    });
    next();
});
app.use(compression());
app.use(express.json());
app.use('/v1', require('./lib/state').requestScope);
// Report the gem balance as paid gems so goods priced in paid gems can be bought (lib/gem_balance.js, "gemsAsPaid")
require('./lib/gem_balance').attach(app);

// The native clients (PC version winr, Android dgs) are kept "not in a guild" (see load_mypage_data).
// Recorded responses (battle/win, quest/skip, etc.) carry the recorder's guild ("in a guild"); passing that on makes the
// client look for the guild chat room while rebuilding my page (SmallMenuViewModel.Build) and my page stops with only the
// background shown. So for native clients, blank result.guild_internal_data in every /v1 response.
const NATIVE_PLATFORMS = ['winr', 'dgs'];
app.use('/v1', (req, res, next) => {
    if (!NATIVE_PLATFORMS.includes(String(req.headers.platform || '').toLowerCase())) return next();
    const blank = (o) => {
        const r = o && typeof o === 'object' ? o.result : null;
        if (r && typeof r === 'object' && !Array.isArray(r) && r.guild_internal_data && !(Array.isArray(r.guild_internal_data) && !r.guild_internal_data.length)) {
            r.guild_internal_data = [];
            return true;
        }
        return false;
    };
    const json = res.json.bind(res);
    let sendingJson = false;
    res.json = (o) => {
        blank(o);
        sendingJson = true;
        try { return json(o); } finally { sendingJson = false; }
    };
    const send = res.send.bind(res);
    res.send = (b) => {
        if (sendingJson) return send(b);
        const text = Buffer.isBuffer(b) ? b.toString('utf8') : b;
        if (typeof text === 'string' && text.includes('"guild_internal_data"')) {
            try {
                const o = JSON.parse(text);
                if (blank(o)) {
                    res.removeHeader('Content-Length');
                    if (!res.get('Content-Type')) res.type('application/json');
                    return send(JSON.stringify(o));
                }
            } catch (e) { /* not JSON: send as is */ }
        }
        return send(b);
    };
    next();
});

// Replay of recorded real-server responses (quests, battles, profile changes, etc.). Registered before the old placeholder responses
require('./lib/replay')(app);
// For the PC version (winr): tellme, assets (/winr/), DMM-linked login
require('./lib/winr')(app);
// Stand-in for the DMM side (payment SDK initialization etc.). Only used when hosts points api.store / ae.recibo / log.client-netgame at 127.0.0.1
require('./lib/dmm_mock')(app);

app.use((req, res, next) => {
    // Browser developer tools repeatedly request source maps (*.map). They do not affect the game, so they are not logged
    const quiet = /\.map(\?|$)/.test(req.url);
    if (!quiet) console.log('Incoming request:', req.method, req.url);
    // Log the status on completion so failures such as 404 are not missed (except OPTIONS)
    res.on('finish', () => {
        if (!quiet && res.statusCode >= 400 && req.method !== 'OPTIONS') {
            console.log('!! FAILED', res.statusCode, req.method, req.headers.host + req.url);
        }
    });
    next();
});

// Some assets are stored as files "still gzip-compressed" (the real server
// returns them with Content-Encoding: gzip and the browser decompresses them before passing them to Unity).
// Files starting with gzip (1f 8b) are returned with Content-Encoding: gzip.
const isGzipFile = (file) => {
    try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(2);
        const n = fs.readSync(fd, buf, 0, 2, 0);
        fs.closeSync(fd);
        return n === 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    } catch (e) {
        return false;
    }
};
// With "language": "en", look for assets with English UI text first (lib/lang_assets.js)
app.use(require('./lib/lang_assets').middleware);
app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !/^\/(pcg|pcr)\//.test(req.path)) return next();
    // Builds (Build/) and files with the .gz extension are handled as before
    if (/^\/(pcg|pcr)\/Build\//.test(req.path) || /\.gz$/i.test(req.path)) return next();
    const rel = decodeURIComponent(req.path);
    const publicDir = paths.PUBLIC;
    const candidates = [path.join(publicDir, rel)];
    if (rel.startsWith('/pcg/')) candidates.push(path.join(publicDir, 'pcr', rel.slice(5)));
    const file = candidates.find((c) => c.startsWith(publicDir) && fs.existsSync(c) && fs.statSync(c).isFile());
    if (!file || !isGzipFile(file)) return next();
    res.set({
        'Content-Encoding': 'gzip',
        'Content-Type': 'application/x-gzip',
        // No ETag/Last-Modified: even if an older response (without Content-Encoding) remains in the browser,
        // do not reuse the stale content via 304; always force a re-fetch
        'Cache-Control': 'no-cache'
    });
    res.sendFile(file, { etag: false, lastModified: false });
});

// ---- for fully offline use ----
// Serve notice detail pages, banners, etc. (notification.legend-clover.net) from public/notification.
// Adding "127.0.0.1 notification.legend-clover.net" to hosts makes them be served here instead of the real server.
// (/vendor/ and /contents/ in the pages fall through to the normal public folder if not in this folder)
const notificationStatic = express.static(path.join(paths.PUBLIC, 'notification'));
app.use((req, res, next) => (req.hostname === 'notification.legend-clover.net' ? notificationStatic(req, res, next) : next()));
// The Android build sends everything to one address (127.0.0.1:OFFCLO_PORT), so the same pages are also served under /notification/
app.use('/notification', notificationStatic);

// Serve external CDN JS (Google / gstatic) at the same paths. The pages read /vendor/ directly so this is normally unused,
// but the same files are returned if hosts points ajax.googleapis.com / www.gstatic.com at this server.
const vendorFile = (name) => path.join(paths.PUBLIC, 'vendor', name);
app.get('/ajax/libs/jquery/:ver/jquery.min.js', (req, res, next) => {
    const file = /^[0-9.]+$/.test(req.params.ver) ? vendorFile(`jquery-${req.params.ver}.min.js`) : null;
    return file && fs.existsSync(file) ? res.sendFile(file) : next();
});
app.get('/firebasejs/:ver/:name', (req, res, next) => {
    const m = /^firebase-(app|analytics)\.js$/.exec(req.params.name);
    const file = m && /^[0-9.]+$/.test(req.params.ver) ? vendorFile(`firebase-${m[1]}-${req.params.ver}.js`) : null;
    return file && fs.existsSync(file) ? res.sendFile(file) : next();
});

// Define explicit routes together
app.get('/', (req, res) => {
    res.sendFile(path.join(paths.PUBLIC, 'ifr.html'));
});

// File inside the assets folder for a request path. null if the path points outside it (e.g. "/x/pcr/../../ssl/ca.key")
const PUBLIC_ROOT = path.resolve(paths.PUBLIC) + path.sep;
const publicFile = (reqPath) => {
    const file = path.resolve(path.join(paths.PUBLIC, reqPath));
    return file.startsWith(PUBLIC_ROOT) ? file : null;
};

// Routing for wasm files
app.get('*/**.wasm.gz', (req, res, next) => {
    const filePath = publicFile(req.path);
    if (!filePath) return next();
    res.set({
        'Content-Type': 'application/wasm',
    });
    res.sendFile(filePath);
});

app.get('*/pcr/*', (req, res, next) => {
    // Resolve the file path (only inside the assets folder)
    const filePath = publicFile(req.path);
    if (!filePath) return next();

    // Check that the file exists
    fs.access(filePath, fs.constants.F_OK, (err) => {
        if (err) {
            console.log('File not found:', filePath);
            return next();
        }
        
        // Send the file
        res.sendFile(filePath);
    });
});

// Server data (public/v1/ etc.) and assets (paths.PUBLIC; only once if it is the same folder)
app.use(express.static(paths.REPO_PUBLIC));
if (path.resolve(paths.PUBLIC) !== path.resolve(paths.REPO_PUBLIC)) app.use(express.static(paths.PUBLIC));
// /pcg/* not in public/pcg is substituted with the same-named file in public/pcr
app.use('/pcg', express.static(path.join(paths.PUBLIC, 'pcr')));


// Title screen (background, BGM, logo size). Set with title in data/config.json (the admin page's presets; title() in lib/config.js)
app.get('/v1/title/get_title_info', (req, res) => {
    const t = config.title();
    res.json({ result: { background_prefab_name: t.background, bgm_resource_id: t.bgm, logo_scale: Number(t.logoScale) || 1 } });
});

app.get('/v1/ping', (req, res) => {
    const titleInfo = {
        result: "-6398684277391432010"  // Treat numbers as strings
   };
   res.json(titleInfo);
});

app.get('/v1/master_data/get_version', (req, res) => {
    const titleInfo = {
        result: {"MasterDataVersionGuid": currentMasterGuid()}
    };
    res.json(titleInfo);
});

// Master data zip: /<MasterDataVersionGuid>.zip
// (/.zip, requested with an empty GUID, also returns the current version's zip)
const BASE_MASTER_GUID = "bc7b8e3c-061c-4342-9c53-29eface791f0";
// Source (Japanese) master: the zip named by masterGuid in data/config.json if any (rewritten master data made by tools/add_event_story_groups.py). Otherwise the base one
// Served master: when language in data/config.json is not ja and data/lang_masters.json has a zip in that language for the source GUID (made by tools/build_lang_master.py), that one
// Both read the settings on every request (rewriting config.json takes effect without a restart; the admin page's language switch relies on this)
const masterZipExists = (g) => /^[0-9a-f-]{36}$/i.test(g || '') && fs.existsSync(path.join(paths.MASTER_ZIP, g + '.zip'));
function sourceMasterGuid() {
    const g = config.get('masterGuid');
    return masterZipExists(g) ? g : BASE_MASTER_GUID;
}
function languageMasterGuid() {
    const src = sourceMasterGuid();
    const lang = String(config.get('language') || 'ja');
    if (lang === 'ja') return src;
    try {
        // One zip ID, or a list of them: the first one you have is used (a newer master from the English UI pack, then the older one)
        const g = (JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'lang_masters.json'), 'utf8'))[src] || {})[lang];
        const found = [].concat(g || []).find(masterZipExists);
        if (found) return found;
    } catch (e) { /* no master for that language: the source one */ }
    return src;
}
// Events held again (lib/event_schedule.js): serve a copy of the zip with their dates moved
const currentMasterGuid = () => require('./lib/event_schedule').masterGuid(languageMasterGuid());
app.locals.sourceMasterGuid = sourceMasterGuid; // used by the admin page (language switch)
app.locals.currentMasterGuid = currentMasterGuid;
{
    const cur = currentMasterGuid(), src = sourceMasterGuid();
    console.log(L('マスターデータ:', 'Master data:'), cur, src === BASE_MASTER_GUID ? '' : L('(書き換え版)', '(modified)'), cur !== src ? L('(言語別: ', '(language: ') + config.get('language') + ')' : '');
}
app.get(['/.zip', '/:zip_id.zip'], (req, res) => {
    const zipId = req.params.zip_id || currentMasterGuid();
    if (!/^[0-9a-f-]{36}$/i.test(zipId)) {
        return res.status(404).json({ error: 'ZIP file not found' });
    }
    const zipPath = path.join(paths.MASTER_ZIP, `${zipId}.zip`);

    // Check whether the file exists
    if (!fs.existsSync(zipPath)) {
        return res.status(404).json({ error: 'ZIP file not found' });
    }

    // Get file info
    const stat = fs.statSync(zipPath);

    // Set response headers
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="${zipId}.zip"`);

    // Stream the file
    const fileStream = fs.createReadStream(zipPath);
    fileStream.pipe(res);
});

app.all('/social/rpc', (req, res) => {
    console.log('RPC request received:', {
        method: req.method,
        st: req.query.st,    // GET parameters
        body: req.body,      // POST data
        headers: req.headers
    });

  // Example response
  const response = [
    {
        "id": "viewer",
        "data": {
            "isOwner": true,
            "isViewer": true,
            "id": "10000000",
            "nickname": "PLAYER",
            "profileUrl": "https:\/\/www.dmm.co.jp\/netgame\/social\/profile\/=\/id=10000000\/",
            "thumbnailUrl": "https:\/\/pics.dmm.com\/freegame\/profile\/m\/male1\/male1_mb.gif",
            "aboutMe": "",
            "addresses": [
                {
                    "region": ""
                }
            ],
            "age": 20,
            "birthday": "2000-01-01",
            "hasApp": true,
            "bloodType": "",
            "userType": "",
            "displayName": "PLAYER"
        }
      }
    
  ];

  res.json(response);
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Notices and banners differ per platform (pcg / pcr). If data/<name>_pcr.json exists, return it for pcr
function platformData(name, platform) {
    const specific = path.join(__dirname, 'data', name + '_' + platform + '.json');
    return fs.readFileSync(fs.existsSync(specific) ? specific : path.join(__dirname, 'data', name + '.json'), 'utf8');
}
const platformOf = (url) => (/\/pcr$/.test(String(url)) ? 'pcr' : 'pcg');

// Build the response for gadgets/makeRequest (body is a JSON string)
function makeGadgetsResponse(url, body) {
    return "throw 1; < don't be evil' >" + JSON.stringify({
        [url]: {
            rc: 200,
            body: body,
            headers: {
                "Content-Type": "application/json",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "x-player-account-id, x-server-timestamp, x-allowed-time-difference"
            }
        }
    });
}

app.all('/gadgets/makeRequest', (req, res) => {
    // Log the request content
    console.log('Request body:', req.body);
    console.log('Request query:', req.query);
    console.log('Content-Type:', req.get('Content-Type'));
    
    // Get info from POST data or query parameters
    const payload = {
        url: req.body.url || req.query.url,
        httpMethod: req.body.httpMethod || req.query.httpMethod,
        headers: req.body.headers || req.query.headers,
        contentType: req.body.contentType || req.query.contentType,
        authz: req.body.authz || req.query.authz,
        st: req.body.st || req.query.st,
        numEntries: req.body.numEntries || req.query.numEntries,
        getSummaries: req.body.getSummaries || req.query.getSummaries,
        signOwner: req.body.signOwner || req.query.signOwner,
        signViewer: req.body.signViewer || req.query.signViewer,
        container: req.body.container || req.query.container,
        getFullHeaders: req.body.getFullHeaders || req.query.getFullHeaders
    };

    console.log('Processed payload:', payload);
    let response = {};

    // The client requests with either pcr or pcg hosts/platforms, so
    // cases are normalized to pcr notation for matching, and the response is keyed by the requested URL
    const requestedUrl = payload.url;
    const normalizedUrl = String(requestedUrl || '')
        .replace(/^https:\/\/(?:pc[gr]|dgs|gps)\.legend-clover\.net/, 'https://pcr.legend-clover.net')
        .replace(/\/get_all\/(?:pc[gr]|dgs|gps)$/, '/get_all/pcr');
    const escapeUrl = (u) => String(u).replace(/\//g, '\\/');

    switch (normalizedUrl) {
        case 'https://pcr.legend-clover.net/v1/user/receive_dmm_premium':
		 response = String.raw`throw 1; < don't be evil' >{
    "https:\/\/pcr.legend-clover.net\/v1\/user\/receive_dmm_premium": {
        "rc": 200,
        "body": "{\"result\":{\"isReceivedMonthlyBonus\":false}}",
        "headers": {
            "Content-Type": "application\/json",
            "Connection": "keep-alive",
            "Server": "nginx",
            "X-Powered-By": "PHP\/7.4.33",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "x-player-account-id, x-server-timestamp, x-allowed-time-difference"
        }
    }
}`;
            break;

        case 'https://pcr.legend-clover.net/v1/user/link_dmm_games_player_account':

response = String.raw`throw 1; < don't be evil' >{
    "https:\/\/pcr.legend-clover.net\/v1\/user\/link_dmm_games_player_account": {
        "rc": 200,
        "body": "{\"result\":{\"playerId\":10000001,\"applicationUserPassword\":\"0000000000000000000000000000000000000000000000000000000000000000\"}}",
        "headers": {
            "Content-Type": "application\/json",
            "Connection": "keep-alive",
            "Server": "nginx",
            "X-Powered-By": "PHP\/7.4.33",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "x-player-account-id, x-server-timestamp, x-allowed-time-difference"
        }
    }
}`;
            
            break;

        case 'https://pcr.legend-clover.net/v1/ping':

response = String.raw`throw 1; < don't be evil' >{
    "https:\/\/pcr.legend-clover.net\/v1\/ping": {
        "rc": 200,
        "body": "7838240515383600988",
        "headers": {
            "Content-Type": "text\/html; charset=UTF-8",
            "Connection": "keep-alive",
            "Server": "nginx",
            "X-Powered-By": "PHP\/7.4.33",
            "X-Server-Timestamp": "${Math.floor(Date.now() / 1000)}",
            "X-Allowed-Time-Difference": "86400",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "x-player-account-id, x-server-timestamp, x-allowed-time-difference"
        }
    }
}`;
            
            break;

        case 'https://pcr.legend-clover.net/v1/pc_under_banner/get_all/pcr':
            response = makeGadgetsResponse(requestedUrl, platformData('pc_under_banner', platformOf(requestedUrl)));
            break;
		
		        case 'https://pcr.legend-clover.net/v1/announcement/get_all/pcr':
            response = makeGadgetsResponse(requestedUrl, platformData('announcement', platformOf(requestedUrl)));
            break;
			
default:
            console.log('No matching case for URL:', payload.url);
            response = {
                status: 404,
                error: 'Unknown request URL',
                requestedUrl: payload.url
            };
    }

    if (typeof response === 'string' && requestedUrl !== normalizedUrl) {
        response = response.split(escapeUrl(normalizedUrl)).join(escapeUrl(requestedUrl));
    }

    res.setHeader('Content-Type', 'application/json; charset="UTF-8"');
    res.send(response);
});

app.all('/v1/user/authenticate_player_account', (req, res) => {
    const titleInfo = {
            "result": {
        "idToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJkdW1teSJ9.ZHVtbXk",
        "accessToken": "0000000000000000000000000000000000000000000000000000000000000000"
    }
    };
    res.json(titleInfo);
});

// Both payment endpoints can return the same balance snapshot (capture 0129/0130).
app.all(['/v1/payment/get_payment_info', '/v1/payment/update_free_currency'], (req, res) => {
    const titleInfo = {
    "result": {
        "xgHttpStatus": 205,
        "platformId": null,
        "deviceId": null,
        "ratingId": null,
        "type": null,
        "paymentId": null,
        "status": null,
        "productList": [],
        "paidStoneBalance": 0,
        "freeStoneBalance": require('./lib/inventory').stones() // Free gem balance (lib/inventory.js)
    }
    };
    res.json(titleInfo);
});


app.all('/v1/privacy_policy/get_version', (req, res) => {
    const titleInfo = {    "result": {
        "PrivacyPolicyVersion": "",
        "TermsVersion": "",
        "GameCurrencyVersion": "202108191646"
    }};
    res.json(titleInfo);
});


// ===== endpoints added from har/8.har =====
// Ranking: real-server responses are saved in data/ranking/; return the one matching the request content.
// If none matches, return the first response (so the screen does not stall).
const readRanking = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'ranking', name), 'utf8'));
function replayByRequest(fileName, label) {
    return (req, res) => {
        const entries = readRanking(fileName);
        const body = JSON.stringify(req.body || {});
        const hit = entries.find((x) => JSON.stringify(x.request) === body);
        if (!hit) console.log('ranking: no recorded response for', label, body, '(returning the first one)');
        res.json((hit || entries[0]).response);
    };
}
app.get('/v1/ranking/load_ranking_schedule_data', (req, res) => res.json(readRanking('schedule.json')));
app.post('/v1/ranking/load_ranking_data', replayByRequest('ranking_data.json', 'load_ranking_data'));
app.post('/v1/ranking/load_event_score_attack_ranking_data', replayByRequest('event_score_attack.json', 'load_event_score_attack_ranking_data'));
app.post('/v1/ranking/load_guild_quest_ex_ranking_data', replayByRequest('guild_quest_ex.json', 'load_guild_quest_ex_ranking_data'));

// Character profile confirmation: confirmCategory 1 = text story, 2 = profile voice
app.post('/v1/character/update_profile', (req, res) => {
    const list = (req.body && req.body.confirmedValueList) || [];
    const category = req.body && req.body.confirmCategory;
    const items = list.map((v) => ({ CharacterCategory: v.characterType, CharacterId: v.characterId, ReferenceId: v.valueId }));
    res.json({
        result: {
            newProfileVoiceList: category === 2 ? items : [],
            newTextStoryList: category === 1 ? items : []
        }
    });
});

// Endpoints whose response bodies were not kept in har/8.har (empty placeholder responses; format unconfirmed).
// (presents and mission rewards are handled in lib/present.js)
const emptyResult = (req, res) => res.json({ result: {} });
app.post('/v1/friend/load_friend_data', emptyResult);
app.post('/v1/friend/send_friend_coin', emptyResult);
app.post('/v1/chat/fetch_messages', (req, res) => res.json({ result: { messages: [], errorMessage: null } })); // Chat is not implemented (0 messages)

// Notices and banners are sometimes fetched directly by the game, so respond directly as well as via makeRequest
app.get('/v1/announcement/get_all/:platform?', (req, res) => {
    res.type('application/json').send(platformData('announcement', req.params.platform || 'pcr'));
});
app.get('/v1/pc_under_banner/get_all/:platform?', (req, res) => {
    res.type('application/json').send(platformData('pc_under_banner', req.params.platform || 'pcr'));
});

// Gacha rates (detail screen). Real-server responses are saved together in files under data/ as { firstTableId: response JSON }
// and returned per firstTableId.
//   normal gacha      : load_gacha_providing_ratio_master_data             <- data/gacha_providing.json
//   pickup selection  : load_gacha_providing_ratio_select_pick_master_data <- data/gacha_providing_select_pick.json
function serveByFirstTableId(fileName) {
    let cache = null;
    return (req, res) => {
        const id = String(req.query.firstTableId || '');
        if (fileName === 'gacha_providing.json' && id === require('./lib/collab_gacha').table)
            return res.json(require('./lib/gacha').collabRates());
        if (cache === null) {
            const file = path.join(__dirname, 'data', fileName);
            cache = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
        }
        if (!Object.prototype.hasOwnProperty.call(cache, id)) {
            // For old gachas already ended, the real server also returns 500 and the data could not be obtained.
            // Return an empty but correctly shaped response so the client does not stop on an error
            console.log('gacha providing data not found (returning empty):', fileName, id);
            return res.json({ result: { master_gacha: { providing_ratio_item: [] } } });
        }
        res.json(cache[id]);
    };
}
app.get('/v1/master/load_gacha_providing_ratio_master_data', serveByFirstTableId('gacha_providing.json'));
app.get('/v1/master/load_gacha_providing_ratio_select_pick_master_data', serveByFirstTableId('gacha_providing_select_pick.json'));

// Gacha, character story read, load_user_data (returned with saved changes overlaid)
require('./lib/gacha')(app);
// Engage (/v1/character/engage)
require('./lib/engage')(app);
// Limit break (/v1/character/break_limit_bulk)
require('./lib/breaklimit')(app);
// Class up (/v1/class_up/level_up)
require('./lib/classup')(app);
// Small APIs without records (read flags, auto-sell, locks, etc. Response shapes guessed from dump.cs)
require('./lib/simple_apis')(app);
// Shop exchanges and fragment exchanges (/v1/shop/exchange*, /v1/shop/fragment_exchange, /v1/character/exchange_class_fragment)
require('./lib/shop')(app);
// Selling, selection tickets, equipment, links, skill changes, feature-unlock read flags, pickup reselection
require('./lib/character_items')(app);
// Character enhancement (/v1/character/enhance, enhance_bulk. Level and affection)
require('./lib/growth')(app);
// Legend mastery (legend / tenmei / master enhancement)
require('./lib/legend_mastery')(app);
// Master rank (releasing jewels)
require('./lib/master_rank')(app);
// Oracle Liberator (oracle selection, stage exploration)
require('./lib/oracle_liberator')(app);
// Legeroku (board game)
require('./lib/board_game')(app);
// Quests (start, win, end, skip. Stamina, rewards, exp, clear counts)
require('./lib/abyssal_maze')(app);
require('./lib/quest')(app);
// Login bonuses, presents, stamina recovery
require('./lib/present')(app);
// Missions (progress and reward collection)
require('./lib/mission')(app);
// Equipment/amulet enhancement and equipment limit break
require('./lib/equipment')(app);
require('./lib/enchant')(app);
// Training board and memory book
require('./lib/training')(app);
// Formation presets
require('./lib/preset')(app);
// Guild and chat (not implemented. Endpoints so pressing them does not send you back to the title)
require('./lib/guild')(app);
// Admin page (/admin/): usable only from this PC
require('./lib/admin')(app);

app.all('/v1/user/receive_one_time_operation', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'v1', 'user', 'receive_one_time_operation.json'));
});

app.all('/v1/tutorial/skip', (req, res) => {
    const jsonPath = path.join(__dirname, 'public', 'v1', 'tutorial', 'skip.json');
    // Return the profile with current values (the record's default name is Japanese; see state.profile)
    try {
        const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''));
        if (data.result && data.result.userData) Object.assign(data.result.userData, require('./lib/state').profile());
        return res.json(data);
    } catch (e) { console.error('tutorial/skip:', e.message); }

    // Check that the file exists
    if (!fs.existsSync(jsonPath)) {
        return require('./lib/api_fallback').reply(req, res, 'missing template');
    }

    try {
        // Get file info
        const stat = fs.statSync(jsonPath);

        // Set response headers
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', stat.size);

        // Stream the file
        const fileStream = fs.createReadStream(jsonPath);
        
        // Error handling
        fileStream.on('error', (error) => {
            console.error('Error streaming file:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error streaming file' });
            }
        });

        fileStream.pipe(res);
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.all('/v1/user/update_user_data', (req, res) => {
    const jsonPath = path.join(__dirname, 'public', 'v1', 'user', 'update_user_data.json');
    // Return stamina, rank and profile with current values (lib/inventory.js)
    try {
        const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^﻿/, ''));
        if (data.result && data.result.userData) {
            const inventory = require('./lib/inventory');
            data.result.userData = inventory.overlayUserData({ ...data.result.userData, ...inventory.userData() });
        }
        // Stars and trials saved from battle/win (lib/quest.js)
        if (data.result) {
            const quest = require('./lib/quest');
            data.result.InvasionQuestSlot = quest.invasion();
            data.result.achievementList = quest.achievementList();
            data.result.trialList = quest.trialList();
        }
        return res.json(data);
    } catch (e) { console.error('update_user_data:', e.message); }

    // Check that the file exists
    if (!fs.existsSync(jsonPath)) {
        return require('./lib/api_fallback').reply(req, res, 'missing template');
    }

    try {
        // Get file info
        const stat = fs.statSync(jsonPath);

        // Set response headers
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', stat.size);

        // Stream the file
        const fileStream = fs.createReadStream(jsonPath);
        
        // Error handling
        fileStream.on('error', (error) => {
            console.error('Error streaming file:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error streaming file' });
            }
        });

        fileStream.pipe(res);
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.all('/v1/payment/update_use_currency', async (req, res) => {
    const titleInfo = {"result":[{
    "result": {
        "player_all_asset": {
            "MainCharacter": [
                {
                    "id": 172821685,
                    "player_account_id": 10000001,
                    "master_character_id": "Ch012603105",
                    "master_status_code": "\u30e6\u30fc\u30b6\u75281",
                    "level": 1,
                    "exp": 0,
                    "DateOfAcquisition": 1736498290,
                    "break_limit": 1,
                    "favorability_level": 1,
                    "favorability_exp": 0,
                    "class_level": 0,
                    "is_new": true,
                    "battle_join_count": 0,
                    "skill_cost_limit": 5,
                    "StatusList": {
                        "TotalStatus": {
                            "Hp": 331,
                            "PhysicalAttack": 53,
                            "PhysicalDefence": 26,
                            "MagicalAttack": 23,
                            "MagicalDefence": 18,
                            "Technique": 29
                        },
                        "CharacterLevelStatus": {
                            "Hp": 234,
                            "PhysicalAttack": 42,
                            "PhysicalDefence": 22,
                            "MagicalAttack": 19,
                            "MagicalDefence": 15,
                            "Technique": 25
                        },
                        "CurrentBreakLimitStatus": {
                            "Hp": 97,
                            "PhysicalAttack": 11,
                            "PhysicalDefence": 4,
                            "MagicalAttack": 4,
                            "MagicalDefence": 3,
                            "Technique": 4
                        },
                        "TrainingBoardStatusValue": {
                            "Hp": 0,
                            "PhysicalAttack": 0,
                            "PhysicalDefence": 0,
                            "MagicalAttack": 0,
                            "MagicalDefence": 0,
                            "Technique": 0
                        },
                        "MemoryBookStatusPercent": {
                            "Hp": 0,
                            "PhysicalAttack": 0,
                            "PhysicalDefence": 0,
                            "MagicalAttack": 0,
                            "MagicalDefence": 0,
                            "Technique": 0
                        },
                        "TrainingBoardStatusPercent": {
                            "Hp": 0,
                            "PhysicalAttack": 0,
                            "PhysicalDefence": 0,
                            "MagicalAttack": 0,
                            "MagicalDefence": 0,
                            "Technique": 0
                        },
                        "MasterRankStatusPercent": {
                            "Hp": 0,
                            "PhysicalAttack": 0,
                            "PhysicalDefence": 0,
                            "MagicalAttack": 0,
                            "MagicalDefence": 0,
                            "Technique": 0
                        },
                        "FavorabilityStatus": {
                            "Hp": 0,
                            "PhysicalAttack": 0,
                            "PhysicalDefence": 0,
                            "MagicalAttack": 0,
                            "MagicalDefence": 0,
                            "Technique": 0
                        },
                        "ClassUpStatus": {
                            "Hp": 0,
                            "PhysicalAttack": 0,
                            "PhysicalDefence": 0,
                            "MagicalAttack": 0,
                            "MagicalDefence": 0,
                            "Technique": 0
                        }
                    },
                    "AdditionalStatus": {
                        "Hp": 0,
                        "PhysicalAttack": 0,
                        "PhysicalDefence": 0,
                        "MagicalAttack": 0,
                        "MagicalDefence": 0,
                        "Technique": 0
                    },
                    "TotalBattlePower": 245
                }
            ],
            "MainCharacterSkill": [
                {
                    "id": 530508856,
                    "player_account_id": 10000001,
                    "master_character_id": "Ch012603105",
                    "master_skill_id": "1100075"
                },
                {
                    "id": 530508857,
                    "player_account_id": 10000001,
                    "master_character_id": "Ch012603105",
                    "master_skill_id": null
                },
                {
                    "id": 530508858,
                    "player_account_id": 10000001,
                    "master_character_id": "Ch012603105",
                    "master_skill_id": null
                }
            ]
        },
        "bonus_player_all_asset": {
            "AllItemList": [
                {
                    "master_item_id": "Item_Gacha_Medal_0349",
                    "amount": 13,
                    "has_expired_at": true,
                    "expired_at": 1737428399,
                    "has_locked": false
                },
                {
                    "master_item_id": "Item_Fragment_Main_0029",
                    "amount": 20,
                    "has_expired_at": false,
                    "expired_at": 0,
                    "has_locked": false
                }
            ]
        },
        "CurrentGachaInfo": {
            "GachaGroupId": "NPick00148",
            "GachaId": "NPick00148_01",
            "ButtonId": "\u7121\u511f\u9b54\u5b9d\u77f3_1\u56de\u5f15\u304f",
            "TryRollCount": 1,
            "AppearNumber": 1
        },
        "BonusList": [
            {
                "sheet_type": 1,
                "master_id": "Item_Gacha_Medal_0349",
                "amount": 1
            },
            {
                "sheet_type": 1,
                "master_id": "Item_Fragment_Main_0029",
                "amount": 20
            },
            {
                "sheet_type": 1,
                "master_id": "Item_Stone_Free",
                "amount": 50
            }
        ],
        "GachaEmisions": {
            "GachaEmissions": [
                {
                    "SheetType": 2,
                    "ItemId": "Ch012603105",
                    "Value": 1,
                    "IsNew": true,
                    "EquipmentUserAssetId": null
                }
            ],
            "IsContainsPickUpCharacter": false
        },
        "UserAssetGachaGroupList": [
            {
                "gachaGroupId": "NPick00148",
                "lastGachaId": "NPick00148_01",
                "gachaList": [
                    {
                        "gachaId": "NPick00148_01",
                        "appearNumber": 1,
                        "buttonList": [
                            {
                                "buttonId": "\u7121\u511f\u9b54\u5b9d\u77f3_10\u56de\u5f15\u304f",
                                "totalCount": 1,
                                "dailyCount": 0,
                                "lastUpdateTime": 1736416065
                            },
                            {
                                "buttonId": "\u7121\u511f\u9b54\u5b9d\u77f3_1\u56de\u5f15\u304f",
                                "totalCount": 3,
                                "dailyCount": 1,
                                "lastUpdateTime": 1736498287
                            }
                        ]
                    }
                ],
                "selectPickResetCount": 0
            },
            {
                "gachaGroupId": "Other_Tutorial1",
                "lastGachaId": "Other_Tutorial1_01",
                "gachaList": [
                    {
                        "gachaId": "Other_Tutorial1_01",
                        "appearNumber": 1,
                        "buttonList": [
                            {
                                "buttonId": "\u30c1\u30e5\u30fc\u30c8\u30ea\u30a2\u30eb_10\u56de\u5f15\u304f",
                                "totalCount": 1,
                                "dailyCount": 0,
                                "lastUpdateTime": 1736415897
                            }
                        ]
                    }
                ],
                "selectPickResetCount": 0
            }
        ],
        "UserAssetBoxGachaGroupList": null,
        "isGachaPeriod": true,
        "MissionProgressList": [],
        "limited_mission_progress_list": [
            {
                "mission_type": 2,
                "group_id": "StartdashMission_01",
                "start_at": "2025-01-08 00:00:00",
                "end_at": "2025-01-22 00:00:00",
                "reward_limit_at": "2025-01-22 00:00:00",
                "mission_id": "StartdashMission_01_010",
                "mission_content_type": 50,
                "progress": 1,
                "is_achieved": false,
                "is_received": false
            }
        ],
        "xgHttpStatus": 201,
        "platformId": "dmm",
        "deviceId": "pc",
        "ratingId": "R18",
        "type": "payment",
        "paymentId": "00000000-0000-0000-0000-000000000000",
        "status": "complete",
        "paidStoneBalance": 0,
        "freeStoneBalance": 16750,
        "unprocessedList": [
            {
                "Id": 100000002,
                "DmmXgPaymentId": "00000000-0000-0000-0000-000000000000",
                "PlayerId": 10000001,
                "Status": 0,
                "ProductCategory": 2,
                "ExchangeCount": 1,
                "PurchaseActionType": "GachaRoll",
                "PurchaseActionId1": "\u7121\u511f\u9b54\u5b9d\u77f3_1\u56de\u5f15\u304f",
                "PurchaseActionId2": "NPick00148",
                "PurchaseActionId3": "NPick00148_01",
                "PurchaseActionId4": "1",
                "PaidWith": null,
                "CreatedAt": "2025-01-10T08:38:07.000000Z",
                "UpdatedAt": "2025-01-10T08:38:07.000000Z"
            }
        ]
    }
}   ]};
    res.json(titleInfo);
});

// The native clients (PC version winr, Android DMM store version dgs) share the same code and need the same workarounds below
const isNativeClient = (req) => ['winr', 'dgs'].includes(String(req.headers.platform || '').toLowerCase());

// Return in the same shape as the real-server response (data/chat_rooms.json). The PC version raises a network error if the shape differs
app.all('/v1/chat/rooms', (req, res) => {
    // The browser version's my-page is in a guild (guild_internal_data present), so return the earlier response that contains the guild room.
    // Without a room, the guild topicId becomes null and it stops with an exception from a WebSocket error
    if (!isNativeClient(req)) {
        try {
            const old = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'replay', 'chat_rooms.json'), 'utf8'));
            return res.json(old.entries[0].response);
        } catch (e) { console.error('chat/rooms(browser):', e.message); }
    }
    res.type('application/json').send(fs.readFileSync(path.join(__dirname, 'data', 'chat_rooms.json')));
});

// Account link (the menu's "Account Link" / "Issue Account Code" in the English version). A 404 sends the game back to the title, so return the minimum
//   exist_id   : the issued link code (GetAccountLinkCodeWithPlayerIdApi; response is TemporaryAccountLinkCode). Empty if none
//   create_code: issue a link code (PostCreateLinkCodeApi; same shape). Local only, so the code is a dummy and expires in 7 days
// Taking over (entering the code on another device: exist_code / account_link etc.) is not implemented, as this is a single-player server
let accountLinkCode = null;
const jstText = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
app.all('/v1/account_link_auth/exist_id', (req, res) => {
    res.json({ result: accountLinkCode || { account_link_code: '', expiration_date: '' } });
});
app.all('/v1/account_link_auth/create_code', (req, res) => {
    accountLinkCode = { account_link_code: '0000000000', expiration_date: jstText(Date.now() + 7 * 24 * 3600 * 1000) };
    res.json({ result: accountLinkCode });
});
// Error reports from the game (it sends caught exceptions here). Without a response the game treats it as a
// communication error and shows the restart popup. Logged to the console and to data/logs/client_errors.log
// (the file is started over when it passes 1 MB) so players can share them.
const CLIENT_ERROR_LOG = path.join(__dirname, 'data', 'logs', 'client_errors.log');
app.post('/v1/client/error', (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const msg = String(b.message || b.error || JSON.stringify(b));
    console.log('!! CLIENT ERROR', b.code || '', msg.split('\n')[0].slice(0, 300));
    try {
        fs.mkdirSync(path.dirname(CLIENT_ERROR_LOG), { recursive: true });
        if (fs.existsSync(CLIENT_ERROR_LOG) && fs.statSync(CLIENT_ERROR_LOG).size > 1024 * 1024) fs.unlinkSync(CLIENT_ERROR_LOG);
        fs.appendFileSync(CLIENT_ERROR_LOG, jstText(Date.now()) + ' JST  ' + JSON.stringify(b) + '\n');
    } catch (e) { /* keep answering even if logging fails */ }
    res.json({ result: {} });
});

// Another version of the news / how-to-play / library page (the game sometimes opens contents/tab_contents2.html). Return the same page
app.get('/contents/tab_contents2.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'contents', 'tab_contents.html'));
});

app.all('/v1/contents_release_tutorial/read', (req, res) => {
    const titleInfo = {
		"result":[{"result":{"success":true}}]
		};
    res.json(titleInfo);
});

app.all('/v1/character/enhance', (req, res) => {
    const titleInfo = {

    "result": {
        "main_character": {
            "id": 172805961,
            "player_account_id": 10000001,
            "master_character_id": "Ch002100105",
            "master_status_code": "\u30e6\u30fc\u30b6\u75281",
            "level": 3,
            "exp": 43,
            "DateOfAcquisition": 1736415897,
            "break_limit": 2,
            "favorability_level": 1,
            "favorability_exp": 0,
            "class_level": 0,
            "is_new": true,
            "battle_join_count": 0,
            "skill_cost_limit": 5,
            "StatusList": {
                "TotalStatus": {
                    "Hp": 465,
                    "PhysicalAttack": 31,
                    "PhysicalDefence": 27,
                    "MagicalAttack": 66,
                    "MagicalDefence": 36,
                    "Technique": 21
                },
                "CharacterLevelStatus": {
                    "Hp": 257,
                    "PhysicalAttack": 24,
                    "PhysicalDefence": 20,
                    "MagicalAttack": 44,
                    "MagicalDefence": 27,
                    "Technique": 17
                },
                "CurrentBreakLimitStatus": {
                    "Hp": 208,
                    "PhysicalAttack": 7,
                    "PhysicalDefence": 7,
                    "MagicalAttack": 22,
                    "MagicalDefence": 9,
                    "Technique": 4
                },
                "TrainingBoardStatusValue": {
                    "Hp": 0,
                    "PhysicalAttack": 0,
                    "PhysicalDefence": 0,
                    "MagicalAttack": 0,
                    "MagicalDefence": 0,
                    "Technique": 0
                },
                "MemoryBookStatusPercent": {
                    "Hp": 0,
                    "PhysicalAttack": 0,
                    "PhysicalDefence": 0,
                    "MagicalAttack": 0,
                    "MagicalDefence": 0,
                    "Technique": 0
                },
                "TrainingBoardStatusPercent": {
                    "Hp": 0,
                    "PhysicalAttack": 0,
                    "PhysicalDefence": 0,
                    "MagicalAttack": 0,
                    "MagicalDefence": 0,
                    "Technique": 0
                },
                "MasterRankStatusPercent": {
                    "Hp": 0,
                    "PhysicalAttack": 0,
                    "PhysicalDefence": 0,
                    "MagicalAttack": 0,
                    "MagicalDefence": 0,
                    "Technique": 0
                },
                "FavorabilityStatus": {
                    "Hp": 0,
                    "PhysicalAttack": 0,
                    "PhysicalDefence": 0,
                    "MagicalAttack": 0,
                    "MagicalDefence": 0,
                    "Technique": 0
                },
                "ClassUpStatus": {
                    "Hp": 0,
                    "PhysicalAttack": 0,
                    "PhysicalDefence": 0,
                    "MagicalAttack": 0,
                    "MagicalDefence": 0,
                    "Technique": 0
                }
            },
            "AdditionalStatus": {
                "Hp": 0,
                "PhysicalAttack": 0,
                "PhysicalDefence": 0,
                "MagicalAttack": 0,
                "MagicalDefence": 0,
                "Technique": 0
            },
            "TotalBattlePower": 355
        },
        "support_character": null,
        "player_all_asset": {
            "AllItemList": [
                {
                    "master_item_id": "Item_Material_Main_Exp_N",
                    "amount": 70,
                    "has_expired_at": false,
                    "expired_at": 0,
                    "has_locked": false
                }
            ]
        },
        "MissionProgressList": [
            {
                "MissionId": "BeginnerMission_Day_03_002",
                "Progress": 0,
                "IsAchieved": false,
                "IsReceived": false,
                "MissionType": 3
            },
            {
                "MissionId": "BeginnerMission_Day_04_002",
                "Progress": 0,
                "IsAchieved": false,
                "IsReceived": false,
                "MissionType": 3
            },
            {
                "MissionId": "BeginnerMission_Day_06_003",
                "Progress": 0,
                "IsAchieved": false,
                "IsReceived": false,
                "MissionType": 3
            },
            {
                "MissionId": "BeginnerMission_Day_07_003",
                "Progress": 0,
                "IsAchieved": false,
                "IsReceived": false,
                "MissionType": 3
            }
        ],
        "limited_mission_progress_list": [
            {
                "mission_type": 2,
                "group_id": "StartdashMission_01",
                "start_at": "2025-01-08 00:00:00",
                "end_at": "2025-01-22 00:00:00",
                "reward_limit_at": "2025-01-22 00:00:00",
                "mission_id": "StartdashMission_01_010",
                "mission_content_type": 50,
                "progress": 1,
                "is_achieved": false,
                "is_received": false
            }
        ],
        "guild_internal_data": []
    }

		};
    res.json(titleInfo);
});

app.all('/v1/announcement/update_visual_skip_target', (req, res) => {
    const titleInfo = {"result":[]};
    res.json(titleInfo);
});

app.all('/v1/payment/get_stone_balance_detail', (req, res) => {
    const titleInfo = {"result":{"xgHttpStatus":205,"PaymentBalanceList":[]}};
    res.json(titleInfo);
});


app.all('/v1/user/load_mypage_data', (req, res) => {
    // The PC version (platform=winr), when in a guild, looks for the guild chat room while building the my-page small menu and throws if absent (SmallMenuViewModel.Build).
    // The real server's response today was not in a guild (guild_internal_data empty), so return that state to the PC version.
    if (isNativeClient(req)) {
        try {
            const mp = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'v1', 'user', 'load_mypage_data.json'), 'utf8'));
            if (mp.result) mp.result.guild_internal_data = [];
            return res.json(mp);
        } catch (e) { console.error('load_mypage_data(winr):', e.message); }
    }
    const jsonPath = path.join(__dirname, 'public', 'v1', 'user', 'load_mypage_data.json');
    if (!fs.existsSync(jsonPath)) {
        return require('./lib/api_fallback').reply(req, res, 'missing template');
    }

    try {
        const stat = fs.statSync(jsonPath);
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', stat.size);
        const fileStream = fs.createReadStream(jsonPath);
        fileStream.on('error', (error) => {
            console.error('Error streaming file:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error streaming file' });
            }
        });
        fileStream.pipe(res);
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.all('/v1/login_bonus/receive', (req, res) => {
    const titleInfo = {
    "result": {}};
    res.json(titleInfo);
});

// Register after all real handlers so future APIs automatically take priority.
require('./lib/api_fallback').register(app);

// Accept connections from this PC only. With "lan": true in data/config.json, other devices on the network
// (playing from a phone) can connect too. Restart the server after changing it
const LAN = require('./lib/config').get('lan') === true;
const httpsServer = https.createServer(options, app);
// Stand-in for chat delivery (WebSocket). With realtime-pubsub-prod.dev-alter.net pointed at this PC in hosts and that name
// in the server certificate, the client stops reconnecting every second (lib/pubsub.js, tools/make_cert.js)
require('./lib/pubsub').attach(httpsServer);
httpsServer.listen(...(LAN ? [port] : [port, '127.0.0.1']), () => {
    console.log('HTTPS Server running on port ' + port);
    const names = ['front', 'misc', 'asset', 'pcr', 'pcg', 'winr', 'tellme', 'master', 'notification'].map((n) => n + '.legend-clover.net');
    const base = 'https://front.legend-clover.net';
    console.log('');
    console.log(L('  アクセス URL(hosts で、下のホスト名を 127.0.0.1 に向けておく)', '  Access URLs (point the host names below to 127.0.0.1 in hosts)'));
    console.log(L(`    ゲーム起動        ${base}/ifr.html`, `    Game              ${base}/ifr.html`));
    console.log(L(`    管理              ${base}/admin        (このPCからだけ)`, `    Admin             ${base}/admin        (this PC only)`));
    console.log(L(`    キャラビューア    ${base}/admin/viewer  (立ち絵・SDイラスト)`, `    Character viewer  ${base}/admin/viewer  (character art, SD sprites)`));
    console.log(L('    hosts の指定が無いときは、https://127.0.0.1/ifr.html などでも開ける(証明書の警告は、無視)', '    Without the hosts entries, https://127.0.0.1/ifr.html etc. also work (ignore the certificate warning)'));
    console.log(`    hosts: 127.0.0.1 ${names.join(' ')}`);
    console.log(LAN
        ? L('    LAN: 有効(同じネットワークのスマホなどからも接続できる)。スマホの設定は tools\\android_hosts.txt を参照', '    LAN: on (phones etc. on the same network can connect). For phone setup see tools\\android_hosts.txt')
        : L('    LAN: 無効(このPCからだけ)。スマホから遊ぶときは data/config.json に "lan": true を書いて再起動(tools\\android_hosts.txt を参照)', '    LAN: off (this PC only). To play from a phone, add "lan": true to data/config.json and restart (see tools\\android_hosts.txt)'));
    console.log('');
}).on('error', (err) => {
    if (err.code === 'EACCES') {
        console.error('Port ' + port + ' requires elevated privileges');
    } else if (err.code === 'EADDRINUSE') {
        console.error('Port ' + port + ' is already in use');
    } else {
        console.error('Error starting server:', err);
    }
});